# Troubleshooting

## The dashboard won't load / port 4000 is busy

Another process is using port 4000. Start on a different port:

```bash
PORT=4100 npm start
```

Then open `http://localhost:4100`.

## macOS asks for permission to read a folder (or a backup skips files)

macOS protects folders like `~/Documents`, `~/Desktop`, and `~/Downloads`. The first time the app reads them you may get a prompt, or files may be silently skipped.

Fix: **System Settings → Privacy & Security → Files and Folders** (and/or **Full Disk Access**) → enable access for **Terminal** (or whichever app launched `node`).

## "Drive read-only — reconnect" (amber indicator)

macOS remounted the drive read-only, usually after an I/O hiccup. The app won't write to it in this state (by design — to avoid corrupt half-writes).

Fix: **eject and replug** the drive. The indicator should return to green. The engine also retries transient blips automatically during a run.

## The drive keeps disconnecting mid-backup

Common causes for a bus-powered external drive:

1. **Power** — use the cable that came with the drive, and plug **directly into the Mac**, not a hub.
2. **Cable** — a worn or marginal cable drops under sustained writes.
3. **Drive sleep** — turn off "put hard disks to sleep" in **System Settings → Battery/Energy**.
4. **Heavy load** — very large first copies stress the connection; once past the first backup, hourly runs are light.

The app tolerates a single transient blip per folder (it waits for the drive and retries once), and records a clear failure otherwise.

## The first backup of a big folder is slow

That's expected — the *first* copy moves everything. Afterward, incremental runs compare by size + time and finish in seconds when little changed.

If the destination already had the folder, the app should **adopt** it (baseline) instead of re-copying. If it's re-copying instead, make sure the destination sub-folder name matches the source folder name exactly.

## A snapshot takes a long time

**⧉ Snapshot excluded** copies the *actual* excluded files (e.g. a multi-GB database), so it's as big as those files. That's normal — it only runs when you click it.

## `versions/` or `snapshots/` is growing large

Every overwrite saves the old copy into `versions/`, and each snapshot is a full copy of the excluded files. For fast-changing large files, this adds up.

- Lower **Settings → Keep versions** retention.
- Manually delete old `versions/<timestamp>/` or `snapshots/<timestamp>/` folders you don't need.
- Consider excluding very large, frequently-changing files from the hourly backup and only snapshotting them occasionally.

## A backup deleted a file from my Mac — did it delete the backup too?

No. Backups are **additive** — deleting a file on your Mac leaves its copy safe in `current/`. Nothing is ever removed from the backup by the app.

## The scheduled backup didn't run overnight

The Mac must be awake for a scheduled run. If it was asleep, the app runs a **catch-up** the next time it launches / wakes. To keep it running around the clock, see [Hosting](HOSTING.md).

## I want to reset the app's state

The app's ledger is a single SQLite file at `data/backup.db`. Stop the app, delete that file, and restart — it rebuilds an empty ledger. **This does not touch your backed-up files on the drive**, only the app's history/config.
