'use strict';
const $ = (id) => document.getElementById(id);
const api = (u, opts) => fetch(u, opts).then(async r => {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
});
const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B','KB','MB','GB','TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtDur = (ms) => ms == null ? '—' : ms < 1000 ? `${ms}ms` : `${(ms/1000).toFixed(ms<10000?1:0)}s`;
const homeTilde = (p) => p; // paths shown as stored

let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---- Status + countdown ----------------------------------------------------
let nextRunTs = null;
async function refreshStatus() {
  try {
    const s = await api('/api/status');
    const pill = $('drivePill');
    const state = s.drive.state || (s.drive.connected ? 'connected' : 'disconnected');
    if (s.running) { pill.className = 'pill busy'; pill.innerHTML = '<span class="dot"></span>Backing up…'; }
    else if (state === 'connected') { pill.className = 'pill ok'; pill.innerHTML = '<span class="dot"></span>Drive connected'; }
    else if (state === 'readonly') { pill.className = 'pill warn'; pill.innerHTML = '<span class="dot"></span>Drive read-only — reconnect'; }
    else { pill.className = 'pill off'; pill.innerHTML = '<span class="dot"></span>Drive disconnected'; }
    nextRunTs = s.schedule_enabled ? s.next_run : null;
    const blocked = s.running || state !== 'connected';
    $('runBtn').disabled = blocked;
    $('runBtn').textContent = s.running ? '⟳ Running…' : '⟳ Backup now';
    $('runBtn').title = state !== 'connected' && !s.running ? 'Drive not ready' : '';
    $('snapBtn').disabled = blocked;
    tickCountdown();
  } catch (e) { /* server starting */ }
}
function tickCountdown() {
  const el = $('countdown');
  if (!nextRunTs) { el.textContent = 'schedule off'; return; }
  const diff = nextRunTs - Date.now();
  if (diff <= 0) { el.textContent = 'due now'; return; }
  const m = Math.floor(diff / 60000), sec = Math.floor((diff % 60000) / 1000);
  el.textContent = m >= 1 ? `in ${m} min` : `in ${sec}s`;
}

// ---- Folders ---------------------------------------------------------------
async function refreshFolders() {
  const folders = await api('/api/folders');
  const box = $('folders');
  if (!folders.length) { box.innerHTML = '<div class="empty">No folders yet — add one to back up.</div>'; return; }
  box.innerHTML = folders.map(f => `
    <div class="folder-item" data-id="${f.id}" data-src="${escapeHtml(f.source_path)}" data-excludes="${escapeHtml(f.excludes || '')}">
      <div class="folder">
        <div class="fico">📁</div>
        <div class="fmeta">
          <div class="fpath" title="${f.source_path}">${homeTilde(f.source_path)}</div>
          <div class="fex">→ current/${f.label}${f.excludes ? '  ·  excludes: ' + escapeHtml(f.excludes) : '  ·  no excludes'}</div>
        </div>
        <button class="icon-btn" data-act="edit" title="Choose files/folders to exclude">✎</button>
        <div class="tog ${f.enabled ? '' : 'off'}" data-act="toggle" title="${f.enabled ? 'Enabled' : 'Disabled'}"></div>
        <button class="icon-btn" data-act="del" title="Remove">✕</button>
      </div>
    </div>`).join('');
}
const basename = (p) => p.replace(/\/+$/, '').split('/').pop();
function escapeHtml(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}

$('folders').addEventListener('click', async (e) => {
  const item = e.target.closest('.folder-item'); if (!item) return;
  const id = item.dataset.id;
  const act = e.target.dataset.act;
  try {
    if (act === 'toggle') {
      const enabled = e.target.classList.contains('off');   // currently off -> turn on
      await api(`/api/folders/${id}`, { method:'PATCH', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ enabled }) });
      refreshFolders();
    } else if (act === 'del') {
      if (!confirm('Remove this folder from backups?\n(Existing backup copies on the drive are kept.)')) return;
      await api(`/api/folders/${id}`, { method:'DELETE' });
      refreshFolders();
    } else if (act === 'edit') {
      openExcludePicker(id, item.dataset.src, item.dataset.excludes || '');
    }
  } catch (err) { toast(err.message); }
});

// ---- Folder browser modal (reused for source folders, destination, excludes) ----
let browseCur = null;              // path currently being viewed = candidate to pick
let browseMode = 'source';         // 'source' | 'dest' | 'exclude'
// exclude-picker state
let excludeFolderId = null, excludeRoot = null, excludeSet = null;

function openBrowse(mode) {
  browseMode = mode;
  const dest = mode === 'dest';
  $('browseTitle').textContent = dest ? 'Choose the backup destination' : 'Choose a folder to back up';
  document.querySelector('.sel-lab').textContent = 'Selected';
  $('modalExcludes').classList.toggle('hidden', dest);   // no excludes for destination
  $('modalExcludes').value = '';
  $('showHidden').checked = false;
  $('showHiddenWrap').classList.remove('hidden');        // toggle available for source/dest
  $('browseModal').classList.remove('hidden');
  loadDir(dest ? '/Volumes' : null);
}
function closeBrowse() { $('browseModal').classList.add('hidden'); }

// ---- Exclude picker (browse the folder, tick files/folders to exclude) ------
function openExcludePicker(folderId, sourcePath, currentExcludes) {
  browseMode = 'exclude';
  excludeFolderId = folderId;
  excludeRoot = sourcePath.replace(/\/+$/, '');
  excludeSet = new Set(String(currentExcludes || '').split(/[,\n]/).map(s => s.trim()).filter(Boolean));
  $('browseTitle').textContent = 'Tick files / folders to EXCLUDE';
  document.querySelector('.sel-lab').textContent = 'Excluded';
  $('modalExcludes').classList.add('hidden');
  $('showHiddenWrap').classList.add('hidden');           // exclude picker already shows all
  $('browseModal').classList.remove('hidden');
  loadExcludeDir(excludeRoot);
}

async function loadExcludeDir(p) {
  const list = $('browserList');
  list.innerHTML = '<div class="empty">loading…</div>';
  let d;
  try { d = await api('/api/browse?files=1&path=' + encodeURIComponent(p)); }
  catch (e) { list.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }

  $('quickLinks').innerHTML = '';
  // breadcrumb relative to the folder root (can't go above it)
  const rel = d.path === excludeRoot ? '' : d.path.slice(excludeRoot.length + 1);
  const parts = rel ? rel.split('/') : [];
  let acc = excludeRoot;
  const crumb = [`<span class="seg" data-path="${escapeHtml(excludeRoot)}">${escapeHtml(basename(excludeRoot))}</span>`];
  parts.forEach(s => { acc += '/' + s; crumb.push('<span class="sep">/</span>', `<span class="seg" data-path="${escapeHtml(acc)}">${escapeHtml(s)}</span>`); });
  $('crumb').innerHTML = crumb.join('');

  const rows = [];
  if (d.path !== excludeRoot && d.parent && d.parent.length >= excludeRoot.length) {
    rows.push(`<div class="brow" data-nav="${escapeHtml(d.parent)}"><span class="excb-sp"></span><span class="bico">↩</span><span class="bname">..</span></div>`);
  }
  if (!d.entries.length) rows.push('<div class="empty">Empty folder.</div>');
  for (const e of d.entries) {
    const relp = e.path.slice(excludeRoot.length + 1);
    const checked = excludeSet.has(relp) || excludeSet.has(e.name);
    rows.push(`<div class="brow exrow ${checked ? 'excluded' : ''}" data-relp="${escapeHtml(relp)}" data-name="${escapeHtml(e.name)}" ${e.isDir ? `data-nav="${escapeHtml(e.path)}"` : ''}>
      <span class="excb ${checked ? 'on' : ''}" data-cb>${checked ? '✓' : ''}</span>
      <span class="bico">${e.isDir ? '📁' : '📄'}</span>
      <span class="bname">${escapeHtml(e.name)}</span>
      ${e.isDir ? '<span class="chev">›</span>' : `<span class="fs2">${fmtBytes(e.size)}</span>`}
    </div>`);
  }
  list.innerHTML = rows.join('');
  updateExcludeFooter();
}

function updateExcludeFooter() {
  $('selPath').textContent = excludeSet.size ? [...excludeSet].join(', ') : 'nothing excluded';
  const b = $('browseAdd');
  b.disabled = false;
  b.textContent = `✓ Save excludes (${excludeSet.size})`;
}

function toggleExclude(row) {
  const relp = row.dataset.relp, name = row.dataset.name;
  if (!relp && !name) return;
  const on = excludeSet.has(relp) || excludeSet.has(name);
  if (on) { excludeSet.delete(relp); excludeSet.delete(name); }
  else { excludeSet.add(relp); }
  const nowOn = !on;
  row.classList.toggle('excluded', nowOn);
  const cb = row.querySelector('[data-cb]');
  cb.classList.toggle('on', nowOn);
  cb.textContent = nowOn ? '✓' : '';
  updateExcludeFooter();
}

async function loadDir(p) {
  const dest = browseMode === 'dest';
  const list = $('browserList');
  list.innerHTML = '<div class="empty">loading…</div>';
  let d;
  const qs = [];
  if (p) qs.push('path=' + encodeURIComponent(p));
  if (dest) qs.push('for=dest');
  if ($('showHidden').checked) qs.push('hidden=1');
  try { d = await api('/api/browse' + (qs.length ? '?' + qs.join('&') : '')); }
  catch (e) { list.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`; return; }
  browseCur = d.path;

  // quick links
  $('quickLinks').innerHTML = d.quick.map(q => `<span class="q" data-path="${escapeHtml(q.path)}">${escapeHtml(q.name)}</span>`).join('');

  // breadcrumb (clickable segments)
  const segs = d.path.split('/').filter(Boolean);
  let acc = '';
  const crumbHtml = ['<span class="seg" data-path="/">/</span>'];
  segs.forEach((s, i) => {
    acc += '/' + s;
    crumbHtml.push(`<span class="seg" data-path="${escapeHtml(acc)}">${escapeHtml(s)}</span>`);
    if (i < segs.length - 1) crumbHtml.push('<span class="sep">/</span>');
  });
  $('crumb').innerHTML = crumbHtml.join('');

  // entries (folders). Up row first when not at root.
  const rows = [];
  if (d.parent) rows.push(`<div class="brow" data-path="${escapeHtml(d.parent)}"><span class="bico">↩</span><span class="bname">..</span><span class="chev">›</span></div>`);
  if (!d.entries.length && !d.parent) rows.push('<div class="empty">No sub-folders.</div>');
  else if (!d.entries.length) rows.push('<div class="empty">No sub-folders here.</div>');
  for (const e of d.entries) {
    rows.push(`<div class="brow" data-path="${escapeHtml(e.path)}">
      <span class="bico">📁</span><span class="bname">${escapeHtml(e.name)}</span>
      ${e.added ? '<span class="badge">added</span>' : ''}<span class="chev">›</span></div>`);
  }
  list.innerHTML = rows.join('');

  // selection = the folder we're currently viewing
  $('selPath').textContent = d.path;
  const addBtn = $('browseAdd');
  if (dest) {
    // destination: any folder is valid (backup subfolders are created inside it);
    // don't allow the drive-list root itself.
    const atVolumesRoot = d.path === '/Volumes';
    addBtn.disabled = atVolumesRoot;
    addBtn.textContent = atVolumesRoot ? 'Open a drive first' : '✓ Use this folder';
  } else {
    addBtn.disabled = d.already_added;
    addBtn.textContent = d.already_added ? '✓ Already added' : '＋ Add this folder';
  }
}

$('addToggle').addEventListener('click', () => openBrowse('source'));
$('destBrowse').addEventListener('click', () => openBrowse('dest'));
$('showHidden').addEventListener('change', () => loadDir(browseCur));
$('browseClose').addEventListener('click', closeBrowse);
$('browseCancel').addEventListener('click', closeBrowse);
$('browseModal').addEventListener('click', (e) => { if (e.target === $('browseModal')) closeBrowse(); });
$('quickLinks').addEventListener('click', (e) => { const q = e.target.closest('.q'); if (q) loadDir(q.dataset.path); });
$('crumb').addEventListener('click', (e) => {
  const s = e.target.closest('.seg'); if (!s) return;
  browseMode === 'exclude' ? loadExcludeDir(s.dataset.path) : loadDir(s.dataset.path);
});
$('browserList').addEventListener('click', (e) => {
  const r = e.target.closest('.brow'); if (!r) return;
  if (browseMode === 'exclude') {
    const onCb = e.target.closest('[data-cb]');
    if (!onCb && r.dataset.nav) loadExcludeDir(r.dataset.nav);   // navigate into a dir
    else toggleExclude(r);                                       // tick/untick
  } else if (r.dataset.path) {
    loadDir(r.dataset.path);
  }
});

$('browseAdd').addEventListener('click', async () => {
  try {
    if (browseMode === 'exclude') {
      await api(`/api/folders/${excludeFolderId}`, { method:'PATCH', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ excludes: [...excludeSet].join(', ') }) });
      closeBrowse(); refreshFolders(); toast('Excludes saved');
      return;
    }
    if (!browseCur) return;
    if (browseMode === 'dest') {
      await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ dest_root: browseCur }) });
      closeBrowse(); refreshSettings(); refreshStatus(); toast('Destination set');
    } else {
      await api('/api/folders', { method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ source_path: browseCur, excludes: $('modalExcludes').value.trim() }) });
      closeBrowse(); refreshFolders(); toast('Folder added');
    }
  } catch (err) { toast(err.message); }
});

// ---- History ---------------------------------------------------------------
const STATUS_META = {
  success: (r) => ({ cls:'ok', icon:'✓' }),
  partial: () => ({ cls:'base', icon:'◐' }),
  'skipped-no-drive': () => ({ cls:'skip', icon:'⤫' }),
  failed: () => ({ cls:'fail', icon:'!' }),
  running: () => ({ cls:'run', icon:'…' }),
};
function runTime(iso) {
  const d = new Date(iso), now = new Date();
  const t = d.toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' });
  if (d.toDateString() === now.toDateString()) return t;
  return d.toLocaleDateString([], { weekday:'short' }) + ' ' + t;
}
function summaryHtml(r) {
  if (r.status === 'skipped-no-drive') {
    const why = /read-only/i.test(r.error || '') ? 'drive read-only' : 'drive disconnected';
    return `<span class="run-summary" style="color:var(--faint)">skipped — ${why}</span>`;
  }
  if (r.status === 'failed') return `<span class="run-summary" style="color:var(--red)">failed — ${escapeHtml((r.error||'').slice(0,60))}</span>`;
  if (r.status === 'running') return '<span class="run-summary" style="color:var(--gold-soft)">backing up…</span>';
  const chips = [];
  if (r.status === 'partial') chips.push('<span class="chip" style="background:rgba(230,162,60,.18);color:var(--amber)">partial</span>');
  if (r.run_type === 'snapshot') chips.push(`<span class="chip adopt">${(r.files_new||0).toLocaleString('en-US')} captured</span><span class="muted" style="font-size:12px">excluded-files snapshot</span>`);
  else if (r.run_type === 'baseline' && r.files_adopted) chips.push(`<span class="chip adopt">${r.files_adopted.toLocaleString('en-US')} adopted</span><span class="muted" style="font-size:12px">baseline</span>`);
  else {
    chips.push(`<span class="chip ${r.files_new?'new':'zero'}">${r.files_new} new</span>`);
    chips.push(`<span class="chip ${r.files_changed?'chg':'zero'}">${r.files_changed} changed</span>`);
  }
  return `<span class="run-summary">${chips.join('')}</span>`;
}
function metaHtml(r) {
  if (r.status === 'skipped-no-drive' || r.status === 'running') return `<span class="run-meta">— <span class="caret">▸</span></span>`;
  const bytes = r.run_type === 'baseline' ? '0 B copied' : fmtBytes(r.bytes);
  return `<span class="run-meta">${bytes} · ${fmtDur(r.duration_ms)} <span class="caret">▸</span></span>`;
}

let openRun = null;
async function refreshHistory() {
  const runs = await api('/api/runs?limit=40');
  $('histCount').textContent = runs.length ? `${runs.length} run${runs.length>1?'s':''}` : '';
  const box = $('history');
  if (!runs.length) { box.innerHTML = '<div class="empty">No backups yet.</div>'; return; }
  box.innerHTML = runs.map(r => {
    const m = (STATUS_META[r.status] || STATUS_META.success)(r);
    const special = (r.run_type==='baseline' && r.status==='success') ? {cls:'base', icon:'◆'}
      : (r.run_type==='snapshot' && (r.status==='success'||r.status==='partial')) ? {cls:'base', icon:'⧉'} : null;
    return `<div class="run-row" data-id="${r.id}">
      <span class="run-time">${runTime(r.started_at)}</span>
      <span class="st ${special?special.cls:m.cls}">${special?special.icon:m.icon}</span>
      ${summaryHtml(r)}
      ${metaHtml(r)}
    </div><div class="filelist" data-files="${r.id}" style="display:none"></div>`;
  }).join('');
  refreshTotals();
}
async function refreshTotals() {
  try {
    const s = await api('/api/stats');
    $('totFiles').textContent = s.files_tracked.toLocaleString('en-US');
    $('totRuns').textContent = s.runs_done.toLocaleString('en-US');
    $('totBytes').textContent = fmtBytes(s.bytes_total);
  } catch {}
}

$('history').addEventListener('click', async (e) => {
  const row = e.target.closest('.run-row'); if (!row) return;
  const id = row.dataset.id;
  const panel = row.nextElementSibling;
  const isOpen = panel.style.display !== 'none';
  // close others
  document.querySelectorAll('.filelist').forEach(p => p.style.display='none');
  document.querySelectorAll('.run-row').forEach(r => r.classList.remove('open'));
  if (isOpen) return;
  row.classList.add('open'); panel.style.display = 'block';
  panel.innerHTML = '<div class="more">loading…</div>';
  try {
    const { files } = await api(`/api/runs/${id}/files`);
    if (!files.length) { panel.innerHTML = '<div class="more">No file changes recorded.</div>'; return; }
    const shown = files.slice(0, 200);
    const tagCls = { new:'new', changed:'chg', baseline:'base', snapshot:'base' };
    panel.innerHTML = shown.map(f => `
      <div class="fl"><span class="tag ${tagCls[f.change_type]}">${f.change_type.slice(0,4).toUpperCase()}</span>
      <span class="fp" title="${escapeHtml(f.rel_path)}">${escapeHtml(f.rel_path)}</span>
      <span class="fs">${fmtBytes(f.size)}</span></div>`).join('') +
      (files.length > shown.length ? `<div class="more">+ ${files.length - shown.length} more…</div>` : '');
  } catch (err) { panel.innerHTML = `<div class="more">${err.message}</div>`; }
});

// ---- Settings --------------------------------------------------------------
async function refreshSettings() {
  const s = await api('/api/settings');
  $('destRootShow').textContent = s.dest_root;
  $('destRootShow').title = s.dest_root;
  $('schedTog').className = 'tog ' + (s.schedule_enabled === '1' ? '' : 'off');
  $('compareMode').value = s.compare_mode;
  $('retention').textContent = `${s.versions_retention_days} days`;
}
$('schedTog').addEventListener('click', async () => {
  const on = $('schedTog').classList.contains('off');
  await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ schedule_enabled: on }) });
  refreshSettings(); refreshStatus();
});
$('compareMode').addEventListener('change', async () => {
  await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ compare_mode: $('compareMode').value }) });
  toast('Compare mode: ' + $('compareMode').value);
});

// ---- Run now / Snapshot ----------------------------------------------------
async function triggerAndPoll(url, startMsg) {
  const res = await api(url, { method:'POST' }).catch(e => { throw e; });
  if (res.skipped) { toast('A backup is already running'); return; }
  toast(startMsg);
  $('runBtn').disabled = true; $('snapBtn').disabled = true;
  for (let i = 0; i < 400; i++) { await new Promise(r=>setTimeout(r,1500)); await refreshStatus();
    if (!$('runBtn').disabled) break; }
  refreshHistory(); refreshFolders();
}
$('runBtn').addEventListener('click', () => triggerAndPoll('/api/backup/run', 'Backup started').catch(e=>toast(e.message)));
$('snapBtn').addEventListener('click', () => triggerAndPoll('/api/backup/snapshot', 'Snapshot started').catch(e=>toast(e.message)));

// ---- Boot ------------------------------------------------------------------
function tickTotals() {
  // files tracked = sum of run_files is heavy; approximate via last baseline+deltas is complex.
  // Show tracked via distinct not available client-side; leave to backend-lite: use last run counts sum is wrong.
}
async function boot() {
  await Promise.all([refreshStatus(), refreshFolders(), refreshHistory(), refreshSettings()]);
}
boot();
setInterval(refreshStatus, 5000);
setInterval(tickCountdown, 1000);
setInterval(refreshHistory, 15000);

/* ---- Restore ---------------------------------------------------------------
   Read-only until the operator presses Restore, and even then it moves the old
   copy aside rather than deleting it. Every decision the server makes about WHICH
   copy answers a point in time lives in server/restore.js — this file only draws
   what it is told, so the two can never disagree.                             */
let rsSelected = null;

function rsBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + u[i];
}

function rsDescribe(m) {
  if (!m || m.kind === 'missing') return '<span class="rs-bad">missing</span>';
  if (m.kind === 'symlink') return 'symlink → ' + escapeHtml(m.target || '');
  if (m.kind === 'dir') return m.files.toLocaleString() + ' files · ' + rsBytes(m.bytes);
  return rsBytes(m.bytes);
}

async function rsFindPoints() {
  const folder = document.getElementById('rsFolder').value;
  const p = document.getElementById('rsPath').value.trim();
  const atOn = document.getElementById('rsAtOn').checked;
  const at = atOn ? document.getElementById('rsAt').value : '';
  const box = document.getElementById('rsPoints');
  document.getElementById('rsPreview').innerHTML = '';
  rsSelected = null;
  box.innerHTML = '<div class="rs-note">looking…</div>';

  const q = new URLSearchParams({ folder, path: p });
  if (at) q.set('at', at.replace('T', 'T').slice(0, 16));
  const r = await fetch('/api/restore/points?' + q);
  const d = await r.json();
  if (!r.ok) { box.innerHTML = `<div class="rs-note rs-bad">${escapeHtml(d.error || 'failed')}</div>`; return; }
  if (!d.points.length) {
    box.innerHTML = '<div class="rs-note rs-warn">No copy of that path in the backup.</div>';
    return;
  }
  box.innerHTML = d.points.map((pt, i) => `
    <div class="rs-pt${i === 0 ? ' sel' : ''}" data-i="${i}">
      <div class="rl">
        <div class="rn">${escapeHtml(pt.label)}${i === 0 ? ' <span class="rs-ok">· best match</span>' : ''}</div>
        <div class="rd">${escapeHtml(pt.note)}</div>
      </div>
      <div class="rz">${rsDescribe(pt)}</div>
    </div>`).join('');
  // The first row is the server's answer; selecting another is deliberate.
  rsSelected = d.points[0];
  box.querySelectorAll('.rs-pt').forEach(el => el.addEventListener('click', () => {
    box.querySelectorAll('.rs-pt').forEach(x => x.classList.remove('sel'));
    el.classList.add('sel');
    rsSelected = d.points[Number(el.dataset.i)];
    rsPreview();
  }));
  rsPreview();
}

async function rsPreview() {
  if (!rsSelected) return;
  const folder = document.getElementById('rsFolder').value;
  const p = document.getElementById('rsPath').value.trim();
  const box = document.getElementById('rsPreview');
  box.innerHTML = '<div class="rs-note">comparing…</div>';
  const q = new URLSearchParams({ folder, path: p, point: rsSelected.id });
  const r = await fetch('/api/restore/preview?' + q);
  const d = await r.json();
  if (!r.ok) { box.innerHTML = `<div class="rs-note rs-bad">${escapeHtml(d.error || 'failed')}</div>`; return; }
  box.innerHTML = `
    <div class="rs-box">
      <div class="rg">
        <div><div class="rk">On the Passport</div><div>${rsDescribe(d.backup)}</div></div>
        <div><div class="rk">On the Mac</div><div>${rsDescribe(d.live)}</div></div>
        <div><div class="rk">Would change</div><div>${d.identical ? '<span class="rs-ok">nothing — identical</span>' : d.change_count.toLocaleString() + ' path(s)'}</div></div>
      </div>
      <div class="rs-note">
        The Mac copy is <b>moved aside</b> to <span style="font-family:var(--mono)">…before-restore-&lt;time&gt;</span>, never deleted.
        Nothing is ever written to the Passport.
      </div>
      <div class="rs-row" style="margin-bottom:0">
        <button class="btn gold" id="rsGo"${d.identical ? ' disabled' : ''}>⤒ Restore to the Mac</button>
        <span class="muted" style="font-size:12px">${d.identical ? 'already identical' : 'asks once more'}</span>
      </div>
    </div>`;
  const go = document.getElementById('rsGo');
  if (go) go.addEventListener('click', rsApply);
}

async function rsApply() {
  const folder = document.getElementById('rsFolder').value;
  const p = document.getElementById('rsPath').value.trim();
  if (!confirm(`Restore "${p || 'the whole project'}" from ${rsSelected.label}?\n\nThe current copy is moved aside, not deleted.`)) return;
  const btn = document.getElementById('rsGo');
  btn.disabled = true; btn.textContent = 'Restoring…';
  const r = await fetch('/api/restore/apply', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder, path: p, point: rsSelected.id }),
  });
  const d = await r.json();
  if (!r.ok) { toast(d.error || 'restore failed'); btn.disabled = false; btn.textContent = '⤒ Restore to the Mac'; return; }
  toast(d.verified
    ? `Restored ${d.restored.files.toLocaleString()} file(s)`
    : `Restored, but counts differ (${d.restored.files} vs ${d.expected.files}) — check it`);
  rsPreview();
}

async function rsInit() {
  const sel = document.getElementById('rsFolder');
  if (!sel) return;
  const folders = await (await fetch('/api/folders')).json();
  sel.innerHTML = folders.map(f => `<option value="${escapeHtml(f.label)}">${escapeHtml(f.label)}</option>`).join('');
  document.getElementById('rsAtOn').addEventListener('change', e => {
    document.getElementById('rsAt').disabled = !e.target.checked;
  });
  document.getElementById('rsFind').addEventListener('click', rsFindPoints);
  document.getElementById('rsPath').addEventListener('keydown', e => { if (e.key === 'Enter') rsFindPoints(); });
}
rsInit();
