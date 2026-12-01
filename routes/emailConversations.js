const express = require('express');
const pool = require('../config/db');
const { htmlToText } = require('../utils/emailRender');

const router = express.Router();
const SCORE_MATCH_WINDOW_MS = 5 * 60 * 1000; // agent_actions and email_logs are written moments apart

// Best-effort match of each sent message to the agent_actions row that scored it (no FK between
// the two tables — they're joined by lead_id + how close in time they were written).
function attachScores(messages, scoredActions) {
  const used = new Set();
  for (const msg of messages) {
    if (msg.direction !== 'outgoing' || !msg.timestamp) continue;
    const msgTime = new Date(msg.timestamp).getTime();
    let best = null;
    let bestDiff = Infinity;
    for (let i = 0; i < scoredActions.length; i++) {
      if (used.has(i)) continue;
      const diff = Math.abs(new Date(scoredActions[i].created_at).getTime() - msgTime);
      if (diff <= SCORE_MATCH_WINDOW_MS && diff < bestDiff) {
        best = i;
        bestDiff = diff;
      }
    }
    if (best !== null) {
      used.add(best);
      msg.score = scoredActions[best].score;
      msg.decision = scoredActions[best].decision;
    }
  }
  return messages;
}

// GET /api/email-conversations/count — unread badge count: the lead's latest message is an
// inbound reply that arrived after the thread was last opened (email_last_read_at). Mirrors
// /api/inbox/count's logic so the badge actually clears once you've read a thread.
router.get('/count', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT COUNT(*) AS count FROM (
        SELECT DISTINCT ON (el.lead_id) el.lead_id, el.direction,
               COALESCE(el.sent_at, el.created_at) AS last_at, hl.email_last_read_at, hl.email_archived_at
        FROM email_logs el
        JOIN hotel_leads hl ON hl.id = el.lead_id
        LEFT JOIN email_senders es ON es.id = el.sender_id
        ORDER BY el.lead_id, COALESCE(el.sent_at, el.created_at) DESC
      ) latest
      WHERE direction = 'in'
        AND email_archived_at IS NULL
        AND last_at > COALESCE(email_last_read_at, '-infinity'::timestamp)
    `);
    res.json({ count: parseInt(result.rows[0].count, 10) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/email-conversations — one row per lead with at least one email, newest first
router.get('/', async (req, res) => {
  try {
    const conversations = await pool.query(`
      SELECT * FROM (
        SELECT DISTINCT ON (el.lead_id)
          el.lead_id, el.direction, el.subject, el.body,
          COALESCE(el.sent_at, el.created_at) AS last_at,
          es.label AS mailbox_label, es.from_email AS mailbox_email,
          hl.hotel_name, hl.email, hl.city, hl.email_status, hl.email_archived_at, hl.status AS lead_status
        FROM email_logs el
        JOIN hotel_leads hl ON hl.id = el.lead_id
        LEFT JOIN email_senders es ON es.id = el.sender_id
        ORDER BY el.lead_id, COALESCE(el.sent_at, el.created_at) DESC
      ) sub
      ORDER BY last_at DESC
    `);

    const leadIds = conversations.rows.map(r => r.lead_id);
    let statusByLead = {};
    if (leadIds.length > 0) {
      const seqRes = await pool.query(`
        SELECT DISTINCT ON (lead_id) lead_id, status
        FROM lead_sequences
        WHERE lead_id = ANY($1)
        ORDER BY lead_id, updated_at DESC
      `, [leadIds]);
      statusByLead = Object.fromEntries(seqRes.rows.map(r => [r.lead_id, r.status]));
    }

    res.json(conversations.rows.map(row => ({ ...row, body: htmlToText(row.body), sequence_status: statusByLead[row.lead_id] || null })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/email-conversations/thread/:leadId — full thread + agent scores + sequence status
// Opening the thread is the "read receipt" moment — stamping email_last_read_at here is what
// clears this lead's unread badge in GET /count below, mirroring routes/inbox.js's pattern.
router.get('/thread/:leadId', async (req, res) => {
  try {
    const { leadId } = req.params;

    const [leadRes, logsRes, seqRes, scoredActionsRes, researchRes, actionsRes] = await Promise.all([
      pool.query('UPDATE hotel_leads SET email_last_read_at = NOW() WHERE id = $1 RETURNING *', [leadId]),
      pool.query(
        `SELECT el.*, es.label AS mailbox_label, es.from_email AS mailbox_email
         FROM email_logs el LEFT JOIN email_senders es ON es.id = el.sender_id
         WHERE el.lead_id = $1 ORDER BY COALESCE(el.sent_at, el.created_at) ASC`,
        [leadId]
      ),
      pool.query(
        `SELECT * FROM lead_sequences WHERE lead_id = $1 ORDER BY updated_at DESC LIMIT 1`,
        [leadId]
      ),
      pool.query(
        `SELECT created_at, score, decision FROM agent_actions
         WHERE lead_id = $1 AND action IN ('draft_sent', 'portfolio_sent', 'estimate_sent') AND score IS NOT NULL
         ORDER BY created_at ASC`,
        [leadId]
      ),
      // What the site-research pass (scrape → pain points → audit) found for this lead, if any.
      pool.query('SELECT * FROM lead_research WHERE lead_id = $1', [leadId]),
      // Full agent_actions history — the actual "what did the agent do and when" log.
      pool.query(
        `SELECT id, action, detail, draft_text, score, decision, created_at
         FROM agent_actions WHERE lead_id = $1 ORDER BY created_at ASC`,
        [leadId]
      ),
    ]);

    const lead = leadRes.rows[0];
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const messages = logsRes.rows.map(log => ({
      id: log.id,
      direction: log.direction === 'out' ? 'outgoing' : 'incoming',
      subject: log.subject,
      text: htmlToText(log.body),
      timestamp: log.sent_at || log.created_at,
      opened_at: log.opened_at,
      open_count: log.open_count,
      last_opened_at: log.last_opened_at,
      clicked_at: log.clicked_at,
      bounced_at: log.bounced_at,
      error: log.error,
      // The mailbox this went out from / arrived in — reply from the same one.
      mailbox_label: log.mailbox_label || null,
      mailbox_email: log.mailbox_email || null,
    }));
    attachScores(messages, scoredActionsRes.rows);

    res.json({
      lead,
      messages,
      sequence: seqRes.rows[0] || null,
      research: researchRes.rows[0] || null,
      actions: actionsRes.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/email-conversations/:leadId/archive { archived: true|false } — UI organization only:
// moves the thread to/from the Archived box. Never changes lead status or what gets sent.
router.post('/:leadId/archive', async (req, res) => {
  try {
    const archived = req.body?.archived !== false;
    const result = await pool.query(
      `UPDATE hotel_leads SET email_archived_at = ${archived ? 'NOW()' : 'NULL'} WHERE id = $1 RETURNING id, email_archived_at`,
      [req.params.leadId]
    );
    if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Lead not found' });
    res.json({ success: true, email_archived_at: result.rows[0].email_archived_at });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/email-conversations/:leadId/pause — stop follow-ups until reactivated
router.post('/:leadId/pause', async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE lead_sequences SET status = 'paused', paused_reason = 'manual_pause', updated_at = NOW()
       WHERE id = (SELECT id FROM lead_sequences WHERE lead_id = $1 ORDER BY updated_at DESC LIMIT 1)
       RETURNING *`,
      [req.params.leadId]
    );
    if (!result.rows[0]) return res.status(404).json({ success: false, error: 'No sequence found for this lead' });
    res.json({ success: true, sequence: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/email-conversations/:leadId/reactivate — resume follow-ups on the existing schedule
router.post('/:leadId/reactivate', async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE lead_sequences SET status = 'active', paused_reason = NULL, updated_at = NOW()
       WHERE id = (SELECT id FROM lead_sequences WHERE lead_id = $1 ORDER BY updated_at DESC LIMIT 1)
       RETURNING *`,
      [req.params.leadId]
    );
    if (!result.rows[0]) return res.status(404).json({ success: false, error: 'No sequence found for this lead' });
    res.json({ success: true, sequence: result.rows[0] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
