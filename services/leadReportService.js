// Lead Tracker report (Analytics → 🧾 Lead Tracker): one row per lead saying whether it has been
// contacted, on which channel, how many cold touches / follow-ups went out, whether it replied, and
// where it stands now (in queue, following up, resting, dead...). Read-only; changes nothing.
//
// Definitions (kept in one place so the page and the CSV agree):
// - Touch      = a cold outbound message sent before the lead's first reply on that channel:
//                WhatsApp template sends (message_type 'template', no error) + emails out (no error).
//                Replies we sent after the lead wrote back (AI or staff) are counted as "messages", not touches.
// - Follow-ups = touches - 1 (the first touch is the intro).
// - Emails sent before EMAIL_FRESH_START_AT are ignored, same as the Leads page (they never arrived).
// - Stage      = first match, in this order: sale → stopped → replied → in queue / not contacted
//                (no touch yet) → following up → resting → dead → contacted, nothing scheduled.
const pool = require('../config/db');
const { getFreshStartAt } = require('../utils/freshStart');

const STAGES = ['not_contacted', 'queue', 'following', 'resting', 'replied', 'dead', 'stopped', 'sale', 'idle'];

function baseCte(sinceP) {
  return `
    WITH wa AS (
      SELECT lead_id,
        COUNT(*) FILTER (WHERE error_message IS NULL)::int AS wa_sent,
        COUNT(*) FILTER (WHERE error_message IS NULL AND message_type = 'template')::int AS wa_touches,
        COUNT(*) FILTER (WHERE error_message IS NOT NULL)::int AS wa_failed,
        MIN(sent_at) FILTER (WHERE error_message IS NULL) AS wa_first_at,
        MAX(sent_at) FILTER (WHERE error_message IS NULL) AS wa_last_at,
        BOOL_OR(response_received AND is_auto_reply IS NOT TRUE) AS wa_replied,
        MAX(response_received_at) FILTER (WHERE response_received AND is_auto_reply IS NOT TRUE) AS wa_reply_at
      FROM outreach_logs GROUP BY lead_id
    ),
    em_in AS (
      SELECT lead_id, MIN(COALESCE(sent_at, created_at)) AS first_in, MAX(COALESCE(sent_at, created_at)) AS last_in
      FROM email_logs WHERE direction = 'in' GROUP BY lead_id
    ),
    em AS (
      SELECT l.lead_id,
        COUNT(*)::int AS em_sent,
        COUNT(*) FILTER (WHERE i.first_in IS NULL OR COALESCE(l.sent_at, l.created_at) < i.first_in)::int AS em_touches,
        COUNT(l.opened_at)::int AS em_opened,
        COUNT(l.bounced_at)::int AS em_bounced,
        MIN(COALESCE(l.sent_at, l.created_at)) AS em_first_at,
        MAX(COALESCE(l.sent_at, l.created_at)) AS em_last_at
      FROM email_logs l LEFT JOIN em_in i ON i.lead_id = l.lead_id
      WHERE l.direction = 'out' AND l.error IS NULL
        AND (${sinceP}::timestamp IS NULL OR COALESCE(l.sent_at, l.created_at) >= ${sinceP}::timestamp)
      GROUP BY l.lead_id
    ),
    ls AS (
      SELECT DISTINCT ON (ls.lead_id) ls.lead_id, ls.status, ls.current_step, ls.next_run_at, s.name AS sequence_name
      FROM lead_sequences ls LEFT JOIN sequences s ON s.id = ls.sequence_id
      ORDER BY ls.lead_id, ls.created_at DESC
    ),
    r0 AS (
      SELECT hl.id, hl.hotel_name, hl.owner_name, hl.city, hl.source, hl.channel AS lead_channel,
        hl.whatsapp_number, hl.email, hl.email_status, hl.status AS lead_status, hl.lead_score, hl.lead_tier,
        hl.created_at, hl.cadence_managed, hl.enroll_sequence_id, hl.reach_queued_at, hl.reach_done_at, hl.reach_channel, hl.reach_result,
        (lc.lead_id IS NOT NULL) AS has_cadence,
        COALESCE(wa.wa_sent, 0) AS wa_sent, COALESCE(wa.wa_touches, 0) AS wa_touches, COALESCE(wa.wa_failed, 0) AS wa_failed,
        COALESCE(em.em_sent, 0) AS em_sent, COALESCE(em.em_touches, 0) AS em_touches,
        COALESCE(em.em_opened, 0) AS em_opened, COALESCE(em.em_bounced, 0) AS em_bounced,
        COALESCE(wa.wa_replied, FALSE) AS wa_replied, (em_in.lead_id IS NOT NULL) AS em_replied,
        GREATEST(wa.wa_reply_at, em_in.last_in) AS last_reply_at,
        LEAST(wa.wa_first_at, em.em_first_at) AS first_contact_at,
        GREATEST(wa.wa_last_at, em.em_last_at) AS last_contact_at,
        lc.status AS cadence_status, lc.stop_reason AS cadence_stop_reason, lc.current_channel AS cadence_channel,
        ls.status AS sequence_status, ls.sequence_name,
        CASE WHEN lc.status = 'active' OR ls.status = 'active' THEN
          LEAST(CASE WHEN lc.status = 'active' THEN lc.next_touch_at END, CASE WHEN ls.status = 'active' THEN ls.next_run_at END)
        END AS next_touch_at
      FROM hotel_leads hl
      LEFT JOIN wa ON wa.lead_id = hl.id
      LEFT JOIN em ON em.lead_id = hl.id
      LEFT JOIN em_in ON em_in.lead_id = hl.id
      LEFT JOIN ls ON ls.lead_id = hl.id
      LEFT JOIN lead_cadence lc ON lc.lead_id = hl.id
    ),
    r AS (
      SELECT r0.*,
        (wa_touches + em_touches) AS touches,
        GREATEST(wa_touches + em_touches - 1, 0) AS follow_ups,
        CASE WHEN wa_sent > 0 AND em_sent > 0 THEN 'both' WHEN wa_sent > 0 THEN 'whatsapp'
             WHEN em_sent > 0 THEN 'email' ELSE 'none' END AS used_channel,
        CASE
          WHEN lead_status = 'converted' THEN 'sale'
          WHEN email_status = 'unsubscribed' OR lead_status IN ('not_interested', 'opted_out')
            OR (cadence_status IN ('stopped', 'dead') AND COALESCE(cadence_stop_reason, '') ~* 'opt|unsub|not_interested') THEN 'stopped'
          WHEN wa_replied OR em_replied THEN 'replied'
          -- Waiting in the reach-out queue (services/reachOutService.js), contacted before or not
          WHEN reach_queued_at IS NOT NULL AND reach_done_at IS NULL THEN 'queue'
          -- Directory leads not started yet: the directory cadence starts a few new ones every day
          WHEN wa_sent + em_sent = 0 AND (cadence_status = 'active' OR sequence_status = 'active'
            OR (enroll_sequence_id IS NOT NULL AND sequence_status IS NULL)
            OR (cadence_managed AND NOT has_cadence)) THEN 'queue'
          WHEN wa_sent + em_sent = 0 THEN 'not_contacted'
          WHEN cadence_status = 'active' OR sequence_status IN ('active', 'waiting_estimate') THEN 'following'
          WHEN cadence_status = 'resting' THEN 'resting'
          WHEN lead_status IN ('no_response', 'dead') OR cadence_status = 'dead' OR sequence_status = 'dead'
            OR email_status = 'bounced' THEN 'dead'
          ELSE 'idle'
        END AS stage
      FROM r0
    )`;
}

async function leadReport(query = {}) {
  const { stage, channel, tier, q, page = 1, pageSize = 50, all = false } = query;
  const params = [await getFreshStartAt()];
  const add = (v) => { params.push(v); return `$${params.length}`; };
  const cte = baseCte('$1');

  const conds = [];
  if (stage && STAGES.includes(stage)) conds.push(`stage = ${add(stage)}`);
  if (channel && ['whatsapp', 'email', 'both', 'none'].includes(channel)) conds.push(`used_channel = ${add(channel)}`);
  if (tier) conds.push(`lead_tier = ${add(tier)}`);
  if (q) {
    const p = add(`%${q}%`);
    conds.push(`(hotel_name ILIKE ${p} OR owner_name ILIKE ${p} OR city ILIKE ${p} OR whatsapp_number LIKE ${p} OR email ILIKE ${p})`);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  // Summary is over all leads (ignores filters) so the stage cards always add up to the total.
  const summarySql = `${cte}
    SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE wa_sent + em_sent > 0)::int AS contacted,
      COUNT(*) FILTER (WHERE used_channel = 'whatsapp')::int AS ch_whatsapp,
      COUNT(*) FILTER (WHERE used_channel = 'email')::int AS ch_email,
      COUNT(*) FILTER (WHERE used_channel = 'both')::int AS ch_both,
      COALESCE(SUM(follow_ups), 0)::int AS follow_ups,
      COALESCE(SUM(wa_sent), 0)::int AS wa_sent, COALESCE(SUM(em_sent), 0)::int AS em_sent,
      ${STAGES.map((s) => `COUNT(*) FILTER (WHERE stage = '${s}')::int AS "st_${s}"`).join(', ')}
    FROM r`;
  const summaryParams = [params[0]];

  const limit = all ? null : Math.min(Math.max(Number(pageSize) || 50, 1), 500);
  const offset = all ? 0 : (Math.max(Number(page) || 1, 1) - 1) * limit;
  const rowsSql = `${cte}
    SELECT *, COUNT(*) OVER()::int AS _filtered FROM r ${where}
    ORDER BY (stage = 'replied') DESC, last_contact_at DESC NULLS LAST, lead_score DESC, created_at DESC
    ${limit ? `LIMIT ${limit} OFFSET ${offset}` : ''}`;

  const [sumRes, rowsRes] = await Promise.all([pool.query(summarySql, summaryParams), pool.query(rowsSql, params)]);
  const s = sumRes.rows[0];
  const stages = {};
  for (const st of STAGES) stages[st] = s[`st_${st}`];
  return {
    summary: {
      total: s.total, contacted: s.contacted, follow_ups: s.follow_ups, wa_sent: s.wa_sent, em_sent: s.em_sent,
      channels: { whatsapp: s.ch_whatsapp, email: s.ch_email, both: s.ch_both, none: s.total - s.contacted },
      stages,
    },
    filtered: rowsRes.rows[0]?._filtered || 0,
    page: Number(page) || 1,
    pageSize: limit,
    rows: rowsRes.rows.map(({ _filtered, ...r }) => r),
  };
}

const STAGE_LABELS = {
  not_contacted: 'Not contacted', queue: 'In queue', following: 'Following up', resting: 'Resting',
  replied: 'Replied', dead: 'Dead (no reply)', stopped: 'Stopped / opted out', sale: 'Sale done', idle: 'Contacted, nothing scheduled',
};

function toCsv(rows) {
  const ist = (d) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '');
  const cols = [
    ['Lead', (r) => r.hotel_name], ['Contact', (r) => r.owner_name], ['City', (r) => r.city], ['Source', (r) => r.source],
    ['WhatsApp', (r) => r.whatsapp_number], ['Email', (r) => r.email],
    ['Contacted', (r) => (r.wa_sent + r.em_sent > 0 ? 'Yes' : 'No')], ['Channel used', (r) => r.used_channel],
    ['WhatsApp sent', (r) => r.wa_sent], ['Emails sent', (r) => r.em_sent], ['Follow-ups', (r) => r.follow_ups],
    ['Replied', (r) => (r.wa_replied || r.em_replied ? 'Yes' : 'No')], ['Stage', (r) => STAGE_LABELS[r.stage] || r.stage],
    ['Sequence', (r) => r.sequence_name], ['First contact', (r) => ist(r.first_contact_at)], ['Last contact', (r) => ist(r.last_contact_at)],
    ['Next touch', (r) => ist(r.next_touch_at)], ['Last reply', (r) => ist(r.last_reply_at)],
    ['Score', (r) => r.lead_score], ['Tier', (r) => r.lead_tier], ['Added', (r) => ist(r.created_at)],
  ];
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => esc(c[1](r))).join(','))].join('\n');
}

module.exports = { leadReport, toCsv, STAGES, STAGE_LABELS };
