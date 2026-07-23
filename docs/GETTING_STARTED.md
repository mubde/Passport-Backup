# Getting Started

This guide takes you from zero to your first backup in about five minutes.

## 1. Prerequisites

- **macOS** — the app uses the built-in `rsync` and `caffeinate`.
- **[Node.js](https://nodejs.org/) 18 or newer** — check with `node --version`.
- **An external drive** — WD Passport, any USB SSD/HDD, formatted APFS, exFAT, or HFS+.

## 2. Install

```bash
git clone https://github.com/mubde/Passport-Backup.git
cd Passport-Backup
npm install
```

## 3. Start

```bash
npm start
```

You'll see:

```
  Mac → Passport Backup running at  http://localhost:4000
```

Open **http://localhost:4000** in any browser.

## 4. Point it at your drive

1. Plug in your external drive.
2. In the dashboard, go to **Settings → Destination → Change…**
3. Your mounted drives appear as quick links. Click your drive, optionally open/choose a sub-folder, then **✓ Use this folder**.

The dashboard's drive indicator (top-right) should turn green: **● Drive connected**.

## 5. Add folders to back up

1. Click **＋ Add folder**.
2. Browse to a folder (e.g. `~/Documents`). Toggle **Show hidden** to reveal dot-folders like `.config`.
3. Click **＋ Add this folder**. Repeat for each folder you want backed up.

## 6. Run your first backup

- Click **⟳ Backup now**, or just wait — backups run automatically at the top of every hour.
- Watch the **History** panel: the run appears with counts of new/changed files. Expand a row to see exactly which files were copied.

That's it. Your files are now mirrored to `<drive>/current/<folder>/`, and every hour the app copies just what changed.

## What to read next

- **[User Guide](USER_GUIDE.md)** — every feature explained (versions, snapshots, excludes, drive states).
- **[Troubleshooting](TROUBLESHOOTING.md)** — permissions prompts, drive issues, port conflicts.
- **[Hosting & Remote Access](HOSTING.md)** — keep it always-on, or reach the dashboard from your phone / a domain.
