# FAQ

**Is anything sent to the cloud?**
No. Everything runs locally on your Mac. There's no account, no telemetry, and no third-party server. The only network service is the dashboard, served on `localhost`.

**Does it delete files from my backup when I delete them on my Mac?**
No. Backups are additive — deleted source files stay safe in `current/`.

**What happens to a file when I change it?**
The new version is copied, and the **previous** copy is saved into `versions/<timestamp>/` so you can recover it later.

**Can it back up to a network drive (NAS) or another folder instead of an external drive?**
Yes — the destination can be any writable path the Mac can see (a mounted NAS share, another disk, even a local folder). The drive indicator just checks the destination is present and writable.

**Does it work with exFAT / APFS / HFS+ drives?**
Yes. The engine uses flags that are safe across all three (it doesn't try to copy Unix permissions that exFAT can't store).

**Do I need to keep the browser open?**
No — the browser is just the control panel. The backup engine runs in the `node` process. As long as `npm start` is running, backups happen on schedule. Closing the browser tab changes nothing.

**Do I need to keep the Mac awake?**
For a scheduled run to fire at that hour, yes. If the Mac was asleep, a catch-up runs on next wake/launch. See [Hosting](HOSTING.md) to run it as an always-on service.

**How is "incremental" decided?**
By default, size + modification time (fast, metadata-only). You can switch to content checksums in Settings if you want the strictest comparison.

**What's the difference between `versions/` and `snapshots/`?**
`versions/` is automatic — it holds the *previous* copy of any file the hourly backup overwrites. `snapshots/` is manual — it holds dated copies of the *excluded* files, created only when you click **Snapshot excluded**.

**Can I run more than one instance / back up to more than one drive?**
One instance manages one destination. To back up to a second drive, run a second copy of the app on a different port with its own `data/` directory and destination.

**Is my personal data in the git repo?**
No. The app's ledger (`data/backup.db`) — which contains your folder paths and history — is git-ignored and never leaves your machine.

**How do I update to a newer version?**
```bash
cd Passport-Backup
git pull
npm install
npm start
```

**How do I completely remove it?**
Stop the app and delete the `Passport-Backup` folder. Your backed-up files on the external drive are untouched — they're just regular files/folders you can keep or delete yourself.
