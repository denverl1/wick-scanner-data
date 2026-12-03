# Wick Scanner data

The droplet runs `run_scans.mjs` on weekdays at 4:35pm ET (daily scans) and Fridays at 4:45pm ET (weekly candles).
Results land in `data/<collection>/<date>.json` and `data/latest.json`, then get pushed here.
A Claude scheduled task picks them up and saves them to the Wick Scanner app.

- Run by hand on the droplet: `node /opt/wick-scanner/run_scans.mjs daily`
- Logs: `journalctl -u wick-scan-daily -n 50`
- Timers: `systemctl list-timers 'wick-scan-*'`
