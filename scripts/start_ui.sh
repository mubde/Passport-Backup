#!/usr/bin/env bash
# Restart the Mac → Passport backup dashboard on http://127.0.0.1:4000/ — stop
# whatever holds the port, start server/index.js detached (it survives the
# terminal closing), and only report success once the page actually answers.
#
# The server also runs the scheduled backups, so it refuses to restart while a
# backup is in progress. Pass --force to restart anyway.
#
#   bash scripts/start_ui.sh [--force]
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT=4000
LOG="$ROOT/data/logs/ui.log"
mkdir -p "$(dirname "$LOG")"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

NODE="$(command -v node)" || { echo "node is not on PATH — cannot start the dashboard."; exit 1; }

holders() { lsof -t -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null; }

pids=$(holders)
if [ -n "$pids" ]; then
  if [ "$FORCE" = 0 ] && curl -fs "http://127.0.0.1:$PORT/api/status" | grep -q '"running":true'; then
    echo "A backup is running right now — not restarting (it would be cut off)."
    echo "Wait for it to finish, or run again with --force."
    exit 2
  fi
  echo "Stopping what holds :$PORT (pid $(echo $pids | tr '\n' ' '))"
  kill $pids 2>/dev/null
  for _ in $(seq 1 20); do [ -z "$(holders)" ] && break; sleep 0.5; done
  pids=$(holders)
  [ -n "$pids" ] && { echo "Still holding — forcing"; kill -9 $pids 2>/dev/null; sleep 1; }
fi

echo "--- $(date '+%Y-%m-%d %H:%M:%S') start ---" >>"$LOG"
cd "$ROOT"
# When a login item runs the server on this Mac (its label is in data/login-item; see
# scripts/login-item.example.plist), ask macOS to start that one, so there are never two.
ITEM="$(cat "$ROOT/data/login-item" 2>/dev/null)"
if [ -n "$ITEM" ] && launchctl print "gui/$(id -u)/$ITEM" >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/$ITEM"
else
  PORT=$PORT nohup "$NODE" server/index.js >>"$LOG" 2>&1 </dev/null &
  disown
fi

for _ in $(seq 1 30); do
  if curl -fs -o /dev/null "http://127.0.0.1:$PORT/"; then
    echo "Dashboard up: http://127.0.0.1:$PORT/   (pid $(holders | head -1), log $LOG)"
    exit 0
  fi
  sleep 0.5
done
echo "The dashboard did not come up. Last lines of $LOG:"
tail -20 "$LOG"
exit 1
