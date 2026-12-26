'use strict';
// Restoring FROM the backup. The one implementation — the UI routes call this, and
// it is the same logic the standalone CLI documents, so the point-in-time rule
// cannot drift between them.
//
// WHERE A COPY CAN COME FROM, and what each one means
//   current/<project>/…                 the newest sync. The answer to "give me the
//                                       latest", which is what people ask for.
//   snapshots/daily/<YYYY-MM-DD>/…      a COMPLETE tree as it stood at 10:00 that
//                                       morning. Its date IS its point in time —
//                                       nothing is inferred.
//   versions/<TIMESTAMP>/…              the copy that the run at <TIMESTAMP> was
//                                       about to OVERWRITE. Produced by
//                                       `rsync --backup`, so it holds what was in
//                                       force UNTIL that run, not what was in force
//                                       at it.
//
// THE DIRECTION THAT IS EASY TO GET BACKWARDS
// Because a version holds the SUPERSEDED copy, the file as it stood at time T is
// the OLDEST version STRICTLY AFTER T — the run that finally replaced what T was
// looking at. Taking "the newest version at or before T" returns something that had
// already been retired before T arrived. That mistake shipped in the CLI on
// 2026-08-08 and was caught by comparing md5s across five query times.
//
// SAFETY, ENFORCED RATHER THAN DOCUMENTED
//   · nothing here ever writes inside destRoot — checked, not merely intended
//   · preview() runs rsync --dry-run and changes nothing
//   · apply() MOVES an existing target aside; it never deletes
//   · apply() re-counts afterwards and reports a mismatch instead of claiming success

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const db = require('./db');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function destRoot() { return db.getSetting('dest_root'); }

function folderByLabel(label) {
  return db.listFolders().find(f => f.label === label) || null;
}

function safeJoin(base, rel) {
  // A rel of '../..' would otherwise walk out of the project and let the caller
  // read or write anywhere. Resolve first, then insist we are still inside.
  const p = path.resolve(base, rel || '');
  if (p !== base && !p.startsWith(base + path.sep)) {
    throw new Error(`path escapes the project: ${rel}`);
  }
  return p;
}

function statKind(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return { kind: 'symlink', target: fs.readlinkSync(p), size: st.size };
    if (st.isDirectory()) return { kind: 'dir' };
    return { kind: 'file', size: st.size };
  } catch { return { kind: 'missing' }; }
}

function measure(p) {
  const k = statKind(p);
  if (k.kind === 'missing') return { files: 0, bytes: 0, kind: k.kind };
  if (k.kind !== 'dir') return { files: 1, bytes: k.size || 0, kind: k.kind, target: k.target };
  let files = 0, bytes = 0;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else { files++; try { bytes += fs.lstatSync(fp).size; } catch {} }
    }
  };
  walk(p);
  return { files, bytes, kind: 'dir' };
}

function listDays() {
  const root = path.join(destRoot(), 'snapshots', 'daily');
  try { return fs.readdirSync(root).filter(d => DAY_RE.test(d)).sort().reverse(); }
  catch { return []; }
}

function listVersions() {
  const root = path.join(destRoot(), 'versions');
  try { return fs.readdirSync(root).sort(); } catch { return []; }
}

/**
 * Restore points for one path, best first.
 * `at` is a timestamp PREFIX ('2026-08-08' or '2026-08-08T09'); omit for "latest".
 */
function points(project, rel, at) {
  const R = destRoot();
  const out = [];
  const add = (id, label, kind, base, note) => {
    const p = safeJoin(path.join(base, project), rel);
    const m = measure(p);
    if (m.kind === 'missing') return;
    out.push({ id, label, kind, note: note || '', path: p, ...m });
  };

  if (!at) {
    add('current', 'Latest', 'current', path.join(R, 'current'), 'the copy in force now');
    for (const d of listDays()) {
      add(`daily:${d}`, d, 'daily', path.join(R, 'snapshots', 'daily', d),
          'complete tree, 10:00 that morning');
    }
    for (const ts of listVersions().slice().reverse()) {
      add(`version:${ts}`, ts, 'version', path.join(R, 'versions', ts),
          'the copy this run replaced');
    }
    return out;
  }

  // Point in time. Versions ascending → the first hit is the oldest AFTER `at`,
  // which is the one that was in force at `at`.
  for (const ts of listVersions()) {
    if (ts <= at && !ts.startsWith(at)) continue;
    add(`version:${ts}`, ts, 'version', path.join(R, 'versions', ts),
        'in force UNTIL this run — this is what your time was looking at');
  }
  // A daily on/after that day is a literal copy, not an inference, so it ranks
  // alongside the versions rather than as a consolation.
  for (const d of listDays().slice().reverse()) {
    if (d < at.slice(0, 10)) continue;
    add(`daily:${d}`, d, 'daily', path.join(R, 'snapshots', 'daily', d),
        'complete tree, 10:00 that morning');
  }
  const before = out.length;
  add('current', 'Latest', 'current', path.join(R, 'current'),
      before === 0
        ? 'never changed after that time, so this IS the content you asked for'
        : 'the copy in force now');
  return out;
}

function resolvePoint(project, rel, pointId) {
  const R = destRoot();
  let base;
  if (!pointId || pointId === 'current') base = path.join(R, 'current');
  else if (pointId.startsWith('daily:')) {
    const d = pointId.slice(6);
    if (!DAY_RE.test(d)) throw new Error(`bad day: ${d}`);
    base = path.join(R, 'snapshots', 'daily', d);
  } else if (pointId.startsWith('version:')) {
    const ts = pointId.slice(8);
    if (!/^[\w.\-:]+$/.test(ts)) throw new Error(`bad version: ${ts}`);
    base = path.join(R, 'versions', ts);
  } else throw new Error(`unknown restore point: ${pointId}`);
  return safeJoin(path.join(base, project), rel);
}

function runRsync(args) {
  return new Promise((resolve) => {
    const child = spawn('rsync', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, stdout: out, stderr: err }));
    child.on('error', e => resolve({ code: -1, stdout: '', stderr: String(e) }));
  });
}

/** What a restore WOULD do. Writes nothing. */
async function preview(project, rel, pointId) {
  const folder = folderByLabel(project);
  if (!folder) throw new Error(`no folder called ${project}`);
  const src = resolvePoint(project, rel, pointId);
  const dest = safeJoin(folder.source_path.replace(/\/+$/, ''), rel);
  if (statKind(src).kind === 'missing') throw new Error(`not in this restore point: ${rel}`);

  const srcM = measure(src), destM = measure(dest);
  const isDir = srcM.kind === 'dir';
  const r = await runRsync(['-an', '--itemize-changes', '--delete',
                            isDir ? src + '/' : src, isDir ? dest + '/' : dest]);
  const changes = r.stdout.split('\n').map(l => l.trim()).filter(Boolean);
  return {
    src, dest, point: pointId || 'current',
    backup: srcM, live: destM,
    identical: changes.length === 0 && destM.kind !== 'missing',
    changes: changes.slice(0, 200),
    change_count: changes.length,
  };
}

/** Do it. Moves any existing copy aside, never deletes, verifies afterwards. */
async function apply(project, rel, pointId) {
  const folder = folderByLabel(project);
  if (!folder) throw new Error(`no folder called ${project}`);
  const src = resolvePoint(project, rel, pointId);
  const dest = safeJoin(folder.source_path.replace(/\/+$/, ''), rel);

  // The backup is not a scratch area. Refuse rather than trust the caller.
  if (path.resolve(dest).startsWith(path.resolve(destRoot()) + path.sep)) {
    throw new Error('refusing to write into the backup drive');
  }
  if (statKind(src).kind === 'missing') throw new Error(`not in this restore point: ${rel}`);

  const srcM = measure(src);
  let movedAside = null;
  if (statKind(dest).kind !== 'missing') {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    movedAside = `${dest}.before-restore-${stamp}`;
    fs.renameSync(dest, movedAside);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const isDir = srcM.kind === 'dir';
  const r = await runRsync(['-a', isDir ? src + '/' : src, isDir ? dest + '/' : dest]);
  if (r.code !== 0 && r.code !== 24) {
    throw new Error(`rsync exited ${r.code}: ${r.stderr.trim().split('\n').slice(-2).join(' | ')}`);
  }
  const got = measure(dest);
  return {
    src, dest, point: pointId || 'current',
    moved_aside: movedAside,
    expected: srcM, restored: got,
    verified: got.files === srcM.files,
  };
}

module.exports = { points, preview, apply, listDays, folderByLabel };
