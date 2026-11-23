#!/bin/bash
# Hourly (death's crontab). Loki has time-based retention only (30 days); this adds the size cap.
# While /home/death/logging/data/loki is over LOKI_CAP_GB it asks Loki's delete API to drop everything older
# than a shrinking window (21, 14, 7, 3 days), one step per run, and logs "over cap" so the LokiSizeGuard alert fires.
set -u
CAP_GB=${LOKI_CAP_GB:-20}
DATA=/home/death/logging/data/loki
LOG=/home/death/logging/state/size-guard.log
STEP_FILE=/home/death/logging/state/size-guard.step
LOKI=${LOKI_URL:-http://127.0.0.1:3100}

used=$(du -sb "$DATA" 2>/dev/null | awk '{print $1}')
used=${used:-0}
cap=$((CAP_GB * 1024 * 1024 * 1024))
now=$(date -u +%s)

if [ "$used" -le "$cap" ]; then
    # back under the cap: reset the window once usage is below 80%
    if [ -f "$STEP_FILE" ] && [ "$used" -lt $((cap * 8 / 10)) ]; then
        printf 'ts=%s msg="under cap, window reset" used_bytes=%s cap_bytes=%s\n' "$(date -u +%FT%TZ)" "$used" "$cap" >> "$LOG"
        rm -f /home/death/logging/state/size-guard.step
    fi
    exit 0
fi

step=$(cat "$STEP_FILE" 2>/dev/null || echo 0)
windows=(21 14 7 3)
[ "$step" -ge "${#windows[@]}" ] && step=$(( ${#windows[@]} - 1 ))
days=${windows[$step]}
end=$((now - days * 86400))
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -G "$LOKI/loki/api/v1/delete" \
    --data-urlencode 'query={host="server"}' --data-urlencode "start=0" --data-urlencode "end=$end")
printf 'ts=%s msg="over cap" used_bytes=%s cap_bytes=%s delete_older_than_days=%s delete_status=%s\n' \
    "$(date -u +%FT%TZ)" "$used" "$cap" "$days" "$code" >> "$LOG"
echo $((step + 1)) > "$STEP_FILE"
