#!/usr/bin/env bash
# scripts/renovate/run.sh [--dry-run]: one self-hosted Renovate run against the private Forgejo, as death.
# Scheduled by death's crontab (daily 04:10 UTC; scripts/renovate/config.cjs only opens PRs on Mondays, the other
# runs rebase open PRs and refresh the dashboard issue). Renovate runs in its official container (the image needs
# Node 24; production stays on Node 22), pinned below to a release older than 14 days.
# Token: ~/.config/renovate/forgejo-token (600), the Forgejo user renovate-bot (created by
# /home/death/migration/root-pending/ci-renovate.sh). It reaches the container through a 600 env file, never argv.
#   --dry-run   log what it would do, change nothing (CF_RENOVATE_TOKEN_FILE may point at another read token)
# Log: ~/cf-deploy/logs/renovate.log (last run) and renovate-runs.log (one line per run).
set -Eeuo pipefail
IMAGE=ghcr.io/renovatebot/renovate:44.221.1-full   # released 2026-11-05
HERE="$(cd "$(dirname "$0")" && pwd)"
TOKEN_FILE="${CF_RENOVATE_TOKEN_FILE:-$HOME/.config/renovate/forgejo-token}"
CACHE="$HOME/.cache/cf-renovate"
LOGDIR="$HOME/cf-deploy/logs"
dry=""; [ "${1:-}" = --dry-run ] && dry="${CF_RENOVATE_DRY:-full}"   # full | lookup (lookup needs no issue access)
mkdir -p "$CACHE" "$LOGDIR"
[ -r "$TOKEN_FILE" ] || { echo "renovate: no token at $TOKEN_FILE (run root-pending/ci-renovate.sh)"; exit 1; }
[ "$(stat -c %a "$TOKEN_FILE")" = 600 ] || { echo "renovate: $TOKEN_FILE must be mode 600"; exit 1; }
exec 9>"$CACHE/.lock"; flock -n 9 || { echo "renovate: another run is in progress"; exit 0; }

envf="$(mktemp)"; chmod 600 "$envf"; trap 'rm -f "$envf"' EXIT
{ printf 'RENOVATE_TOKEN=%s\n' "$(tr -d '\n\r ' < "$TOKEN_FILE")"
  printf 'RENOVATE_CONFIG_FILE=/config/config.cjs\nRENOVATE_BASE_DIR=/cache\nLOG_LEVEL=%s\n' "${LOG_LEVEL:-info}"
  # a dry run reads no issues (so a repo-only read token works) and writes nothing
  if [ -n "$dry" ]; then printf 'RENOVATE_DRY_RUN=%s\nRENOVATE_DEPENDENCY_DASHBOARD=false\n' "$dry"; fi; } > "$envf"

t0=$(date +%s); rc=0
docker run --rm --network host --user "$(id -u):$(id -g)" --cpus=2 --memory=4g \
    --env-file "$envf" -e HOME=/cache/home \
    -v "$HERE/config.cjs:/config/config.cjs:ro" -v "$HERE/small-packages.cjs:/config/small-packages.cjs:ro" -v "$CACHE:/cache" \
    "$IMAGE" > "$LOGDIR/renovate.log" 2>&1 || rc=$?
summary="$(grep -cE 'ERROR|FATAL' "$LOGDIR/renovate.log" || true) error line(s)"
printf '%s rc=%s %ss %s%s\n' "$(date -u +%FT%TZ)" "$rc" "$(( $(date +%s) - t0 ))" "$summary" "${dry:+ (dry run)}" >> "$LOGDIR/renovate-runs.log"
tail -n 1 "$LOGDIR/renovate-runs.log"
exit $rc
