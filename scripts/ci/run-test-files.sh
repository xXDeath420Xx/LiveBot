#!/usr/bin/env bash
# scripts/ci/run-test-files.sh LIST [TIMEOUT_S]: run each test file named in LIST (one per line, # comments ok) on
# its own with node --test, so a hang or a leaked timer in one file cannot stall or poison the others.
# Prints one line per file and a summary; exits 1 if any file failed or timed out.
set -uo pipefail
list="$1"; per="${2:-180}"
pass=0; fail=0; failed=()
while read -r f; do
    f="${f%%#*}"; f="$(echo "$f" | xargs)"; [ -n "$f" ] || continue
    t0=$(date +%s)
    out="$(timeout -k 10 "$per" node --import ./tests/fixtures/flush-before-exit.js --test --test-force-exit --test-timeout=120000 --test-reporter=tap "$f" 2>&1)"; rc=$?
    dt=$(( $(date +%s) - t0 ))
    why=""
    # A file listed under its own path produced no tests: it crashed while loading (scripts/ci/tap-empty-files.mjs).
    if [ $rc = 0 ] && grep -aqE '^(not ok|ok) [0-9]+ - tests/[^ ]+\.test\.m?js' <<<"$out"; then rc=1; why="ran no tests (crashed while loading?)"; fi
    if [ $rc = 0 ]; then pass=$((pass+1)); echo "ok    ${dt}s $f"
    else
        fail=$((fail+1)); failed+=("$f")
        [ -n "$why" ] || { [ $rc = 124 ] && why="TIMEOUT after ${per}s" || why="exit $rc"; }
        echo "FAIL  ${dt}s $f ($why)"
        grep -aE '^not ok|^# (tests|pass|fail)|Error|error:' <<<"$out" | grep -av '^ok' | head -n 12 | sed 's/^/      /'
    fi
done < "$list"
echo "files: $pass passed, $fail failed"
[ $fail = 0 ] || { printf 'failed: %s\n' "${failed[@]}"; exit 1; }
