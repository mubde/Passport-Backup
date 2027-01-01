'use strict';
// Hourly schedule + DAILY SNAPSHOT + on-launch catch-up + overlap guard (the guard
// lives in backup.runCycle). node-cron fires at the top of every hour; on boot we
// run a catch-up if the last successful run is over an hour old (Mac was asleep/off).
//
// The daily snapshot is a separate job at 10:00 because the hourly sync cannot
// cover a file that never changes — rsync --backup only versions what it
// overwrites — and because a complete daily tree is what makes the worst case
// "one day of loss" instead of "everything since the file last changed".

const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const db = require('./db');
const { runCycle, runDailySnapshot } = require('./backup');

const HOUR_MS = 60 * 60 * 1000;
const DAILY_HOUR = 10;                       // 10:00 local — founder's choice
let task = null;
let dailyTask = null;

function scheduleEnabled() { return db.getSetting('schedule_enabled') === '1'; }
function dailyEnabled() { return db.getSetting('daily_enabled') !== '0'; }

// "Has today's snapshot been taken?" is answered by the ARTIFACT, not by the run
// log: `lastSuccessfulRun()` is not run-type aware, and a successful hourly sync
// would otherwise look like a successful daily. The directory either exists or it
// does not, which is the thing we actually care about.
function dailyDoneToday() {
  try {
    const day = new Date().toISOString().slice(0, 10);
    return fs.existsSync(path.join(db.getSetting('dest_root'), 'snapshots', 'daily', day));
  } catch { return false; }
}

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

// Next 10:00 as epoch ms — for the UI countdown.
function nextDailyAt() {
  const d = new Date();
  d.setHours(DAILY_HOUR, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function start() {
  // Fire at minute 0 of every hour.
  task = cron.schedule('0 * * * *', () => {
    if (scheduleEnabled()) runCycle('schedule');
  });

  // Daily complete snapshot at 10:00. The hourly task is due in the same second,
  // and whichever starts first holds the event loop while it wakes the drive.
  // node-cron drops a tick that comes a second late unless it is told to recover
  // it, so without this the daily was lost on every day the hourly started first.
  dailyTask = cron.schedule(`0 ${DAILY_HOUR} * * *`, () => {
    if (dailyEnabled()) runDailySnapshot('daily');
  }, { recoverMissedExecutions: true });

  // Catch-up shortly after boot (give the drive a moment to mount).
  setTimeout(() => {
    if (scheduleEnabled() && needsCatchUp()) {
      console.log('[scheduler] catch-up: last run > 1h ago (or never)');
      runCycle('catch-up');
    }
  }, 4000);

  // Daily catch-up: a Mac that was asleep or unplugged at 10:00 would otherwise
  // skip that day entirely and quietly break the one-day-loss guarantee. Runs a
  // little after the hourly catch-up; if that still runs, runDailySnapshot waits for it.
  setTimeout(() => {
    if (dailyEnabled() && new Date().getHours() >= DAILY_HOUR && !dailyDoneToday()) {
      console.log(`[scheduler] daily catch-up: no snapshot yet for today`);
      runDailySnapshot('daily-catch-up');
    }
  }, 90000);

  console.log('[scheduler] hourly schedule active (0 * * * *)');
  console.log(`[scheduler] daily snapshot active (0 ${DAILY_HOUR} * * *), keeping `
    + `${db.getSetting('daily_keep_days') || 30} days`);
}

module.exports = { start, nextRunAt, nextDailyAt, scheduleEnabled, dailyEnabled, dailyDoneToday };
