'use strict';
// The backup engine. One "cycle" backs up every enabled folder to the drive.
//
//  - normal folder run  : rsync incremental (size + mtime), additive (no --delete),
//                         versioned (changed files' old copy -> versions/<ts>/).
//  - baseline / adopt   : folder's first-ever run when the destination already
//                         holds files -> rsync --checksum (no needless re-copy),
//                         then the WHOLE current tree is seeded into the ledger,
//                         stamped "now", as change_type = 'baseline'.
//
// Only ONE cycle runs at a time (module-level mutex).

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const db = require('./db');
const drive = require('./drive');

let _running = false;
const isRunning = () => _running;

function log(...a) { console.log('[backup]', ...a); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A transient drive blip: the Passport briefly stopped accepting writes
// (permission denied / directory vanished / rsync partial-transfer). Worth one
// retry after a short pause, since the drive usually recovers within seconds.
function isTransientDriveError(err) {
  const m = String(err && err.message || err);
  return /EACCES|EROFS|ENOENT|permission denied|No such file or directory|exited 23|exited 11/i.test(m);
}

// Recursively list regular files under dir -> [{rel, size}], rel relative to dir.
function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        let st; try { st = fs.statSync(p); } catch { continue; }
        out.push({ rel: path.relative(dir, p), size: st.size });
      }
    }
  }
  return out;
}

function parseExcludes(excludes) {
  return String(excludes || '')
    .split(/[,\n]/).map(s => s.trim()).filter(Boolean);
}

// Parse rsync --itemize-changes output into {new:[], changed:[]} (files only).
function parseItemize(stdout) {
  const result = { new: [], changed: [] };
  for (const line of stdout.split('\n')) {
    const m = line.match(/^([<>ch.*][fdLDS][^ ]{9})\s(.+)$/);
    if (!m) continue;
    const code = m[1];
    let name = m[2];
    if (code[1] !== 'f') continue;          // files only (skip dirs/symlinks)
    if (name.endsWith('/')) continue;
    // code[2..] is the attribute block; "+++++++++" => newly created
    if (code.slice(2) === '+++++++++') result.new.push(name);
    else result.changed.push(name);
  }
  return result;
}

// "Total transferred file size: 1,234 bytes" -> 1234
function parseBytes(stdout) {
  const m = stdout.match(/Total transferred file size:\s*([\d,]+)/);
  return m ? Number(m[1].replace(/,/g, '')) : 0;
}

function runRsync(args) {
  return new Promise((resolve) => {
    const child = spawn('rsync', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, stdout: out, stderr: err }));
    child.on('error', e => resolve({ code: -1, stdout: out, stderr: String(e) }));
  });
}

// Transient socket/IO errors worth one retry (broken pipe, protocol, timeouts).
const TRANSIENT_RSYNC = new Set([10, 12, 30, 35]);
async function runRsyncResilient(args) {
  let r = await runRsync(args);
  if (TRANSIENT_RSYNC.has(r.code)) {
    log(`transient rsync error ${r.code}; retrying once (--partial resumes)…`);
    r = await runRsync(args);
  }
  return r;
}

// Back up one folder. Returns per-folder tallies + file rows.
async function backupFolder(folder, destRoot, compareMode, tsLabel) {
  const src = folder.source_path.replace(/\/+$/, '') + '/';   // trailing slash: copy CONTENTS
  const destCurrent = path.join(destRoot, 'current', folder.label);
  fs.mkdirSync(destCurrent, { recursive: true });

  const isBaseline = !db.folderHasHistory(folder.id) && walkFiles(destCurrent).length > 0;

  const args = [
    '-rlt', '--modify-window=1',           // recursive, links, times; tolerant mtime window
    '--no-perms', '--no-owner', '--no-group',
    '--partial', '--timeout=600',          // resume partial files; abort on 10-min stall
    '--itemize-changes', '--stats',
  ];
  for (const ex of parseExcludes(folder.excludes)) args.push('--exclude=' + ex);

  if (isBaseline) {
    // Adopt: match pre-existing copies by SIZE ONLY (metadata) — no content hashing,
    // no giant read. Fast, and never re-copies a same-size file.
    args.push('--size-only');
  } else {
    // Incremental: version any file we're about to overwrite.
    if (compareMode === 'checksum') args.push('--checksum');
    args.push('--backup', '--backup-dir=' + path.join(destRoot, 'versions', tsLabel, folder.label));
  }
  args.push(src, destCurrent + '/');

  log(`${isBaseline ? 'BASELINE' : 'sync'} ${folder.label}  (${folder.source_path})`);
  const { code, stdout, stderr } = await runRsyncResilient(args);
  // rsync exit 24 = "some source files vanished during transfer" — non-fatal.
  if (code !== 0 && code !== 24) {
    throw new Error(`rsync exited ${code} for ${folder.label}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
  }

  const bytes = parseBytes(stdout);

  if (isBaseline) {
    // Seed the ledger with the entire adopted tree, stamped now.
    const all = walkFiles(destCurrent);
    return {
      baseline: true, bytes,
      files: all.map(f => ({ folder_id: folder.id, rel_path: path.join(folder.label, f.rel), change_type: 'baseline', size: f.size })),
      counts: { adopted: all.length, new: 0, changed: 0 },
    };
  }

  const { new: created, changed } = parseItemize(stdout);
  const sizeOf = (rel) => { try { return fs.statSync(path.join(destCurrent, rel)).size; } catch { return 0; } };
  const files = [
    ...created.map(rel => ({ folder_id: folder.id, rel_path: path.join(folder.label, rel), change_type: 'new', size: sizeOf(rel) })),
    ...changed.map(rel => ({ folder_id: folder.id, rel_path: path.join(folder.label, rel), change_type: 'changed', size: sizeOf(rel) })),
  ];
  return { baseline: false, bytes, files, counts: { adopted: 0, new: created.length, changed: changed.length } };
}

// Run a whole cycle across all enabled folders. trigger: manual|schedule|catch-up
async function runCycle(trigger = 'manual') {
  if (_running) return { skipped: 'already-running' };
  _running = true;
  const t0 = Date.now();
  const runId = db.startRun(trigger);

  // Keep the Mac (and disk) awake for the duration of the backup.
  let caffeinate = null;
  try { caffeinate = spawn('caffeinate', ['-i', '-m']); caffeinate.on('error', () => {}); } catch {}

  try {
    const destRoot = db.getSetting('dest_root');

    const state = drive.driveState(destRoot);
    if (state !== 'connected') {
      const msg = state === 'readonly'
        ? 'Drive is connected but read-only (macOS remounted it after an I/O error — reconnect it)'
        : 'Drive not connected';
      db.finishRun(runId, { status: 'skipped-no-drive', duration_ms: Date.now() - t0, error: msg });
      log('skipped —', msg);
      return { runId, status: 'skipped-no-drive', drive: state };
    }
    drive.ensureDestDirs(destRoot);

    const folders = db.listEnabledFolders();
    const compareMode = db.getSetting('compare_mode');
    const tsLabel = new Date().toISOString().replace(/[:.]/g, '-');

    const tally = { files_new: 0, files_changed: 0, files_adopted: 0, bytes: 0 };
    let sawBaseline = false;
    const errors = [];

    // Each folder is independent: record its files as soon as it finishes, and a
    // failure in one folder must NOT discard the others' progress. On a transient
    // drive blip, wait for the drive to come back and retry the folder once.
    for (const folder of folders) {
      let attempt = 0;
      while (true) {
        try {
          const r = await backupFolder(folder, destRoot, compareMode, tsLabel);
          db.insertRunFiles(runId, r.files);          // persist immediately
          tally.files_new += r.counts.new;
          tally.files_changed += r.counts.changed;
          tally.files_adopted += r.counts.adopted;
          tally.bytes += r.bytes;
          if (r.baseline) sawBaseline = true;
          break;
        } catch (e) {
          if (attempt === 0 && isTransientDriveError(e)) {
            attempt++;
            log(`folder ${folder.label} transient drive error; waiting for drive and retrying once…`);
            for (let i = 0; i < 10 && !drive.isWritable(destRoot); i++) await sleep(1000);
            continue;
          }
          errors.push(`${folder.label}: ${e.message || e}`);
          log(`folder FAILED ${folder.label}: ${e.message || e}`);
          break;
        }
      }
    }

    const status = errors.length === 0 ? 'success'
      : errors.length === folders.length ? 'failed' : 'partial';
    db.finishRun(runId, {
      status,
      run_type: sawBaseline ? 'baseline' : 'normal',
      ...tally,
      duration_ms: Date.now() - t0,
      error: errors.join(' ; ') || null,
    });
    log(`${status}: ${tally.files_new} new, ${tally.files_changed} changed, ${tally.files_adopted} adopted, ${tally.bytes} bytes` +
        (errors.length ? ` (${errors.length} folder(s) failed)` : ''));
    return { runId, status, ...tally, errors };
  } catch (e) {
    db.finishRun(runId, { status: 'failed', duration_ms: Date.now() - t0, error: String(e.message || e) });
    log('FAILED:', e.message || e);
    return { runId, status: 'failed', error: String(e.message || e) };
  } finally {
    if (caffeinate) { try { caffeinate.kill(); } catch {} }
    _running = false;
  }
}

// ---- Manual snapshot of EXCLUDED files -------------------------------------
// Captures ONLY the files a folder normally excludes (e.g. db.sqlite3) into a
// dated snapshots/<ts>/<label>/ tree — on demand, never on the hourly schedule.
// Implemented by inverting the exclude patterns into rsync includes.
async function snapshotFolder(folder, destRoot, tsLabel) {
  const excludes = parseExcludes(folder.excludes);
  if (!excludes.length) return { skipped: true, captured: 0, bytes: 0, files: [] };

  const src = folder.source_path.replace(/\/+$/, '') + '/';
  const destSnap = path.join(destRoot, 'snapshots', tsLabel, folder.label);
  fs.mkdirSync(destSnap, { recursive: true });

  const args = [
    '-rlt', '--modify-window=1', '--no-perms', '--no-owner', '--no-group',
    '--partial', '--timeout=600', '--prune-empty-dirs', '--stats',
    '--include=*/',                                  // descend into all dirs...
  ];
  for (const p of excludes) { args.push('--include=' + p, '--include=' + p + '/**'); }
  args.push('--exclude=*');                          // ...but keep ONLY the excluded patterns
  args.push(src, destSnap + '/');

  log(`SNAPSHOT ${folder.label}  (capturing: ${excludes.join(', ')})`);
  // Re-ensure the dest dir each attempt and retry once — external APFS can
  // transiently ENOENT the just-created dir (rsync exit 11) right after a run.
  const attempt = async () => { fs.mkdirSync(destSnap, { recursive: true }); return runRsyncResilient(args); };
  let { code, stdout, stderr } = await attempt();
  if (code !== 0 && code !== 24) {
    log(`snapshot ${folder.label} rsync exit ${code}; re-ensuring dir and retrying once…`);
    ({ code, stdout, stderr } = await attempt());
  }
  if (code !== 0 && code !== 24) {
    throw new Error(`rsync exited ${code} for ${folder.label}: ${stderr.trim().split('\n').slice(-2).join(' | ')}`);
  }
  const bytes = parseBytes(stdout);
  const all = walkFiles(destSnap);
  if (!all.length) { try { fs.rmdirSync(destSnap); } catch {} }   // nothing matched -> drop empty dir
  return {
    skipped: false, captured: all.length, bytes,
    files: all.map(f => ({ folder_id: folder.id, rel_path: path.join(folder.label, f.rel), change_type: 'snapshot', size: f.size })),
  };
}

async function runSnapshot(trigger = 'snapshot') {
  if (_running) return { skipped: 'already-running' };
  _running = true;
  const t0 = Date.now();
  const runId = db.startRun(trigger);
  let caffeinate = null;
  try { caffeinate = spawn('caffeinate', ['-i', '-m']); caffeinate.on('error', () => {}); } catch {}

  try {
    const destRoot = db.getSetting('dest_root');
    const state = drive.driveState(destRoot);
    if (state !== 'connected') {
      const msg = state === 'readonly' ? 'Drive is connected but read-only (reconnect it)' : 'Drive not connected';
      db.finishRun(runId, { status: 'skipped-no-drive', run_type: 'snapshot', duration_ms: Date.now() - t0, error: msg });
      log('snapshot skipped —', msg);
      return { runId, status: 'skipped-no-drive', drive: state };
    }
    const tsLabel = new Date().toISOString().replace(/[:.]/g, '-');
    const folders = db.listEnabledFolders();

    let captured = 0, bytes = 0, withExcludes = 0;
    const errors = [];
    for (const folder of folders) {
      try {
        const r = await snapshotFolder(folder, destRoot, tsLabel);
        if (r.skipped) continue;
        withExcludes++;
        db.insertRunFiles(runId, r.files);
        captured += r.captured; bytes += r.bytes;
      } catch (e) {
        errors.push(`${folder.label}: ${e.message || e}`);
        log(`snapshot FAILED ${folder.label}: ${e.message || e}`);
      }
    }

    const status = errors.length === 0 ? 'success' : (captured > 0 ? 'partial' : 'failed');
    db.finishRun(runId, {
      status, run_type: 'snapshot', files_new: captured, bytes,
      duration_ms: Date.now() - t0,
      error: errors.length ? errors.join(' ; ') : (withExcludes ? null : 'No folders have excludes to snapshot'),
    });
    log(`snapshot ${status}: ${captured} files captured, ${bytes} bytes`);
    return { runId, status, captured, bytes, withExcludes, errors };
  } catch (e) {
    db.finishRun(runId, { status: 'failed', run_type: 'snapshot', duration_ms: Date.now() - t0, error: String(e.message || e) });
    return { runId, status: 'failed', error: String(e.message || e) };
  } finally {
    if (caffeinate) { try { caffeinate.kill(); } catch {} }
    _running = false;
  }
}

// ---- Daily snapshot (complete, browsable, near-free) ------------------------
// WHAT THIS FIXES
// `versions/` only receives a file when that file is OVERWRITTEN, because it is
// produced by rsync --backup. A file that never changes therefore has exactly ONE
// copy anywhere on the drive — the mirror. On 2026-08-08 that was `.venv`: last
// modified 7 Jul, versioning began 15 Jul, so it appeared in 0 of 250 versions.
// Nothing about that was broken; it simply falls outside what --backup can cover.
//
// A daily snapshot covers it, because it copies whether or not anything changed.
//
// WHY IT COSTS ALMOST NOTHING
// --link-dest points rsync at the mirror: any file identical there is HARDLINKED
// instead of copied. The snapshot is a complete tree to browse and restore from,
// while unchanged files consume no additional space. 30 days of snapshots of a
// 508 MB virtualenv costs about 508 MB, not 15 GB.
//
// AND A LATER HOURLY SYNC CANNOT CORRUPT ONE
// rsync writes through a temp file and renames, and --backup MOVES the superseded
// copy into versions/. Neither touches an existing inode, so yesterday's snapshot
// keeps pointing at yesterday's bytes. Verified before this was written:
//     snapshots/day1 = DAY-1-CONTENT   (after current/ had been overwritten)
//
// Runs from the SOURCE, not from the mirror, and applies no folder --exclude — so
// the daily also captures the files the hourly run deliberately skips (db.sqlite3
// and friends). That is what makes "at most one day of loss" true rather than
// approximately true.
//
// One exception: a SQLite database named in the `sqlite_databases` setting is left
// out of the rsync and taken with SQLite's own backup instead (copyDatabase below),
// because a live database copied as a plain file can be torn.
async function dailySnapshotFolder(folder, destRoot, dayLabel) {
  const src = folder.source_path.replace(/\/+$/, '') + '/';
  const destDay = path.join(destRoot, 'snapshots', 'daily', dayLabel, folder.label);
  const linkDest = path.join(destRoot, 'current', folder.label);
  fs.mkdirSync(destDay, { recursive: true });

  const args = [
    '-rlt', '--modify-window=1',
    '--no-perms', '--no-owner', '--no-group',
    '--partial', '--timeout=600',
    '--stats',
  ];
  const databases = databasesIn(folder);
  for (const rel of databases) {
    // Anchored to the folder ("/backend/db.sqlite3"), with its companion files.
    const anchored = '/' + rel.replace(/[[\]*?\\]/g, '\\$&');
    for (const suffix of ['', '-wal', '-shm', '-journal']) args.push('--exclude=' + anchored + suffix);
  }
  // Hardlink against the mirror where it exists. On a folder's first-ever daily
  // there may be no mirror yet, and a real copy is then the correct outcome.
  if (fs.existsSync(linkDest)) args.push('--link-dest=' + linkDest);
  args.push(src, destDay + '/');

  log(`DAILY ${folder.label} → snapshots/daily/${dayLabel}`);
  const { code, stdout, stderr } = await runRsyncResilient(args);
  const errors = [];
  if (code !== 0 && code !== 24) {
    errors.push(`rsync exited ${code} for ${folder.label}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
  }
  // The databases are copied even when the rsync had trouble with other files.
  let bytes = parseBytes(stdout);
  for (const rel of databases) {
    try { bytes += (await copyDatabase(folder, destRoot, dayLabel, rel)).bytes; }
    catch (e) { errors.push(`${folder.label}/${rel}: ${e.message || e}`); log(`DB FAILED ${folder.label}/${rel}: ${e.message || e}`); }
  }
  if (errors.length) throw new Error(errors.join(' ; '));
  return { files: walkFiles(destDay).length, bytes };
}

// ---- SQLite databases (the daily's consistent copy) ---------------------------
// A live SQLite file cannot be copied like any other file. In WAL mode its newest
// commits wait in the -wal file, and a plain copy taken while its program writes can
// be torn. So each database named in the `sqlite_databases` setting (absolute paths,
// comma or newline separated) is taken with
// SQLite's backup API in ONE step: every page inside one read transaction, a
// consistent snapshot, and writers are not blocked in WAL mode. It goes to the
// Mac's own disk first (seconds), is read back (its table count must equal the
// source's), then is copied to the drive under a .partial name and renamed.
// A database unchanged since its newest copy on the drive (same size and time, an
// empty -wal) is hard-linked to that copy instead of copied again.
const TMP_DIR = path.join(__dirname, '..', 'data', 'tmp');
const SQLITE_COPY = path.join(__dirname, 'sqlite_copy.js');

function sqliteDatabases() {
  return parseExcludes(db.getSetting('sqlite_databases')).map(p => p.replace(/\/+$/, ''));
}

// The listed databases inside this folder, as paths relative to it.
function databasesIn(folder) {
  const root = folder.source_path.replace(/\/+$/, '');
  return sqliteDatabases().filter(p => p.startsWith(root + '/')).map(p => path.relative(root, p));
}

function runCommand(cmd, args) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '';
    const p = spawn(cmd, args);
    p.stdout.on('data', d => { stdout += d; });
    p.stderr.on('data', d => { stderr += d; });
    p.on('error', e => resolve({ code: -1, stdout, stderr: String(e.message || e) }));
    p.on('close', code => resolve({ code, stdout, stderr }));
  });
}

// The newest copy of this database already on the drive, any day (today included).
function newestDatabaseCopy(destRoot, label, rel) {
  const root = path.join(destRoot, 'snapshots', 'daily');
  let days = [];
  try { days = fs.readdirSync(root).filter(n => /^\d{4}-\d{2}-\d{2}$/.test(n)).sort().reverse(); } catch {}
  for (const day of days) {
    const p = path.join(root, day, label, rel);
    try { const st = fs.statSync(p); return { path: p, day, size: st.size, mtimeMs: st.mtimeMs }; } catch {}
  }
  return null;
}

async function copyDatabase(folder, destRoot, dayLabel, rel) {
  const src = path.join(folder.source_path, rel);
  const dest = path.join(destRoot, 'snapshots', 'daily', dayLabel, folder.label, rel);
  let st;
  try { st = fs.statSync(src); } catch { throw new Error('the database file is not there'); }
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  let walSize = 0;
  try { walSize = fs.statSync(src + '-wal').size; } catch {}
  const newest = newestDatabaseCopy(destRoot, folder.label, rel);
  if (walSize === 0 && newest && newest.size === st.size && Math.abs(newest.mtimeMs - st.mtimeMs) < 1000) {
    if (newest.path !== dest) {
      try { fs.unlinkSync(dest); } catch {}
      fs.linkSync(newest.path, dest);
    }
    log(`DB ${folder.label}/${rel} unchanged since ${newest.day}: linked to that copy`);
    return { bytes: 0 };
  }

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const tmp = path.join(TMP_DIR, `${folder.label}-${path.basename(rel)}.partial`);
  const part = dest + '.partial';
  try {
    try { fs.unlinkSync(tmp); } catch {}
    log(`DB ${folder.label}/${rel}: SQLite backup to the Mac's disk…`);
    const r = await runCommand(process.execPath, [SQLITE_COPY, src, tmp]);
    if (r.code !== 0) {
      const why = (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' | ');
      throw new Error(r.code === 3 ? `the copy's tables differ from the source's (${r.stdout.trim()})`
                                   : `SQLite backup failed (${r.code}): ${why}`);
    }
    const size = fs.statSync(tmp).size;
    log(`DB ${folder.label}/${rel}: ${r.stdout.trim().split(' ')[1]} tables, ${size} bytes; copying to the drive…`);
    await fs.promises.copyFile(tmp, part);
    if (fs.statSync(part).size !== size) throw new Error('the copy on the drive has a different size');
    fs.utimesSync(part, st.atime, st.mtime);     // the source's time: tomorrow's "unchanged" test
    try { fs.unlinkSync(dest); } catch {}
    fs.renameSync(part, dest);
    log(`DB ${folder.label}/${rel}: done`);
    return { bytes: size };
  } finally {
    for (const f of [tmp, tmp + '-wal', tmp + '-shm', part]) { try { fs.unlinkSync(f); } catch {} }
  }
}

// Delete daily snapshots older than the retention window. Only ever removes
// directories directly under snapshots/daily/ whose name parses as a date, so a
// malformed or hand-made folder is left alone rather than guessed at.
function pruneDailySnapshots(destRoot, keepDays) {
  const root = path.join(destRoot, 'snapshots', 'daily');
  if (!fs.existsSync(root) || !(keepDays > 0)) return { removed: [] };
  const cutoffLabel = new Date(Date.now() - keepDays * 86400000).toISOString().slice(0, 10);
  const removed = [];
  for (const name of fs.readdirSync(root)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
    if (name >= cutoffLabel) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch (e) { log(`prune failed for ${name}: ${e.message || e}`); }
  }
  return { removed };
}

async function runDailySnapshot(trigger = 'daily') {
  // The hourly sync starts at the same minute as the 10:00 daily, and the daily
  // catch-up after a restart starts while the hourly catch-up runs. The daily used
  // to return 'already-running' then, with no run and no log line, so whole days
  // went without a daily. It now waits for the running backup to end.
  if (_running) {
    log(`daily (${trigger}) waits: another backup is running`);
    const until = Date.now() + 3 * 60 * 60 * 1000;
    while (_running && Date.now() < until) await sleep(30000);
    if (_running) {
      log(`daily (${trigger}) skipped: the other backup still runs after 3 hours`);
      return { skipped: 'already-running' };
    }
    // Two waiters (the 10:00 one and a catch-up): the second finds today taken.
    const day = new Date().toISOString().slice(0, 10);
    try {
      if (fs.existsSync(path.join(db.getSetting('dest_root'), 'snapshots', 'daily', day))) {
        log(`daily (${trigger}) not needed: today's snapshot was taken while it waited`);
        return { skipped: 'done-today' };
      }
    } catch {}
  }
  _running = true;
  const t0 = Date.now();
  const runId = db.startRun(trigger);
  let caffeinate = null;
  try { caffeinate = spawn('caffeinate', ['-i', '-m']); caffeinate.on('error', () => {}); } catch {}

  try {
    const destRoot = db.getSetting('dest_root');
    const state = drive.driveState(destRoot);
    if (state !== 'connected') {
      const msg = state === 'readonly' ? 'Drive is connected but read-only (reconnect it)' : 'Drive not connected';
      db.finishRun(runId, { status: 'skipped-no-drive', run_type: 'daily', duration_ms: Date.now() - t0, error: msg });
      log('daily skipped —', msg);
      return { runId, status: 'skipped-no-drive', drive: state };
    }
    drive.ensureDestDirs(destRoot);

    const dayLabel = new Date().toISOString().slice(0, 10);   // YYYY-MM-DD
    const folders = db.listEnabledFolders();
    let files = 0, bytes = 0;
    const errors = [];
    for (const folder of folders) {
      try {
        const r = await dailySnapshotFolder(folder, destRoot, dayLabel);
        files += r.files; bytes += r.bytes;
      } catch (e) {
        errors.push(`${folder.label}: ${e.message || e}`);
        log(`daily FAILED ${folder.label}: ${e.message || e}`);
      }
    }

    // Prune only after a clean capture. Pruning when today's snapshot failed would
    // spend the retention window without having replaced what it removes.
    let pruned = [];
    if (!errors.length) {
      pruned = pruneDailySnapshots(destRoot, Number(db.getSetting('daily_keep_days') || 30)).removed;
    }

    const status = errors.length === 0 ? 'success' : (files > 0 ? 'partial' : 'failed');
    db.finishRun(runId, {
      status, run_type: 'daily', files_new: files, bytes,
      duration_ms: Date.now() - t0,
      error: errors.join(' ; ') || null,
    });
    log(`daily ${status}: ${files} files in ${dayLabel}` +
        (pruned.length ? `, pruned ${pruned.length} old snapshot(s)` : ''));
    return { runId, status, dayLabel, files, bytes, pruned, errors };
  } catch (e) {
    db.finishRun(runId, { status: 'failed', run_type: 'daily', duration_ms: Date.now() - t0, error: String(e.message || e) });
    return { runId, status: 'failed', error: String(e.message || e) };
  } finally {
    if (caffeinate) { try { caffeinate.kill(); } catch {} }
    _running = false;
  }
}

module.exports = { runCycle, runSnapshot, runDailySnapshot, pruneDailySnapshots, isRunning };
