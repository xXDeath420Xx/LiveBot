#!/bin/bash
# Every minute (death's crontab): one logfmt line with the Postfix queue size, for the MailQueueGrowing log alert.
# Source: the node_exporter textfile written by the monitoring collector (world-readable), so no root and no postqueue.
set -u
PROM=/var/lib/prometheus/node-exporter/certifried_mailq.prom
OUT=/home/death/logging/state/mailq.log
[ -r "$PROM" ] || exit 0
total=$(awk '$1=="postfix_queue_messages_total"{print $2}' "$PROM")
deferred=$(awk '$1=="postfix_queue_messages{queue=\"deferred\"}"{print $2}' "$PROM")
active=$(awk '$1=="postfix_queue_messages{queue=\"active\"}"{print $2}' "$PROM")
printf 'ts=%s total=%s deferred=%s active=%s\n' "$(date -u +%FT%TZ)" "${total:-0}" "${deferred:-0}" "${active:-0}" >> "$OUT"
# keep it small: Alloy follows the rename (copy-truncate would lose lines)
if [ "$(stat -c %s "$OUT")" -gt 1048576 ]; then mv -f /home/death/logging/state/mailq.log /home/death/logging/state/mailq.log.1; fi
