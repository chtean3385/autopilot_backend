// "Sale done" — the owner marks a lead as a won customer from the Inbox or the Email page.
// Effects: status = 'converted', out of both conversation lists, and every automatic touch stops
// (AI replies, sequence emails, directory cadence, Dream Stay pipeline, cold follow-ups — the last
// already only pick status = 'new'). The effort it took is snapshotted into sale_effort so the
// Sales report stays stable even if logs are pruned later.
const pool = require('../config/db');

async function computeEffort(leadId) {
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM outreach_logs WHERE lead_id = $1 AND sent_at IS NOT NULL AND error_message IS NULL)::int AS wa_sent,
       (SELECT COUNT(*) FROM outreach_logs WHERE lead_id = $1 AND response_received = TRUE AND is_auto_reply IS NOT TRUE)::int AS wa_replies,
       (SELECT COUNT(*) FROM email_logs WHERE lead_id = $1 AND direction = 'out' AND sent_at IS NOT NULL AND error IS NULL)::int AS email_sent,
       (SELECT COUNT(*) FROM email_logs WHERE lead_id = $1 AND direction = 'in')::int AS email_replies,
       LEAST(
         (SELECT MIN(sent_at) FROM outreach_logs WHERE lead_id = $1 AND sent_at IS NOT NULL AND error_message IS NULL),
         (SELECT MIN(sent_at) FROM email_logs WHERE lead_id = $1 AND direction = 'out' AND error IS NULL)
       ) AS first_contact_at,
       LEAST(
         (SELECT MIN(response_received_at) FROM outreach_logs WHERE lead_id = $1 AND response_received = TRUE AND is_auto_reply IS NOT TRUE),
         (SELECT MIN(COALESCE(sent_at, created_at)) FROM email_logs WHERE lead_id = $1 AND direction = 'in')
       ) AS first_reply_at`,
    [leadId]
  );
  const e = rows[0];
  const now = Date.now();
  const days = (t) => (t ? Math.max(0, Math.round(((now - new Date(t).getTime()) / 86400000) * 10) / 10) : null);
  return {
    wa_sent: e.wa_sent,
    wa_replies: e.wa_replies,
    email_sent: e.email_sent,
    email_replies: e.email_replies,
    total_touches: e.wa_sent + e.email_sent,
    first_contact_at: e.first_contact_at,
    first_reply_at: e.first_reply_at,
    days_to_close: days(e.first_contact_at),
    days_reply_to_close: days(e.first_reply_at),
  };
}

async function markSale(leadId, { amount, note } = {}) {
  const lead = (await pool.query('SELECT id, status, pipeline FROM hotel_leads WHERE id = $1', [leadId])).rows[0];
  if (!lead) return null;

  const effort = await computeEffort(leadId);
  const amt = amount === '' || amount == null || Number.isNaN(Number(amount)) ? null : Number(amount);
  const { rows } = await pool.query(
    `UPDATE hotel_leads
     SET status = 'converted', converted_at = COALESCE(converted_at, NOW()),
         sale_amount = $2, sale_note = $3, sale_effort = $4,
         ai_paused = TRUE, needs_attention = FALSE, needs_attention_reason = NULL,
         archived_at = COALESCE(archived_at, NOW()), email_archived_at = COALESCE(email_archived_at, NOW()),
         updated_at = NOW()
     WHERE id = $1
     RETURNING id, status, converted_at, sale_amount, sale_note, sale_effort, archived_at, email_archived_at, ai_paused`,
    [leadId, amt, note ? String(note).slice(0, 1000) : null, JSON.stringify(effort)]
  );

  // Email sequences: park every running row (paused, not dead, so an undo can be resumed by hand).
  await pool.query(
    `UPDATE lead_sequences SET status = 'paused', paused_reason = 'sale_done', updated_at = NOW()
     WHERE lead_id = $1 AND status IN ('active', 'waiting_estimate')`,
    [leadId]
  );
  // Directory cadence (upsert, so it can never start later either).
  await require('./cadenceReplyService').stopCadence(leadId, 'stopped', 'sale_done');
  if (lead.pipeline === 'resort_crm') {
    await require('./resortPipelineService').setState(leadId, { status: 'stopped', stop_reason: 'sale_done', next_touch_at: null }).catch(() => {});
  }
  await require('./agentService').logAgentAction(leadId, 'sale_done', { detail: { amount: amt, note: note || null, effort }, decision: 'converted' }).catch(() => {});
  return rows[0];
}

// Undo a mistaken click: back to 'responded' (or 'new' if they never replied), visible in the lists
// again. Automation is NOT restarted — AI stays paused until "Return to AI", sequences stay paused.
async function undoSale(leadId) {
  const { rows } = await pool.query(
    `UPDATE hotel_leads
     SET status = CASE WHEN EXISTS (SELECT 1 FROM outreach_logs o WHERE o.lead_id = hotel_leads.id AND o.response_received = TRUE)
                         OR EXISTS (SELECT 1 FROM email_logs e WHERE e.lead_id = hotel_leads.id AND e.direction = 'in')
                       THEN 'responded' ELSE 'new' END,
         converted_at = NULL, sale_amount = NULL, sale_note = NULL, sale_effort = NULL,
         archived_at = NULL, email_archived_at = NULL, updated_at = NOW()
     WHERE id = $1 AND status = 'converted'
     RETURNING id, status, converted_at, archived_at, email_archived_at, ai_paused`,
    [leadId]
  );
  if (rows[0]) await require('./agentService').logAgentAction(leadId, 'sale_undone', { decision: 'reopened' }).catch(() => {});
  return rows[0] || null;
}

// Sales report: every won lead with its effort, plus averages. from/to are optional ISO dates.
async function salesReport({ from, to } = {}) {
  const params = [];
  let where = `status = 'converted' AND converted_at IS NOT NULL`;
  if (from) { params.push(from); where += ` AND converted_at >= $${params.length}`; }
  if (to) { params.push(to); where += ` AND converted_at < ($${params.length}::date + 1)`; }
  const { rows } = await pool.query(
    `SELECT id, hotel_name, city, email, whatsapp_number, source, channel, niche, business_category,
            converted_at, sale_amount, sale_note, sale_effort
     FROM hotel_leads WHERE ${where} ORDER BY converted_at DESC LIMIT 1000`,
    params
  );
  const n = rows.length;
  const avg = (k) => (n ? Math.round((rows.reduce((s, r) => s + (Number(r.sale_effort?.[k]) || 0), 0) / n) * 10) / 10 : 0);
  const sum = (k) => rows.reduce((s, r) => s + (Number(r.sale_effort?.[k]) || 0), 0);
  return {
    totals: {
      sales: n,
      revenue: rows.reduce((s, r) => s + (Number(r.sale_amount) || 0), 0),
      emails_sent: sum('email_sent'),
      whatsapp_sent: sum('wa_sent'),
      avg_emails: avg('email_sent'),
      avg_whatsapp: avg('wa_sent'),
      avg_touches: avg('total_touches'),
      avg_replies: n ? Math.round(((sum('wa_replies') + sum('email_replies')) / n) * 10) / 10 : 0,
      avg_days_to_close: avg('days_to_close'),
    },
    sales: rows,
  };
}

module.exports = { markSale, undoSale, salesReport, computeEffort };
