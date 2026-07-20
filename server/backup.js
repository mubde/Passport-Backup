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

module.exports = { runCycle, runSnapshot, isRunning };
