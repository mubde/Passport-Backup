# Mac Backup

A small, self-hosted web app that automatically backs up folders from your Mac to an external drive **every hour** — copying only what changed (true incremental), keeping old versions of overwritten files, and tracking every run in a browsable history.

It runs locally on your Mac and serves a dashboard at `http://localhost:4000`. The backup engine uses macOS's built-in `rsync`; there's no cloud, no account, and nothing leaves your machine.

<!-- Add a dashboard screenshot here: save an image to docs/screenshot.png and it will render below. -->
<!-- ![Dashboard](docs/screenshot.png) -->

## Documentation

- **[Getting Started](docs/GETTING_STARTED.md)** — install and run your first backup in 5 minutes.
- **[User Guide](docs/USER_GUIDE.md)** — every feature explained (versions, snapshots, excludes, drive states).
- **[Troubleshooting](docs/TROUBLESHOOTING.md)** — permissions, drive issues, port conflicts.
- **[FAQ](docs/FAQ.md)** — common questions.
- **[Hosting & Remote Access](docs/HOSTING.md)** — run it always-on, or reach the dashboard from your phone / a custom domain.
- **[Contributing](CONTRIBUTING.md)** — project layout and development notes.

## Features

- **Hourly incremental backups** — only new/changed files copy (seconds when little changed), with an on-launch catch-up if the Mac was asleep.
- **Additive + versioned** — nothing is ever deleted from the backup; when a file changes, its previous copy is saved into a dated `versions/` folder.
- **Adopt existing backups (baseline)** — if the drive already holds your folders, the first run adopts them (matched by size, no re-copy) instead of duplicating everything.
- **Point-and-click everywhere** — browse to pick source folders, the destination, and per-folder excludes. No paths to type. A "Show hidden" toggle reveals dot-folders.
- **Manual snapshot of excluded files** — keep a huge, fast-changing file (e.g. a database) out of the hourly backup, then capture it on demand into a dated `snapshots/` folder.
- **Live drive indicator** — the dashboard shows connected / read-only / disconnected, disables actions when the drive isn't ready, and the engine retries transient drive blips.
- **Tracked history** — every run and every file it touched is recorded and browsable in the UI.

## How it looks on the drive

```
<destination>/
  current/            # the latest copy of each folder
    MyFolder/
    Documents/
  versions/           # previous copies of overwritten files, by timestamp
    2026-07-15T14-00-00Z/
  snapshots/          # manual captures of excluded files, by timestamp
    2026-07-15T16-00-00Z/
```

## Requirements

- macOS (uses the built-in `rsync` and `caffeinate`)
- [Node.js](https://nodejs.org/) 18+
- An external drive (APFS, exFAT, or HFS+)

## Install & run

```bash
git clone https://github.com/<your-username>/mac-backup.git
cd mac-backup
npm install
npm start
```

Then open **http://localhost:4000** and:

1. **Settings → Destination → Change…** — pick a folder on your external drive.
2. **＋ Add folder** — pick the folders you want backed up (toggle "Show hidden" for dot-folders).
3. Leave the hourly schedule on, or hit **⟳ Backup now** anytime.

> macOS may prompt once to grant the Node/Terminal process access to folders like `~/Documents` — allow it in System Settings → Privacy & Security → Files and Folders.

## Notes

- The app keeps its state in a local SQLite ledger at `data/backup.db` (git-ignored — it contains your personal folder paths and history).
- The Mac must be awake for a scheduled run; the catch-up covers missed hours on next launch.
- Backups run only while the app is running. To keep it always-on, start it at login: `scripts/login-item.example.plist` is a `launchd` job to copy and fill in.
- `scripts/start_ui.sh` starts or restarts the app in the background. It refuses while a backup is running.

## License

MIT — see [LICENSE](LICENSE).
