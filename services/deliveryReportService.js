// Delivery report (Analytics → Reports): one row per day / week / month (IST), email and WhatsApp
// kept separate. Each row is a send cohort — "of the messages sent in this period, how many were
// delivered / read / bounced / failed". Replies are counted by the time they arrived.
// Timestamps are UTC wall-clock TIMESTAMP columns, hence AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata'.
const pool = require('../config/db');

const PERIODS = { day: { count: 30, step: '1 day' }, week: { count: 12, step: '1 week' }, month: { count: 12, step: '1 month' } };
const ist = (col) => `(${col} AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')`;

async function deliveryReport(period = 'day', count) {
  const p = PERIODS[period] ? period : 'day';
  const n = Math.min(Math.max(Number(count) || PERIODS[p].count, 1), 120);
  const nowIst = `(NOW() AT TIME ZONE 'Asia/Kolkata')`;
  const series = `
    SELECT generate_series(date_trunc('${p}', ${nowIst}) - ($1::int - 1) * interval '${PERIODS[p].step}',
                           date_trunc('${p}', ${nowIst}), interval '${PERIODS[p].step}') AS bucket`;
  const start = `date_trunc('${p}', ${nowIst}) - ($1::int - 1) * interval '${PERIODS[p].step}'`;

  const [email, wa] = await Promise.all([
    pool.query(`
      WITH s AS (${series}),
      o AS (
        SELECT date_trunc('${p}', ${ist('COALESCE(sent_at, created_at)')}) AS bucket,
          COUNT(*) FILTER (WHERE error IS NULL AND sent_at IS NOT NULL)::int AS sent,
          COUNT(*) FILTER (WHERE delivered_at IS NOT NULL)::int AS delivered,
          COUNT(*) FILTER (WHERE opened_at IS NOT NULL)::int AS opened,
          COUNT(*) FILTER (WHERE clicked_at IS NOT NULL)::int AS clicked,
          COUNT(*) FILTER (WHERE bounced_at IS NOT NULL)::int AS bounced,
          COUNT(*) FILTER (WHERE error IS NOT NULL AND bounced_at IS NULL)::int AS failed
        FROM email_logs
        WHERE direction = 'out' AND ${ist('COALESCE(sent_at, created_at)')} >= ${start}
        GROUP BY 1
      ),
      i AS (
        SELECT date_trunc('${p}', ${ist('COALESCE(sent_at, created_at)')}) AS bucket, COUNT(*)::int AS replies
        FROM email_logs
        WHERE direction = 'in' AND ${ist('COALESCE(sent_at, created_at)')} >= ${start}
        GROUP BY 1
      )
      SELECT to_char(s.bucket, 'YYYY-MM-DD') AS period_start,
        COALESCE(o.sent, 0) AS sent, COALESCE(o.delivered, 0) AS delivered, COALESCE(o.opened, 0) AS opened,
        COALESCE(o.clicked, 0) AS clicked, COALESCE(o.bounced, 0) AS bounced, COALESCE(o.failed, 0) AS failed,
        COALESCE(i.replies, 0) AS replies
      FROM s LEFT JOIN o ON o.bucket = s.bucket LEFT JOIN i ON i.bucket = s.bucket
      ORDER BY s.bucket DESC`, [n]),
    pool.query(`
      WITH s AS (${series}),
      o AS (
        SELECT date_trunc('${p}', ${ist('sent_at')}) AS bucket,
          COUNT(*) FILTER (WHERE error_message IS NULL)::int AS sent,
          COUNT(*) FILTER (WHERE delivered_at IS NOT NULL)::int AS delivered,
          COUNT(*) FILTER (WHERE read_at IS NOT NULL)::int AS read,
          COUNT(*) FILTER (WHERE error_message IS NOT NULL)::int AS failed
        FROM outreach_logs
        WHERE sent_at IS NOT NULL AND ${ist('sent_at')} >= ${start}
        GROUP BY 1
      ),
      r AS (
        SELECT date_trunc('${p}', ${ist('response_received_at')}) AS bucket,
          COUNT(*) FILTER (WHERE is_auto_reply IS NOT TRUE)::int AS replies
        FROM outreach_logs
        WHERE response_received = TRUE AND response_received_at IS NOT NULL AND ${ist('response_received_at')} >= ${start}
        GROUP BY 1
      )
      SELECT to_char(s.bucket, 'YYYY-MM-DD') AS period_start,
        COALESCE(o.sent, 0) AS sent, COALESCE(o.delivered, 0) AS delivered, COALESCE(o.read, 0) AS read,
        COALESCE(o.failed, 0) AS failed, COALESCE(r.replies, 0) AS replies
      FROM s LEFT JOIN o ON o.bucket = s.bucket LEFT JOIN r ON r.bucket = s.bucket
      ORDER BY s.bucket DESC`, [n]),
  ]);

  const total = (rows) => rows.reduce((t, r) => {
    for (const [k, v] of Object.entries(r)) if (typeof v === 'number') t[k] = (t[k] || 0) + v;
    return t;
  }, {});
  return { period: p, email: email.rows, whatsapp: wa.rows, totals: { email: total(email.rows), whatsapp: total(wa.rows) } };
}

module.exports = { deliveryReport };
