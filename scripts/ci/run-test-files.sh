#!/usr/bin/env bash
# scripts/ci/run-test-files.sh LIST [TIMEOUT_S] [LANES]: run each test file named in LIST (one per line, # comments ok) on
# its own with node --test, so a hang or a leaked timer in one file cannot stall or poison the others.
# Prints one line per file and a summary; exits 1 if any file failed or timed out. The runner's own limit ends a little before
# TIMEOUT_S, so that a file that hangs still says in which test.
#
# LANES > 1 runs that many files at a time, taken from the list in order (so put the slowest first). Lane 1 uses $DB_NAME;
# every other lane gets its own copy of it ($DB_NAME_2, _3 ...) and its own TMPDIR, so no file can meet another's rows.
# Throwaway CI database only: the copies need the grant scripts/ci/ci-mariadb.sh gives.
set -uo pipefail
list="$1"; per="${2:-180}"; lanes="${3:-1}"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
sed 's/#.*//' "$list" | awk 'NF { print $1 }' > "$W/queue"
: > "$W/passed"; : > "$W/failed"
export W per

next_file() { ( flock 9; head -n 1 "$W/queue"; sed -i 1d "$W/queue" ) 9> "$W/queue.lock"; }

run_file() {
    local f="$1" t0 out rc dt why=""
    t0=$(date +%s)
    out="$(timeout -k 10 "$per" node --import ./tests/fixtures/flush-before-exit.js --test --test-force-exit --test-timeout=$(( per > 30 ? per * 1000 - 15000 : per * 1000 )) --test-reporter=tap "$f" 2>&1 < /dev/null)"; rc=$?
    dt=$(( $(date +%s) - t0 ))
    # A file listed under its own path produced no tests: it crashed while loading (scripts/ci/tap-empty-files.mjs).
    if [ $rc = 0 ] && grep -aqE '^(not ok|ok) [0-9]+ - tests/[^ ]+\.test\.m?js' <<<"$out"; then rc=1; why="ran no tests (crashed while loading?)"; fi
    if [ $rc = 0 ]; then echo "$f" >> "$W/passed"; echo "ok    ${dt}s $f"; return; fi
    echo "$f" >> "$W/failed"
    [ -n "$why" ] || { [ $rc = 124 ] && why="TIMEOUT after ${per}s" || why="exit $rc"; }
    echo "FAIL  ${dt}s $f ($why)"
    # Every failing check with the message under it: they are nested, and a long message starts on the line after "error: |-".
    grep -aE -A 18 '^ *not ok' <<<"$out" | grep -avE '^ *(duration_ms:|type:|location:|---|\.\.\.|# Subtest|ok [0-9])|^--$' | head -n 70 | sed 's/^/      /'
    grep -aE '^# (tests|pass|fail)|Uncaught|Cannot find' <<<"$out" | head -n 8 | sed 's/^/      /'
}

lane() { # $1: 1..LANES
    local f
    if [ "$1" -gt 1 ]; then export DB_NAME="${DB_NAME}_$1"; fi
    export TMPDIR="$W/tmp$1"; mkdir -p "$TMPDIR"
    while f="$(next_file)"; [ -n "$f" ]; do
        run_file "$f" > "$W/out$1"
        ( flock 8; cat "$W/out$1" ) 8> "$W/print.lock"      # one file's lines stay together
    done
}

if [ "$lanes" -gt 1 ]; then
    [ "${CF_CI_SCRATCH_DB:-}" = 1 ] || { echo "run-test-files: lanes copy \$DB_NAME; set CF_CI_SCRATCH_DB=1 (throwaway database only)"; exit 2; }
    db() { MYSQL_PWD="$DB_PASSWORD" "$@" -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER"; }
    t0=$(date +%s)
    MYSQL_PWD="$DB_PASSWORD" mariadb-dump -h "$DB_HOST" -P "${DB_PORT:-3306}" -u "$DB_USER" --no-tablespaces --single-transaction --routines --triggers --events "$DB_NAME" > "$W/dump.sql" \
        || { echo "run-test-files: could not copy $DB_NAME"; exit 1; }
    for i in $(seq 2 "$lanes"); do
        ( db mariadb <<<"CREATE DATABASE \`${DB_NAME}_$i\`" && { echo "USE \`${DB_NAME}_$i\`;"; cat "$W/dump.sql"; } | db mariadb ) || echo "$i" >> "$W/uncopied" &
    done
    wait
    [ ! -s "$W/uncopied" ] || { echo "run-test-files: could not make the copy for lane $(xargs < "$W/uncopied")"; exit 1; }
    echo "lanes: $lanes, $((lanes - 1)) database copies in $(( $(date +%s) - t0 ))s"
fi
for i in $(seq 1 "$lanes"); do lane "$i" & done
wait
pass=$(wc -l < "$W/passed"); fail=$(wc -l < "$W/failed")
echo "files: $pass passed, $fail failed"
[ "$fail" = 0 ] || { sed 's/^/failed: /' "$W/failed"; exit 1; }
[ -z "$(cat "$W/queue")" ] || { echo "run-test-files: files left over:"; cat "$W/queue"; exit 1; }
