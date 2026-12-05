const express = require('express');
const pool = require('../config/db');
const agentService = require('../services/agentService');
const router = express.Router();

// One AI reply at a time per lead. A lead who sends two quick messages ("Ues", "Yes") used to get
// two parallel drafts and two replies (2026-10-29). Now the second waits for the first to finish,
// so it sees our reply in the history and the never-repeat rule holds.
const replyChains = new Map();
function serialPerLead(leadId, fn) {
  const next = (replyChains.get(leadId) || Promise.resolve()).catch(() => {}).then(fn);
  replyChains.set(leadId, next);
  next.catch(() => {}).finally(() => { if (replyChains.get(leadId) === next) replyChains.delete(leadId); });
  return next;
}

const TEMPLATE_STATUS_MAP = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  PENDING: 'pending_approval',
  PENDING_DELETION: 'pending_approval',
  DELETED: 'deleted',
  DISABLED: 'paused',
  PAUSED: 'paused',
};

// Meta webhook verification (GET)
router.get('/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const verifyToken = process.env.WEBHOOK_VERIFY_TOKEN || 'dreams_hotel_webhook_2024';
  if (mode === 'subscribe' && token === verifyToken) {
    console.log('[Webhook] Meta verification successful');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Meta webhook events (POST)
router.post('/whatsapp', async (req, res) => {
  res.sendStatus(200); // Respond immediately to Meta

  try {
    const body = req.body;
    if (!body?.entry) return;

    for (const entry of body.entry) {
      for (const change of (entry.changes || [])) {

        // ── Template approval status updates ─────────────────────────────────
        if (change.field === 'message_template_status_update') {
          const { event, message_template_name, message_template_id, reason } = change.value || {};
          const newStatus = TEMPLATE_STATUS_MAP[event] || 'pending_approval';
          console.log(`[Webhook] Template "${message_template_name}" → ${event} (${newStatus})`);

          await pool.query(
            `UPDATE waba_templates
             SET status = $1::varchar,
                 meta_template_id = COALESCE(meta_template_id, $2),
                 rejection_reason = CASE WHEN $1::varchar = 'rejected' THEN $4 ELSE NULL END,
                 updated_at = NOW()
             WHERE template_name = $3`,
            [newStatus, String(message_template_id || ''), message_template_name, reason || null]
          );
        }

        // ── Message delivery/read receipts + incoming replies ─────────────────
        if (change.field === 'messages') {
          const value = change.value || {};

          // Delivery/read status updates from Meta
          for (const status of (value.statuses || [])) {
            const msgId = status.id;
            const wabStatus = status.status; // 'sent', 'delivered', 'read', 'failed'

            if (wabStatus === 'delivered') {
              await pool.query(
                `UPDATE outreach_logs SET delivered_at = NOW() WHERE waba_message_id = $1`,
                [msgId]
              );
              console.log(`[Webhook] Delivery confirmed: ${msgId}`);
            } else if (wabStatus === 'read') {
              await pool.query(
                `UPDATE outreach_logs SET read_at = NOW() WHERE waba_message_id = $1`,
                [msgId]
              );
              console.log(`[Webhook] Read confirmed: ${msgId}`);
            } else if (wabStatus === 'failed') {
              const errMsg = status.errors?.[0]?.message || status.errors?.[0]?.title || 'Delivery failed';
              const upd = await pool.query(
                `UPDATE outreach_logs SET error_message = $1 WHERE waba_message_id = $2 RETURNING lead_id`,
                [errMsg, msgId]
              );
              console.log(`[Webhook] Send failed ${msgId}: ${errMsg}`);
              const leadId = upd.rows[0]?.lead_id;
              if (leadId) {
                // Cadence leads: undo the touch and retry later with a different template.
                await require('../services/cadenceService').handleWhatsappSendFailed(leadId, errMsg)
                  .catch((e) => console.error('[Webhook] cadence retry scheduling failed:', e.message));
                // Dream Stay ad leads: WhatsApp is their only channel → Call list (no-op for other leads).
                await require('../services/resortPipelineService').onSendFailed(leadId, errMsg)
                  .catch((e) => console.error('[Webhook] resort pipeline failure handling failed:', e.message));
                // In-system flag: a Live Feed row, at most one per ~10 min so a bulk failure
                // (billing block failing hundreds of sends) surfaces without burying the feed.
                const feedThrottle = await pool.query(
                  `SELECT 1 FROM agent_actions WHERE action='whatsapp_send_failed'
                     AND created_at > NOW() - INTERVAL '10 minutes' LIMIT 1`
                );
                if (feedThrottle.rowCount === 0) {
                  await pool.query(
                    `INSERT INTO agent_actions (lead_id, action, detail, decision)
                     VALUES ($1, 'whatsapp_send_failed', $2, 'error')`,
                    [leadId, JSON.stringify({ error: errMsg })]
                  );
                }
                // WhatsApp alert to the owner — once per hour max, so a burst pings once.
                const alertThrottle = await pool.query(
                  `SELECT 1 FROM agent_actions WHERE action='whatsapp_fail_alert_sent'
                     AND created_at > NOW() - INTERVAL '60 minutes' LIMIT 1`
                );
                if (alertThrottle.rowCount === 0) {
                  await pool.query(
                    `INSERT INTO agent_actions (lead_id, action, detail, decision)
                     VALUES ($1, 'whatsapp_fail_alert_sent', $2, 'error')`,
                    [leadId, JSON.stringify({ error: errMsg })]
                  );
                  require('../services/ownerAlertService').alertOwner(
                    'WhatsApp sending is failing',
                    `Meta is rejecting messages: "${errMsg}". Check the WhatsApp Business Account billing / the template. (Muted for 1 hour.)`
                  ).catch(e => console.error('[Webhook] fail-alert send error:', e.message));
                }
              }
            }
          }

          // Incoming reply messages from leads
          for (const msg of (value.messages || [])) {
            if (msg.type !== 'text') continue;

            // Idempotency — Meta redelivers a webhook on any non-200 / timeout. Without this,
            // a redelivery re-runs the agent and sends the lead a second reply. First writer
            // wins; a duplicate delivery inserts nothing and is skipped.
            const dedup = await pool.query(
              `INSERT INTO processed_wa_messages (wa_message_id) VALUES ($1)
               ON CONFLICT DO NOTHING RETURNING wa_message_id`,
              [msg.id]
            );
            if (dedup.rowCount === 0) {
              console.log(`[Webhook] Duplicate delivery of message ${msg.id} — skipped`);
              continue;
            }

            const fromPhone = msg.from; // E.164 without +
            // Typed text, or the label of a tapped quick-reply button (template buttons arrive as
            // type 'button', interactive-message buttons as 'interactive') — they used to arrive as "".
            const msgText = msg.text?.body || msg.button?.text
              || msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '';
            console.log(`[Webhook] Incoming reply from ${fromPhone}: "${msgText}"`);

            // Find the lead by phone (strip non-digits for comparison)
            const leadResult = await pool.query(
              `SELECT id FROM hotel_leads
               WHERE REGEXP_REPLACE(whatsapp_number, '[^0-9]', '', 'g') LIKE $1
               LIMIT 1`,
              [`%${fromPhone.slice(-10)}`]
            );

            if (leadResult.rows.length === 0) {
              console.log(`[Webhook] No lead found for phone ${fromPhone}`);
              continue;
            }

            const leadId = leadResult.rows[0].id;

            // They just messaged us → Meta's 24h free-form window is open again (WABAService.serviceWindow).
            await pool.query(`UPDATE hotel_leads SET last_inbound_at = NOW() WHERE id = $1`, [leadId])
              .catch((e) => console.error('[Webhook] last_inbound_at update failed:', e.message));

            // Opt-out detection — mark and never contact again
            // Fix 7: include Unicode right-single-quote (U+2019) that mobile keyboards produce
            const isOptOut = /\bstop\b|not\s+interested|opt.?out|unsubscribe|no\s+thanks|don[’']t\s+contact|do\s+not\s+contact|remove\s+me|hatao|band\s+karo|nahi\s+chahiye/i.test(msgText);
            if (isOptOut) {
              await pool.query(
                `UPDATE hotel_leads SET status='opted_out', updated_at=NOW() WHERE id=$1`,
                [leadId]
              );
              await pool.query(
                `UPDATE outreach_logs
                 SET response_received=true, response_text=$1, response_received_at=NOW(), lead_status_after='opted_out'
                 WHERE id=(SELECT id FROM outreach_logs WHERE lead_id=$2 ORDER BY sent_at DESC LIMIT 1)`,
                [msgText, leadId]
              );
              // Send opt-out confirmation
              const WABAService = require('../services/wabaService');
              await WABAService.sendTextMessage(fromPhone,
                'You have been unsubscribed. We will not contact you again. Thank you.'
              ).catch(() => {});
              agentService.logAgentAction(leadId, 'whatsapp_opted_out', { detail: { message: msgText }, decision: 'opted_out' }).catch(() => {});
              // Directory leads: also stop the cross-channel cadence (email included) for good.
              require('../services/cadenceReplyService').stopCadence(leadId, 'stopped', 'opted_out').catch(() => {});
              console.log(`[Webhook] Lead ${leadId} → opted_out`);
              continue;
            }

            // Record the raw inbound on the most recent outreach log. Status and demo
            // qualification are decided by the agent AFTER its auto-responder check —
            // a hotel's own WhatsApp greeting bot must never flip lead status (the old
            // keyword regex here marked auto-replies demo_qualified, which also removed
            // the lead from the daily follow-up pool).
            await pool.query(
              `UPDATE outreach_logs
               SET response_received = true,
                   response_text = $1,
                   response_received_at = NOW(),
                   is_auto_reply = FALSE -- re-decided by the agent's gate for this new message
               WHERE id = (
                 SELECT id FROM outreach_logs WHERE lead_id = $2
                 ORDER BY sent_at DESC LIMIT 1
               )`,
              [msgText, leadId]
            );

            // A reply of any kind takes the lead out of the cold-template follow-up pool
            // (runFollowUps keys off status = 'new'). The agent decides everything else.
            await pool.query(
              `UPDATE hotel_leads SET status = 'responded', updated_at = NOW()
               WHERE id = $1 AND status IN ('new', 'no_response')`,
              [leadId]
            );

            // AI agent auto-replies to qualify the lead
            const leadRow = await pool.query('SELECT * FROM hotel_leads WHERE id = $1', [leadId]);
            // Directory leads: the cross-channel cadence owns them — stop both channels, alert the
            // owner, route the draft through approval (services/cadenceReplyService.js). On any AI
            // failure it sends nothing and alerts the owner, so no OPENAI_API_KEY check needed here.
            // "Sale done" customers: no AI, no cadence — the message shows in the Inbox for the owner.
            if (leadRow.rows[0]?.status === 'converted') {
              await pool.query('UPDATE hotel_leads SET archived_at = NULL WHERE id = $1', [leadId]).catch(() => {});
              agentService.logAgentAction(leadId, 'customer_message', { detail: { message: msgText }, decision: 'skipped_sale_done' }).catch(() => {});
              continue;
            }
            if (leadRow.rows[0]?.cadence_managed) {
              serialPerLead(leadId, () => require('../services/cadenceReplyService')
                .handleCadenceReply({ lead: leadRow.rows[0], channel: 'whatsapp', text: msgText }))
                .then((outcome) => console.log(`[Webhook] Directory lead ${leadId} replied on WhatsApp → ${outcome}`))
                .catch((e) => {
                  console.error('[CadenceReply] failed:', e.message);
                  agentService.logAgentAction(leadId, 'cadence_reply_failed', { detail: { error: e.message }, decision: 'error' }).catch(() => {});
                });
              continue;
            }
            // Dream Stay ad leads (_docs/resort-crm/plan.md): their own agent answers, books demos,
            // never quotes prices (services/resortReplyService.js).
            if (leadRow.rows[0]?.pipeline === 'resort_crm') {
              serialPerLead(leadId, () => require('../services/resortReplyService')
                .handleResortReply(leadRow.rows[0], msgText))
                .then((out) => console.log(`[Webhook] Dream Stay lead ${leadId} replied → ${out.gate || out.reason || 'done'}`))
                .catch((e) => {
                  console.error('[ResortReply] failed:', e.message);
                  agentService.logAgentAction(leadId, 'whatsapp_reply_failed', { detail: { error: e.message, pipeline: 'resort_crm' }, decision: 'error' }).catch(() => {});
                });
              continue;
            }
            if (leadRow.rows[0]) {
              if (!process.env.OPENAI_API_KEY) {
                console.error('[Agent] ❌ OPENAI_API_KEY not set — agent cannot reply. Add it to Render env vars.');
                agentService.logAgentAction(leadId, 'whatsapp_reply_failed', { detail: { error: 'OPENAI_API_KEY not set' }, decision: 'error' }).catch(() => {});
              } else {
                serialPerLead(leadId, () => agentService.handleReply(leadRow.rows[0], msgText)).catch(e => {
                  console.error('[Agent] handleReply failed:', e.message);
                  // Logged so a failure shows up in the Live Feed instead of only a Render
                  // log line nobody's watching — this exact silent-failure pattern is why
                  // leads went unanswered for days before anyone noticed.
                  agentService.logAgentAction(leadId, 'whatsapp_reply_failed', { detail: { error: e.message }, decision: 'error' }).catch(() => {});
                });
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('[Webhook] Error processing event:', err.message);
  }
});

module.exports = router;
