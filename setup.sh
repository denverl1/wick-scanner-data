#!/usr/bin/env bash
# One-time droplet setup for the Wick Scanner. Run from the cloned repo: bash setup.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_MAJOR=$(node -v 2>/dev/null | sed 's/v\([0-9]*\).*/\1/' || echo 0)
if [ "${NODE_MAJOR:-0}" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
git -C "$DIR" config user.name "wick-scanner-droplet"
git -C "$DIR" config user.email "wick-scanner@localhost"
NODE_BIN="$(command -v node)"
for MODE in daily weekly; do
cat > /etc/systemd/system/wick-scan-$MODE.service <<UNIT
[Unit]
Description=Wick Scanner $MODE scan
After=network-online.target
[Service]
Type=oneshot
WorkingDirectory=$DIR
Environment=HOME=$HOME
ExecStart=$NODE_BIN $DIR/run_scans.mjs $MODE
UNIT
done
cat > /etc/systemd/system/wick-scan-daily.timer <<'UNIT'
[Unit]
Description=Wick Scanner daily scan, weekdays 4:35pm New York
[Timer]
OnCalendar=Mon..Fri 16:35 America/New_York
Persistent=true
[Install]
WantedBy=timers.target
UNIT
cat > /etc/systemd/system/wick-scan-weekly.timer <<'UNIT'
[Unit]
Description=Wick Scanner weekly scan, Fridays 4:45pm New York
[Timer]
OnCalendar=Fri 16:45 America/New_York
Persistent=true
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now wick-scan-daily.timer wick-scan-weekly.timer
systemctl list-timers 'wick-scan-*' --no-pager
echo "SETUP DONE"
