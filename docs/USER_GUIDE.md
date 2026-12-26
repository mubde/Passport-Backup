# User Guide

A complete tour of every feature in the dashboard.

## The dashboard at a glance

- **Header** — drive status, "next backup" countdown, and the two action buttons (**⟳ Backup now**, **⧉ Snapshot excluded**).
- **Folders** — the folders you back up, each with an enable toggle, an exclude editor (✎), and a remove (✕).
- **History** — one row per run, expandable to the exact file list.
- **Settings** — destination, hourly schedule, compare mode, version retention.
- **Totals** — files tracked, backups run, data copied.

---

## How your backup is laid out on the drive

```
<destination>/
  current/                 # the live, latest copy of each folder
    Documents/
    Projects/
  versions/                # previous copies of files that were overwritten
    2026-07-15T14-00-00Z/
      Documents/report.docx
  snapshots/               # manual captures of excluded files
    2026-07-15T16-00-00Z/
      Projects/app.db
```

- **`current/`** — mirrors each source folder by name. This is your live backup.
- **`versions/`** — every time a file changes, its *previous* version is moved here under a timestamp, so you can recover an older copy. Starts empty; grows only as files change.
- **`snapshots/`** — dated captures of *excluded* files, created only when you click **Snapshot excluded**.

---

## Backup modes

### Incremental (the default, every hour)
Compares by **size + modification time** — reads only tiny metadata, so it's fast. Copies only new/changed files. Never deletes anything from the backup (deleting a file on your Mac leaves the backup copy in place).

### Baseline / adopt (automatic, first run only)
If the destination already contains a folder's files (e.g. you copied them earlier by hand), the first backup **adopts** them: it matches by size and **does not re-copy** what's already there, then records them as your starting point. This avoids duplicating gigabytes on the first run.

### Manual snapshot (on demand)
See [Excludes & Snapshots](#excludes--snapshots) below.

---

## Folders

- **＋ Add folder** — opens a browser. Navigate, toggle **Show hidden** for dot-folders, then **＋ Add this folder**. Folders already added show an "added" badge.
- **Enable toggle** — temporarily pause a folder without removing it.
- **✕ Remove** — stops backing up a folder. Existing copies on the drive are **kept**.

Each folder is backed up to `current/<folder-name>/`. If two different folders share a name, the second is automatically suffixed (`name-2`) so they never collide.

---

## Destination

**Settings → Destination → Change…** opens a browser rooted at your drives (`/Volumes`). Pick the drive (and optionally a sub-folder). The app creates `current/`, `versions/`, and `snapshots/` inside it automatically.

---

## Excludes & Snapshots

Some files are huge and change constantly (databases, build caches). Backing them up every hour wastes space and time. **Excludes** keep them out of the hourly backup; **snapshots** let you capture them on demand.

### Setting excludes (browse, don't type)
Click **✎** on a folder. A browser opens rooted at that folder, showing its files *and* sub-folders with checkboxes. Tick anything to exclude it (turns red with a strikethrough); tap a folder name to go deeper. Click **✓ Save excludes**. Excluded items are stored as paths (e.g. `backend/app.db`).

Common things to exclude: `node_modules`, `.next`, `__pycache__`, `venv`, large `.sqlite`/`.db` files.

### Snapshotting the excluded files
Click **⧉ Snapshot excluded** in the header. This captures **only** the excluded files into a new `snapshots/<timestamp>/` folder — a dated point-in-time copy. Folders with no excludes are simply skipped.

Use this when you *do* want a copy of that database, without it clogging every hourly run.

## The daily snapshot, and databases

Every day at 10:00 a complete copy of every enabled folder goes to `snapshots/daily/<date>/`, excluded files included, and the last 30 days are kept. Files that did not change are hard links to the mirror, so a day costs only what changed. If an hourly backup is running at 10:00 (it starts the same minute), the daily waits for it to end and then runs; a Mac that was asleep or off at 10:00 takes it when the app next starts.

A SQLite database that a program keeps open cannot be copied like an ordinary file: the copy can be torn, and in WAL mode the newest changes are still in its `-wal` file. Name such a database in the `sqlite_databases` setting (absolute paths, comma separated) and the daily takes it with SQLite's own backup instead: a consistent snapshot, made on the Mac's disk in seconds, read back (its table count must equal the original's), then copied to the drive. A database that has not changed since its last copy is linked to that copy rather than copied again.

```bash
curl -X POST localhost:4000/api/settings -H 'Content-Type: application/json' \
     -d '{"sqlite_databases": "/path/to/app.db"}'
```

To restore one, copy its file from `snapshots/daily/<date>/<folder>/…` back in place while its program is stopped.

---

## History

Every run is listed newest-first with its status and counts:

- **✓ success** — `N new · M changed`
- **◆ baseline** — `N adopted`
- **⧉ snapshot** — `N captured`
- **◐ partial** — some folders succeeded, some failed
- **⤫ skipped** — drive disconnected or read-only
- **! failed** — the whole run failed (see the error)

Click any row to expand the exact list of files it touched, with their sizes.

---

## Settings

- **Destination** — where backups are written (see above).
- **Hourly schedule** — on/off. When on, backups run at the top of every hour, plus a catch-up on launch if the Mac was asleep.
- **Compare mode** — *Quick* (size + time, fast, default) or *Checksum* (compares file contents — slower but catches changes that don't alter size/time).
- **Keep versions** — how long old versions are retained.

---

## Drive states

The header pill shows the live state:

- **● Drive connected** (green) — ready.
- **● Drive read-only — reconnect** (amber) — the drive is mounted but macOS won't let it be written (often after an I/O hiccup; unplug and replug it).
- **● Drive disconnected** (red) — not plugged in.

When the drive isn't ready, the backup buttons are disabled and scheduled runs are recorded as "skipped" with the reason — nothing fails silently.

---

## Good habits

- Keep the app running (see [Hosting](HOSTING.md) to make it always-on).
- Leave the Mac awake for scheduled runs; the catch-up covers missed hours.
- Periodically check that `versions/`/`snapshots/` aren't growing beyond what you want, and prune old timestamps you no longer need.
