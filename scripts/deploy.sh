#!/usr/bin/env bash
# scripts/deploy.sh: the ONLY way CertiFried changes reach production (2026-11-21). See AGENTS.md.
#
#   scripts/deploy.sh ship -m "message" PATH...   commit PATHs (secret gate first), push to Forgejo, wait for EVERY CI
#                                                  job (secret scan, DB-free tests + dependency check, DB from scratch +
#                                                  DB tests + boot test), deploy that commit to staging, smoke-check it
#                                                  (curl checks + the Playwright browser smoke, scripts/ci/staging-e2e.sh)
#                                                  and post the staging/smoke commit status
#   scripts/deploy.sh ship -m "message" --all     same, committing every change in the tree (only if they are all yours)
#   scripts/deploy.sh staging [REF]               deploy REF (default HEAD) to staging + smoke checks
#   scripts/deploy.sh promote [REF]               production = REF: needs green CI + a passed staging smoke for REF,
#                                                  a clean tree at REF, no foreign lock, a quiet window; tags prod-*,
#                                                  restarts only the affected apps, waits for health + all bots
#   scripts/deploy.sh rollback [TAG]              production back to the previous prod-* tag (or TAG) at once
#                                                  (a forward "rollback" commit on main; no quiet-window wait)
#   scripts/deploy.sh status                      prod tag, HEAD, CI state, staging state
#   scripts/deploy.sh staging-migrate [--dry-run] apply (or list) the pending migrations on the STAGING database only;
#                                                  staging_deploy runs this before it restarts staging
#   scripts/deploy.sh ci [REF]                    wait for CI on REF and print the result
#   scripts/deploy.sh train                       deploy train (2026-11-22): fast-forward to Forgejo main, wait for its CI,
#                                                  stage it if no staging run passed it yet, then promote it. Promotes
#                                                  everything shipped since the last prod-* tag in ONE restart. Agents
#                                                  may just `ship` and leave promoting to the next train (one at a time:
#                                                  a second train started meanwhile exits at once)
#   scripts/deploy.sh prod-migrate [--dry-run]    apply (or list) production's pending .js migrations above
#                                                  CF_STAGING_MIGRATE_AFTER (promote refuses while any are pending)
# Locks: promote/rollback/prod-migrate create $LOCKDIR/LOCK.prod-switch atomically (noclobber = O_EXCL, under a flock
#        guard; a lock whose deploy.sh pid is gone is cleared). Staging deploys queue on $STATE/staging.lock (flock,
#        freed when the holder dies; holder in $STATE/staging.owner). Trains: $STATE/train.lock.
# Env: CF_DEPLOY_FORCE_QUIET=1 skips the quiet-window wait for promote (owner-approved hotfix only).
#      CF_DEPLOY_STAGING_WAIT (s, default 1800): how long a staging deploy waits in the queue.
#      CF_DEPLOY_RESTAGE=1: stage again although the commit already passed staging.
#      CF_DEPLOY_ALLOW_PENDING_MIGRATIONS=1: promote although production has unapplied migrations (owner only).
#      CF_TRAIN_ROUNDS (default 4): how often a train starts over when main moves while it waits.
#      CF_STAGING_MIGRATE_AFTER (default 477): staging applies unrecorded .js migrations numbered above this.
#      CF_DEPLOY_CI_TIMEOUT (s, default 3600: the DB job adds ~10 min and the runner runs one job at a time), CF_DEPLOY_QUIET_TIMEOUT (s, default 7200; promote waits for quiet).
set -Eeuo pipefail
umask 002
export LC_ALL=C.UTF-8 GIT_TERMINAL_PROMPT=0

PROD=/home/death/CertiFriedUtility
STAGING=/srv/staging/certifried
STATE=/home/death/cf-deploy
TOOLKIT=/home/death/migration
LOCKDIR=$TOOLKIT/state
API=http://127.0.0.1:3300/api/v1
REPO=certifried/CertiFriedUtility
NODE_PROD_DEFAULT=v22.23.5
# directories with their own package-lock.json that the running apps load modules from
NPM_DIRS=". dashboard stream-relay cf-jellyfin"
NPM_DIRS_LOCKS="package-lock.json dashboard/package-lock.json stream-relay/package-lock.json cf-jellyfin/package-lock.json"
# paths the running apps write (owned/writable by the app user; everything else is read-only code)
RUNTIME_DIRS="logs data dashboard/data dashboard/public/api temp_audio uploads transcripts backups archives tmp sounds/default cf-jellyfin/data .secrets"
mkdir -p "$STATE/staging-ok" "$STATE/logs"
LOG="$STATE/logs/deploy.log"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG" >&2; }
die() { log "deploy: ERROR: $*"; exit 1; }
g() { git -C "$PROD" "$@"; }
token() { cat "$HOME/.config/forgejo/token"; }
api() { curl -fsS -H "Authorization: token $(token)" "$API$1"; }

node_bin() { # node for tooling (scan-check etc.)
    for d in /opt/nvm/versions/node/$NODE_PROD_DEFAULT/bin /opt/nvm/versions/node/v20.20.0/bin "$HOME/.nvm/versions/node/v20.20.0/bin"; do
        [ -x "$d/node" ] && { echo "$d"; return; }
    done; die "no node found"
}
export PATH="$(node_bin):$HOME/.local/bin:$PATH"

# pm2 for production: the certifried app user (after the 2026-11 switch) or death's own pm2 (before)
pm2c() {
    if id certifried >/dev/null 2>&1 && [ -x /usr/local/bin/cf-pm2 ] && [ -f /var/lib/certifried/.pm2/dump.pm2 ]; then
        sudo -n -u certifried /usr/local/bin/cf-pm2 "$@"
    else
        /usr/local/bin/pm2 "$@"     # death's own pm2 (symlink to the default node's pm2)
    fi
}

# ---------------------------------------------------------------- checks
resolve() { g rev-parse --verify "${1:-HEAD}^{commit}"; }
ci_state() { # success|failure|cancelled|running|none, from the "CI / ..." commit statuses of sha $1
    # Statuses, not action tasks: Forgejo posts a pending status for EVERY job when the run is created, while a task
    # appears only when a job starts (one at a time), so "all tasks green" was true after the first job (2026-11-21).
    api "/repos/$REPO/commits/$1/statuses?limit=100" | jq -r '
        [.[]? | select(.context | startswith("CI / "))] | group_by(.context) | map(max_by(.id)) as $s
        | if ($s|length)==0 then "none"
          elif any($s[]; (.status=="failure" or .status=="error") and ((.description // "") | test("cancel"; "i") | not)) then "failure"
          elif any($s[]; .status=="failure" or .status=="error") then "cancelled"
          elif all($s[]; .status=="success") then "success" else "running" end'
}
wait_ci() {
    local sha="$1" t0 st d use="$1"; t0=$(date +%s)
    while :; do
        st="$(ci_state "$use")"
        # Forgejo cancels a commit's runs when the next push arrives, or makes none at all (2026-11-21: 3a40adc,
        # b6e1236, 1b27a80). Then wait on the newest later main commit that contains this one and has runs.
        if { [ "$st" = cancelled ] || { [ "$st" = none ] && [ $(( $(date +%s) - t0 )) -ge 180 ]; }; } && [ "$use" = "$sha" ]; then
            g fetch -q origin main 2>/dev/null || true
            for d in $(g rev-list --ancestry-path "$sha..origin/main" 2>/dev/null); do
                case "$(ci_state "$d")" in none|cancelled) continue ;; esac
                { use="$d"; log "CI for ${sha:0:7} is $st (superseded by a newer push); using the run of ${d:0:7}, which contains it"; break; }
            done
            st="$(ci_state "$use")"
        fi
        case "$st" in
            cancelled) use="$sha" ;;   # that later run was cancelled too: look again next round
            success) log "CI green for ${sha:0:7}${use:+$([ "$use" != "$sha" ] && echo " (run of ${use:0:7})")}"; return 0 ;;
            failure) die "CI FAILED for ${sha:0:7}: https://git.certifriedmultitool.com/$REPO/actions" ;;
        esac
        [ $(( $(date +%s) - t0 )) -lt "${CF_DEPLOY_CI_TIMEOUT:-3600}" ] || die "CI did not finish for ${sha:0:7} (state $st)"
        sleep 15
    done
}
foreign_locks() { find "$LOCKDIR" -maxdepth 1 -name 'LOCK.*' ! -name 'LOCK.prod-switch' ! -name '*.guard' -printf '%f\n' 2>/dev/null; }
# lock_create FILE TEXT: create FILE atomically (noclobber opens it with O_EXCL, so two promotes started together cannot
# both win, as the old check-then-write could). Serialised by a flock guard so clearing a stale lock cannot race. A lock
# whose "pid N" is no longer a running deploy.sh (killed with -9, host rebooted) is cleared and taken. rc 1 = held.
lock_create() {
    local f="$1" text="$2" gfd pid cmd rc=1
    exec {gfd}>>"$f.guard"
    flock -w 30 "$gfd" || { exec {gfd}>&-; return 1; }
    if ( set -o noclobber; printf '%s\n' "$text" > "$f" ) 2>/dev/null; then rc=0
    else
        pid="$(sed -n 's/.* pid \([0-9][0-9]*\) .*/\1/p' "$f" 2>/dev/null | head -1)"
        # (not `tr | grep -q`: under pipefail grep's early exit can SIGPIPE tr and make a live holder look dead)
        cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
        if [ -n "$pid" ] && [[ "$cmd" != *deploy.sh* ]]; then
            log "clearing a stale $(basename "$f") (pid $pid is gone): $(head -c 200 "$f")"
            rm -f "$f"
            ( set -o noclobber; printf '%s\n' "$text" > "$f" ) 2>/dev/null && rc=0
        fi
    fi
    flock -u "$gfd"; exec {gfd}>&-
    return $rc
}
take_prod_lock() {
    local f="$LOCKDIR/LOCK.prod-switch" fl
    fl="$(foreign_locks)"; [ -z "$fl" ] || die "other agents hold locks: $(echo $fl) (see $LOCKDIR)"
    lock_create "$f" "deploy.sh $1 by $(whoami) pid $$ at $(date -u +%FT%TZ)" || die "LOCK.prod-switch already held: $(head -c 300 "$f")"
    trap 'rm -f "'"$f"'"' EXIT
}
# staging_locked [REF]: staging_deploy in the staging queue (flock on $STATE/staging.lock; the kernel frees it when the
# holder exits, so a crashed deploy never blocks the queue). Three agents staging within 6 s (2026-11-22 07:21) now run
# one after another. A commit that passed staging while it waited is not staged again (CF_DEPLOY_RESTAGE=1 forces it).
staging_locked() {
    local fd w="${CF_DEPLOY_STAGING_WAIT:-1800}" sha rc=0
    sha="$(resolve "${1:-HEAD}")"
    exec {fd}>>"$STATE/staging.lock"
    if ! flock -n "$fd"; then
        log "staging: busy ($(head -c 200 "$STATE/staging.owner" 2>/dev/null)); ${sha:0:7} queued, waiting up to ${w}s"
        flock -w "$w" "$fd" || die "staging: still busy after ${w}s; ${sha:0:7} not staged"
    fi
    if [ -e "$STATE/staging-ok/$sha" ] && [ "${CF_DEPLOY_RESTAGE:-0}" != 1 ]; then
        log "staging: ${sha:0:7} already passed staging; not staged again"
    else
        printf 'staging %s pid %s at %s\n' "${sha:0:7}" "$$" "$(date -u +%FT%TZ)" > "$STATE/staging.owner"
        staging_deploy "$sha" || rc=$?
        : > "$STATE/staging.owner"
    fi
    flock -u "$fd"; exec {fd}>&-
    return $rc
}
wait_quiet() {
    [ "${CF_DEPLOY_FORCE_QUIET:-0}" = 1 ] && { log "quiet window SKIPPED (CF_DEPLOY_FORCE_QUIET=1)"; return 0; }
    local t0; t0=$(date +%s)
    until (cd "$TOOLKIT" && source lib.sh && source <(sed -n "/^cf_quiet() {/,/^}/p" 33-group-certifried.sh) && need_quiet && cf_quiet) >>"$LOG" 2>&1; do
        [ $(( $(date +%s) - t0 )) -lt "${CF_DEPLOY_QUIET_TIMEOUT:-7200}" ] || die "no quiet window within ${CF_DEPLOY_QUIET_TIMEOUT:-7200}s"
        log "not quiet (owner live?); waiting 5 min"; sleep 300
    done
    log "quiet window: OK"
}
expected_bots() { cat "$LOCKDIR/certifried.expected-bots" 2>/dev/null || echo 43; }
wait_health() { # production: healthy, main bot + all custom bots connected, DB ok
    local want t0 h; want="$(expected_bots)"; t0=$(date +%s)
    while :; do
        h="$(curl -fsS -m 8 "http://127.0.0.1:$(backend_port)/api/health" 2>/dev/null || curl -fsS -m 8 http://127.0.0.1:3001/api/health 2>/dev/null || true)"
        if jq -e --argjson w "$want" '.status=="healthy" and .gateway.main.status=="connected" and .gateway.customBots==$w and .gateway.allConnected==true and .database.ok==true' <<<"$h" >/dev/null 2>&1; then
            log "production healthy: main + $want custom bots connected ($((want+1)) bots), DB ok"; return 0
        fi
        [ $(( $(date +%s) - t0 )) -lt "${1:-600}" ] || { log "health now: $(jq -c '{status, customBots: .gateway.customBots, disconnected: .gateway.disconnected, db: .database.ok}' <<<"$h" 2>/dev/null || echo 'no answer')"; return 1; }
        sleep 10
    done
}

# frontend/activities (the Discord Activity page, docs/activities.md): dist/ is not in git and the dashboard reads
# dist/manifest.json on every page load, so a change there needs a build, never a restart. Built when anything it is
# made from changed between $2 and $3 (or there is no build yet); its own node_modules are installed when missing.
ACTIVITY_INPUTS="frontend/activities/ frontend/greenhouse/build.mjs frontend/greenhouse/src/fonts/ dashboard/public/css/cf-ui.css"
build_activities() { # $1 tree, $2 old sha (may be empty), $3 new sha, $4 node bin dir
    local t="$1"
    [ -f "$t/frontend/activities/build.mjs" ] || return 0
    if [ -n "$2" ] && [ -f "$t/frontend/activities/dist/manifest.json" ] && git -C "$t" diff --quiet "$2" "$3" -- $ACTIVITY_INPUTS; then return 0; fi
    if [ ! -d "$t/frontend/activities/node_modules" ]; then
        log "frontend/activities: npm ci"
        (cd "$t/frontend/activities" && PATH="$4:$PATH" npm ci --no-audit --no-fund --loglevel=error) >>"$LOG" 2>&1 || return 1
    fi
    log "building frontend/activities (${3:0:7})"
    (cd "$t" && PATH="$4:$PATH" node frontend/activities/build.mjs) >>"$LOG" 2>&1 || return 1
    log "frontend/activities built: $(jq -c '{js, css, built}' "$t/frontend/activities/dist/manifest.json" 2>/dev/null)"
}

# ---------------------------------------------------------------- staging
# Staging migrations (2026-11-22): staging's DB is a scrubbed copy of production taken at refresh time, so a migration
# run on production later (490 on 2026-11-22) never reached it. Before each staging restart, run every unrecorded .js
# migration numbered above CF_STAGING_MIGRATE_AFTER with the repo's runner (migrations/run.js --pending-after), from the
# staging tree so utils/db.js loads STAGING's .env. Guards: the DB_* variables are removed from the environment (dotenv
# never overrides an inherited one); staging's DB_NAME must be set and differ from production's; the runner checks
# SELECT DATABASE() against it before running anything. Production's database is never opened here. 478 and later are
# written to be re-runnable (IF NOT EXISTS, column checks); below that, recording has gaps, so they are never replayed.
STAGING_MIGRATE_AFTER_DEFAULT=477
env_value() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -1 | tr -d "\"'\r"; }
staging_migrate() { # $1 node bin dir, $2 optional --dry-run
    local sdb pdb after out rc=0
    after="${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}"
    [[ "$after" =~ ^[0-9]+$ ]] || { log "staging migrations: CF_STAGING_MIGRATE_AFTER is not a number"; return 1; }
    if ! grep -q -- '--pending-after' "$STAGING/migrations/run.js" 2>/dev/null; then
        log "staging migrations: the runner in this commit has no batch mode; skipped"; return 0
    fi
    sdb="$(env_value "$STAGING/.env" DB_NAME)"; pdb="$(env_value "$PROD/.env" DB_NAME)"
    [ -n "$sdb" ] || { log "staging migrations: no DB_NAME in $STAGING/.env; REFUSED"; return 1; }
    { [ -n "$pdb" ] && [ "$sdb" != "$pdb" ]; } || { log "staging migrations: staging's DB_NAME is production's (or production's is unreadable); REFUSED"; return 1; }
    out="$(cd "$STAGING" && env -u DB_HOST -u DB_PORT -u DB_NAME -u DB_USER -u DB_PASSWORD -u DB_SOCKET PATH="$1:$PATH" \
        timeout 600 node migrations/run.js --pending-after="$after" --require-db="$sdb" ${2:-} 2>&1)" || rc=$?
    printf '%s\n' "$out" | sed 's/^/  migrate: /' >> "$LOG"
    if [ $rc = 0 ]; then
        log "staging migrations ($sdb, above $after${2:+, $2}): $(grep -aE '^(No pending|[0-9]+ pending|Applied)' <<<"$out" | tr '\n' ' ')"
    else
        log "staging migrations FAILED (rc $rc): $(tail -n 3 <<<"$out" | tr '\n' ' ')"
    fi
    return $rc
}
staging_deploy() {
    local sha; sha="$(resolve "${1:-HEAD}")"
    [ -d "$STAGING/.git" ] || die "no staging checkout at $STAGING"
    log "staging: deploying ${sha:0:7}"
    git -C "$STAGING" fetch -q origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
    git -C "$STAGING" cat-file -e "$sha^{commit}" 2>/dev/null || die "${sha:0:7} is not on Forgejo yet (push first)"
    local before; before="$(git -C "$STAGING" rev-parse HEAD)"
    git -C "$STAGING" checkout -q -f --detach "$sha"
    # no `git clean`: untracked runtime dirs (temp_audio/, uploads/...) live in the tree. Re-create any that are
    # missing: group cfstaging comes from the setgid tree, 2770 lets the app write them.
    local d; for d in $RUNTIME_DIRS; do [ -d "$STAGING/$d" ] || install -d -m 2770 "$STAGING/$d"; done
    # dependencies: npm ci when the lockfile or the node version changed
    local nv; nv="$(sed -n 's/^CF_NODE_VERSION=//p' /srv/staging/node-version.env 2>/dev/null)"; nv="${nv:-v20.20.0}"
    local stamp; stamp="$nv $(cd "$STAGING" && sha256sum $NPM_DIRS_LOCKS | sha256sum | cut -c1-16)"
    if [ "$(cat "$STAGING/.deploy-npm-stamp" 2>/dev/null)" != "$stamp" ]; then
        log "staging: npm ci (node $nv)"
        ( export PATH="/opt/nvm/versions/node/$nv/bin:$PATH" PUPPETEER_SKIP_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
          for d in $NPM_DIRS; do (cd "$STAGING/$d" && npm ci --no-audit --no-fund --loglevel=error) || exit 1; done ) >>"$LOG" 2>&1 \
            || die "staging npm ci failed (see $LOG)"
        echo "$stamp" > "$STAGING/.deploy-npm-stamp"
    fi
    build_activities "$STAGING" "$before" "$sha" "/opt/nvm/versions/node/$nv/bin" || { log "staging: frontend/activities build FAILED for ${sha:0:7}"; post_status "$sha" failure "frontend/activities build failed"; return 1; }
    staging_migrate "/opt/nvm/versions/node/$nv/bin" || { log "staging: migrations FAILED for ${sha:0:7}"; post_status "$sha" failure "staging migrations failed"; return 1; }
    sudo -n /usr/bin/systemctl reset-failed cf-staging-bot.service 2>/dev/null || true
    sudo -n /usr/bin/systemctl restart cf-staging.target || die "could not restart staging"
    staging_smoke "$sha" || { log "staging: SMOKE FAILED for ${sha:0:7} (was ${before:0:7})"; post_status "$sha" failure "staging smoke failed"; return 1; }
    staging_e2e "$sha" || { log "staging: BROWSER SMOKE FAILED for ${sha:0:7} (see $LOG)"; post_status "$sha" failure "staging browser smoke failed"; return 1; }
    touch "$STATE/staging-ok/$sha"
    post_status "$sha" success "staging smoke + browser smoke passed"
    log "staging: ${sha:0:7} passed smoke checks"
}
# commit status "staging/smoke" on Forgejo: branch protection on main needs it to merge a PR (Renovate)
post_status() {
    curl -fsS -o /dev/null -m 15 -X POST -H "Authorization: token $(token)" -H 'Content-Type: application/json' \
        "$API/repos/$REPO/statuses/$1" -d "$(jq -nc --arg s "$2" --arg d "$3" '{state:$s, context:"staging/smoke", description:$d}')" \
        || log "WARN: could not post the staging/smoke status for ${1:0:7}"
}
# Playwright browser smoke of staging (public pages, signed-out dashboard, Dark/Light/Sand): scripts/ci/staging-e2e.sh
staging_e2e() {
    local s="$STAGING/scripts/ci/staging-e2e.sh"
    if [ ! -f "$s" ]; then log "smoke: browser smoke not in ${1:0:7} (no scripts/ci/staging-e2e.sh); skipped"; return 0; fi
    if [ "${CF_STAGING_E2E:-1}" = 0 ]; then log "smoke: browser smoke SKIPPED (CF_STAGING_E2E=0)"; return 0; fi
    local out rc=0; out="$(timeout 600 bash "$s" "$STAGING" 2>&1)" || rc=$?
    printf '%s\n' "$out" >> "$LOG"
    local summary; summary="$(grep -aE '^ *[0-9]+ (passed|failed|flaky)' <<<"$out" | tr -s ' ' | tr '\n' ' ')"
    if [ $rc = 0 ]; then log "smoke: browser smoke passed (${summary:-ok})"; else log "smoke: browser smoke FAILED (rc $rc; ${summary:-see log})"; fi
    return $rc
}
staging_smoke() {
    local sha="$1" ok=1 h t0
    t0=$(date +%s)
    until curl -fsS -m 5 -o /dev/null http://127.0.0.1:13001/api/health 2>/dev/null; do
        [ $(( $(date +%s) - t0 )) -lt 240 ] || { log "smoke: dashboard :13001 not answering after 240s"; ok=0; break; }
        if [ "$(find "$STAGING/logs/cf-staging-bot.out.log" -newer "$STAGING/.git/HEAD" 2>/dev/null)" ] \
           && grep -a 'Failed to start dashboard' "$STAGING/logs/cf-staging-bot.out.log" | tail -1 | grep -q "$(date -u +%Y-%m-%d)"; then
            local last; last="$(grep -a 'Failed to start dashboard' "$STAGING/logs/cf-staging-bot.out.log" | tail -1 | cut -c1-240)"
            [ "$(date -d "$(cut -c2-20 <<<"$last")" +%s 2>/dev/null || echo 0)" -ge "$t0" ] && { log "smoke: $last"; ok=0; break; }
        fi
        sleep 5
    done
    if [ $ok = 1 ]; then
        sleep 45   # let schedulers and late init run; a crash shows up as a restart below
        h="$(curl -fsS -m 8 http://127.0.0.1:13001/api/health 2>/dev/null || true)"
        jq -e '.database.ok==true' <<<"$h" >/dev/null 2>&1 && log "smoke: /api/health answers, DB ok" || { log "smoke: /api/health DB not ok"; ok=0; }
        for p in / /commands /status /legal; do
            c="$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:13001$p")"
            case "$c" in 2*|3*) log "smoke: GET $p -> $c" ;; *) log "smoke: GET $p -> $c (FAIL)"; ok=0 ;; esac
        done
        curl -fsS -m 8 http://127.0.0.1:14021/api/v2/health 2>/dev/null | jq -e '.ok==true' >/dev/null \
            && log "smoke: greenhouse :14021 ok" || { log "smoke: greenhouse :14021 FAIL"; ok=0; }
        c="$(curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:14090/ 2>/dev/null)"
        [ "$c" != 000 ] && log "smoke: relay status :14090 -> $c" || { log "smoke: relay :14090 not answering"; ok=0; }
    fi
    for u in cf-staging-bot cf-staging-greenhouse cf-staging-relay; do
        local st nr; st="$(systemctl is-active $u.service)"; nr="$(systemctl show -p NRestarts --value $u.service)"
        [ "$st" = active ] && [ "$nr" = 0 ] && log "smoke: $u active, 0 restarts" || { log "smoke: $u $st, $nr restarts (FAIL)"; ok=0; }
    done
    if grep -aE 'Fatal error during startup|Unhandled|ERR_MODULE_NOT_FOUND' "$STAGING/logs/cf-staging-bot.err.log" 2>/dev/null | tail -n 3 | grep -q .; then
        local since; since="$(stat -c %Y "$STAGING/.git/HEAD")"
        if [ "$(stat -c %Y "$STAGING/logs/cf-staging-bot.err.log")" -ge "$since" ] && tail -n 200 "$STAGING/logs/cf-staging-bot.err.log" | grep -aqE 'Fatal error during startup|ERR_MODULE_NOT_FOUND'; then
            log "smoke: fatal startup error in cf-staging-bot.err.log"; ok=0
        fi
    fi
    [ $ok = 1 ]
}

# ---------------------------------------------------------------- production
# cf-dashboard (reliability phase 2): the dashboard in its own pm2 app (services/dashboard/run.js), only while .env has
# CF_DASHBOARD_APP=1. Once cf-edge sends it every dashboard route (CF_EDGE_DASH_ROUTES=*), a change to dashboard views,
# static files or guide content reloads cf-dashboard only, one worker at a time, and leaves the bot alone.
env_flag() { grep -qE "^$1=$2\$" "$PROD/.env" 2>/dev/null; }
dash_enabled() { env_flag CF_DASHBOARD_APP 1 && [ -f "$PROD/services/dashboard/run.js" ]; }
dash_serves_all() { dash_enabled && env_flag CF_EDGE_DASH_ROUTES '\*'; }
# cf-bots (custom-bot workers, reliability phase 2): only while .env has CF_BOT_WORKERS>0; restarts with the bot (same code)
workers_enabled() { env_flag CF_BOT_WORKERS '[1-9][0-9]*'; }
affected_apps() { # $1 old sha, $2 new sha -> pm2 app names to restart
    local files; files="$(g diff --name-only "$1" "$2")"
    local apps="" botfiles="$files"
    # dashboard-only files do not restart the bot once cf-dashboard serves every dashboard route
    dash_serves_all && botfiles="$(grep -vE '^(dashboard/(views|public|content)/|services/dashboard/)' <<<"$files" || true)"
    [ -n "$botfiles" ] && grep -qvE '^(services/cfx/|services/edge/|services/web/|services/dashboard/|frontend/greenhouse/|stream-relay/|cf-jellyfin/|windrose-agent/|desktop/|docs/|tests/|\.forgejo/|\.github/|scripts/internal-git/|scripts/deploy\.sh$|AGENTS\.md$|[^/]+\.md$)' <<<"$botfiles" && apps="$apps CertiFriedUtility"
    # cf-dashboard runs the same dashboard/core/utils code, but not the bot's commands/ and events/
    workers_enabled && [[ " $apps " == *" CertiFriedUtility "* ]] && apps="$apps cf-bots"
    dash_enabled && grep -qvE '^(commands/|events/|index\.js$|services/cfx/|services/edge/|services/web/|services/bot-worker/|frontend/greenhouse/|stream-relay/|cf-jellyfin/|windrose-agent/|desktop/|docs/|tests/|\.forgejo/|\.github/|scripts/|AGENTS\.md$|[^/]+\.md$)' <<<"$files" && apps="$apps cf-dashboard"
    grep -qE '^(services/cfx/|frontend/greenhouse/|utils/|package-lock\.json$)' <<<"$files" && apps="$apps greenhouse-tycoon"
    grep -qE '^stream-relay/' <<<"$files" && apps="$apps certifried-stream"
    grep -qE '^cf-jellyfin/' <<<"$files" && apps="$apps cf-jellyfin-fed"
    # cf-edge / cf-web (2026-11-21): reloaded one worker at a time (zero downtime), never restarted with the bot
    grep -qE '^(services/edge/|ecosystem\.config\.cjs$)' <<<"$files" && apps="$apps cf-edge"
    grep -qE '^(services/web/|dashboard/routes/downloads\.js$|utils/logger\.js$|package-lock\.json$|ecosystem\.config\.cjs$)' <<<"$files" && apps="$apps cf-web"
    echo $apps
}
# ---------------------------------------------------------------- cf-edge / cf-web (zero-downtime front, 2026-11-21)
ECOSYSTEM=$PROD/ecosystem.config.cjs
ROLLING_APPS="cf-edge cf-web cf-dashboard"
is_rolling() { case " $ROLLING_APPS " in *" $1 "*) return 0 ;; esac; return 1; }
pm2_has() { pm2c jlist 2>/dev/null | jq -e --arg n "$1" 'any(.[]; .name==$n)' >/dev/null 2>&1; }
backend_port() { sed -n 's/^CF_DASHBOARD_BACKEND_PORT=\([0-9][0-9]*\)$/\1/p' "$PROD/.env" 2>/dev/null | tail -1; }
rolling_script() { case "$1" in cf-edge) echo services/edge/run.js ;; cf-web) echo services/web/run.js ;; cf-dashboard) echo services/dashboard/run.js ;; esac; }
edge_ready_tree() { [ -f "$PROD/services/edge/run.js" ] && [ -n "$(backend_port)" ]; }
# The first promote that has the edge: the bot must move off :3001 (its .env sets the backend port) before cf-edge
# can listen there, so that promote restarts the bot too. cf-edge retries the port until the old process is gone.
first_edge_cutover() { edge_ready_tree && ! pm2_has cf-edge; }
# Restart/reload what changed: plain apps restart as before; cf-edge/cf-web reload one worker at a time from the
# ecosystem file (first start included); one whose script is gone from the tree (a rollback to before it) is deleted
# BEFORE the bot restarts, so the bot can take :3001 back. On the first cutover cf-edge starts BEFORE the bot restarts:
# it keeps retrying :3001 and takes it the moment the old bot closes its listener (a gap of ~0.3 s instead of the
# whole restart); pm2 waits up to 2 x listen_timeout for it meanwhile.
reload_rolling() { # $@: rolling app names
    local a
    for a in "$@"; do
        [ -f "$PROD/$(rolling_script "$a")" ] || continue
        [ "$a" = cf-edge ] && ! edge_ready_tree && continue
        [ "$a" = cf-dashboard ] && ! dash_enabled && continue
        log "reloading $a one worker at a time"
        pm2c startOrReload "$ECOSYSTEM" --only "$a" --update-env >>"$LOG" 2>&1 || return 1
    done
}
apply_apps() { # $@: app names
    local a plain="" rolling="" cutover=0
    first_edge_cutover && cutover=1
    for a in "$@"; do if is_rolling "$a"; then rolling="$rolling $a"; else plain="$plain $a"; fi; done
    for a in $rolling; do
        if [ ! -f "$PROD/$(rolling_script "$a")" ] || { [ "$a" = cf-edge ] && ! edge_ready_tree; } || { [ "$a" = cf-dashboard ] && ! dash_enabled; }; then
            pm2_has "$a" && { log "removing $a (not in this tree, or no CF_DASHBOARD_BACKEND_PORT in .env)"; pm2c delete "$a" >>"$LOG" 2>&1 || true; }
        fi
    done
    if [ $cutover = 1 ]; then
        log "cutover: starting$rolling first (cf-edge waits for :3001), then restarting$plain"
        reload_rolling $rolling || return 1
    fi
    # cf-bots: started from the ecosystem file the first time, deleted when CF_BOT_WORKERS is turned off. Order matters
    # for the gateway leases (reliability phase 3): workers turned off are deleted BEFORE the bot restarts (it takes
    # their bots back), workers turned on restart AFTER it (the new bot process no longer logs their bots in; both
    # sides also wait up to 5 min for a lease the other still holds, index.js addCustomBotWhenFree).
    local bots_after=0
    if [[ " $plain " == *" cf-bots "* ]]; then
        plain="${plain/ cf-bots/}"
        if workers_enabled; then bots_after=1
        else pm2_has cf-bots && { log "removing cf-bots (CF_BOT_WORKERS is off)"; pm2c delete cf-bots >>"$LOG" 2>&1 || true; }; fi
    elif ! workers_enabled && pm2_has cf-bots; then
        log "removing cf-bots (CF_BOT_WORKERS is off)"; pm2c delete cf-bots >>"$LOG" 2>&1 || true
    fi
    if [ -n "$plain" ]; then
        log "restarting:$plain"
        pm2c restart $plain --update-env >>"$LOG" 2>&1 || return 1
    fi
    if [ $bots_after = 1 ]; then
        # delete + start, not startOrRestart --update-env: that rewrote the increment_var CF_WORKER_ID to 0 on every
        # instance (prod-20261121-163443), so both workers ran as worker 0 (index.js now also reads NODE_APP_INSTANCE)
        log "restarting cf-bots (custom-bot workers)"; pm2_has cf-bots && { pm2c delete cf-bots >>"$LOG" 2>&1 || true; }
        pm2c start "$ECOSYSTEM" --only cf-bots >>"$LOG" 2>&1 || return 1
    fi
    [ $cutover = 1 ] || reload_rolling $rolling || return 1
    pm2c save >>"$LOG" 2>&1 || true
}
wait_edge() { # cf-edge listening on :3001 and seeing the bot pool (only when it is meant to run)
    pm2_has cf-edge || return 0
    local t0 h; t0=$(date +%s)
    while :; do
        h="$(curl -fsS -m 5 http://127.0.0.1:3001/__edge/health 2>/dev/null || true)"
        jq -e '.ok==true and .pools.bot.up>=1' <<<"$h" >/dev/null 2>&1 && { log "cf-edge healthy on :3001"; return 0; }
        [ $(( $(date +%s) - t0 )) -lt "${1:-120}" ] || { log "cf-edge not healthy: ${h:-no answer}"; return 1; }
        sleep 3
    done
}
prod_tags() { g tag -l 'prod-*' --sort=-creatordate; }
prod_node_bin() { dirname "$(readlink -f /usr/local/bin/node)"; }   # the node production's pm2 apps run on
prod_npm_ci() { # $1 old, $2 new: npm ci in each dir whose lockfile changed, with production's node
    local d lf nb; nb="$(prod_node_bin)"
    for d in $NPM_DIRS; do
        lf="package-lock.json"; [ "$d" = . ] || lf="$d/package-lock.json"
        g diff --quiet "$1" "$2" -- "$lf" && continue
        log "npm ci in $d (node $("$nb/node" -v))"
        (cd "$PROD/$d" && PATH="$nb:$PATH" PUPPETEER_SKIP_DOWNLOAD=1 npm ci --no-audit --no-fund --loglevel=error) >>"$LOG" 2>&1 || return 1
    done
}
# Production migrations (2026-11-22): promote refuses while the production DB lacks a migration of the commit being
# promoted, so new code never runs against an old schema. prod_pending_migrations lists the files above the floor
# (CF_STAGING_MIGRATE_AFTER) in $PROD/migrations with no row in production's `migrations` table, using the runner's
# own --dry-run (read-only: it connects, checks SELECT DATABASE() is production's DB_NAME, lists, runs nothing).
# Output: one file name per line (.js to run, .sql to apply by hand). rc 2 = could not check (reason on stdout).
prod_pending_migrations() {
    local pdb out after="${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}"
    grep -q -- '--pending-after' "$PROD/migrations/run.js" 2>/dev/null || return 0
    pdb="$(env_value "$PROD/.env" DB_NAME)"; [ -n "$pdb" ] || { echo "production's DB_NAME is unreadable"; return 2; }
    out="$(cd "$PROD" && PATH="$(prod_node_bin):$PATH" timeout 120 node migrations/run.js --pending-after="$after" --require-db="$pdb" --dry-run 2>&1)" \
        || { echo "the migration check failed: $(tail -n 1 <<<"$out" | cut -c1-200)"; return 2; }
    grep -aq '^Database check: connected to ' <<<"$out" || { echo "the migration check did not confirm the database"; return 2; }
    parse_pending_migrations <<<"$out"
}
parse_pending_migrations() { # the runner's --dry-run output on stdin -> pending file names, one per line
    sed -nE 's/^  (apply by hand \(\.sql, not run\): )?([0-9][^ ]*\.(js|sql))\r?$/\2/p'
}
check_prod_migrations() {
    local pend rc=0; pend="$(prod_pending_migrations)" || rc=$?
    if [ $rc != 0 ]; then
        [ "${CF_DEPLOY_ALLOW_PENDING_MIGRATIONS:-0}" = 1 ] && { log "WARN: production migrations not checked ($pend); CF_DEPLOY_ALLOW_PENDING_MIGRATIONS=1"; return 0; }
        die "could not check production's migrations ($pend); not promoting"
    fi
    [ -z "$pend" ] && { log "production migrations: none pending"; return 0; }
    if [ "${CF_DEPLOY_ALLOW_PENDING_MIGRATIONS:-0}" = 1 ]; then log "WARN: promoting with unapplied production migrations: $(echo $pend)"; return 0; fi
    die "production's database lacks migration(s) of this commit: $(echo $pend). Apply them first with scripts/deploy.sh prod-migrate (a .sql one by hand, then node migrations/run.js NAME --record-only), then promote"
}
prod_migrate() { # $1 optional --dry-run: production's pending .js migrations above the floor, with the repo's runner
    local pdb out rc=0 after="${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}"
    case "${1:-}" in ''|--dry-run) ;; *) die "prod-migrate takes only --dry-run" ;; esac
    grep -q -- '--pending-after' "$PROD/migrations/run.js" || die "the runner in this tree has no batch mode"
    pdb="$(env_value "$PROD/.env" DB_NAME)"; [ -n "$pdb" ] || die "production's DB_NAME is unreadable"
    if [ -z "${1:-}" ]; then take_prod_lock "prod-migrate"; wait_quiet; fi
    out="$(cd "$PROD" && PATH="$(prod_node_bin):$PATH" timeout 900 node migrations/run.js --pending-after="$after" --require-db="$pdb" ${1:-} 2>&1)" || rc=$?
    printf '%s\n' "$out" | sed 's/^/  migrate: /' >> "$LOG"
    log "production migrations ($pdb, above $after${1:+, $1}): $(grep -aE '^(No pending|[0-9]+ pending|Applied|Running|Done|  [0-9]|  apply)' <<<"$out" | tr '\n' ' ' | cut -c1-600)"
    [ $rc = 0 ] || die "production migrations FAILED (rc $rc): $(tail -n 3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
}
promote() {
    local sha; sha="$(resolve "${1:-HEAD}")"
    [ "$(g rev-parse HEAD)" = "$sha" ] || die "the production working copy is at $(g rev-parse --short HEAD), not ${sha:0:7}; production runs from $PROD, so commit there"
    [ -z "$(g status --porcelain --untracked-files=no)" ] || die "tracked files have uncommitted changes in $PROD; ship them (or let their owner ship them) first:
$(g status --short --untracked-files=no | head -20)"
    [ "$(ci_state "$sha")" = success ] || die "CI is not green for ${sha:0:7} ($(ci_state "$sha"))"
    [ -e "$STATE/staging-ok/$sha" ] || die "${sha:0:7} has not passed staging (scripts/deploy.sh staging ${sha:0:7})"
    check_prod_migrations
    local prev; prev="$(prod_tags | head -1)"
    local base=""; [ -z "$prev" ] || base="$(g rev-parse "$prev^{commit}")"
    [ "$base" = "$sha" ] && { log "production already at $prev (${sha:0:7})"; return 0; }
    local apps; apps="$(affected_apps "${base:-$sha~1}" "$sha")"
    take_prod_lock "promote ${sha:0:7}"
    wait_quiet
    local tag; tag="prod-$(date -u +%Y%m%d-%H%M%S)"
    g tag -a "$tag" -m "production $(date -u '+%F %T UTC') (previous: ${prev:-none})" "$sha"
    g push -q origin "$tag"
    if first_edge_cutover; then
        log "first promote with cf-edge: the bot moves to 127.0.0.1:$(backend_port); cf-edge takes :3001; cf-web starts"
        apps="$(printf '%s\n' $apps CertiFriedUtility cf-edge cf-web | awk 'NF && !seen[$0]++' | tr '\n' ' ')"
    fi
    if [ -n "$base" ] && ! g diff --quiet "$base" "$sha" -- $NPM_DIRS_LOCKS; then
        local stopset="" a; for a in $apps; do is_rolling "$a" || stopset="$stopset $a"; done
        log "a package-lock.json changed: stopping${stopset:- nothing}, npm ci, then start"
        [ -z "$stopset" ] || pm2c stop $stopset >>"$LOG" 2>&1 || true
        prod_npm_ci "$base" "$sha" || die "npm ci failed; production apps are STOPPED: scripts/deploy.sh rollback"
    fi
    if [ -n "$apps" ]; then
        apply_apps $apps || die "pm2 restart/reload failed"
    else
        log "no running app is affected by this change (docs/tests/desktop only)"
    fi
    # the Activity page is static output: build it once the new tree is live (no restart; read per page load)
    build_activities "$PROD" "$base" "$sha" "$(prod_node_bin)" || log "deploy: ERROR: frontend/activities build failed for $tag (run node frontend/activities/build.mjs in $PROD)"
    if wait_health 900 && wait_edge 120; then
        log "PROMOTED ${sha:0:7} as $tag (previous ${prev:-none}); apps: ${apps:-none}"
    else
        log "health did not recover after promoting $tag. Roll back with: scripts/deploy.sh rollback"
        exit 3
    fi
}
rollback() {
    local cur target; cur="$(prod_tags | head -1)"; target="${1:-$(prod_tags | sed -n 2p)}"
    [ -n "$target" ] || die "no previous prod-* tag to roll back to"
    [ -z "$(g status --porcelain --untracked-files=no)" ] || die "uncommitted tracked changes in $PROD; a rollback would mix them in. Commit or move them aside first:
$(g status --short --untracked-files=no | head -20)"
    local from; from="$(g rev-parse HEAD)"
    take_prod_lock "rollback to $target"
    log "ROLLBACK: production $cur (${from:0:7}) -> $target"
    g restore --source="$target" --staged --worktree -- :/
    g commit -q -m "rollback: production back to $target (from ${cur:-?} ${from:0:7})

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>" || log "tree already equals $target"
    local sha apps; sha="$(g rev-parse HEAD)"; apps="$(affected_apps "$from" "$sha")"
    if ! g diff --quiet "$from" "$sha" -- $NPM_DIRS_LOCKS; then
        local stopset="" a; for a in $apps; do is_rolling "$a" || stopset="$stopset $a"; done
        [ -z "$stopset" ] || pm2c stop $stopset >>"$LOG" 2>&1 || true
        prod_npm_ci "$from" "$sha" || die "npm ci failed during rollback"
    fi
    [ -n "$apps" ] && { apply_apps $apps || log "WARN: pm2 restart/reload reported an error"; }
    local tag; tag="prod-$(date -u +%Y%m%d-%H%M%S)-rollback"
    g tag -a "$tag" -m "rollback to $target" "$sha"; g push -q origin HEAD "$tag" || log "WARN: push of the rollback commit failed; push later"
    wait_health 900 && wait_edge 120 && log "ROLLED BACK to $target as $tag" || { log "health not back after rollback"; exit 3; }
}

# ---------------------------------------------------------------- ship
# Forgejo main may be ahead of the working copy (a merged Renovate PR): fast-forward only, never merge or rebase.
# The new files are not running until a promote (which runs npm ci when a lockfile changed).
sync_main() {
    g fetch -q origin main || die "could not fetch from Forgejo"
    g merge-base --is-ancestor origin/main HEAD && return 0
    g merge-base --is-ancestor HEAD origin/main || die "the working copy and Forgejo main have diverged; resolve by hand"
    g merge -q --ff-only origin/main || die "could not fast-forward to Forgejo main $(g rev-parse --short origin/main) (an uncommitted change touches the same file?)"
    log "fast-forwarded the working copy to Forgejo main $(g rev-parse --short HEAD) (merged PRs)"
}
ship() {
    local msg="" all=0 paths=()
    while [ $# -gt 0 ]; do case "$1" in -m) msg="$2"; shift ;; --all) all=1 ;; *) paths+=("$1") ;; esac; shift; done
    [ -n "$msg" ] || die "ship needs -m \"message\""
    sync_main
    if [ $all = 1 ]; then g add -A; else [ ${#paths[@]} -gt 0 ] || die "name the paths to commit (or --all)"; g add -- "${paths[@]}"; fi
    g diff --cached --quiet && die "nothing staged"
    (cd "$PROD" && CF_SCAN_ENV_ROOT="$PROD" bash scripts/internal-git/scan-check.sh) || die "secret gate failed; nothing committed (unstage with: git -C $PROD reset)"
    g commit -q -m "$msg

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
    local sha; sha="$(g rev-parse HEAD)"
    g push -q origin HEAD:main || die "push to Forgejo failed (pull/rebase first: git -C $PROD pull --rebase origin main)"
    log "shipped ${sha:0:7}: $msg"
    sleep 5; wait_ci "$sha"
    staging_locked "$sha" || die "staging smoke failed for ${sha:0:7}; do NOT promote"
    log "ready to promote: scripts/deploy.sh promote ${sha:0:7} (or leave it to the next scripts/deploy.sh train)"
}

# ---------------------------------------------------------------- train
# One promote for everything shipped since the last prod-* tag, instead of one per ship (39 promotes = 39 reconnects of
# every bot on 2026-11-21/22). Production runs from the shared tree $PROD, so a train can only promote its HEAD: it
# fast-forwards to Forgejo main, waits for that commit's CI (wait_ci follows a superseded run), stages it in the queue if
# no staging run passed it, then runs promote (quiet window, migration guard, prod lock). When main moves on while it
# waits, it starts over with the new HEAD (CF_TRAIN_ROUNDS times). If HEAD's CI failed it promotes nothing and names the
# newest older commit that is green and staged (reachable only from a separate production checkout).
train() {
    local fd round head prev base n c
    exec {fd}>>"$STATE/train.lock"
    flock -n "$fd" || { log "train: another train is running ($(head -c 200 "$STATE/train.owner" 2>/dev/null)); nothing to do"; return 0; }
    printf 'train pid %s at %s\n' "$$" "$(date -u +%FT%TZ)" > "$STATE/train.owner"
    for round in $(seq 1 "${CF_TRAIN_ROUNDS:-4}"); do
        sync_main
        head="$(g rev-parse HEAD)"
        [ "$head" = "$(g rev-parse origin/main)" ] || die "train: the working copy has commits that are not on Forgejo main; ship or remove them first"
        prev="$(prod_tags | head -1)"; base=""; [ -z "$prev" ] || base="$(g rev-parse "$prev^{commit}")"
        [ "$base" = "$head" ] && { log "train: production ($prev) is already at main ${head:0:7}"; return 0; }
        n='?'; [ -z "$base" ] || n="$(g rev-list --count "$base..$head" 2>/dev/null || echo '?')"
        log "train: round $round: main ${head:0:7}, $n commit(s) since ${prev:-none}"
        if [ "$(ci_state "$head")" = failure ]; then
            for c in $(g rev-list --first-parent --max-count=40 "$head"); do
                [ "$c" = "$base" ] && break
                if [ "$(ci_state "$c")" = success ] && [ -e "$STATE/staging-ok/$c" ]; then log "train: newest green + staged older commit: ${c:0:7}"; break; fi
            done
            die "train: CI FAILED for main ${head:0:7}; nothing promoted (fix forward with a ship)"
        fi
        wait_ci "$head"
        g fetch -q origin main
        [ "$(g rev-parse origin/main)" = "$head" ] || { log "train: main moved on while CI ran; next round"; continue; }
        staging_locked "$head" || die "train: staging failed for ${head:0:7}; nothing promoted"
        g fetch -q origin main
        [ "$(g rev-parse origin/main)" = "$head" ] || { log "train: main moved on while staging ran; next round"; continue; }
        promote "$head"
        return $?
    done
    die "train: main kept moving for ${CF_TRAIN_ROUNDS:-4} rounds; try again later"
}

status() {
    echo "production tag : $(prod_tags | head -1) -> $(g rev-parse --short "$(prod_tags | head -1)^{commit}" 2>/dev/null)"
    echo "working copy   : $(g rev-parse --short HEAD) on $(g branch --show-current || echo detached); $(g status --porcelain --untracked-files=no | wc -l) tracked file(s) modified"
    echo "CI for HEAD    : $(ci_state "$(g rev-parse HEAD)")"
    echo "staging        : $(git -C "$STAGING" rev-parse --short HEAD 2>/dev/null) ($(systemctl is-active cf-staging-bot.service))"
    echo "staging-ok HEAD: $([ -e "$STATE/staging-ok/$(g rev-parse HEAD)" ] && echo yes || echo no)"
    echo "locks          : $(ls "$LOCKDIR" | grep '^LOCK\.' | grep -v '\.guard$' | tr '\n' ' ')"
    echo "staging queue  : $(head -c 200 "$STATE/staging.owner" 2>/dev/null || true)"
    echo "cf-edge        : $(curl -fsS -m 5 http://127.0.0.1:3001/__edge/health 2>/dev/null | jq -c '{draining, bot: .pools.bot.up, web: .pools.web.up}' 2>/dev/null || echo 'not running (the dashboard owns :3001)')"
}

main() {
    local cmd="${1:-}"; shift || true
    case "$cmd" in
        ship) ship "$@" ;;
        staging) staging_locked "$@" ;;
        promote) promote "$@" ;;
        rollback) rollback "$@" ;;
        train) train ;;
        prod-migrate) prod_migrate "$@" ;;
        status) status ;;
        staging-migrate) # manual run / dry run on the staging DB only, with the node staging runs on
            local nv; nv="$(env_value /srv/staging/node-version.env CF_NODE_VERSION)"; nv="${nv:-v20.20.0}"
            case "${1:-}" in ''|--dry-run) ;; *) die "staging-migrate takes only --dry-run" ;; esac
            staging_migrate "/opt/nvm/versions/node/$nv/bin" "${1:-}" ;;
        ci) wait_ci "$(resolve "${1:-HEAD}")" ;;
        *) sed -n '2,36p' "$0"; exit 1 ;;
    esac
}
# Keep this the last line: bash reads a script while it runs, and a rollback rewrites this file mid-run.
main "$@"; exit $?
