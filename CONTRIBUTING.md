# Contributing

Thanks for your interest! This is a small, dependency-light project — easy to read end to end.

## Project layout

```
server/
  index.js      Express app: serves the dashboard + JSON API, boots the scheduler
  db.js         SQLite ledger (better-sqlite3): folders, settings, runs, run_files
  backup.js     the engine: rsync runner, incremental / baseline / snapshot, retries
  scheduler.js  node-cron hourly + on-launch catch-up + overlap guard
  drive.js      destination checks: connected / read-only / disconnected
web/
  index.html    the dashboard
  app.js        vanilla JS: talks to the API, renders folders/history/pickers
  styles.css    styles
  mockup.html   static design mockup (reference only)
data/            runtime SQLite ledger (git-ignored)
```

No build step, no framework — the frontend is plain HTML/CSS/JS served statically.

## Running for development

```bash
npm install
npm start          # http://localhost:4000
# or a different port:
PORT=4100 npm start
```

Backend changes require restarting `node`. Frontend changes (`web/*`) are picked up on browser reload.

## How it works (quick mental model)

- A **cycle** backs up every enabled folder. Each folder is independent — one failing doesn't discard the others, and results are written to the ledger as each folder completes.
- **Incremental** uses `rsync` size+mtime; **baseline** adopts a pre-existing copy by size; **snapshot** captures only the excluded files (by inverting the exclude patterns into rsync includes).
- The **ledger** (`data/backup.db`) records every run and every file touched — that's the History you see in the UI.
- The engine tolerates transient drive blips (waits + one retry) and refuses to write to a read-only drive.

## Guidelines

- Keep it dependency-light and readable.
- Preserve the safety guarantees: **additive** (never delete from the backup) and **never write to a non-writable drive**.
- Match the existing style; comment the *why*, not the *what*.
- Test changes against a real external drive and a throwaway source folder before opening a PR.

## Reporting issues

Include your macOS version, `node --version`, the destination filesystem (APFS/exFAT/HFS+), and the relevant run's error from the History panel.
