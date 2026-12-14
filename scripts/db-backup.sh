#!/bin/bash
# Weekly local database dump (death's crontab, Sundays 03:00 UTC). Keeps the newest 4 in backups/.
#
# This copy never leaves the server (the workstation pull's files and system archives skip backups/), so it is not encrypted;
# it is what the monthly restore drill restores (jobs/restore-drill.js, which runs as the bot user: the file is
# mode 0640, group certifried through the folder's setgid bit).
# Credentials: DB_USER / DB_PASSWORD / DB_NAME are read from .env by a small parser (never sourced) into a 0600
# option file on tmpfs, passed with --defaults-extra-file and removed on exit: never in argv (ps) or the log.
# The dump is written to a .partial file and renamed only after gzip -t and the "Dump completed" marker check,
# so the drill never picks up a half-written dump.
set -euo pipefail
umask 027

BACKUP_DIR="/home/death/CertiFriedUtility/backups"
ENV_FILE="/home/death/CertiFriedUtility/.env"
MAX_BACKUPS=4

CNF=$(mktemp /dev/shm/cfdbbk.XXXXXX)
PART=""
cleanup() { rm -f "$CNF"; [ -n "$PART" ] && rm -f "$PART"; return 0; }
trap cleanup EXIT

DB_NAME=$(python3 -I - "$CNF" "$ENV_FILE" <<'PY'
import re, sys
cnf, envfile = sys.argv[1], sys.argv[2]
want = {'DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'}
v = {}
for line in open(envfile, encoding='utf-8', errors='replace'):
    m = re.match(r'^\s*(?:export\s+)?(DB_[A-Z_]+)\s*=\s*(.*?)\s*$', line)
    if m and m.group(1) in want:
        val = m.group(2)
        if len(val) >= 2 and val[0] == val[-1] and val[0] in '"\'':
            val = val[1:-1]
        v[m.group(1)] = val
missing = sorted({'DB_USER', 'DB_PASSWORD', 'DB_NAME'} - set(v))
if missing:
    sys.stderr.write('db-backup: .env is missing ' + ', '.join(missing) + '\n'); sys.exit(3)
esc = lambda s: s.replace('\\', '\\\\').replace('"', '\\"')
with open(cnf, 'w') as f:
    f.write('[client]\nhost="%s"\nuser="%s"\npassword="%s"\n' % (esc(v.get('DB_HOST') or '127.0.0.1'), esc(v['DB_USER']), esc(v['DB_PASSWORD'])))
print(v['DB_NAME'])
PY
)
[[ "$DB_NAME" =~ ^[A-Za-z0-9_]+$ ]] || { echo "[DB Backup] DB_NAME in .env looks wrong; not running" >&2; exit 1; }

DATE=$(date +%Y-%m-%d_%H%M)
FILENAME="db_backup_${DATE}.sql.gz"
PART="${BACKUP_DIR}/.${FILENAME}.partial"

echo "[DB Backup] Starting dump of ${DB_NAME} at $(date)"
nice -n 10 ionice -c2 -n7 mysqldump --defaults-extra-file="$CNF" \
    --single-transaction --quick --lock-tables=false \
    --routines --triggers --events --hex-blob --default-character-set=utf8mb4 \
    "$DB_NAME" | gzip > "$PART"

gzip -t "$PART"
gzip -dc "$PART" | tail -n 1 | grep -q '^-- Dump completed' || { echo "[DB Backup] dump has no completion marker; discarded" >&2; exit 1; }
mv -f "$PART" "${BACKUP_DIR}/${FILENAME}"
PART=""

SIZE=$(du -sh "${BACKUP_DIR}/${FILENAME}" | cut -f1)
echo "[DB Backup] Created ${FILENAME} (${SIZE})"

# Prune old backups (keep the newest MAX_BACKUPS); names are fixed-format, matched literally
cd "$BACKUP_DIR"
ls -1t db_backup_*.sql.gz 2>/dev/null | tail -n +$((MAX_BACKUPS + 1)) | while read -r OLD; do
    [[ "$OLD" =~ ^db_backup_[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{4}\.sql\.gz$ ]] || continue
    echo "[DB Backup] Pruning old backup: ${OLD}"
    rm -f -- "${BACKUP_DIR}/${OLD}"
done

TOTAL=$(ls -1 db_backup_*.sql.gz 2>/dev/null | wc -l)
echo "[DB Backup] Done. ${TOTAL} backup(s) retained."
