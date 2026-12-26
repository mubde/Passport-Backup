# Passport-Backup — Project Context for Claude Code

> This file is auto-loaded when a Claude Code session starts in this directory.
> It hands off everything a new session needs to work on this utility.

## What this is

A small, self-hosted **macOS web app** that backs up folders from the Mac to an
external drive every hour (incremental), keeps versions of overwritten files,
and tracks every run in a browsable dashboard. Runs locally, no cloud, no
account. The engine shells out to macOS's built-in **`rsync`**.

- **Dashboard:** `http://localhost:4000` (Express serves `web/` + a JSON API)
- **Stack:** Node.js + Express + `better-sqlite3` + `node-cron`. Vanilla HTML/CSS/JS frontend (no build step).
- **Public repo:** https://github.com/mubde/Passport-Backup

## ⚠️ This project is STANDALONE

It is **not** part of the Noor project. If you also see a Noor `CLAUDE.md` or its
`MEMORY.md` (PNC, Sahifa vocabulary, seals, Django, etc.), **none of that applies
here.** This is a plain Node utility. Don't import Noor conventions, don't run
Noor's guards/skills, don't touch anything outside `~/mac-backup`.

## Two copies — don't confuse them

- **`~/mac-backup`** (this folder) — the live install. Has the real `data/backup.db`
  (the owner's folder paths + history) and running config. `data/` is **git-ignored**.
- **GitHub `mubde/Passport-Backup`** — the public source. No `data/`, no `node_modules`.
  Push code/doc changes here; never commit `data/` or `node_modules/`.

## Golden rules (safety invariants — never break these)

1. **Additive** — the backup NEVER deletes a file. Deleting on the Mac leaves the
   copy in `current/`. rsync runs must not use `--delete`.
2. **Never write to a non-writable drive** — check `drive.driveState()` first;
   refuse (skip) if `readonly` or `disconnected`.
3. **Never commit personal data** — `data/`, `*.db*`, `node_modules/` stay ignored.
   Always `git ls-files | grep -E 'backup\.db|node_modules'` before a first push.

## File map

```
server/
  index.js      Express: serves web/, JSON API, boots the scheduler. Also /api/browse (folder picker).
  db.js         better-sqlite3 ledger: folders, settings, runs, run_files. All queries live here.
  backup.js     THE ENGINE. runCycle() (incremental/baseline), runSnapshot() (excluded files),
                rsync arg-building, itemize/stats parsing, transient-drive retry, caffeinate.
  scheduler.js  node-cron '0 * * * *' + on-launch catch-up + (overlap guard lives in backup.js).
  drive.js      driveState() = connected | readonly | disconnected. isWritable() uses access(W_OK).
web/
  index.html    dashboard markup
  app.js        vanilla JS: polls /api/status, renders folders/history, the 3 browse pickers.
  styles.css    gold-glass styling
  mockup.html   original static design mockup (reference only; not served logic)
data/backup.db  runtime SQLite ledger (git-ignored)
docs/           user-facing docs (GETTING_STARTED, USER_GUIDE, TROUBLESHOOTING, FAQ, HOSTING)
```

## How it works (mental model)

- A **cycle** (`runCycle`) backs up every enabled folder. Folders are **independent**:
  each writes its `run_files` to the ledger as it finishes, and one folder failing
  does NOT discard the others (status becomes `partial`, not `failed`).
- **Modes** (in `backupFolder`):
  - *incremental* (default): `rsync -rlt --modify-window=1` size+mtime, `--backup`
    versions overwritten files into `versions/<ts>/`.
  - *baseline/adopt* (first run when dest already has the folder): `--size-only`
    (NOT `--checksum` — see decisions) so pre-existing copies aren't re-read/re-copied;
    the whole tree is then seeded into the ledger as `baseline`.
  - *snapshot* (`runSnapshot`, manual only): captures ONLY the excluded files into
    `snapshots/<ts>/` by inverting excludes into rsync includes
    (`--include='*/' --include=<pat> --include=<pat>/** --exclude='*'`).
  - *daily* (`runDailySnapshot`, 10:00 + catch-up): the whole source tree into
    `snapshots/daily/<date>/`, `--link-dest` against `current/`. Waits for a running
    cycle instead of skipping (the hourly starts the same minute). Databases named in
    the `sqlite_databases` setting are left out of its rsync and copied by
    `copyDatabase` → child `server/sqlite_copy.js` (better-sqlite3 backup API, one step,
    table count read back). Apple's SQLite 3.54 (macOS `sqlite3`, `/usr/bin/python3`)
    refuses a read-only WAL database, so neither is used for it.
- **Drive layout:** `<dest>/current/<label>/`, `<dest>/versions/<ts>/`, `<dest>/snapshots/<ts>/`.
- **Ledger** = `data/backup.db`. `runs` (one per cycle) + `run_files` (per file touched).
  This is the History shown in the UI.

## Run / test / verify

```bash
npm install
npm start                 # http://localhost:4000
PORT=4100 npm start       # if 4000 is busy

# read the ledger directly (server can be off):
node -e "const d=require('better-sqlite3')('data/backup.db',{readonly:true}); \
  console.log(d.prepare('SELECT value FROM settings WHERE key=?').get('dest_root'))"

# API smoke tests:
curl -s localhost:4000/api/status | python3 -m json.tool
curl -s -X POST localhost:4000/api/backup/run       # manual backup
curl -s -X POST localhost:4000/api/backup/snapshot  # snapshot excluded files
```

**Always test engine changes against a REAL external drive + a throwaway source
folder** (create files, edit one, delete one, re-run; verify counts, `versions/`,
and additive behavior). Backend edits need a `node` restart; `web/*` edits just reload.

## Key design decisions (and WHY) — made during the build session

- **Additive + versioned** (not mirror) — safest; deletions never propagate, overwrites keep a dated old copy.
- **Baseline uses `--size-only`, not `--checksum`** — checksum re-read ~12 GB over USB and took 17 min and broke (broken pipe). size-only adopts by metadata in seconds. (History: run 13 failed on checksum; run 14 succeeded with size-only in 90s.)
- **Per-folder recording + continue-on-error** — originally the ledger was written once at the end, so a late failure discarded already-copied folders. Now each folder persists immediately; mixed outcome = `partial`.
- **Transient-drive retry** — external APFS occasionally throws `EACCES`/`ENOENT`/rsync 23/11 mid-run (drive briefly not writable). `isTransientDriveError()` + one retry after waiting for `isWritable()`.
- **Drive states** — `driveState()` distinguishes `readonly` (mounted but macOS remounted it read-only) from `disconnected`; UI disables actions and shows why. Uses `access(W_OK)` (cheap, poll-safe) not a test write.
- **Three browse pickers, no typing** — source folders, destination (rooted at `/Volumes`), and excludes (shows files + dotfiles, checkbox-to-exclude). `/api/browse` params: `for=dest`, `files=1`, `hidden=1`.
- **Excludes stored as paths** (e.g. `backend/db.sqlite3`); verified they work for both normal excludes and the snapshot include-inversion.
- **`caffeinate -i -m`** spawned during a run to keep Mac/disk awake.

## Gotchas / hard-won lessons

- The owner's drive is **case-sensitive APFS** (not exFAT). The exFAT-safe rsync flags
  (`--no-perms/owner/group`, `--modify-window=1`) are kept anyway — harmless, portable.
- rsync `--dry-run` lists nothing without `-i`/`-v` (don't mistake that for "captures 0 files").
- rsync exit **24** = "source vanished" (non-fatal, treat as ok). **23** = partial transfer.
  **10/11/12/30/35** = IO/socket transients worth retry.
- The snapshot's empty dest dir is `rmdir`'d if nothing matched.
- Frontend polls `/api/status` every 5s; the writable check must stay cheap (no test writes).

## Known limitations / possible next work

- **No authentication.** Do NOT expose the dashboard publicly without a login in
  front (see `docs/HOSTING.md` — Cloudflare Access). Adding real app-level auth is
  the main open feature request (for `backup.bokitta.com` public hosting).
- **Not always-on** — runs only while `npm start` is up. A `launchd` agent (documented
  in `docs/HOSTING.md`) makes it survive reboots / run headless. Not installed yet.
- **README screenshot** is a placeholder — drop `docs/screenshot.png` and uncomment the line.
- **Version/snapshot growth** — large fast-changing files (e.g. a 4 GB DB) balloon
  `versions/`. Excludes + manual snapshot are the mitigation; a prune/retention job
  could be added.

## Working style expected here (from the owner)

- **Plan-first for new features:** describe the change (goal, scope, files, UX, risks)
  and, for UI, a quick mockup — get an OK **before** coding. Don't jump to code.
- **Diagnose-before-fix:** on a bug, investigate read-only and present the cause +
  candidates FIRST; wait for the pick before editing.
- **Strictly scope:** implement only what's asked; propose extras in words.
- **Test in the real surface:** exercise the actual app/drive, not just a harness.

## References

- User docs: `docs/GETTING_STARTED.md`, `USER_GUIDE.md`, `TROUBLESHOOTING.md`, `FAQ.md`, `HOSTING.md`
- Contributor notes: `CONTRIBUTING.md`
- Public repo: https://github.com/mubde/Passport-Backup
