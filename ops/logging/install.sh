#!/bin/bash
# Installs or updates the logging stack (Loki + Alloy + log Alertmanager) as death, no root:
#   bash ops/logging/install.sh            copy configs to /home/death/logging, regenerate dashboards, compose up
#   bash ops/logging/install.sh --check    validate configs only (alloy fmt/validate, loki -verify-config, amtool)
# Grafana's Loki datasource and the dashboards need root once: /home/death/migration/root-pending/logging.sh
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DST=/home/death/logging
cd "$SRC"

install -d -m 755 "$DST" "$DST/rules/fake" "$DST/bin" "$DST/state" "$DST/grafana/dashboards"
install -d -m 700 "$DST/secrets"
install -d -m 750 "$DST/data" "$DST/data/loki" "$DST/data/alloy" "$DST/data/alertmanager"
install -m 644 compose.yml loki.yaml config.alloy alertmanager.yml "$DST/"
install -m 644 rules/fake/*.yaml "$DST/rules/fake/"
install -m 755 bin/*.sh "$DST/bin/"
node "$SRC/dashboards/generate.mjs" "$DST/grafana/dashboards"
install -m 644 grafana/*.yaml "$DST/grafana/"
touch "$DST/state/mailq.log" "$DST/state/size-guard.log" "$DST/state/probe.log"

[ -s "$DST/secrets/discord-webhook.url" ] || echo "WARNING: $DST/secrets/discord-webhook.url missing; log alerts cannot be delivered" >&2

cd "$DST"
docker compose config -q
docker run --rm -v "$DST/config.alloy:/c.alloy:ro" grafana/alloy:v1.21.3 validate /c.alloy
docker run --rm --entrypoint /bin/amtool -v "$DST/alertmanager.yml:/a.yml:ro" prom/alertmanager:v0.34.2 check-config /a.yml
docker run --rm -v "$DST/loki.yaml:/etc/loki/loki.yaml:ro" grafana/loki:3.7.9 -config.file=/etc/loki/loki.yaml -verify-config
[ "${1:-}" = "--check" ] && { echo "configs OK"; exit 0; }

docker compose up -d --remove-orphans
# bind-mounted config files changed? up -d does not notice; restart (Alloy keeps its positions, Loki its WAL).
# Rule files need no restart: the ruler re-reads them every minute.
docker compose restart >/dev/null

# crontab entries (idempotent). The r2-usage / r2-offsite patterns only drop old lines: Cloudflare R2 was removed
# from the backups on 2026-12-14 (docs/backups.md).
crontab -l 2>/dev/null | grep -vE '/home/death/logging/bin/|scripts/weekly-health-report\.mjs|scripts/backup/r2-usage\.sh|scripts/backup/r2-offsite\.sh' > /home/death/logging/state/crontab.new || true
cat >> /home/death/logging/state/crontab.new <<'CRON'
* * * * * /home/death/logging/bin/mailq-sample.sh >/dev/null 2>&1
17 * * * * /home/death/logging/bin/size-guard.sh >/dev/null 2>&1
*/2 * * * * /home/death/logging/bin/probe.sh >/dev/null 2>&1
0 8 * * 1 /usr/local/bin/node /home/death/CertiFriedUtility/scripts/weekly-health-report.mjs >> /home/death/logging/state/weekly-report.log 2>&1
CRON
crontab /home/death/logging/state/crontab.new
rm -f /home/death/logging/state/crontab.new
echo "logging stack up: Loki 127.0.0.1:3100, Alloy UI 127.0.0.1:12345, Alertmanager 127.0.0.1:9097"
