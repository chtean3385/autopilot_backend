// Tests the reach-out job (services/reachOutService.js) on the throwaway test DB (scripts/setup_overnight_db.js).
// Never touches the dev DB (DATABASE_URL is rewritten), never sends anything (OUTBOUND_DRY_RUN forced), OpenAI stubbed.
// Usage: node scripts/setup_overnight_db.js && node scripts/test_reach_out.js
require('dotenv').config();
const TEST_DB = process.env.TEST_DB_NAME || 'autoagent_overnight';
const u = new URL(process.env.DATABASE_URL);
u.pathname = `/${TEST_DB}`;
process.env.DATABASE_URL = u.toString();
process.env.OUTBOUND_DRY_RUN = 'true';
process.env.WABA_API_TOKEN = ''; process.env.OWNER_WHATSAPP = '';
process.env.REACH_SEND_GAP_MS = '0';
process.env.WHATSAPP_PAUSED = 'false';

const aiUsage = require('../utils/aiUsage');
aiUsage.trackedCompletion = async () => ({ choices: [{ message: { content: '{}' } }], usage: {} });
aiUsage.isAiAvailable = () => true;

const pool = require('../config/db');
const { setSetting } = require('../services/settingsService');
const reach = require('../services/reachOutService');
const { leadReport } = require('../services/leadReportService');

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  →  ${extra}` : ''}`); if (!ok) failed++; };
const tag = `ro${Date.now().toString(36)}`;
let n = 0;

async function lead(o = {}) {
  n++;
  const r = await pool.query(
    `INSERT INTO hotel_leads (hotel_name, owner_name, email, whatsapp_number, city, source, status, channel, email_status, cadence_managed, pipeline, lead_score, needs_attention)
     VALUES ($1, 'Owner', $2, $3, 'Pune', 'agent', $4, $5, $6, $7, $8, $9, FALSE) RETURNING id`,
    [`${tag} ${o.name || `lead${n}`}`, o.email || null, o.wa === undefined ? `9198${String(10000000 + n)}` : o.wa, o.status || 'new',
      o.channel || 'whatsapp', o.emailStatus || 'unknown', Boolean(o.cadence), o.pipeline || null, o.score ?? 50]);
  return r.rows[0].id;
}
const sentWa = async (id, tpl, daysAgo, extra = {}) => pool.query(
  `INSERT INTO outreach_logs (lead_id, template_id, message_type, waba_message_id, sent_at, response_received, response_received_at, error_message)
   VALUES ($1, $2, 'template', 'x', NOW() - ($3 || ' days')::interval, $4, $5, $6)`,
  [id, tpl, String(daysAgo), Boolean(extra.replied), extra.replied ? new Date() : null, extra.error || null]);
const row = async (id) => (await pool.query(`SELECT * FROM hotel_leads WHERE id = $1`, [id])).rows[0];
const waCount = async (id) => (await pool.query(`SELECT COUNT(*)::int AS n FROM outreach_logs WHERE lead_id = $1 AND error_message IS NULL`, [id])).rows[0].n;

(async () => {
  // Only our leads may be eligible: park every other lead in the test DB so the cap math is ours.
  await pool.query(`UPDATE hotel_leads SET reach_done_at = COALESCE(reach_done_at, NOW()), reach_queued_at = COALESCE(reach_queued_at, NOW()) WHERE hotel_name NOT LIKE $1`, [`${tag}%`]);
  await setSetting('WHATSAPP_OUTREACH_ENABLED', 'true');
  await setSetting('REACH_WA_PER_DAY', '3');
  await setSetting('REACH_INCLUDE_DEAD', 'false');
  await setSetting('REACH_EMAIL_SEQUENCE_ID', '');
  await setSetting('REACH_ENABLED', 'false');
  // Templates: only two approved generic ones exist for this test.
  await pool.query(`UPDATE waba_templates SET status = 'test_parked' WHERE status = 'approved'`);
  const t1 = (await pool.query(`INSERT INTO waba_templates (template_name, body_text, status, template_category) VALUES ($1, 'Hi {{1}}, intro A', 'approved', 'MARKETING') RETURNING id`, [`${tag}_a`])).rows[0].id;
  const t2 = (await pool.query(`INSERT INTO waba_templates (template_name, body_text, status, template_category) VALUES ($1, 'Hi {{1}}, intro B', 'approved', 'MARKETING') RETURNING id`, [`${tag}_b`])).rows[0].id;
  await pool.query(`UPDATE sequences SET active = FALSE WHERE active = TRUE`);
  const seq = (await pool.query(`INSERT INTO sequences (name, channel, active) VALUES ($1, 'email', TRUE) RETURNING id`, [`${tag} seq`])).rows[0].id;

  const fresh = await lead({ name: 'fresh', score: 90 });
  const fresh2 = await lead({ name: 'fresh2', score: 80 });
  const fresh3 = await lead({ name: 'fresh3', score: 70 });
  const fresh4 = await lead({ name: 'fresh4', score: 10 });
  const emailLead = await lead({ name: 'email', channel: 'email', email: `a.${tag}@example.in`, emailStatus: 'verified', wa: '' });
  const idle = await lead({ name: 'idle', score: 85 }); await sentWa(idle, t1, 5);
  const recent = await lead({ name: 'recent' }); await sentWa(recent, t1, 1);
  const replied = await lead({ name: 'replied' }); await sentWa(replied, t1, 9, { replied: true });
  const notInt = await lead({ name: 'notint', status: 'not_interested' });
  const optOut = await lead({ name: 'optout', status: 'opted_out' });
  const dead = await lead({ name: 'dead', status: 'no_response', score: 5 }); await sentWa(dead, t1, 40);
  const deadRecent = await lead({ name: 'deadrecent', status: 'no_response' }); await sentWa(deadRecent, t1, 10);
  const dir = await lead({ name: 'directory', cadence: true });
  const resort = await lead({ name: 'resort', pipeline: 'resort_crm' });
  const sold = await lead({ name: 'sold', status: 'converted' });
  const nothing = await lead({ name: 'nochannel', wa: '', email: `b.${tag}@example.in`, emailStatus: 'unverifiable', channel: 'email' });
  const twoDone = await lead({ name: 'two-templates' }); await sentWa(twoDone, t1, 20); await sentWa(twoDone, t2, 10);

  // Switch off → nothing happens.
  const off = await reach.runReachOut();
  check('REACH_ENABLED off → skipped', off.skipped === 'REACH_ENABLED is off');
  check('…nothing queued', !(await row(fresh)).reach_queued_at);

  await setSetting('REACH_ENABLED', 'true');
  const q = await reach.queueLeads();
  const r = async (id) => row(id);
  check('never-contacted lead queued for WhatsApp', (await r(fresh)).reach_channel === 'whatsapp');
  check('verified email lead queued for email', (await r(emailLead)).reach_channel === 'email');
  check('idle lead (contacted 5 days ago) re-queued', (await r(idle)).reach_channel === 'whatsapp');
  for (const [name, id] of [['contacted 1 day ago', recent], ['replied', replied], ['not interested', notInt], ['opted out', optOut],
    ['dead (REACH_INCLUDE_DEAD off)', dead], ['directory (cadence)', dir], ['Dream Stay pipeline', resort], ['sale done', sold],
    ['no usable channel', nothing], ['already had 2 templates', twoDone]]) {
    check(`not queued: ${name}`, !(await r(id)).reach_queued_at);
  }
  check('stats count unreachable', q.unreachable >= 2, JSON.stringify(q));

  // Report shows them as In queue.
  const rep = await leadReport({ q: tag, all: true });
  const st = Object.fromEntries(rep.rows.map((x) => [x.id, x.stage]));
  check('report: queued lead → In queue', st[fresh] === 'queue' && st[idle] === 'queue', `${st[fresh]} / ${st[idle]}`);
  check('report: directory lead not started → In queue', st[dir] === 'queue', st[dir]);
  check('report: opted out → stopped', st[optOut] === 'stopped', st[optOut]);

  // Outside 10–18 IST nothing goes on WhatsApp, but email enrollment still happens.
  const night = new Date('2026-12-09T20:00:00Z'); // 01:30 IST
  const s0 = await reach.sendQueued({ now: night });
  check('night: WhatsApp window closed', s0.window === 'closed' && s0.waSent === 0);
  check('email lead enrolled into the active sequence', s0.emailEnrolled === 1 &&
    (await pool.query(`SELECT 1 FROM lead_sequences WHERE lead_id = $1 AND sequence_id = $2`, [emailLead, seq])).rowCount === 1);
  check('email lead marked done', (await r(emailLead)).reach_result === 'enrolled');

  // Global WhatsApp switch off → nothing sent, no attempt burned.
  await setSetting('WHATSAPP_OUTREACH_ENABLED', 'false');
  const sOff = await reach.sendQueued({ force: true });
  check('WHATSAPP_OUTREACH_ENABLED off → no send', sOff.waSent === 0 && /off/.test(sOff.whatsapp || ''));
  check('…no attempt counted', (await r(fresh)).reach_attempts === 0);
  await setSetting('WHATSAPP_OUTREACH_ENABLED', 'true');
  process.env.WHATSAPP_PAUSED = 'true';
  const sPaused = await reach.sendQueued({ force: true });
  check('WHATSAPP_PAUSED (.env) → no send, no attempt', sPaused.waSent === 0 && /PAUSED/.test(sPaused.whatsapp || '') && (await r(fresh)).reach_attempts === 0);
  process.env.WHATSAPP_PAUSED = 'false';

  // Cap 3/day, 1 per tick (ceil(3/16)), best score first.
  const s1 = await reach.sendQueued({ force: true });
  check('tick 1 sends 1 (spread over the day)', s1.waSent === 1, JSON.stringify(s1));
  check('…to the highest score first', (await r(fresh)).reach_result === 'sent' && (await waCount(fresh)) === 1);
  await reach.sendQueued({ force: true });
  await reach.sendQueued({ force: true });
  const s4 = await reach.sendQueued({ force: true });
  check('daily cap 3 respected', s4.waSent === 0 && s4.capLeft === 0, JSON.stringify(s4));
  const sentIds = (await pool.query(`SELECT id FROM hotel_leads WHERE hotel_name LIKE $1 AND reach_result = 'sent'`, [`${tag}%`])).rows.map((x) => x.id);
  check('3 sent: fresh, idle, fresh2 (score order)', sentIds.length === 3 && [fresh, idle, fresh2].every((id) => sentIds.includes(id)), JSON.stringify(sentIds));
  const idleTpls = (await pool.query(`SELECT template_id FROM outreach_logs WHERE lead_id = $1 ORDER BY sent_at`, [idle])).rows.map((x) => x.template_id);
  check('idle lead got a DIFFERENT template', idleTpls.length === 2 && idleTpls[1] === t2, JSON.stringify(idleTpls));

  // Run again → nobody re-queued (once per lead).
  await reach.queueLeads();
  check('sent lead never re-queued', (await r(fresh)).reach_queued_at && (await r(fresh)).reach_done_at && (await waCount(fresh)) === 1);

  // Meta later reports the message failed (131049) → Call list.
  await pool.query(`UPDATE outreach_logs SET error_message = '131049 healthy ecosystem' WHERE lead_id = $1`, [fresh2]);
  const flagged = await reach.flagFailedForCall();
  check('later-failed WhatsApp → Call list', flagged >= 1 && (await r(fresh2)).call_needed_at && (await r(fresh2)).reach_result === 'failed_later');

  // Dead leads with REACH_INCLUDE_DEAD: only after 30 days rest.
  await setSetting('REACH_INCLUDE_DEAD', 'true');
  await reach.queueLeads();
  check('dead lead 40 days quiet → queued', (await r(dead)).reach_channel === 'whatsapp');
  check('dead lead 10 days quiet → not yet', !(await r(deadRecent)).reach_queued_at);
  check('opted-out still never queued', !(await r(optOut)).reach_queued_at && !(await r(notInt)).reach_queued_at);

  // Lead replies while waiting in the queue → skipped at send time, not messaged.
  await pool.query(`UPDATE hotel_leads SET needs_attention = TRUE WHERE id = $1`, [fresh3]);
  await pool.query(`UPDATE hotel_leads SET reach_done_at = NULL WHERE id = ANY($1)`, [[]]);
  await pool.query(`UPDATE hotel_leads SET reach_result = NULL WHERE reach_result = 'sent' AND hotel_name LIKE $1`, [`${tag}%`]); // reset today's cap
  await pool.query(`UPDATE hotel_leads SET lead_score = 99 WHERE id = $1`, [fresh3]);
  await reach.sendQueued({ force: true });
  check('flagged while queued → skipped, nothing sent', (await r(fresh3)).reach_result === 'skipped' && (await waCount(fresh3)) === 0);

  // Cleanup
  await pool.query(`DELETE FROM hotel_leads WHERE hotel_name LIKE $1`, [`${tag}%`]);
  await pool.query(`DELETE FROM waba_templates WHERE id = ANY($1)`, [[t1, t2]]);
  await pool.query(`UPDATE waba_templates SET status = 'approved' WHERE status = 'test_parked'`);
  await pool.query(`DELETE FROM sequences WHERE id = $1`, [seq]);
  await setSetting('REACH_ENABLED', 'false');
  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
