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
#                                                  a clean tree, no foreign lock, a quiet window; then brings REF into
#                                                  the tree, tags prod-*, restarts only the affected apps, waits for
#                                                  health + all bots
#   scripts/deploy.sh rollback [TAG]              production back to the previous prod-* tag (or TAG) at once
#                                                  (a forward "rollback" commit on main; no quiet-window wait)
#   scripts/deploy.sh status                      prod tag, HEAD, CI state, staging state
#   scripts/deploy.sh staging-migrate [--dry-run] apply (or list) the pending migrations on the STAGING database only;
#                                                  staging_deploy runs this before it restarts staging
#   scripts/deploy.sh ci [REF]                    wait for CI on REF and print the result
#   scripts/deploy.sh train                       deploy train (2026-11-22): take Forgejo main's newest commit, wait for its
#                                                  CI, stage it if no staging run passed it yet, then promote it. Promotes
#                                                  everything shipped since the last prod-* tag in ONE restart. Agents
#                                                  may just `ship` and leave promoting to the next train (one at a time:
#                                                  a second train started meanwhile exits at once). Cron: every 10 min
#   scripts/deploy.sh prod-migrate [--dry-run]    apply (or list) production's pending .js migrations above
#                                                  CF_STAGING_MIGRATE_AFTER (promote refuses while any are pending):
#                                                  those of the commit that land or train tested last
#   scripts/deploy.sh land [SHA]                  for a commit already pushed to Forgejo main (from a worktree):
#                                                  CI, staging, promote, under the train lock (waits for a running
#                                                  train). Production's files change with the restart, not before. Lands main's newest commit, which contains SHA.
#                                                  The supported agent path: docs/agent-deploy.md
#   train and land take --now: restart the bots now instead of batching (an urgent fix). Otherwise a deploy that restarts
#                                                  the bots waits until CF_DEPLOY_BOT_GAP minutes after their last restart
#                                                  and goes live together with whatever else is ready by then; land then
#                                                  ends with "is queued" and the cron train does the rest
#   scripts/deploy.sh doctor                      tree cleanliness, lock holders + ages, train state, CI for HEAD and
#                                                  production, pending production migrations (read-only)
#   scripts/deploy.sh small-updates [--dry-run]   once a week from cron (docs/dependencies.md, with its switch): takes the small updates Renovate collected for
#                                                  harmless packages (branch renovate/small, scripts/renovate/small-packages.cjs) to
#                                                  main when every test and staging passed for exactly the commit that main then is.
#                                                  Anything else leaves them a request. Never during a train, land or promote, which it
#                                                  does not start either: the cron train promotes them like any other commit
#   scripts/deploy.sh quiet                       is production in a quiet window right now (the check promote waits
#                                                  for)? Prints quiet / not quiet, exits 0 / 1 (read-only, no waiting)
# Tree guard (2026-11-23): ship (in $PROD), staging, promote, train and land refuse while the production tree has
#        tracked changes, a merge/rebase/cherry-pick in progress or is off main. Change $PROD only through deploy.sh
#        (git pull --ff-only); edit in a worktree. Untracked runtime files (data/, logs/ ...) are fine.
# Locks: promote/rollback/prod-migrate create $LOCKDIR/LOCK.prod-switch atomically (noclobber = O_EXCL, under a flock
#        guard; a lock whose deploy.sh pid is gone is cleared). Staging deploys queue on $STATE/staging.lock (flock,
#        freed when the holder dies; holder in $STATE/staging.owner). Trains: $STATE/train.lock.
# Env: CF_DEPLOY_FORCE_QUIET=1 skips the quiet-window wait for promote (owner-approved hotfix only).
#      CF_DEPLOY_BOT_GAP (min, default 50; 0 = no batching): least time between two deploys that restart the bots.
#      CF_DEPLOY_NOW=1: the same as --now.
#      CF_DEPLOY_STAGING_WAIT (s, default 1800): how long a staging deploy waits in the queue.
#      CF_DEPLOY_RESTAGE=1: stage again although the commit already passed staging.
#      CF_DEPLOY_ALLOW_PENDING_MIGRATIONS=1: promote although production has unapplied migrations (owner only).
#      CF_TRAIN_ROUNDS (default 12): how often a train (or land) re-targets main's newest commit when main moves.
#      CF_TRAIN_MAX_WAIT (s, default 1500): a train/land gives up waiting for CI + the staging queue after this (the
#        next cron train carries on); its promote waits CF_TRAIN_QUIET_WAIT (s, default 600) for the quiet window.
#      CF_LAND_WAIT (s, default 2700): how long land waits for a running train to release the train lock.
#      CF_LOCK_STALE_MIN (default 45): status/doctor flag a lock holder older than this as STALE (report only).
#      CF_STAGING_MIGRATE_AFTER (default 477): staging applies unrecorded .js migrations numbered above this.
#      CF_DEPLOY_CI_TIMEOUT (s, default 3600: the DB job adds ~10 min and the runner runs one job at a time), CF_DEPLOY_QUIET_TIMEOUT (s, default 7200; promote waits for quiet).
set -Eeuo pipefail
umask 002
export LC_ALL=C.UTF-8 GIT_TERMINAL_PROMPT=0

PROD=/home/death/CertiFriedUtility
STAGING=/srv/staging/certifried
STATE=/home/death/cf-deploy
NEXT=$STATE/next   # the commit that goes live next, in a tree of its own (next_tree)
TOOLKIT=/home/death/migration
LOCKDIR=$TOOLKIT/state
API=http://127.0.0.1:3300/api/v1
REPO=certifried/CertiFriedUtility
NODE_PROD_DEFAULT=v22.23.5
# directories with their own package-lock.json that the running apps load modules from
NPM_DIRS=". dashboard stream-relay cf-jellyfin"
NPM_DIRS_LOCKS="package-lock.json dashboard/package-lock.json stream-relay/package-lock.json cf-jellyfin/package-lock.json"
# paths the running apps write (owned/writable by the app user; everything else is read-only code). Used to create missing
# ones in staging and to leave their files out of the stray report; production's rights are ACLs on the folders themselves.
# sounds: uploaded clips, a folder per server. The two previews: voice samples made on first use. A parent before its child.
RUNTIME_DIRS="logs data dashboard/data dashboard/public/api temp_audio uploads transcripts backups archives tmp sounds sounds/default models/kokoro/previews piper_models/previews cf-jellyfin/data .secrets"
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
    local sha="$1" t0 st own d use="$1" was=""; t0=$(date +%s)
    while :; do
        own="$(ci_state "$sha")"; st="$own"; use="$sha"
        # Forgejo cancels a commit's runs when the next push arrives, or makes none at all (2026-11-21: 3a40adc,
        # b6e1236, 1b27a80). Then follow the NEWEST later main commit that contains this one and has a run that is not
        # cancelled, picked again on every poll: the run followed may itself be superseded (2026-11-23: 7ebc8ca followed
        # fc8289a's queued run, which f13cd74 superseded, and waited until the 3600 s timeout).
        if [ "$own" = cancelled ] || { [ "$own" = none ] && [ $(( $(date +%s) - t0 )) -ge 180 ]; }; then
            g fetch -q origin main 2>/dev/null || true
            for d in $(g rev-list --ancestry-path "$sha..origin/main" 2>/dev/null); do
                st="$(ci_state "$d")"
                case "$st" in none|cancelled) continue ;; esac
                use="$d"; break
            done
            [ "$use" != "$sha" ] || st="$own"
            [ "$use" = "$sha" ] || [ "$use" = "$was" ] || log "CI for ${sha:0:7} is $own (superseded by a newer push); using the run of ${use:0:7}, which contains it"
            was="$use"
        fi
        case "$st" in
            success) log "CI green for ${sha:0:7}$([ "$use" != "$sha" ] && echo " (run of ${use:0:7})")"; return 0 ;;
            failure) die "CI FAILED for ${sha:0:7}$([ "$use" != "$sha" ] && echo " (run of ${use:0:7})"): https://git.certifriedmultitool.com/$REPO/actions" ;;
        esac
        [ $(( $(date +%s) - t0 )) -lt "${CF_DEPLOY_CI_TIMEOUT:-3600}" ] || die "CI did not finish for ${sha:0:7} (state $st)"
        sleep "${CF_DEPLOY_CI_POLL:-15}"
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
        cmd="$(tr '\0' ' ' 2>/dev/null < "/proc/$pid/cmdline" || true)"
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
# ---------------------------------------------------------------- tree guard + lock report (2026-11-23)
# Two agents edited $PROD by hand on 2026-11-23 (uncommitted test edits; a patch applied onto a moved main that staged
# a reversal of 97 paths). $PROD changes only through deploy.sh (git merge --ff-only); work happens in worktrees.
# tree_problems [TREE]: one line per reason the tree is not a clean checkout of main (empty = clean). Untracked files
# are never a problem here (runtime data lives in the tree: data/, logs/, temp_audio/ ...; see untracked_stray).
tree_problems() {
    local t="${1:-$PROD}" gd f b
    git -C "$t" status --porcelain --untracked-files=no | sed 's/^/  changed: /'
    gd="$(git -C "$t" rev-parse --absolute-git-dir)"
    for f in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
        if [ -e "$gd/$f" ]; then echo "  in progress: $f (an unfinished merge/rebase/cherry-pick/am)"; fi
    done
    b="$(git -C "$t" branch --show-current)"
    if [ "$b" != main ]; then echo "  not on branch main (${b:-detached HEAD at $(git -C "$t" rev-parse --short HEAD)})"; fi
    return 0
}
# untracked_stray [TREE]: untracked, not ignored files outside the runtime directories (reported, never refused)
untracked_stray() {
    local t="${1:-$PROD}" re
    re="^($(tr ' ' '\n' <<<"$RUNTIME_DIRS data" | sed 's/[.]/[.]/g' | paste -sd'|'))/"
    git -C "$t" status --porcelain --untracked-files=normal | sed -n 's/^?? //p' | { grep -vE "$re" || true; }
}
# require_clean_tree WHAT: refuse WHAT while $PROD has tracked changes (names the files and the supported path)
require_clean_tree() {
    local p n; p="$(tree_problems "$PROD")"
    [ -n "$p" ] || return 0
    n="$(wc -l <<<"$p")"
    die "$1 REFUSED: the production tree $PROD is not a clean checkout of main ($n problem(s)):
$(head -n 40 <<<"$p")$([ "$n" -le 40 ] || echo "
  ... and $((n - 40)) more")
$PROD changes ONLY through deploy.sh (git pull --ff-only). Never edit, patch, stage or commit in it.
Work in a worktree instead: git -C $PROD worktree add /home/death/scratch/NAME -b NAME origin/main,
commit there, git push origin HEAD:main, then: $PROD/scripts/deploy.sh land SHA (docs/agent-deploy.md).
Whoever made these changes moves them to a worktree and restores the files here:
  git -C $PROD diff HEAD -- PATH > /tmp/NAME.patch; git -C $PROD restore --staged --worktree -- PATH"
}
age_min() { local m; m="$(stat -c %Y "$1" 2>/dev/null || date +%s)"; echo $(( ($(date +%s) - m) / 60 )); }
stale_tag() { # $1 age in minutes
    if [ "$1" -ge "${CF_LOCK_STALE_MIN:-45}" ]; then echo " STALE (older than ${CF_LOCK_STALE_MIN:-45} min; report only, not broken)"; fi
    return 0
}
pid_is_deploy() { local c; c="$(tr '\0' ' ' 2>/dev/null < "/proc/$1/cmdline" || true)"; [[ "$c" == *deploy.sh* ]]; }
owner_pid() { sed -n 's/.* pid \([0-9][0-9]*\) .*/\1/p' "$1" 2>/dev/null | head -1; }
# lock_report: one line per lock that is held, with its holder and age (STALE past CF_LOCK_STALE_MIN). Never takes,
# tests or breaks a lock (flock -n on train.lock would make a train starting that second skip).
lock_report() {
    local f a pid any=0
    if [ -d "$STATE/agent-ship.lock" ]; then   # agents: mkdir, owner text in a file inside
        a="$(age_min "$STATE/agent-ship.lock")"
        echo "agent-ship.lock: $(cat "$STATE/agent-ship.lock"/* 2>/dev/null | tr '\n' ' ' | cut -c1-200) (${a} min)$(stale_tag "$a")"; any=1
    fi
    for f in "$STATE/train.owner" "$STATE/staging.owner"; do   # flock holders: live only while their pid runs
        pid="$(owner_pid "$f")"
        if [ -n "$pid" ] && pid_is_deploy "$pid"; then
            a="$(age_min "$f")"
            echo "$(basename "$f" .owner).lock: $(head -c 200 "$f" | tr -d '\n') (${a} min)$(stale_tag "$a")"; any=1
        fi
    done
    for f in "$LOCKDIR"/LOCK.*; do
        [ -e "$f" ] || continue
        case "$f" in *.guard) continue ;; esac
        a="$(age_min "$f")"
        echo "$(basename "$f"): $(head -c 200 "$f" | tr '\n' ' ') (${a} min)$(stale_tag "$a")"; any=1
    done
    if [ $any = 0 ]; then echo "none held"; fi
    return 0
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
quiet_now() { # one quiet-window check (owner not live), no waiting; read-only. wait_quiet and `deploy.sh quiet` use it
    (cd "$TOOLKIT" && source lib.sh && source <(sed -n "/^cf_quiet() {/,/^}/p" 33-group-certifried.sh) && need_quiet && cf_quiet)
}
wait_quiet() {
    [ "${CF_DEPLOY_FORCE_QUIET:-0}" = 1 ] && { log "quiet window SKIPPED (CF_DEPLOY_FORCE_QUIET=1)"; return 0; }
    local t0; t0=$(date +%s)
    until quiet_now >>"$LOG" 2>&1; do
        [ $(( $(date +%s) - t0 )) -lt "${CF_DEPLOY_QUIET_TIMEOUT:-7200}" ] || die "no quiet window within ${CF_DEPLOY_QUIET_TIMEOUT:-7200}s (owner live?); nothing promoted${IN_TRAIN:+, the next train tries again}"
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

# frontend/greenhouse (the game's own page /greenhouse, and the same game for Discord and Twitch): dist/ is not in git either.
# Until 29 December 2026 it was built by hand: the page of 19 November was still served when its source was weeks ahead.
GREENHOUSE_INPUTS="frontend/greenhouse/ dashboard/public/css/cf-ui.css"
build_greenhouse() { # $1 tree, $2 old sha (may be empty), $3 new sha, $4 node bin dir
    local t="$1"
    [ -f "$t/frontend/greenhouse/build.mjs" ] || return 0
    if [ -n "$2" ] && [ -f "$t/frontend/greenhouse/dist/web/index.html" ] && git -C "$t" diff --quiet "$2" "$3" -- $GREENHOUSE_INPUTS; then return 0; fi
    log "building frontend/greenhouse (${3:0:7})"
    (cd "$t" && PATH="$4:$PATH" node frontend/greenhouse/build.mjs) >>"$LOG" 2>&1 || return 1
    log "frontend/greenhouse built: $(grep -oE 'app\.[0-9a-f]+\.js' "$t/frontend/greenhouse/dist/web/index.html" 2>/dev/null | head -1)"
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
    build_greenhouse "$STAGING" "$before" "$sha" "/opt/nvm/versions/node/$nv/bin" || { log "staging: frontend/greenhouse build FAILED for ${sha:0:7}"; post_status "$sha" failure "frontend/greenhouse build failed"; return 1; }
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
workers_need_restart() { # $1 old sha, $2 new sha -> 0 restart cf-bots (also when it cannot tell), 1 nothing they load changed
    local out t; t="$(next_tree "$(resolve "$2")")" || return 0
    out="$(cd "$t" && PATH="$(prod_node_bin):$PATH" timeout 60 node scripts/ci/worker-scope.mjs "$1" "$2" 2>/dev/null)" || return 0
    [[ "$out" != "skip "* ]]
}
affected_apps() { # $1 old sha, $2 new sha -> pm2 app names to restart
    local files; files="$(g diff --name-only "$1" "$2")"
    local apps="" botfiles="$files"
    # dashboard-only files do not restart the bot once cf-dashboard serves every dashboard route
    dash_serves_all && botfiles="$(grep -vE '^(dashboard/(views|public|content)/|services/dashboard/)' <<<"$files" || true)"
    [ -n "$botfiles" ] && grep -qvE '^(services/cfx/|services/edge/|services/web/|services/dashboard/|services/voice-sidecar/|frontend/greenhouse/|stream-relay/|cf-jellyfin/|windrose-agent/|desktop/|windows/|docs/|tests/|\.forgejo/|\.github/|scripts/internal-git/|scripts/deploy\.sh$|AGENTS\.md$|[^/]+\.md$)' <<<"$botfiles" && apps="$apps CertiFriedUtility"
    # cf-dashboard runs the same dashboard/core/utils code, but not the bot's commands/ and events/
    # They run no dashboard: the custom bots stay online when nothing they load changed.
    workers_enabled && [[ " $apps " == *" CertiFriedUtility "* ]] && workers_need_restart "$1" "$2" && apps="$apps cf-bots"
    dash_enabled && grep -qvE '^(commands/|events/|index\.js$|services/cfx/|services/edge/|services/web/|services/bot-worker/|services/voice-sidecar/|frontend/greenhouse/|stream-relay/|cf-jellyfin/|windrose-agent/|desktop/|windows/|docs/|tests/|\.forgejo/|\.github/|scripts/|AGENTS\.md$|[^/]+\.md$)' <<<"$files" && apps="$apps cf-dashboard"
    grep -qE '^(services/cfx/|frontend/greenhouse/|utils/|package-lock\.json$)' <<<"$files" && apps="$apps greenhouse-tycoon"
    grep -qE '^stream-relay/' <<<"$files" && apps="$apps certifried-stream"
    grep -qE '^services/voice-sidecar/' <<<"$files" && apps="$apps voice-sidecar"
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
        [[ " $plain " != *" CertiFriedUtility "* ]] || date +%s > "$STATE/last-bot-restart"   # bot_gap_left counts from here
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
# Batching (owner, 2026-12-29). A deploy that restarts the bots takes them all offline for about 20 s, and in December
# half of them came within an hour of the one before. So a train or land that would restart them waits until
# CF_DEPLOY_BOT_GAP minutes after their last restart, and everything ready by then goes live in one restart. What leaves
# the bots running never waits, nor do promote, rollback and --now. With the 10-minute cron train nothing waits longer
# than an hour because of this.
BOT_GAP_DEFAULT=50
bot_gap_left() { # $1 production's sha, $2 new sha -> seconds until this deploy may restart the bots (0: now, or it does not)
    local last left
    last="$(cat "$STATE/last-bot-restart" 2>/dev/null || true)"
    if [ "${CF_DEPLOY_NOW:-0}" = 1 ] || [ -z "$1" ] || ! [[ "$last" =~ ^[0-9]+$ ]]; then echo 0; return 0; fi
    left=$(( last + ${CF_DEPLOY_BOT_GAP:-$BOT_GAP_DEFAULT} * 60 - $(date +%s) ))
    if [ "$left" -gt 0 ] && [[ " $(affected_apps "$1" "$2") " == *" CertiFriedUtility "* ]]; then echo "$left"; else echo 0; fi
}
hold() { # $1 who, $2 sha, $3 seconds, $4 commits: $2 is tested and waits for the next restart (logged once per commit)
    local until=$(( $(date +%s) + $3 ))
    [ "$(cut -d' ' -f1 "$STATE/held" 2>/dev/null || true)" = "$2" ] || log "$1: ${2:0:7} is tested and ready ($4 commit(s)); the bots restarted less than ${CF_DEPLOY_BOT_GAP:-$BOT_GAP_DEFAULT} min ago, so it waits until $(date -u -d "@$until" +%H:%M) UTC and goes live in one restart with whatever else is ready. Urgent: scripts/deploy.sh land ${2:0:7} --now"
    printf '%s %s %s\n' "$2" "$until" "$4" > "$STATE/held"
}
held_report() { # one line about a waiting deploy, or nothing
    local sha until n
    [ -r "$STATE/held" ] || return 0
    read -r sha until n < "$STATE/held" || return 0
    in_prod "$sha" && return 0
    echo "${sha:0:7} ($n commit(s)) is tested and goes live from $(date -u -d "@$until" +%H:%M) UTC with the next train; urgent: land ${sha:0:7} --now"
}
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
# The commit that goes live next (2026-12-29). Pages, styles and pictures are read from $PROD the moment they lie there,
# while CI, staging and the wait for the next bot restart take 10 to 60 minutes. Main used to be pulled into $PROD first, so
# for that long people had new pages on the old program, and after a failed CI run they kept them. Now $PROD gets the commit
# in promote, seconds before the restart. What has to be read of it before that (its migrations, what a custom-bot worker
# loads) is read in $NEXT, a worktree with production's .env and packages.
next_tree() { # $1 full sha -> prints the tree that holds it: $PROD, or $NEXT checked out at it
    local d
    [ "$(g rev-parse HEAD)" != "$1" ] || { echo "$PROD"; return 0; }
    if [ ! -e "$NEXT/.git" ]; then g worktree prune; g worktree add -q --force --detach "$NEXT" "$1" >&2 || return 1; fi
    git -C "$NEXT" checkout -q -f --detach "$1" >&2 || return 1
    ln -sfn "$PROD/.env" "$NEXT/.env"
    for d in $NPM_DIRS; do [ ! -d "$NEXT/$d" ] || ln -sfn "$PROD/$d/node_modules" "$NEXT/$d/node_modules"; done
    echo "$NEXT"
}
migrate_tree() { # whose migrations production needs: the commit land or train tested last while it waits to go live, else $PROD
    local n; n="$(git -C "$NEXT" rev-parse -q --verify HEAD 2>/dev/null || true)"
    if [ -n "$n" ] && [ "$n" != "$(g rev-parse HEAD)" ] && g merge-base --is-ancestor HEAD "$n" 2>/dev/null; then echo "$NEXT"; else echo "$PROD"; fi
}
# Production migrations (2026-11-22): promote refuses while the production DB lacks a migration of the commit being
# promoted, so new code never runs against an old schema. prod_pending_migrations lists the files above the floor
# (CF_STAGING_MIGRATE_AFTER) in $1/migrations with no row in production's `migrations` table, using the runner's
# own --dry-run (read-only: it connects, checks SELECT DATABASE() is production's DB_NAME, lists, runs nothing).
# Output: one file name per line (.js to run, .sql to apply by hand). rc 2 = could not check (reason on stdout).
prod_pending_migrations() { # $1 tree
    local pdb out after="${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}"
    grep -q -- '--pending-after' "$1/migrations/run.js" 2>/dev/null || return 0
    pdb="$(env_value "$PROD/.env" DB_NAME)"; [ -n "$pdb" ] || { echo "production's DB_NAME is unreadable"; return 2; }
    out="$(cd "$1" && PATH="$(prod_node_bin):$PATH" timeout 120 node migrations/run.js --pending-after="$after" --require-db="$pdb" --dry-run 2>&1)" \
        || { echo "the migration check failed: $(tail -n 1 <<<"$out" | cut -c1-200)"; return 2; }
    grep -aq '^Database check: connected to ' <<<"$out" || { echo "the migration check did not confirm the database"; return 2; }
    parse_pending_migrations <<<"$out"
}
parse_pending_migrations() { # the runner's --dry-run output on stdin -> pending file names, one per line
    sed -nE 's/^  (apply by hand \(\.sql, not run\): )?([0-9][^ ]*\.(js|sql))\r?$/\2/p'
}
check_prod_migrations() { # $1 full sha
    local tree pend rc=0
    tree="$(next_tree "$1")" || die "could not check out ${1:0:7} in $NEXT to read its migrations; not promoting"
    pend="$(prod_pending_migrations "$tree")" || rc=$?
    if [ $rc != 0 ]; then
        [ "${CF_DEPLOY_ALLOW_PENDING_MIGRATIONS:-0}" = 1 ] && { log "WARN: production migrations not checked ($pend); CF_DEPLOY_ALLOW_PENDING_MIGRATIONS=1"; return 0; }
        die "could not check production's migrations ($pend); not promoting"
    fi
    [ -z "$pend" ] && { log "production migrations: none pending"; return 0; }
    if [ "${CF_DEPLOY_ALLOW_PENDING_MIGRATIONS:-0}" = 1 ]; then log "WARN: promoting with unapplied production migrations: $(echo $pend)"; return 0; fi
    die "production's database lacks migration(s) of this commit: $(echo $pend). Apply them first with scripts/deploy.sh prod-migrate (a .sql one by hand, then node migrations/run.js NAME --record-only), then promote"
}
prod_migrate() { # $1 optional --dry-run: production's pending .js migrations above the floor, with the repo's runner
    local pdb tree out rc=0 after="${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}"
    case "${1:-}" in ''|--dry-run) ;; *) die "prod-migrate takes only --dry-run" ;; esac
    tree="$(migrate_tree)"
    grep -q -- '--pending-after' "$tree/migrations/run.js" || die "the runner in $tree has no batch mode"
    pdb="$(env_value "$PROD/.env" DB_NAME)"; [ -n "$pdb" ] || die "production's DB_NAME is unreadable"
    if [ -z "${1:-}" ]; then take_prod_lock "prod-migrate"; wait_quiet; fi
    out="$(cd "$tree" && PATH="$(prod_node_bin):$PATH" timeout 900 node migrations/run.js --pending-after="$after" --require-db="$pdb" ${1:-} 2>&1)" || rc=$?
    printf '%s\n' "$out" | sed 's/^/  migrate: /' >> "$LOG"
    log "production migrations of $(git -C "$tree" rev-parse --short HEAD) ($pdb, above $after${1:+, $1}): $(grep -aE '^(No pending|[0-9]+ pending|Applied|Running|Done|  [0-9]|  apply)' <<<"$out" | tr '\n' ' ' | cut -c1-600)"
    [ $rc = 0 ] || die "production migrations FAILED (rc $rc): $(tail -n 3 <<<"$out" | tr '\n' ' ' | cut -c1-300)"
}
promote() {
    local sha; sha="$(resolve "${1:-HEAD}")"
    g merge-base --is-ancestor HEAD "$sha" || die "the production working copy is at $(g rev-parse --short HEAD), which ${sha:0:7} does not contain (push to Forgejo main, then scripts/deploy.sh land ${sha:0:7}; to go back: scripts/deploy.sh rollback)"
    require_clean_tree "promote"
    [ "$(ci_state "$sha")" = success ] || die "CI is not green for ${sha:0:7} ($(ci_state "$sha"))"
    [ -e "$STATE/staging-ok/$sha" ] || die "${sha:0:7} has not passed staging (scripts/deploy.sh staging ${sha:0:7})"
    check_prod_migrations "$sha"
    local prev; prev="$(prod_tags | head -1)"
    local base=""; [ -z "$prev" ] || base="$(g rev-parse "$prev^{commit}")"
    [ "$base" = "$sha" ] && { log "production already at $prev (${sha:0:7})"; return 0; }
    local apps; apps="$(affected_apps "${base:-$sha~1}" "$sha")"
    take_prod_lock "promote ${sha:0:7}"
    wait_quiet
    if [ "$(g rev-parse HEAD)" != "$sha" ]; then   # not a moment earlier: see next_tree
        require_clean_tree "promote"
        g merge -q --ff-only "$sha" || die "could not fast-forward $PROD to ${sha:0:7}; production is as it was"
        log "the production working copy is at ${sha:0:7}"
    fi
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
    [[ " $apps " == *" CertiFriedUtility "* && " $apps " != *" cf-bots "* ]] && workers_enabled && log "cf-bots stay online: nothing the custom bots load changed"
    if [ -n "$apps" ]; then
        apply_apps $apps || die "pm2 restart/reload failed"
    else
        log "no running app is affected by this change (docs/tests/desktop only)"
    fi
    # the Activity page and the game's page are static output: built once the new tree is live (no restart; read per page load)
    build_activities "$PROD" "$base" "$sha" "$(prod_node_bin)" || log "deploy: ERROR: frontend/activities build failed for $tag (run node frontend/activities/build.mjs in $PROD)"
    build_greenhouse "$PROD" "$base" "$sha" "$(prod_node_bin)" || log "deploy: ERROR: frontend/greenhouse build failed for $tag (run node frontend/greenhouse/build.mjs in $PROD)"
    if wait_health 900 && wait_edge 120; then
        rm -f "$STATE/held"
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
    build_activities "$PROD" "$from" "$sha" "$(prod_node_bin)" && build_greenhouse "$PROD" "$from" "$sha" "$(prod_node_bin)" || log "WARN: a page's build failed; it stays as it was before the rollback"
    local tag; tag="prod-$(date -u +%Y%m%d-%H%M%S)-rollback"
    g tag -a "$tag" -m "rollback to $target" "$sha"; g push -q origin HEAD "$tag" || log "WARN: push of the rollback commit failed; push later"
    wait_health 900 && wait_edge 120 && log "ROLLED BACK to $target as $tag" || { log "health not back after rollback"; exit 3; }
}

# ---------------------------------------------------------------- ship
# For ship in $PROD only, which commits there. Forgejo main may be ahead of the working copy (a merged Renovate PR):
# fast-forward only, never merge or rebase. train and land leave $PROD alone until promote (next_tree).
sync_main() {
    g fetch -q origin main || die "could not fetch from Forgejo"
    g merge-base --is-ancestor origin/main HEAD && return 0
    g merge-base --is-ancestor HEAD origin/main || die "the working copy and Forgejo main have diverged; resolve by hand"
    g merge -q --ff-only origin/main || die "could not fast-forward to Forgejo main $(g rev-parse --short origin/main) (an uncommitted change touches the same file?)"
    log "fast-forwarded the working copy to Forgejo main $(g rev-parse --short HEAD) (merged PRs)"
}
# ship_tree: the tree ship commits in. Run from a worktree of this repo (git worktree add, same .git), ship commits
# THERE and pushes to Forgejo main without touching $PROD (2026-11-23: the supported agent path, docs/agent-deploy.md).
# Run from anywhere else it is $PROD, which must be clean (require_clean_tree), so ship there only re-syncs.
ship_tree() {
    local top; top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
    if [ -n "$top" ] && [ "$top" != "$PROD" ] && [ "$(git -C "$top" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" = "$PROD/.git" ]; then
        echo "$top"
    else
        echo "$PROD"
    fi
}
ship() {
    local msg="" all=0 paths=() t
    while [ $# -gt 0 ]; do case "$1" in -m) msg="$2"; shift ;; --all) all=1 ;; *) paths+=("$1") ;; esac; shift; done
    [ -n "$msg" ] || die "ship needs -m \"message\""
    t="$(ship_tree)"
    if [ "$t" = "$PROD" ]; then
        require_clean_tree "ship (in $PROD)"
        sync_main
    else
        # a worktree: its branch must already contain Forgejo main (a fast-forward push; never a merge or force)
        git -C "$t" fetch -q origin main || die "could not fetch from Forgejo"
        git -C "$t" merge-base --is-ancestor origin/main HEAD || die "the worktree $t does not contain Forgejo main $(git -C "$t" rev-parse --short origin/main); rebase it first: git -C $t rebase origin/main"
    fi
    if [ $all = 1 ]; then git -C "$t" add -A; else [ ${#paths[@]} -gt 0 ] || die "name the paths to commit (or --all)"; (cd "$t" && git add -- "${paths[@]}"); fi
    git -C "$t" diff --cached --quiet && die "nothing staged in $t"
    (cd "$t" && CF_SCAN_ENV_ROOT="$PROD" bash scripts/internal-git/scan-check.sh) || die "secret gate failed; nothing committed (unstage with: git -C $t reset)"
    git -C "$t" commit -q -m "$msg

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
    local sha; sha="$(git -C "$t" rev-parse HEAD)"
    git -C "$t" push -q origin HEAD:main || die "push to Forgejo failed (main moved? git -C $t pull --rebase origin main, then push and land)"
    log "shipped ${sha:0:7} from $t: $msg"
    sleep 5; wait_ci "$sha"
    staging_locked "$sha" || die "staging smoke failed for ${sha:0:7}; do NOT promote"
    if [ "$t" = "$PROD" ]; then
        log "ready to promote: scripts/deploy.sh promote ${sha:0:7} (or leave it to the next scripts/deploy.sh train)"
    else
        log "ready: $PROD/scripts/deploy.sh land ${sha:0:7} (or leave it to the next scripts/deploy.sh train)"
    fi
}

# ---------------------------------------------------------------- train
# One promote for everything shipped since the last prod-* tag, instead of one per ship (39 promotes = 39 reconnects of
# every bot on 2026-11-21/22). A train takes Forgejo main's newest commit, waits for its CI (wait_ci follows a superseded
# run), stages it in the queue if no staging run passed it, then runs promote (quiet window, migration guard, prod lock),
# which brings it into the shared tree $PROD and restarts. When main moves on while it waits for CI, it re-targets the new
# commit at once (2026-11-23: a train waited an hour on 7ebc8ca's superseded run and the next two trains skipped).
# Waiting is capped (CF_TRAIN_MAX_WAIT for CI + the staging queue, CF_TRAIN_QUIET_WAIT for
# the quiet window), so a train never holds train.lock for an hour; one that runs out of time promotes nothing and the
# next cron train carries on. Once main's CI is green it is staged and promoted even if main moved meanwhile (it is still
# green + staged; the newer commits go with the next train). If main's CI failed (and main did not move past it) it
# promotes nothing and names the newest older commit that is green and staged.
# train_wait_ci HEAD DEADLINE -> 0 green, 1 failed, 2 main moved on (re-target), 3 out of time. Never waits on a run of a
# commit that is no longer main's HEAD (Forgejo cancels superseded runs, or leaves them queued "pending").
train_wait_ci() {
    local head="$1" deadline="$2" st m
    while :; do
        st="$(ci_state "$head")"
        [ "$st" = success ] && { log "CI green for ${head:0:7}"; return 0; }
        g fetch -q origin main 2>/dev/null || true
        m="$(g rev-parse origin/main)"
        if [ "$m" != "$head" ]; then
            log "train: main moved to ${m:0:7} while CI for ${head:0:7} was $st; re-targeting the newest commit"; return 2
        fi
        [ "$st" = failure ] && return 1
        [ "$(date +%s)" -lt "$deadline" ] || { log "train: CI for ${head:0:7} still $st when the wait cap ran out"; return 3; }
        sleep "${CF_DEPLOY_CI_POLL:-15}"
    done
}
# train_run WHO: the rounds (train and land). Sets TRAIN_OUTCOME: promoted|held|current|gave-up. Dies on a failure.
# (Called plainly, never as `train_run || ...`: that would switch set -e off inside it.)
TRAIN_OUTCOME=""
train_run() {
    local who="$1" round head prev base n c rc left gap deadline
    deadline=$(( $(date +%s) + ${CF_TRAIN_MAX_WAIT:-1500} ))
    for round in $(seq 1 "${CF_TRAIN_ROUNDS:-12}"); do
        require_clean_tree "$who"
        g fetch -q origin main || die "could not fetch from Forgejo"
        head="$(g rev-parse origin/main)"
        g merge-base --is-ancestor HEAD "$head" || die "$who: the working copy has commits that are not on Forgejo main; push them from a worktree first"
        prev="$(prod_tags | head -1)"; base=""; [ -z "$prev" ] || base="$(g rev-parse "$prev^{commit}")"
        [ "$base" = "$head" ] && { log "$who: production ($prev) is already at main ${head:0:7}"; TRAIN_OUTCOME=current; return 0; }
        n='?'; [ -z "$base" ] || n="$(g rev-list --count "$base..$head" 2>/dev/null || echo '?')"
        log "$who: round $round: main ${head:0:7}, $n commit(s) since ${prev:-none}"
        rc=0; train_wait_ci "$head" "$deadline" || rc=$?
        case $rc in
            1)  for c in $(g rev-list --first-parent --max-count=40 "$head"); do
                    [ "$c" = "$base" ] && break
                    if [ "$(ci_state "$c")" = success ] && [ -e "$STATE/staging-ok/$c" ]; then log "$who: newest green + staged older commit: ${c:0:7}"; break; fi
                done
                die "$who: CI FAILED for main ${head:0:7}; nothing promoted (fix forward: push a fix to main)" ;;
            2)  continue ;;
            3)  log "$who: gave up after ${CF_TRAIN_MAX_WAIT:-1500}s of waiting; nothing promoted (the next cron train carries on)"
                TRAIN_OUTCOME=gave-up; return 0 ;;
        esac
        [ "$(g rev-parse origin/main)" = "$head" ] || log "$who: main moved on after CI went green; promoting ${head:0:7} now, the newer commits go with the next train"
        left=$(( deadline - $(date +%s) )); [ "$left" -ge 300 ] || left=300
        CF_DEPLOY_STAGING_WAIT="${CF_DEPLOY_STAGING_WAIT:-$left}" staging_locked "$head" || die "$who: staging failed for ${head:0:7}; nothing promoted"
        check_prod_migrations "$head"   # before a hold, so whoever lands a migration hears about it now and not an hour later
        gap="$(bot_gap_left "$base" "$head")"
        if [ "$gap" -gt 0 ]; then hold "$who" "$head" "$gap" "$n"; TRAIN_OUTCOME=held; return 0; fi
        IN_TRAIN=1 CF_DEPLOY_QUIET_TIMEOUT="${CF_DEPLOY_QUIET_TIMEOUT:-${CF_TRAIN_QUIET_WAIT:-600}}" promote "$head"
        TRAIN_OUTCOME=promoted; return 0
    done
    die "$who: main kept moving for ${CF_TRAIN_ROUNDS:-12} rounds; try again later"
}
train() {
    local fd
    exec {fd}>>"$STATE/train.lock"
    flock -n "$fd" || { log "train: another train is running ($(head -c 200 "$STATE/train.owner" 2>/dev/null)); nothing to do"; return 0; }
    printf 'train pid %s at %s\n' "$$" "$(date -u +%FT%TZ)" > "$STATE/train.owner"
    train_run train
}
# land [SHA] (2026-11-23): the agents' path for a commit already pushed to Forgejo main (from a worktree). Waits for a
# running train (train.lock, up to CF_LAND_WAIT), then runs the train's rounds: CI, staging, promote (pull --ff-only and
# restart). Production runs main's HEAD, so it lands main's newest commit, which contains SHA. Done when SHA is in a prod-* tag.
in_prod() { local t; t="$(prod_tags | head -1)"; [ -n "$t" ] && g merge-base --is-ancestor "$1" "$t^{commit}"; }
land() {
    local want="${1:-origin/main}" sha fd w="${CF_LAND_WAIT:-2700}"
    require_clean_tree "land"
    g fetch -q origin main || die "could not fetch from Forgejo"
    sha="$(g rev-parse --verify -q "$want^{commit}")" || die "land: $want is not a known commit (push it to Forgejo main first)"
    g merge-base --is-ancestor "$sha" origin/main || die "land: ${sha:0:7} is not on Forgejo main. From your worktree: git fetch origin && git rebase origin/main && git push origin HEAD:main, then land the pushed sha"
    if in_prod "$sha"; then log "land: ${sha:0:7} is already in production ($(prod_tags | head -1))"; return 0; fi
    exec {fd}>>"$STATE/train.lock"
    if ! flock -n "$fd"; then
        log "land: a train is running ($(head -c 200 "$STATE/train.owner" 2>/dev/null)); ${sha:0:7} waits up to ${w}s for it"
        flock -w "$w" "$fd" || die "land: train.lock still held after ${w}s; ${sha:0:7} not landed (see scripts/deploy.sh doctor)"
    fi
    printf 'land %s pid %s at %s\n' "${sha:0:7}" "$$" "$(date -u +%FT%TZ)" > "$STATE/train.owner"
    if in_prod "$sha"; then log "land: ${sha:0:7} went out with the train meanwhile ($(prod_tags | head -1))"; return 0; fi
    train_run land
    if in_prod "$sha"; then log "land: ${sha:0:7} is in production as $(prod_tags | head -1)"; return 0; fi
    if [ "$TRAIN_OUTCOME" = held ]; then
        log "land: ${sha:0:7} is queued: live from $(date -u -d "@$(cut -d' ' -f2 "$STATE/held")" +%H:%M) UTC, in one restart with whatever else is ready (cron train). Urgent: scripts/deploy.sh land ${sha:0:7} --now"
        return 0
    fi
    die "land: ${sha:0:7} is not in production yet ($TRAIN_OUTCOME); the next cron train carries on, or run land again"
}

# ---------------------------------------------------------------- small updates (2026-12-29, docs/dependencies.md)
# What goes to main is the very commit that was tested: main's newest commit with the update on top, tested on a branch of its own
# (CI runs on every branch), staged, and pushed as a fast-forward while main has not moved. So main is never in a state nobody tested. When
# main moves meanwhile, it starts again with the new main.
SMALL_FROM=renovate/small
SMALL_BRANCH=small-updates/candidate
# small_candidate TREE BASE: prints the commit that is BASE with Renovate's update on it. rc 1: nothing to do, or it stays a request
small_candidate() {
    local t="$1" base="$2" from out new
    from="$(g rev-parse -q --verify "origin/$SMALL_FROM^{commit}")" || { log "small updates: none waiting"; return 1; }
    [ -e "$t/.git" ] || { g worktree prune; g worktree add -q --force --detach "$t" "$base" >&2 || return 1; }
    git -C "$t" cherry-pick --abort >/dev/null 2>&1 || true
    git -C "$t" checkout -q -f --detach "$base" >&2 || return 1
    if ! git -C "$t" cherry-pick -n "$(g merge-base "$base" "$from")..$from" >/dev/null 2>&1; then
        git -C "$t" reset -q --hard "$base"; log "small updates: ${from:0:7} does not fit main ${base:0:7} any more; Renovate renews it next Monday"; return 1
    fi
    git -C "$t" diff --cached --quiet && { log "small updates: ${from:0:7} is in main already"; return 1; }
    # the author of the commit is who made the update; the date is Renovate's, so the same update on the same main is the same commit
    GIT_AUTHOR_DATE="$(g log -1 --format=%cI "$from")" GIT_COMMITTER_DATE="$(g log -1 --format=%cI "$from")" \
        git -C "$t" commit -q --no-verify -m "deps: small updates of harmless packages" -m "Collected by Renovate (${from:0:9}), taken over by scripts/deploy.sh small-updates." >&2 || return 1
    new="$(git -C "$t" rev-parse HEAD)"
    git -C "$t" checkout -q --detach "$base" || return 1   # main's own rules decide, not the update's
    out="$(cd "$t" && node scripts/renovate/check-small.mjs "$base" "$new" 2>&1)" || { log "small updates: ${from:0:7} stays a request: $out"; return 1; }
    log "small updates: $out"
    echo "$new"
}
small_wait_ci() { # $1 candidate, $2 base, $3 deadline -> 0 green, 1 failed, 2 main moved, 3 out of time
    local st
    while :; do
        st="$(ci_state "$1" || true)"
        [ "$st" = success ] && return 0
        [ "$st" = failure ] && return 1
        g fetch -q origin main 2>/dev/null || true
        [ "$(g rev-parse origin/main)" = "$2" ] || return 2
        [ "$(date +%s)" -lt "$3" ] || return 3
        sleep "${CF_DEPLOY_CI_POLL:-30}"
    done
}
small_push() { # $1 candidate, $2 base: under the train lock and the agents' ship lock -> 0 it is main, 2 main moved, 1 not now
    local lock="$STATE/agent-ship.lock" rc=1
    [ ! -e "$LOCKDIR/LOCK.prod-switch" ] && [ -z "$(foreign_locks)" ] || { log "small updates: somebody is installing a release"; return 1; }
    mkdir "$lock" 2>/dev/null || { log "small updates: an agent is bringing something to main"; return 1; }
    echo "small-updates pid $$ at $(date -u +%FT%TZ)" > "$lock/owner"
    if g fetch -q origin main && [ "$(g rev-parse origin/main)" = "$2" ]; then
        if g push -q origin "$1:refs/heads/main"; then rc=0; else rc=2; fi   # never forced: refused when main moved this second
    else rc=2; fi
    rm -f "$lock/owner"; rmdir "$lock"
    return $rc
}
small_updates() {
    local dry="" t="$STATE/small-updates" base cand rc fd try deadline
    case "${1:-}" in '') ;; --dry-run) dry=1 ;; *) die "small-updates takes only --dry-run" ;; esac
    # The switch: on since 30 December 2026, the owner's decision. Without this file nothing is changed, whoever starts it.
    [ -n "$dry" ] || [ -e "$STATE/small-updates.on" ] || { log "small updates: switched off (docs/dependencies.md); --dry-run shows what they would be"; return 0; }
    exec {fd}>>"$STATE/small-updates.lock"; flock -n "$fd" || { log "small updates: already running"; return 0; }
    deadline=$(( $(date +%s) + ${CF_SMALL_MAX_WAIT:-10800} ))
    for try in 1 2 3; do
        g fetch -q --prune origin || die "could not fetch from Forgejo"
        base="$(g rev-parse origin/main)"
        cand="$(small_candidate "$t" "$base")" || return 0
        [ -z "$dry" ] || { log "small updates: would test ${cand:0:7} on main ${base:0:7} (dry run)"; return 0; }
        g push -q --force origin "$cand:refs/heads/$SMALL_BRANCH" || die "small updates: could not push the branch to test"
        rc=0; small_wait_ci "$cand" "$base" "$deadline" || rc=$?
        case $rc in
            1) log "small updates: a test failed for ${cand:0:7}; they stay a request"; return 0 ;;
            2) log "small updates: main moved while ${cand:0:7} was tested; again with the new main"; continue ;;
            3) log "small updates: the tests of ${cand:0:7} did not finish in time; next time again"; return 0 ;;
        esac
        small_take "$cand" "$base" && return 0
        rc=$?; [ $rc = 2 ] || return 0
        log "small updates: main moved while ${cand:0:7} was on staging; again with the new main"
    done
    log "small updates: main kept moving; next time again"
}
small_take() ( # $1 candidate, $2 base: staging and the push, in a shell of its own so that the train lock and a die end with it
    exec {fd}>>"$STATE/train.lock"
    flock -w "${CF_LAND_WAIT:-2700}" "$fd" || { log "small updates: a release is being installed; next time again"; exit 1; }
    printf 'small-updates %s pid %s at %s\n' "${1:0:7}" "$$" "$(date -u +%FT%TZ)" > "$STATE/train.owner"
    g fetch -q origin main || exit 1
    [ "$(g rev-parse origin/main)" = "$2" ] || exit 2
    ( staging_locked "$1" ) || { log "small updates: staging failed for ${1:0:7}; they stay a request"; ( CF_DEPLOY_RESTAGE=1 staging_locked "$2" ) || true; exit 1; }
    rc=0; small_push "$1" "$2" || rc=$?
    [ $rc = 0 ] || exit $rc
    log "small updates: main is ${1:0:7}, tested as it is; the next train takes it along"
    g push -q origin --delete "$SMALL_BRANCH" || true
)

status() {
    echo "production tag : $(prod_tags | head -1) -> $(g rev-parse --short "$(prod_tags | head -1)^{commit}" 2>/dev/null)"
    echo "working copy   : $(g rev-parse --short HEAD) on $(g branch --show-current || echo detached); $(g status --porcelain --untracked-files=no | wc -l) tracked file(s) modified"
    echo "CI for HEAD    : $(ci_state "$(g rev-parse HEAD)")"
    echo "staging        : $(git -C "$STAGING" rev-parse --short HEAD 2>/dev/null) ($(systemctl is-active cf-staging-bot.service))"
    echo "staging-ok HEAD: $([ -e "$STATE/staging-ok/$(g rev-parse HEAD)" ] && echo yes || echo no)"
    echo "queued         : $(held_report | grep . || echo nothing)"
    lock_report | sed '1s/^/locks          : /; 2,$s/^/                 /'
    echo "cf-edge        : $(curl -fsS -m 5 http://127.0.0.1:3001/__edge/health 2>/dev/null | jq -c '{draining, bot: .pools.bot.up, web: .pools.web.up}' 2>/dev/null || echo 'not running (the dashboard owns :3001)')"
}
# doctor (2026-11-23): everything an agent needs before it ships or lands, read-only (takes, tests and breaks no lock).
TRAIN_LOG=$PROD/logs/deploy-train.log
doctor() {
    local p s head ptag pend rc=0 tl
    echo "== production tree ($PROD)"
    p="$(tree_problems "$PROD")"
    if [ -z "$p" ]; then echo "clean: on main at $(g rev-parse --short HEAD), no tracked changes"
    else echo "NOT CLEAN (ship/staging/promote/train/land refuse until this is fixed):"; printf '%s\n' "$p" | head -n 40; fi
    s="$(untracked_stray "$PROD")"
    [ -z "$s" ] || { echo "untracked outside the runtime dirs ($(wc -l <<<"$s"), not refused; should not be here):"; head -n 10 <<<"$s" | sed 's/^/  /'; }
    g fetch -q origin main 2>/dev/null || echo "(could not fetch from Forgejo)"
    echo "Forgejo main: $(g rev-parse --short origin/main); tree is $(g rev-list --count HEAD..origin/main 2>/dev/null || echo '?') commit(s) behind"
    echo "== locks (STALE after ${CF_LOCK_STALE_MIN:-45} min; report only)"
    lock_report
    echo "== train"
    tl="$(head -c 200 "$STATE/train.owner" 2>/dev/null | tr -d '\n')"
    if [ -n "$(owner_pid "$STATE/train.owner")" ] && pid_is_deploy "$(owner_pid "$STATE/train.owner")"; then echo "running: $tl"
    else echo "idle (last: ${tl:-never})"; fi
    [ -r "$TRAIN_LOG" ] && tail -n 6 "$TRAIN_LOG" | cut -c1-220 | sed 's/^/  /'
    echo "queued: $(held_report | grep . || echo nothing)"
    echo "== CI"
    head="$(g rev-parse HEAD)"; ptag="$(prod_tags | head -1)"
    echo "HEAD       ${head:0:7}: CI $(ci_state "$head"), staging $([ -e "$STATE/staging-ok/$head" ] && echo passed || echo 'not passed')"
    if [ -n "$ptag" ]; then
        s="$(g rev-parse "$ptag^{commit}")"
        echo "production ${s:0:7} ($ptag): CI $(ci_state "$s"); $(g rev-list --count "$s..$head") commit(s) on HEAD not yet promoted"
    else echo "production: no prod-* tag"; fi
    echo "== production migrations (above ${CF_STAGING_MIGRATE_AFTER:-$STAGING_MIGRATE_AFTER_DEFAULT}, read-only dry run)"
    pend="$(prod_pending_migrations "$(migrate_tree)")" || rc=$?
    if [ $rc != 0 ]; then echo "could not check: $pend"
    elif [ -z "$pend" ]; then echo "none pending"
    else echo "PENDING (promote refuses until applied: scripts/deploy.sh prod-migrate):"; sed 's/^/  /' <<<"$pend"; fi
    return 0
}

main() {
    local cmd="${1:-}" a rest=(); shift || true
    case "$cmd" in land|train)   # --now: see "Batching"
        for a in "$@"; do if [ "$a" = --now ]; then export CF_DEPLOY_NOW=1; else rest+=("$a"); fi; done
        set -- ${rest[@]+"${rest[@]}"} ;;
    esac
    case "$cmd" in
        ship) ship "$@" ;;
        staging) require_clean_tree staging; staging_locked "$@" ;;
        promote) promote "$@" ;;
        rollback) rollback "$@" ;;
        train) train ;;
        land) land "$@" ;;
        small-updates) small_updates "$@" ;;
        prod-migrate) prod_migrate "$@" ;;
        status) status ;;
        doctor) doctor ;;
        quiet) if quiet_now >>"$LOG" 2>&1; then echo "quiet"; else echo "not quiet (owner live?)"; return 1; fi ;;
        staging-migrate) # manual run / dry run on the staging DB only, with the node staging runs on
            local nv; nv="$(env_value /srv/staging/node-version.env CF_NODE_VERSION)"; nv="${nv:-v20.20.0}"
            case "${1:-}" in ''|--dry-run) ;; *) die "staging-migrate takes only --dry-run" ;; esac
            staging_migrate "/opt/nvm/versions/node/$nv/bin" "${1:-}" ;;
        ci) wait_ci "$(resolve "${1:-HEAD}")" ;;
        *) sed -n '2,/^set -Eeuo pipefail$/p' "$0" | sed '$d'; exit 1 ;;
    esac
}
# Keep this the last line: bash reads a script while it runs, and a rollback rewrites this file mid-run.
main "$@"; exit $?
