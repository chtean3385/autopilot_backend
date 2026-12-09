const schedule = require('node-schedule');
const { track } = require('../utils/jobTracker');
const { runReachOut } = require('../services/reachOutService');

// Reach-out (services/reachOutService.js): every 15 min — queue uncontacted / idle leads, enroll the
// email ones, send the day's WhatsApp quota spread over 10:00–18:00 IST (the window is checked inside,
// in IST, so the bare interval cron is fine on a UTC host). Catch-up-safe: it counts today's sends.
let running = false;
schedule.scheduleJob('*/15 * * * *', async () => {
  if (running) return;
  running = true;
  try {
    await track('reach_out', () => runReachOut());
  } catch (err) {
    console.error('[ReachOut]', err.message);
  } finally {
    running = false;
  }
});

console.log('📣 Reach-out worker started - every 15 min (REACH_ENABLED switch)');
