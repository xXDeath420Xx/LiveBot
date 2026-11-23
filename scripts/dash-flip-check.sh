#!/usr/bin/env bash
# scripts/dash-flip-check.sh [SINCE_ISO] [ROUTES]: may cf-edge send more dashboard routes to cf-dashboard (CF_EDGE_DASH_ROUTES)?
# Reliability phases 2 and 3. Refuses (exit 1) while:
#   - the shadow comparison (logs/edge-shadow.log, written by cf-edge from real traffic) shows any answer from
#     cf-dashboard that failed where the bot process answered: outcome status|error|timeout|refused since SINCE
#     (default: the last 24 h);
#   - or cf-dashboard logged errors in that time;
#   - or there is too little evidence: fewer than 20 real shadow matches AND no clean synthetic run
#     (logs/dash-synthetic.log, scripts/ci/dash-synthetic-compare.mjs on staging) of the commit production runs.
#     A synthetic run is clean when it has no status|error|timeout|redirect outcome; with ROUTES ("/manage,/api"),
#     each of those prefixes ("*" = all) also needs at least one synthetic match.
# Prints the offending path templates.
set -euo pipefail
cd "$(dirname "$0")/.."
since="${1:-$(date -u -d '24 hours ago' +%FT%TZ)}"
routes="${2:-}"
log=logs/edge-shadow.log
syn=logs/dash-synthetic.log
bad=0
real_matches=0
if [ -f "$log" ]; then
    out="$(jq -r --arg s "$since" 'select(.at >= $s) | select(.outcome | test("^(status|error|timeout|refused)$")) | "\(.outcome) \(.path) bot=\(.primary.status) dash=\(.shadow.status // "-")"' "$log" | sort | uniq -c | sort -rn)"
    if [ -n "$out" ]; then echo "shadow mismatches since $since:"; echo "$out"; bad=1; fi
    echo "shadow outcomes since $since: $(jq -r --arg s "$since" 'select(.at >= $s) | .outcome' "$log" | sort | uniq -c | tr '\n' ' ')"
    real_matches="$(jq -r --arg s "$since" 'select(.at >= $s and .outcome == "match") | 1' "$log" | wc -l)"
else
    echo "no real shadow log yet ($log)"
fi

prod_sha="$(git rev-parse "$(git tag -l 'prod-*' --sort=-creatordate | head -1)^{commit}" 2>/dev/null || true)"
syn_ok=0
if [ -f "$syn" ] && [ -n "$prod_sha" ]; then
    n="$(jq -r --arg h "$prod_sha" 'select(.sha == $h) | 1' "$syn" | wc -l)"
    if [ "$n" -gt 0 ]; then
        sbad="$(jq -r --arg h "$prod_sha" 'select(.sha == $h) | select(.outcome | test("^(status|error|timeout|redirect)$")) | "\(.outcome) \(.path) bot=\(.primary.status) dash=\(.shadow.status // "-")"' "$syn" | sort | uniq -c | sort -rn)"
        echo "synthetic outcomes at ${prod_sha:0:7}: $(jq -r --arg h "$prod_sha" 'select(.sha == $h) | .outcome' "$syn" | sort | uniq -c | tr '\n' ' ')"
        if [ -n "$sbad" ]; then echo "synthetic mismatches at ${prod_sha:0:7}:"; echo "$sbad"; bad=1; else syn_ok=1; fi
        if [ -n "$routes" ] && [ $syn_ok = 1 ]; then
            IFS=',' read -ra pre <<<"$routes"
            for p in "${pre[@]}"; do
                [ "$p" = '*' ] && p=/
                m="$(jq -r --arg h "$prod_sha" --arg p "$p" 'select(.sha == $h and .outcome == "match" and (.path | startswith($p))) | 1' "$syn" | wc -l)"
                [ "$m" -gt 0 ] || { echo "no synthetic match for $p at ${prod_sha:0:7}"; bad=1; }
            done
        fi
    else
        echo "no synthetic run of the production commit ${prod_sha:0:7} ($syn)"
    fi
fi
if [ "$real_matches" -lt 20 ] && [ $syn_ok = 0 ]; then
    echo "too little evidence: $real_matches real shadow match(es) and no clean synthetic run of ${prod_sha:0:7}"; bad=1
fi

errs="$(find logs/dashboard -name 'error-*.log' -newermt "$since" -exec grep -h '\[ERROR\]' {} + 2>/dev/null | wc -l)"
if [ "$errs" -gt 0 ]; then echo "cf-dashboard logged $errs error line(s) since $since (logs/dashboard/error-*.log)"; bad=1; fi
[ $bad = 0 ] && echo "OK to move more routes to cf-dashboard" || echo "NOT OK: fix the above first"
exit $bad
