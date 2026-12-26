'use strict';
// Express server: serves the dashboard (web/) and the JSON API, and boots the
// scheduler. Runs locally; open http://localhost:4000.

const path = require('path');
const fs = require('fs');
const os = require('os');
const express = require('express');
const db = require('./db');
const drive = require('./drive');
const backup = require('./backup');
const restore = require('./restore');
const scheduler = require('./scheduler');

const PORT = process.env.PORT || 4000;
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'web')));

// ---- Status ----------------------------------------------------------------
app.get('/api/status', (req, res) => {
  const destRoot = db.getSetting('dest_root');
  const last = db.recentRuns(1)[0] || null;
  const state = drive.driveState(destRoot);
  res.json({
    drive: { state, connected: state !== 'disconnected', writable: state === 'connected', path: destRoot, volume: drive.volumeRootOf(destRoot) },
    schedule_enabled: scheduler.scheduleEnabled(),
    running: backup.isRunning(),
    next_run: scheduler.scheduleEnabled() ? scheduler.nextRunAt() : null,
    last_run: last,
  });
});

// ---- Folder browser (server-side; returns real absolute paths) -------------
app.get('/api/browse', (req, res) => {
  const home = os.homedir();
  const forDest = req.query.for === 'dest';
  let p = req.query.path ? String(req.query.path) : (forDest ? '/Volumes' : home);
  if (p.startsWith('~')) p = path.join(home, p.slice(1));
  try {
    const st = fs.statSync(p);
    if (!st.isDirectory()) p = path.dirname(p);
  } catch { return res.status(400).json({ error: `Cannot open: ${p}` }); }

  // files=1 → include files AND dotfiles (used by the exclude picker, which must
  // see db.sqlite3, .next, .DS_Store, etc.). Otherwise dirs-only; hidden=1 also
  // reveals dot-directories (e.g. ~/.claude) which are hidden by default.
  const includeFiles = req.query.files === '1';
  const showHidden = req.query.hidden === '1';
  let entries;
  try {
    entries = fs.readdirSync(p, { withFileTypes: true })
      .filter(e => {
        const isDir = e.isDirectory() || e.isSymbolicLink();
        if (includeFiles) return true;
        return isDir && (showHidden || !e.name.startsWith('.'));
      })
      .map(e => {
        const full = path.join(p, e.name);
        const isDir = e.isDirectory() || e.isSymbolicLink();
        let size = 0;
        if (includeFiles && !isDir) { try { size = fs.statSync(full).size; } catch {} }
        return { name: e.name, path: full, isDir, size };
      })
      .sort((a, b) => (a.isDir === b.isDir) ? a.name.localeCompare(b.name) : (a.isDir ? -1 : 1));
  } catch { return res.status(403).json({ error: `Permission denied: ${p}` }); }

  const added = new Set(db.listFolders().map(f => f.source_path));
  for (const e of entries) e.added = added.has(e.path);

  // Quick links: mounted drives for destination, home folders for source.
  let quick;
  if (forDest) {
    quick = [{ name: '🖴 Drives', path: '/Volumes' }];
    try {
      for (const v of fs.readdirSync('/Volumes')) {
        if (v.startsWith('.')) continue;
        const vp = path.join('/Volumes', v);
        try { if (fs.statSync(vp).isDirectory()) quick.push({ name: v, path: vp }); } catch {}
      }
    } catch {}
  } else {
    quick = [
      { name: 'Home', path: home },
      { name: 'Desktop', path: path.join(home, 'Desktop') },
      { name: 'Documents', path: path.join(home, 'Documents') },
      { name: 'Downloads', path: path.join(home, 'Downloads') },
    ].filter(q => { try { return fs.statSync(q.path).isDirectory(); } catch { return false; } });
  }

  res.json({
    path: p,
    parent: p === '/' ? null : path.dirname(p),
    home,
    quick,
    entries,
    already_added: added.has(p),
  });
});

// ---- Folders ---------------------------------------------------------------
app.get('/api/folders', (req, res) => res.json(db.listFolders()));

app.post('/api/folders', (req, res) => {
  const src = String(req.body.source_path || '').trim().replace(/\/+$/, '');
  if (!src) return res.status(400).json({ error: 'source_path required' });
  const abs = src.startsWith('~') ? path.join(process.env.HOME, src.slice(1)) : src;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory())
    return res.status(400).json({ error: `Not a folder: ${abs}` });
  if (db.folderByPath.get(abs)) return res.status(409).json({ error: 'Folder already added' });
  res.json(db.addFolder(abs, String(req.body.excludes || '')));
});

app.patch('/api/folders/:id', (req, res) => {
  const f = db.updateFolder(Number(req.params.id), req.body);
  if (!f) return res.status(404).json({ error: 'not found' });
  res.json(f);
});

app.delete('/api/folders/:id', (req, res) => {
  res.json({ deleted: db.deleteFolder(Number(req.params.id)) });
});

// ---- Settings --------------------------------------------------------------
app.get('/api/settings', (req, res) => res.json(db.getSettings()));

app.post('/api/settings', (req, res) => {
  const allowed = ['dest_root', 'schedule_enabled', 'compare_mode', 'versions_retention_days', 'sqlite_databases'];
  for (const k of allowed) {
    if (req.body[k] !== undefined) {
      let v = req.body[k];
      if (k === 'schedule_enabled') v = v ? '1' : '0';
      db.setSetting(k, v);
    }
  }
  res.json(db.getSettings());
});

// ---- Backup control --------------------------------------------------------
app.post('/api/backup/run', async (req, res) => {
  if (backup.isRunning()) return res.status(409).json({ skipped: 'already-running' });
  backup.runCycle('manual');                 // fire-and-forget; poll /api/status
  res.json({ started: true });
});

app.post('/api/backup/snapshot', async (req, res) => {
  if (backup.isRunning()) return res.status(409).json({ skipped: 'already-running' });
  backup.runSnapshot('snapshot');            // captures excluded files into snapshots/<ts>/
  res.json({ started: true });
});

// A complete daily tree, hardlinked against the mirror. Normally fires at 10:00;
// this is the manual trigger. Distinct from /snapshot above, which captures ONLY a
// folder's excluded patterns — this one captures everything, excludes included.
app.post('/api/backup/daily', async (req, res) => {
  if (backup.isRunning()) return res.status(409).json({ skipped: 'already-running' });
  backup.runDailySnapshot('manual-daily');
  res.json({ started: true });
});

// ---- Restore ---------------------------------------------------------------
// Read-only until /apply. Every one of these delegates to server/restore.js so the
// point-in-time rule lives in exactly one place — getting it backwards once was
// enough.
app.get('/api/restore/points', (req, res) => {
  try {
    res.json({ points: restore.points(String(req.query.folder || ''),
                                      String(req.query.path || ''),
                                      req.query.at ? String(req.query.at) : null) });
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

app.get('/api/restore/preview', async (req, res) => {
  try {
    res.json(await restore.preview(String(req.query.folder || ''),
                                   String(req.query.path || ''),
                                   req.query.point ? String(req.query.point) : null));
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

app.post('/api/restore/apply', async (req, res) => {
  if (backup.isRunning()) return res.status(409).json({ error: 'a backup is running — try again when it finishes' });
  try {
    res.json(await restore.apply(String(req.body.folder || ''),
                                 String(req.body.path || ''),
                                 req.body.point ? String(req.body.point) : null));
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

// Which daily snapshots exist, newest first — the restore UI's point-in-time list.
app.get('/api/backup/dailies', (req, res) => {
  const root = path.join(db.getSetting('dest_root'), 'snapshots', 'daily');
  let days = [];
  try {
    days = fs.readdirSync(root)
      .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d))
      .sort().reverse();
  } catch { /* none yet, or drive absent — an empty list is the honest answer */ }
  res.json({ root, days, keep_days: Number(db.getSetting('daily_keep_days') || 30) });
});

// ---- History ---------------------------------------------------------------
app.get('/api/runs', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 30, 200);
  res.json(db.recentRuns(limit));
});

app.get('/api/stats', (req, res) => res.json(db.stats()));

app.get('/api/runs/:id/files', (req, res) => {
  const run = db.getRun(Number(req.params.id));
  if (!run) return res.status(404).json({ error: 'not found' });
  res.json({ run, files: db.getRunFiles(run.id) });
});

app.listen(PORT, () => {
  console.log(`\n  Mac → Passport Backup running at  http://localhost:${PORT}\n`);
  scheduler.start();
});
