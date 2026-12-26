'use strict';
// SQLite ledger — the single source of truth for folders, settings, and the
// per-run / per-file tracking history. This file owns the schema and all queries.

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'backup.db'));
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS folders (
  id          INTEGER PRIMARY KEY,
  source_path TEXT UNIQUE NOT NULL,
  label       TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  excludes    TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS runs (
  id            INTEGER PRIMARY KEY,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  status        TEXT NOT NULL,            -- running | success | failed | skipped-no-drive
  run_type      TEXT NOT NULL DEFAULT 'normal', -- normal | baseline
  trigger       TEXT NOT NULL DEFAULT 'manual', -- manual | schedule | catch-up
  files_new     INTEGER NOT NULL DEFAULT 0,
  files_changed INTEGER NOT NULL DEFAULT 0,
  files_adopted INTEGER NOT NULL DEFAULT 0,
  bytes         INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER,
  error         TEXT
);

CREATE TABLE IF NOT EXISTS run_files (
  id          INTEGER PRIMARY KEY,
  run_id      INTEGER NOT NULL,
  folder_id   INTEGER,
  rel_path    TEXT NOT NULL,
  change_type TEXT NOT NULL,              -- new | changed | baseline
  size        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_run_files_run ON run_files(run_id);
CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at DESC);
`);

// ---- Settings (key/value) --------------------------------------------------
const DEFAULT_SETTINGS = {
  dest_root: '/Volumes/My Passport/mac-backup',
  schedule_enabled: '1',
  compare_mode: 'quick',        // quick (size+mtime) | checksum
  versions_retention_days: '90',
  // Daily complete snapshot at 10:00. Covers what versions/ structurally cannot:
  // a file that never changes is never versioned, because a version is a
  // by-product of overwriting. Hardlinked against the mirror, so a day costs only
  // what actually changed that day.
  daily_enabled: '1',
  daily_keep_days: '30',
  // SQLite databases the daily takes with SQLite's own backup instead of a plain
  // copy (absolute paths, comma or newline separated). See copyDatabase in backup.js.
  sqlite_databases: '',
};

const _getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
const _setSetting = db.prepare(
  'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
);

function getSetting(key) {
  const row = _getSetting.get(key);
  return row ? row.value : DEFAULT_SETTINGS[key];
}
function setSetting(key, value) {
  _setSetting.run(key, String(value));
}
function getSettings() {
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = getSetting(k);
  return out;
}

// seed defaults once
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
  if (_getSetting.get(k) === undefined) _setSetting.run(k, v);
}

// ---- Folders ---------------------------------------------------------------
const foldersAll = db.prepare('SELECT * FROM folders ORDER BY id');
const foldersEnabled = db.prepare('SELECT * FROM folders WHERE enabled = 1 ORDER BY id');
const folderByPath = db.prepare('SELECT * FROM folders WHERE source_path = ?');
const folderById = db.prepare('SELECT * FROM folders WHERE id = ?');
const insertFolder = db.prepare(
  'INSERT INTO folders(source_path, label, enabled, excludes, created_at) VALUES(?,?,?,?,?)'
);
const _deleteFolder = db.prepare('DELETE FROM folders WHERE id = ?');
const _updateFolder = db.prepare('UPDATE folders SET enabled = ?, excludes = ? WHERE id = ?');

function listFolders() { return foldersAll.all(); }
function listEnabledFolders() { return foldersEnabled.all(); }
function getFolder(id) { return folderById.get(id); }

function addFolder(sourcePath, excludes = '') {
  const base = path.basename(sourcePath.replace(/\/+$/, '')) || 'root';
  // ensure label uniqueness (drives dest sub-directory name)
  let label = base, n = 2;
  const labels = new Set(foldersAll.all().map(f => f.label));
  while (labels.has(label)) label = `${base}-${n++}`;
  const info = insertFolder.run(sourcePath, label, 1, excludes, new Date().toISOString());
  return folderById.get(info.lastInsertRowid);
}
function deleteFolder(id) { return _deleteFolder.run(id).changes > 0; }
function updateFolder(id, { enabled, excludes }) {
  const cur = folderById.get(id);
  if (!cur) return null;
  _updateFolder.run(
    enabled === undefined ? cur.enabled : (enabled ? 1 : 0),
    excludes === undefined ? cur.excludes : excludes,
    id
  );
  return folderById.get(id);
}

// ---- Runs ------------------------------------------------------------------
const _startRun = db.prepare('INSERT INTO runs(started_at, status, trigger) VALUES(?, ?, ?)');
const _finishRun = db.prepare(
  `UPDATE runs SET finished_at=?, status=?, run_type=?, files_new=?, files_changed=?,
     files_adopted=?, bytes=?, duration_ms=?, error=? WHERE id=?`
);
const _insertRunFile = db.prepare(
  'INSERT INTO run_files(run_id, folder_id, rel_path, change_type, size) VALUES(?,?,?,?,?)'
);
const runsRecent = db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?');
const runById = db.prepare('SELECT * FROM runs WHERE id = ?');
const runFilesByRun = db.prepare('SELECT * FROM run_files WHERE run_id = ? ORDER BY change_type, rel_path');
const lastSuccessRun = db.prepare(
  "SELECT * FROM runs WHERE status = 'success' ORDER BY id DESC LIMIT 1"
);
const anyRunForFolder = db.prepare(
  `SELECT COUNT(*) AS c FROM run_files rf
   JOIN runs r ON r.id = rf.run_id
   WHERE rf.folder_id = ? AND r.status = 'success'`
);

function startRun(trigger) {
  const info = _startRun.run(new Date().toISOString(), 'running', trigger);
  return info.lastInsertRowid;
}
function finishRun(id, fields) {
  _finishRun.run(
    new Date().toISOString(), fields.status, fields.run_type || 'normal',
    fields.files_new || 0, fields.files_changed || 0, fields.files_adopted || 0,
    fields.bytes || 0, fields.duration_ms || null, fields.error || null, id
  );
}
const insertRunFiles = db.transaction((runId, files) => {
  for (const f of files) _insertRunFile.run(runId, f.folder_id, f.rel_path, f.change_type, f.size || 0);
});

function recentRuns(limit = 30) { return runsRecent.all(limit); }
function getRun(id) { return runById.get(id); }
function getRunFiles(id) { return runFilesByRun.all(id); }
function lastSuccessfulRun() { return lastSuccessRun.get(); }
function folderHasHistory(folderId) { return anyRunForFolder.get(folderId).c > 0; }

const _stats = db.prepare(`
  SELECT
    (SELECT COUNT(DISTINCT rel_path) FROM run_files) AS files_tracked,
    (SELECT COUNT(*) FROM runs WHERE status='success')  AS runs_done,
    (SELECT COALESCE(SUM(bytes),0) FROM runs WHERE status='success') AS bytes_total
`);
function stats() { return _stats.get(); }

module.exports = {
  db, DATA_DIR,
  getSetting, setSetting, getSettings,
  listFolders, listEnabledFolders, getFolder, addFolder, deleteFolder, updateFolder, folderByPath,
  startRun, finishRun, insertRunFiles,
  recentRuns, getRun, getRunFiles, lastSuccessfulRun, folderHasHistory, stats,
};
