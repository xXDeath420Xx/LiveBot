#!/bin/bash
# CertiFried off-box heartbeat (server2, death's crontab, every 5 minutes). Installed 2026-11-22 (ops audit A2).
#
# Every monitor of the CertiFried server (Prometheus, both Alertmanagers, Loki, Uptime Kuma) runs ON that server,
# so if the box, its network, nginx or the Cloudflare origin dies, nothing there can say so. This script runs on a
# different machine (server2, at home) and checks the server from the outside, through Cloudflare, like a user:
#   https://certifriedmultitool.com/api/health   must answer 200 with "status":"healthy" (from outside it says only up or
#                                                down and the time: dashboard/routes/health.js)
#   https://status.certifriedmultitool.com/api/entry-page   must answer 200 (Uptime Kuma)
# After 2 failed runs in a row (~10 min) it posts ONE message to the #server-alerts Discord webhook, and one
# "recovered" message when it answers again. A daily 12:00 UTC "still watching" line goes to the log only.
# The reverse direction is covered on the server: its probe (ProbeDown: server2-ollama, music-tunnel) notices when
# server2 itself is gone.
#
# Files: ~/certifried-heartbeat/{heartbeat.sh, webhook.url (0600, the #server-alerts "CertiFried Utility" webhook; no username override), state, heartbeat.log}
# Test:  HB_TEST_URL=https://example.invalid/ HB_DRY=1 ~/certifried-heartbeat/heartbeat.sh  (prints instead of posting)
set -u
D=$HOME/certifried-heartbeat
STATE=$D/state
LOG=$D/heartbeat.log
HOOK=$D/webhook.url
FAILS_TO_ALERT=2
URL_HEALTH=${HB_TEST_URL:-https://certifriedmultitool.com/api/health}
URL_STATUS=${HB_TEST_URL:-https://status.certifriedmultitool.com/api/entry-page}
ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
log() { echo "$(ts) $*" >> "$LOG"; }

post() { # post TITLE TEXT  (the kind of alert goes in the embed title; name/avatar are the webhook's own)
  if [ -n "${HB_DRY:-}" ]; then echo "WOULD POST: $1 | $2"; return 0; fi
  [ -s "$HOOK" ] || { log "no webhook file; cannot alert: $1"; return 1; }
  local body; body=$(python3 -I -c 'import json,sys; print(json.dumps({"embeds": [{"title": sys.argv[1][:250], "description": sys.argv[2][:3900]}], "allowed_mentions": {"parse": []}}))' "$1" "$2")
  # the webhook URL goes to curl through a config file on stdin, never argv
  local code; code=$(printf 'url = "%s"\n' "$(cat "$HOOK")" | curl -s -m 20 -o /dev/null -w '%{http_code}' -K - \
      -H 'Content-Type: application/json' --data-binary "$body")
  log "posted to Discord (HTTP $code): $1"
}

check() { # check URL -> prints "ok <code>" or "fail <reason>"
  local out code
  out=$(curl -s -m 25 -w '\n%{http_code}' "$1" 2>&1); code=${out##*$'\n'}; out=${out%$'\n'*}
  if [ "$code" != 200 ]; then echo "fail HTTP ${code:-000}"; return; fi
  case "$1" in
    */api/health) printf '%s' "$out" | grep -qE '"status":"(healthy|degraded)"' && echo "ok 200" || echo "fail 200 but status=$(printf '%s' "$out" | grep -oE '"status":"[a-z]+"' | head -1)" ;;
    *) echo "ok 200" ;;
  esac
}

mkdir -p "$D"
if [ "${1:-}" = --test ]; then post "Heartbeat (server2): test message" "The CertiFried off-box heartbeat on server2 is installed ($(ts)). It checks the server from outside every 5 min and posts here if it is unreachable for ~10 min."; exit 0; fi
read -r fails alerted 2>/dev/null < "$STATE" || { fails=0; alerted=0; }
h=$(check "$URL_HEALTH"); s=$(check "$URL_STATUS")
if [ "${h%% *}" = ok ] && [ "${s%% *}" = ok ]; then
  if [ "$alerted" = 1 ]; then post "Heartbeat (server2): CertiFried server reachable again" "Checked from server2 at $(ts): health ${h#* }, status page ${s#* }."; fi
  [ "$(date -u +%H%M)" -ge 1200 ] && [ "$(date -u +%H%M)" -lt 1205 ] && log "still watching: health ${h#* }, status ${s#* }"
  echo "0 0" > "$STATE"
  exit 0
fi
fails=$((fails + 1))
log "check failed ($fails in a row): health=[$h] status=[$s]"
if [ "$fails" -ge "$FAILS_TO_ALERT" ] && [ "$alerted" != 1 ]; then
  post "Heartbeat (server2): CertiFried server looks DOWN from outside" "$fails checks in a row from server2 (about $((fails * 5)) min): certifriedmultitool.com/api/health -> ${h}; status.certifriedmultitool.com -> ${s}. Every on-server monitor may be down with it. Check the OVH panel / ssh death@server.certifriedmultitool.com."
  alerted=1
fi
echo "$fails $alerted" > "$STATE"
