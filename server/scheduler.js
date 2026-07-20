'use strict';
// Hourly schedule + on-launch catch-up + overlap guard (the guard lives in
// backup.runCycle). node-cron fires at the top of every hour; on boot we run a
// catch-up if the last successful run is over an hour old (Mac was asleep/off).

const cron = require('node-cron');
const db = require('./db');
const { runCycle } = require('./backup');

const HOUR_MS = 60 * 60 * 1000;
let task = null;

function scheduleEnabled() { return db.getSetting('schedule_enabled') === '1'; }

// Next top-of-hour as epoch ms.
function nextRunAt() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return d.getTime();
}

function needsCatchUp() {
  const last = db.lastSuccessfulRun();
  if (!last) return true;                                   // never run
  return Date.now() - new Date(last.started_at).getTime() >= HOUR_MS;
}

function start() {
  // Fire at minute 0 of every hour.
  task = cron.schedule('0 * * * *', () => {
    if (scheduleEnabled()) runCycle('schedule');
  });

  // Catch-up shortly after boot (give the drive a moment to mount).
  setTimeout(() => {
    if (scheduleEnabled() && needsCatchUp()) {
      console.log('[scheduler] catch-up: last run > 1h ago (or never)');
      runCycle('catch-up');
    }
  }, 4000);

  console.log('[scheduler] hourly schedule active (0 * * * *)');
}

module.exports = { start, nextRunAt, scheduleEnabled };
