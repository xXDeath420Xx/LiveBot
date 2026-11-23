#!/usr/bin/env bash
# scripts/ci/staging-e2e.sh [TREE]: the Playwright browser smoke of STAGING (tests/e2e-staging/), run by
# scripts/deploy.sh after each staging deploy, on the server as death.
#  - Runs in the official Playwright container (the host OS has no Playwright browser build), image pinned to the
#    @playwright/test version in package-lock.json, with the staging tree's own node_modules mounted read-only.
#  - Target: https://staging.certifriedmultitool.com through Cloudflare, with basic auth read from
#    ~/.config/cf-staging/basic-auth (600; the same "user: / password:" lines as /root/staging-basic-auth.txt,
#    copied there by /home/death/migration/root-pending/ci-renovate.sh). The credentials go to the container
#    through a 600 env file and are never printed.
#  - Until that file exists it tests the staging origin http://127.0.0.1:13001 directly and says so.
# Exit 0 = passed. CF_STAGING_E2E=0 skips it (emergencies only; deploy.sh logs the skip).
set -Eeuo pipefail
TREE="${1:-/srv/staging/certifried}"
CREDS="${CF_STAGING_CREDS:-$HOME/.config/cf-staging/basic-auth}"
[ "${CF_STAGING_E2E:-1}" = 0 ] && { echo "staging-e2e: SKIPPED (CF_STAGING_E2E=0)"; exit 0; }
command -v docker >/dev/null || { echo "staging-e2e: docker not available"; exit 1; }
v="$(jq -r '.packages["node_modules/@playwright/test"].version // empty' "$TREE/package-lock.json")"
[ -n "$v" ] || { echo "staging-e2e: @playwright/test not in $TREE/package-lock.json"; exit 1; }
[ -d "$TREE/node_modules/@playwright/test" ] || { echo "staging-e2e: $TREE/node_modules has no @playwright/test (npm ci)"; exit 1; }
image="mcr.microsoft.com/playwright:v$v-noble"

envf="$(mktemp)"; chmod 600 "$envf"; trap 'rm -f "$envf"' EXIT
if [ -r "$CREDS" ]; then
    { echo "STAGING_URL=${STAGING_URL:-https://staging.certifriedmultitool.com}"
      awk '/^user:/{print "STAGING_USER=" $2} /^password:/{print "STAGING_PASSWORD=" $2}' "$CREDS"; } > "$envf"
    grep -q '^STAGING_PASSWORD=.' "$envf" || { echo "staging-e2e: $CREDS has no password line"; exit 1; }
    echo "staging-e2e: https://staging.certifriedmultitool.com (basic auth from $CREDS), Playwright $v"
else
    { echo "STAGING_URL=http://127.0.0.1:13001"; } > "$envf"
    echo "staging-e2e: NOTE: $CREDS missing (root-pending/ci-renovate.sh copies it); testing the origin http://127.0.0.1:13001 directly, Playwright $v"
fi
docker image inspect "$image" >/dev/null 2>&1 || docker pull -q "$image" >/dev/null
# --network host: reach the loopback origin and Cloudflare; --ipc=host: Chromium's shared memory (Playwright docs)
exec docker run --rm --init --network host --ipc=host --user "$(id -u):$(id -g)" \
    --cpus=2 --memory=3g --env-file "$envf" -e HOME=/tmp -e PW_OUTPUT_DIR=/tmp/out \
    -v "$TREE:/app:ro" -w /app "$image" \
    node node_modules/@playwright/test/cli.js test -c tests/e2e-staging/playwright.config.mjs
