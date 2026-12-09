// Reach-out (owner 2026-12-09: "make sure each lead is contacted unless it's dead"). Two passes:
//
// 1. queueLeads(): finds main-pipeline leads that were never contacted, or were contacted but have
//    nothing scheduled (no reply, no active sequence, last touch 3+ days ago), and puts each in the
//    queue once (hotel_leads.reach_queued_at) with a channel: 'email' when the lead is an email lead
//    with a verified address that has no sequence history, else 'whatsapp' when it has a number and
//    fewer than 2 templates so far. Leads with neither are left alone.
// 2. sendQueued(): email-queued leads are enrolled into an email sequence (the sequence worker sends,
//    with its own daily caps). WhatsApp-queued leads get one fresh approved template each (never one
//    they already had), REACH_WA_PER_DAY per IST day, 10:00–18:00 IST, best score first. Two failed
//    sends, or no template left, takes the lead off the queue; with no usable email it goes to the
//    Call list. A WhatsApp send Meta later reports failed (e.g. 131049) also moves the lead to the Call
//    list.
//
// Each lead goes through reach-out ONCE (reach_done_at), so nobody is messaged in a loop.
// Never touches: directory leads (cadence_managed — cadenceService owns them), pipeline leads
// (Dream Stay / Opportunity), converted, not interested / opted out / unsubscribed, flagged or
// taken-over leads, anyone who ever replied. Dead (no_response) leads only with REACH_INCLUDE_DEAD,
// 30+ days after their last touch. Master switch REACH_ENABLED (default off). WhatsApp also needs
// WHATSAPP_OUTREACH_ENABLED (the global kill switch still wins: sendPersonalizedTemplate refuses).
const pool = require('../config/db');
const { getSetting } = require('./settingsService');

const IST = 'Asia/Kolkata';
const IST_TODAY = `(date_trunc('day', NOW() AT TIME ZONE '${IST}') AT TIME ZONE '${IST}' AT TIME ZONE 'UTC')`;
// Never contacted again by reach-out: a sale, or the lead said no / stop / unsubscribe (owner asked
// 2026-12-09 to re-mail opt-outs from another mailbox — refused: unlawful + gets Brevo/Meta accounts banned).
const NEVER_STATUSES = ['converted', 'not_interested', 'opted_out', 'unsubscribed'];
// "Dead" = followed up, never answered. REACH_INCLUDE_DEAD=true gives them ONE more try after 30 days.
const DEAD_STATUSES = ['no_response', 'dead', 'bounced'];

const on = async (key, dflt = false) => {
  const v = String((await getSetting(key)) ?? '').trim().toLowerCase();
  return v ? v === 'true' : dflt;
};
const num = async (key, dflt) => {
  const n = Number.parseInt(await getSetting(key), 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

function istHour(now = new Date()) {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: 'numeric', hour12: false }).format(now)) % 24;
}

async function reachEnabled() { return on('REACH_ENABLED', false); }

// ── Pass 1: put every eligible lead in the queue, with the channel to use ─────────────────────────
async function queueLeads() {
  const { getFreshStartAt } = require('../utils/freshStart');
  const since = await getFreshStartAt();
  const r = await pool.query(`
    WITH c AS (
      SELECT hl.id, hl.channel, hl.email, hl.email_status, hl.whatsapp_number,
        (SELECT COUNT(*) FROM outreach_logs o WHERE o.lead_id = hl.id AND o.message_type = 'template')::int AS templates,
        (SELECT COUNT(*) FROM outreach_logs o WHERE o.lead_id = hl.id AND o.error_message IS NULL)::int AS wa_ok,
        (SELECT MAX(o.sent_at) FROM outreach_logs o WHERE o.lead_id = hl.id) AS wa_last,
        (SELECT COUNT(*) FROM email_logs e WHERE e.lead_id = hl.id AND e.direction = 'out' AND e.error IS NULL
           AND ($1::timestamp IS NULL OR COALESCE(e.sent_at, e.created_at) >= $1::timestamp))::int AS em_ok,
        (SELECT MAX(COALESCE(e.sent_at, e.created_at)) FROM email_logs e WHERE e.lead_id = hl.id AND e.direction = 'out') AS em_last,
        EXISTS (SELECT 1 FROM lead_sequences ls WHERE ls.lead_id = hl.id) AS had_sequence
      FROM hotel_leads hl
      WHERE hl.reach_queued_at IS NULL AND hl.reach_done_at IS NULL
        AND hl.pipeline IS NULL AND hl.cadence_managed = FALSE
        AND COALESCE(hl.status, 'new') <> ALL($2::text[])
        AND ($3 OR COALESCE(hl.status, 'new') <> ALL($4::text[]))
        AND COALESCE(hl.email_status, '') <> 'unsubscribed'
        AND hl.needs_attention IS NOT TRUE AND hl.ai_paused IS NOT TRUE
        AND (hl.call_needed_at IS NULL OR hl.call_done_at IS NOT NULL)
        AND hl.enroll_sequence_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM outreach_logs o WHERE o.lead_id = hl.id AND o.response_received AND o.is_auto_reply IS NOT TRUE)
        AND NOT EXISTS (SELECT 1 FROM email_logs e WHERE e.lead_id = hl.id AND e.direction = 'in')
        AND NOT EXISTS (SELECT 1 FROM lead_sequences ls WHERE ls.lead_id = hl.id AND ls.status IN ('active', 'paused', 'waiting_estimate'))
    )
    SELECT c.* FROM c JOIN hotel_leads hl ON hl.id = c.id
    WHERE (wa_ok + em_ok = 0)
       OR (GREATEST(wa_last, em_last) < NOW() - CASE WHEN COALESCE(hl.status, 'new') = ANY($4::text[]) THEN INTERVAL '30 days' ELSE INTERVAL '3 days' END)`,
  [since, NEVER_STATUSES, await on('REACH_INCLUDE_DEAD', false), DEAD_STATUSES]);

  const stats = { checked: r.rows.length, email: 0, whatsapp: 0, unreachable: 0 };
  for (const l of r.rows) {
    let ch = null;
    if (l.channel === 'email' && l.email && l.email_status === 'verified' && !l.had_sequence) ch = 'email';
    else if (String(l.whatsapp_number || '').replace(/\D/g, '').length >= 10 && l.templates < 2) ch = 'whatsapp';
    if (!ch) { stats.unreachable++; continue; }
    await pool.query(
      `UPDATE hotel_leads SET reach_queued_at = NOW(), reach_channel = $2, reach_attempts = 0, reach_result = NULL, reach_error = NULL
       WHERE id = $1 AND reach_queued_at IS NULL AND reach_done_at IS NULL`, [l.id, ch]);
    stats[ch]++;
  }
  return stats;
}

// Leads we WhatsApped through reach-out whose message Meta later reported failed (webhook status
// 'failed', e.g. 131049): no other channel → Call list. Runs every tick; cheap.
async function flagFailedForCall() {
  const r = await pool.query(`
    UPDATE hotel_leads hl SET call_needed_at = NOW(), reach_result = 'failed_later',
      call_reason = 'WhatsApp message not delivered: ' || LEFT(COALESCE(o.error_message, 'failed'), 150), updated_at = NOW()
    FROM outreach_logs o
    WHERE o.lead_id = hl.id AND o.sent_at >= hl.reach_done_at - INTERVAL '1 minute'
      AND o.error_message IS NOT NULL AND o.message_type = 'template'
      AND hl.reach_channel = 'whatsapp' AND hl.reach_result = 'sent'
      AND hl.call_needed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM outreach_logs ok WHERE ok.lead_id = hl.id AND ok.error_message IS NULL AND ok.sent_at >= hl.reach_done_at - INTERVAL '1 minute')
    RETURNING hl.id`);
  return r.rowCount;
}

async function emailSequenceId() {
  const configured = await num('REACH_EMAIL_SEQUENCE_ID', 0);
  const q = configured
    ? await pool.query(`SELECT id FROM sequences WHERE id = $1 AND active = TRUE`, [configured])
    : await pool.query(`SELECT id FROM sequences WHERE active = TRUE AND COALESCE(channel, 'email') = 'email' ORDER BY id LIMIT 1`);
  return q.rows[0]?.id || null;
}

async function finish(id, result, error = null) {
  await pool.query(
    `UPDATE hotel_leads SET reach_done_at = NOW(), reach_result = $2, reach_error = $3, updated_at = NOW() WHERE id = $1`,
    [id, result, error]);
}

async function toCallList(lead, reason) {
  const hasEmail = lead.email && lead.email_status === 'verified';
  if (hasEmail) return;
  await pool.query(
    `UPDATE hotel_leads SET call_needed_at = COALESCE(call_needed_at, NOW()), call_reason = $2 WHERE id = $1 AND call_done_at IS NULL`,
    [lead.id, reason.slice(0, 200)]);
}

// ── Pass 2: send ──────────────────────────────────────────────────────────────────────────────────
async function sendQueued({ now = new Date(), force = false } = {}) {
  const stats = { emailEnrolled: 0, emailSkipped: 0, waSent: 0, waFailed: 0, noTemplate: 0, capLeft: null };

  // Email: free and paced by the sequence worker, so enroll everyone queued.
  const emailQ = await pool.query(`SELECT id FROM hotel_leads WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL AND reach_channel = 'email' ORDER BY lead_score DESC LIMIT 500`);
  if (emailQ.rows.length) {
    const seqId = await emailSequenceId();
    if (!seqId) {
      stats.emailError = 'no active email sequence (set REACH_EMAIL_SEQUENCE_ID or activate a sequence)';
    } else {
      const SequenceService = require('./sequenceService');
      for (const { id } of emailQ.rows) {
        const res = await SequenceService.enrollLeads(seqId, [id]);
        if (res.enrolled) { stats.emailEnrolled++; await finish(id, 'enrolled'); }
        else { stats.emailSkipped++; await finish(id, 'not_enrolled', JSON.stringify(res).slice(0, 300)); }
      }
    }
  }

  // WhatsApp: paid, paced.
  if (!force) {
    const h = istHour(now);
    if (h < 10 || h >= 18) { stats.window = 'closed'; return stats; }
  }
  const { whatsappOutreachOn } = require('../utils/whatsappOutreach');
  if (!(await whatsappOutreachOn())) { stats.whatsapp = 'WHATSAPP_OUTREACH_ENABLED is off'; return stats; }
  if (require('../utils/waPause').isWhatsappPaused()) { stats.whatsapp = 'WHATSAPP_PAUSED is on (backend .env)'; return stats; }

  const perDay = await num('REACH_WA_PER_DAY', 50);
  const sentToday = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM hotel_leads WHERE reach_channel = 'whatsapp' AND reach_result = 'sent' AND reach_done_at >= ${IST_TODAY}`)).rows[0].n;
  // Spread the day's quota over the window instead of sending it all at 10:00.
  const perTick = Math.max(1, Math.ceil(perDay / 16));
  const take = Math.min(perDay - sentToday, perTick);
  stats.capLeft = Math.max(0, perDay - sentToday);
  if (take <= 0) return stats;

  const waQ = await pool.query(`
    SELECT hl.*, (SELECT campaign_id FROM outreach_logs o WHERE o.lead_id = hl.id AND o.campaign_id IS NOT NULL ORDER BY o.sent_at DESC LIMIT 1) AS last_campaign_id
    FROM hotel_leads hl
    WHERE hl.reach_queued_at IS NOT NULL AND hl.reach_done_at IS NULL AND hl.reach_channel = 'whatsapp'
      AND (hl.reach_last_try_at IS NULL OR hl.reach_last_try_at < NOW() - INTERVAL '1 hour')
    ORDER BY hl.lead_score DESC, hl.reach_queued_at ASC LIMIT $1`, [take]);

  const { pickFollowUpTemplate } = require('./schedulerService');
  const WABAService = require('./wabaService');
  const LeadService = require('./leadService');
  for (const lead of waQ.rows) {
    // Re-check at send time: the lead may have replied, been flagged, sold or stopped since queueing.
    const fresh = (await pool.query(
      `SELECT status, needs_attention, ai_paused, cadence_managed, pipeline,
         EXISTS (SELECT 1 FROM outreach_logs o WHERE o.lead_id = $1 AND o.response_received AND o.is_auto_reply IS NOT TRUE) AS replied
       FROM hotel_leads WHERE id = $1`, [lead.id])).rows[0];
    if (!fresh || NEVER_STATUSES.includes(fresh.status) || fresh.needs_attention || fresh.ai_paused || fresh.cadence_managed || fresh.pipeline || fresh.replied) {
      await finish(lead.id, 'skipped', 'no longer eligible at send time');
      continue;
    }
    const used = await pool.query(`SELECT DISTINCT template_id FROM outreach_logs WHERE lead_id = $1 AND template_id IS NOT NULL`, [lead.id]);
    const template = await pickFollowUpTemplate(lead, new Set(used.rows.map((u) => u.template_id)));
    if (!template) { stats.noTemplate++; await finish(lead.id, 'no_template'); await toCallList(lead, 'No unused WhatsApp template left for this lead'); continue; }

    const res = await WABAService.sendPersonalizedTemplate(lead, template);
    if (res.outreachOff || res.paused) { stats.whatsapp = res.paused ? 'WHATSAPP_PAUSED is on' : 'WHATSAPP_OUTREACH_ENABLED is off'; break; }
    if (res.success) {
      await LeadService.logOutreach(lead.id, lead.last_campaign_id || null, template.id, res.messageId);
      await finish(lead.id, 'sent');
      stats.waSent++;
    } else {
      stats.waFailed++;
      const attempts = (lead.reach_attempts || 0) + 1;
      await pool.query(`UPDATE hotel_leads SET reach_attempts = $2, reach_last_try_at = NOW(), reach_error = $3 WHERE id = $1`,
        [lead.id, attempts, String(res.error || 'send failed').slice(0, 300)]);
      if (attempts >= 2) {
        await finish(lead.id, 'failed', String(res.error || 'send failed').slice(0, 300));
        await toCallList(lead, `WhatsApp send failed twice: ${res.error || ''}`);
      }
    }
    await new Promise((r) => setTimeout(r, Number(process.env.REACH_SEND_GAP_MS ?? 3000)));
  }
  return stats;
}

async function runReachOut(opts = {}) {
  if (!opts.force && !(await reachEnabled())) return { skipped: 'REACH_ENABLED is off' };
  const queued = await queueLeads();
  const flaggedForCall = await flagFailedForCall();
  const sent = await sendQueued(opts);
  return { queued, flaggedForCall, ...sent };
}

// For the Live Pipeline card.
async function queueCounts() {
  const r = await pool.query(`
    SELECT COUNT(*) FILTER (WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL AND reach_channel = 'whatsapp')::int AS wa_waiting,
           COUNT(*) FILTER (WHERE reach_queued_at IS NOT NULL AND reach_done_at IS NULL AND reach_channel = 'email')::int AS email_waiting,
           COUNT(*) FILTER (WHERE reach_result = 'sent' AND reach_done_at >= ${IST_TODAY})::int AS wa_sent_today,
           COUNT(*) FILTER (WHERE reach_result IN ('failed', 'failed_later') AND reach_done_at >= ${IST_TODAY})::int AS failed_today
    FROM hotel_leads WHERE reach_queued_at IS NOT NULL`);
  return r.rows[0];
}

module.exports = { runReachOut, queueLeads, sendQueued, flagFailedForCall, queueCounts, reachEnabled };
