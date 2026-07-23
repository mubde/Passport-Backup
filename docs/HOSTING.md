# Hosting & Remote Access

## The one rule that shapes everything

**The backup engine must run on the machine that has the drive attached.**

It reads your Mac's files and writes to the physically-connected external drive. A cloud server (a droplet, a VPS, a hosting box) **cannot** back up your Mac — the files and the drive simply aren't there. So you can't "move the app to the cloud" to do the backups.

What you *can* do is:

1. **Keep the app always running on your Mac** (so backups happen even with no window open) — see below.
2. **Reach the dashboard remotely** — from your phone, another computer, or a domain like `backup.bokitta.com` — while the engine keeps running on the Mac. The remote URL is just a *window* into the local app; the work still happens on the Mac.

---

## Keep it always-on (launchd)

By default the app runs only while `npm start` is open. To run it in the background, at login, and restart it if it crashes, use a macOS **launchd** agent.

Create `~/Library/LaunchAgents/com.user.passport-backup.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>            <string>com.user.passport-backup</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>          <!-- run: which node -->
    <string>/Users/YOU/Passport-Backup/server/index.js</string>
  </array>
  <key>WorkingDirectory</key> <string>/Users/YOU/Passport-Backup</string>
  <key>RunAtLoad</key>        <true/>
  <key>KeepAlive</key>        <true/>
  <key>StandardOutPath</key>  <string>/tmp/passport-backup.log</string>
  <key>StandardErrorPath</key><string>/tmp/passport-backup.err</string>
</dict>
</plist>
```

Replace `YOU` with your username and the `node` path with the output of `which node`. Then:

```bash
launchctl load ~/Library/LaunchAgents/com.user.passport-backup.plist
```

The dashboard is now always at `http://localhost:4000`, survives reboots, and restarts on crash. (Unload with `launchctl unload …` if you ever want to stop it.)

> Note: launchd starts the app, but the Mac still has to be **awake** for a scheduled hour to fire. The on-launch catch-up covers missed hours.

---

## Reaching the dashboard from elsewhere

### 1. Same Wi-Fi (nothing to install)
The server already listens on your LAN. Find your Mac's IP (`ipconfig getifaddr en0`) and open `http://<that-ip>:4000` from a device on the same network.

### 2. From anywhere, privately — Tailscale (recommended)
Install [Tailscale](https://tailscale.com/) on the Mac and your phone/laptop (same account). You get a stable private address reachable from anywhere, encrypted, with **nothing exposed to the public internet**. Open `http://<mac-name>:4000` over the Tailscale network. No domain, no auth wiring, no risk of strangers finding it.

### 3. On your own domain — `backup.bokitta.com`

> ⚠️ **Read this first.** The app has **no login**. If you put it on a public domain with no protection, *anyone who finds the URL can change your backup settings and browse your file paths.* Never expose it publicly without an auth layer in front. The steps below include that layer.

The clean way to serve the Mac's dashboard at `backup.bokitta.com` is a **Cloudflare Tunnel** (your `bokitta.com` DNS is already on Cloudflare) plus **Cloudflare Access** for authentication. No ports are opened on your router; the Mac makes an outbound connection to Cloudflare.

**a. Install cloudflared on the Mac**
```bash
brew install cloudflared
cloudflared tunnel login          # opens a browser; pick the bokitta.com zone
cloudflared tunnel create passport-backup
```

**b. Route the subdomain to the local app**
Create `~/.cloudflared/config.yml`:
```yaml
tunnel: passport-backup
credentials-file: /Users/YOU/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: backup.bokitta.com
    service: http://localhost:4000
  - service: http_status:404
```
Then point DNS at the tunnel:
```bash
cloudflared tunnel route dns passport-backup backup.bokitta.com
```

**c. Run the tunnel** (and make it a launchd/`cloudflared service install` job so it stays up):
```bash
cloudflared tunnel run passport-backup
```

**d. Put a login in front — Cloudflare Access (required)**
In the Cloudflare **Zero Trust** dashboard → **Access → Applications → Add application → Self-hosted**:
- Application domain: `backup.bokitta.com`
- Add a policy allowing only *your* email(s) (one-time email PIN or Google login).

Now `https://backup.bokitta.com` reaches your Mac's dashboard from anywhere, over HTTPS, but only *you* can get past the Cloudflare login screen.

**Why the droplet (noor.bokitta.com) isn't involved:** even though you have a server behind `bokitta.com`, it can't run the backup — it has no access to your Mac or the Passport. The tunnel deliberately routes `backup.bokitta.com` to the *Mac*, not the droplet.

---

## Summary

| Goal | Do this |
|------|---------|
| Always-on backups on the Mac | launchd agent (above) |
| View dashboard at home | `http://<mac-ip>:4000` |
| View dashboard anywhere, privately | Tailscale |
| View dashboard at `backup.bokitta.com` | Cloudflare Tunnel **+ Cloudflare Access** |

The backups themselves always run on the Mac. Remote access only changes *where you can open the dashboard from* — never *where the work happens*.
