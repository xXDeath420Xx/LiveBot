// scripts/deploy.sh sturdiness (2026-11-23): the production tree guard, the train re-targeting a moved main instead of
// waiting on a superseded CI run (and its wait cap), wait_ci following the newest run, lock ages (STALE), land and
// ship from a worktree. The functions are cut out of deploy.sh and run in bash against temp git repos (an "origin"
// bare repo standing in for Forgejo, a clone standing in for /home/death/CertiFriedUtility).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';

const src = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const fn = (name) => {
    const one = src.match(new RegExp(`^${name}\\(\\) \\{ .*\\}$`, 'm'));   // a one-line function
    if (one) return one[0];
    const m = src.match(new RegExp(`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?^\\}$`, 'm'));
    assert.ok(m, `${name}() is in deploy.sh`);
    return m[0];
};
const FNS = ['tree_problems', 'untracked_stray', 'require_clean_tree', 'age_min', 'stale_tag', 'pid_is_deploy', 'owner_pid',
    'lock_report', 'train_wait_ci', 'train_run', 'sync_main', 'wait_ci', 'ship_tree', 'in_prod', 'land', 'prod_tags', 'next_tree', 'migrate_tree', 'resolve',
    'bot_gap_left', 'hold', 'held_report'];
const GITENV = {
    ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'init.defaultBranch', GIT_CONFIG_VALUE_1: 'main', GIT_TERMINAL_PROMPT: '0',
};
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-')));
// ci_state is stubbed: $D/ci/<full sha> holds the state (none when missing)
const prelude = (dir) => `set -Eeuo pipefail
D=${dir}; PROD=$D/prod; STATE=$D/state; NEXT=$STATE/next; NPM_DIRS=". dashboard"; LOCKDIR=$D/lockdir; mkdir -p "$STATE/staging-ok" "$LOCKDIR" "$D/ci"
RUNTIME_DIRS="logs data dashboard/data temp_audio uploads .secrets"
log() { printf '%s\\n' "$*" >> $D/log; }
die() { log "DIE $*"; printf 'DIE %s\\n' "$*" >&2; exit 1; }
g() { git -C "$PROD" "$@"; }
ci_state() { cat "$D/ci/$1" 2>/dev/null || echo none; }
setci() { echo "$2" > "$D/ci/$(git -C "$D/work" rev-parse "$1")"; }
check_prod_migrations() { if [ -e $D/pending ]; then die "production's database lacks migration(s) of this commit: $(cat $D/pending)"; fi; }
affected_apps() { cat $D/apps 2>/dev/null || true; }   # what a promote would restart
BOT_GAP_DEFAULT=${src.match(/^BOT_GAP_DEFAULT=(\d+)$/m)[1]}
commit() { echo "$1" > "$D/work/$1.txt"; git -C "$D/work" add -A; git -C "$D/work" commit -qm "$1"; }
mkrepos() {
    git init -q --bare "$D/origin.git"
    git init -q "$D/work"; git -C "$D/work" remote add origin "$D/origin.git"
    printf 'logs/\\n' > "$D/work/.gitignore"; commit A; git -C "$D/work" push -q origin HEAD:main
    git clone -q "$D/origin.git" "$PROD"
    git -C "$PROD" tag prod-0 HEAD
}
${FNS.map(fn).join('\n')}
`;
const run = (dir, body, env = {}) => spawnSync('bash', ['-c', `${prelude(dir)}\n${body}`], { encoding: 'utf8', env: { ...GITENV, ...env } });
const ok = (dir, body, env) => {
    const r = run(dir, body, env);
    assert.equal(r.status, 0, `bash failed (${r.status}): ${r.stderr}\n${logOf(dir)}`);
    return r.stdout;
};
const logOf = (dir) => (fs.existsSync(`${dir}/log`) ? fs.readFileSync(`${dir}/log`, 'utf8') : '');
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true });

test('tree guard: a clean tree with untracked runtime data passes', () => {
    const dir = tmp();
    ok(dir, 'mkrepos; mkdir -p $PROD/data/digimon-images $PROD/logs; echo x > $PROD/data/dep-audit-state.json; echo 1 > $PROD/data/digimon-images/1.png; echo l > $PROD/logs/a.log; require_clean_tree ship; echo PASSED');
    assert.equal(ok(dir, 'tree_problems').trim(), '');
    assert.equal(ok(dir, 'untracked_stray').trim(), '', 'data/ files are runtime files');
    rm(dir);
});

test('folders the apps write to: made in staging, writable for the app\'s group, and their files are no stray files', () => {
    const dir = tmp();
    const list = src.match(/^RUNTIME_DIRS="[^"]+"$/m)[0];                      // the real list and the real line that creates them
    const create = src.match(/^ {4}local d; for d in \$RUNTIME_DIRS; do .*$/m)[0];
    ok(dir, `mkrepos; ${list}
STAGING=$D/staging; mkdir -p "$STAGING"; prepare() { ${create.trim()}
}; prepare; prepare`);
    for (const d of ['sounds', 'sounds/default', 'models/kokoro/previews', 'piper_models/previews', 'temp_audio']) {
        assert.equal(fs.statSync(`${dir}/staging/${d}`).mode & 0o770, 0o770, d);
    }
    // Uploaded clips are not ignored by git (the voice models are), so they would be named.
    const written = 'mkdir -p $PROD/sounds/200000000000000001; echo x > $PROD/sounds/200000000000000001/airhorn.mp3';
    assert.equal(ok(dir, `${list}\n${written}\nuntracked_stray`).trim(), '', 'a clip somebody uploaded');
    fs.writeFileSync(`${dir}/prod/sounds.js`, 'x');
    assert.equal(ok(dir, `${list}\nuntracked_stray`).trim(), 'sounds.js', 'something that only starts like it is still named');
    rm(dir);
});

test('tree guard: tracked edits, staged changes and new stray files are named; the refusal points to a worktree', () => {
    const dir = tmp();
    ok(dir, 'mkrepos');
    fs.appendFileSync(`${dir}/prod/A.txt`, 'hand edit\n');
    let r = run(dir, 'require_clean_tree "promote"; echo SHOULD-NOT-PASS');
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /SHOULD-NOT-PASS/);
    assert.match(r.stderr, /promote REFUSED: the production tree .*prod is not a clean checkout of main/);
    assert.match(r.stderr, /changed:  M A\.txt/);
    assert.match(r.stderr, /worktree add/);
    assert.match(r.stderr, /deploy\.sh land SHA/);
    // a staged reversal (the 97-path incident) is caught too
    execFileSync('git', ['-C', `${dir}/prod`, 'checkout', '--', 'A.txt'], { env: GITENV });
    execFileSync('git', ['-C', `${dir}/prod`, 'rm', '-q', '--cached', '.gitignore'], { env: GITENV });
    r = run(dir, 'require_clean_tree train');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /changed: D  \.gitignore/);
    execFileSync('git', ['-C', `${dir}/prod`, 'reset', '-q'], { env: GITENV });
    // an untracked stray file is reported, never refused
    fs.writeFileSync(`${dir}/prod/stray-test.js`, 'x');
    assert.equal(ok(dir, 'untracked_stray').trim(), 'stray-test.js');
    ok(dir, 'require_clean_tree staging');
    rm(dir);
});

test('tree guard: an unfinished cherry-pick and a detached HEAD are refused', () => {
    const dir = tmp();
    ok(dir, 'mkrepos');
    fs.writeFileSync(`${dir}/prod/.git/CHERRY_PICK_HEAD`, '0000000000000000000000000000000000000000\n');
    let r = run(dir, 'require_clean_tree land');
    assert.match(r.stderr, /in progress: CHERRY_PICK_HEAD/);
    fs.rmSync(`${dir}/prod/.git/CHERRY_PICK_HEAD`);
    execFileSync('git', ['-C', `${dir}/prod`, 'checkout', '-q', '--detach'], { env: GITENV });
    r = run(dir, 'require_clean_tree land');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /not on branch main \(detached HEAD at [0-9a-f]+\)/);
    rm(dir);
});

test('train_wait_ci: main moving while CI runs re-targets at once; a failed run with no newer push stops; the cap holds', () => {
    const dir = tmp();
    // CI for A "running" forever (the superseded run Forgejo leaves queued); B is pushed a second later
    let out = ok(dir, `mkrepos; A=$(g rev-parse HEAD); setci HEAD running; commit B
        ( sleep 1; git -C $D/work push -q origin HEAD:main ) &
        t0=$(date +%s); rc=0; CF_DEPLOY_CI_POLL=0.2 train_wait_ci "$A" $((t0 + 60)) || rc=$?; wait
        echo "rc=$rc took=$(( $(date +%s) - t0 ))"`);
    assert.match(out, /rc=2 took=[0-4]\b/);
    assert.match(logOf(dir), /train: main moved to [0-9a-f]{7} while CI for [0-9a-f]{7} was running; re-targeting the newest commit/);
    out = ok(dir, 'A=$(g rev-parse origin/main); setci HEAD failure; rc=0; train_wait_ci "$A" $(( $(date +%s) + 60 )) || rc=$?; echo rc=$rc');
    assert.match(out, /rc=1/);
    out = ok(dir, 'A=$(g rev-parse origin/main); setci HEAD running; t0=$(date +%s); rc=0; CF_DEPLOY_CI_POLL=0.2 train_wait_ci "$A" $((t0 + 2)) || rc=$?; echo "rc=$rc took=$(( $(date +%s) - t0 ))"');
    assert.match(out, /rc=3 took=[2-4]\b/);
    out = ok(dir, 'A=$(g rev-parse origin/main); setci HEAD success; rc=0; train_wait_ci "$A" 0 || rc=$?; echo rc=$rc');
    assert.match(out, /rc=0/);
    rm(dir);
});

test('train_run: waits on A, main moves to B, promotes B (CI green + staged), never A', () => {
    const dir = tmp();
    const body = `mkrepos; commit A2; git -C $D/work push -q origin HEAD:main; setci HEAD running; commit B; setci HEAD success
        staging_locked() { echo "$1" >> $D/staged; touch "$STATE/staging-ok/$1"; }
        promote() { echo "$1" >> $D/promoted; }
        ( sleep 1; git -C $D/work push -q origin HEAD:main ) &
        CF_DEPLOY_CI_POLL=0.2 CF_TRAIN_MAX_WAIT=60 train_run train; wait
        echo "outcome=$TRAIN_OUTCOME"; echo "B=$(git -C $D/work rev-parse HEAD)"`;
    const out = ok(dir, body);
    const B = out.match(/B=([0-9a-f]+)/)[1];
    assert.match(out, /outcome=promoted/);
    assert.equal(fs.readFileSync(`${dir}/promoted`, 'utf8').trim(), B);
    assert.equal(fs.readFileSync(`${dir}/staged`, 'utf8').trim(), B);
    assert.match(logOf(dir), /train: round 1: main [0-9a-f]{7}, 1 commit\(s\) since prod-0/);
    assert.match(logOf(dir), /re-targeting the newest commit/);
    assert.match(logOf(dir), /train: round 2: main [0-9a-f]{7}, 2 commit\(s\)/);
    rm(dir);
});

test('train_run: a run that never finishes makes the train give up after the cap (lock not held for an hour)', () => {
    const dir = tmp();
    const out = ok(dir, `mkrepos; commit A2; git -C $D/work push -q origin HEAD:main; setci HEAD running
        staging_locked() { echo SHOULD-NOT-STAGE >> $D/staged; }; promote() { echo SHOULD-NOT-PROMOTE >> $D/promoted; }
        t0=$(date +%s); CF_DEPLOY_CI_POLL=0.2 CF_TRAIN_MAX_WAIT=2 train_run train; echo "outcome=$TRAIN_OUTCOME took=$(( $(date +%s) - t0 ))"`);
    assert.match(out, /outcome=gave-up took=[2-4]\b/);
    assert.equal(fs.existsSync(`${dir}/promoted`), false);
    assert.match(logOf(dir), /gave up after 2s of waiting; nothing promoted \(the next cron train carries on\)/);
    rm(dir);
});

test('train_run: refuses a dirty production tree before it syncs; red CI on HEAD promotes nothing', () => {
    const dir = tmp();
    ok(dir, 'mkrepos');
    fs.appendFileSync(`${dir}/prod/A.txt`, 'hand edit\n');
    let r = run(dir, 'promote() { echo P >> $D/promoted; }; train_run train');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /train REFUSED/);
    execFileSync('git', ['-C', `${dir}/prod`, 'checkout', '--', 'A.txt'], { env: GITENV });
    r = run(dir, 'commit C; git -C $D/work push -q origin HEAD:main; setci HEAD failure; promote() { echo P >> $D/promoted; }; train_run train');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /train: CI FAILED for main [0-9a-f]{7}; nothing promoted/);
    assert.equal(fs.existsSync(`${dir}/promoted`), false);
    rm(dir);
});

test('wait_ci: a cancelled run follows the NEWEST containing run, re-picked on every poll', () => {
    const dir = tmp();
    // A cancelled; B (contains A) queued; then C is pushed and B is left pending (superseded): C goes green
    const out = ok(dir, `mkrepos; commit A2; git -C $D/work push -q origin HEAD:main; A=$(git -C $D/work rev-parse HEAD); setci HEAD cancelled
        commit B; git -C $D/work push -q origin HEAD:main; setci HEAD running; commit C
        ( sleep 1; git -C $D/work push -q origin HEAD:main; setci HEAD success ) &
        CF_DEPLOY_CI_POLL=0.2 CF_DEPLOY_CI_TIMEOUT=20 wait_ci "$A"; wait; echo DONE`);
    assert.match(out, /DONE/);
    const log = logOf(dir);
    assert.match(log, /is cancelled \(superseded by a newer push\); using the run of [0-9a-f]{7}/);
    assert.match(log, /CI green for [0-9a-f]{7} \(run of [0-9a-f]{7}\)/);
    assert.equal(log.match(/using the run of/g).length, 2, 'logged once per run followed (B, then C), not every poll');
    rm(dir);
});

test('lock_report: holders with ages; older than 45 min is STALE (report only); dead holders are not listed', () => {
    const dir = tmp();
    const live = spawn('bash', ['-c', 'sleep 10; true', 'deploy.sh'], { stdio: 'ignore' });
    const out = ok(dir, `mkdir -p "$STATE/agent-ship.lock"; echo "wave-c agent pid 1 at x" > "$STATE/agent-ship.lock/owner"
        echo "deploy.sh promote abc by death pid 42 at x" > "$LOCKDIR/LOCK.prod-switch"; touch -d '-50 minutes' "$LOCKDIR/LOCK.prod-switch"
        : > "$LOCKDIR/LOCK.prod-switch.guard"
        echo "train pid ${live.pid} at x" > "$STATE/train.owner"
        echo "staging abc pid 99999999 at x" > "$STATE/staging.owner"
        lock_report`);
    assert.match(out, /^agent-ship\.lock: wave-c agent pid 1 at x {2}\(0 min\)$/m);
    assert.match(out, /^LOCK\.prod-switch: .*\(50 min\) STALE \(older than 45 min; report only, not broken\)$/m);
    assert.match(out, new RegExp(`^train\\.lock: train pid ${live.pid} at x \\(0 min\\)$`, 'm'));
    assert.doesNotMatch(out, /staging\.lock|\.guard/);
    assert.ok(fs.existsSync(`${dir}/lockdir/LOCK.prod-switch`), 'a stale lock is never broken');
    assert.match(ok(dir, 'rm -rf "$STATE/agent-ship.lock" "$LOCKDIR"/LOCK.*; echo "train pid 99999999 at x" > "$STATE/train.owner"; lock_report'), /^none held$/m);
    live.kill();
    rm(dir);
});

test('land: refuses a commit that is not on Forgejo main; a commit already in production is done at once', () => {
    const dir = tmp();
    ok(dir, 'mkrepos');
    let r = run(dir, 'commit LOCAL; git -C "$PROD" fetch -q "$D/work" HEAD; land "$(git -C $D/work rev-parse HEAD)"');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /land: [0-9a-f]{7} is not on Forgejo main/);
    r = run(dir, 'land "$(g rev-parse prod-0)"; echo RC=$?');
    assert.match(r.stdout, /RC=0/);
    assert.match(logOf(dir), /already in production \(prod-0\)/);
    rm(dir);
});

test('land: waits for a running train, then lands main; it gives up when the train lock stays held', () => {
    const dir = tmp();
    ok(dir, 'mkrepos');
    const holder = spawn('bash', ['-c', `exec 9>>${dir}/state/train.lock; flock 9; sleep 4`], { stdio: 'ignore' });
    const r = run(dir, `sleep 0.5; commit D; git -C $D/work push -q origin HEAD:main; setci HEAD success
        staging_locked() { touch "$STATE/staging-ok/$1"; }; promote() { git -C "$PROD" tag "prod-1" "$1"; }
        prod_tags() { git -C "$PROD" tag -l 'prod-*' | sort -r; }
        CF_LAND_WAIT=1 land origin/main`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /land: train\.lock still held after 1s/);
    const out = ok(dir, `staging_locked() { touch "$STATE/staging-ok/$1"; }; promote() { git -C "$PROD" tag "prod-1" "$1"; }
        prod_tags() { git -C "$PROD" tag -l 'prod-*' | sort -r; }
        CF_DEPLOY_CI_POLL=0.2 land "$(git -C $D/work rev-parse HEAD)"; echo RC=$?; cat "$STATE/train.owner"`);
    assert.match(out, /RC=0/);
    assert.match(out, /^land [0-9a-f]{7} pid \d+ at /m);
    assert.match(logOf(dir), /a train is running/);
    assert.match(logOf(dir), /land: [0-9a-f]{7} is in production as prod-1/);
    holder.kill();
    rm(dir);
});

test('ship_tree: ship commits in the worktree it runs from, otherwise in production', () => {
    const dir = tmp();
    ok(dir, 'mkrepos; git -C "$PROD" worktree add -q "$D/wt" -b wt origin/main');
    assert.equal(ok(dir, 'cd "$D/wt" && ship_tree').trim(), `${dir}/wt`);
    assert.equal(ok(dir, 'cd "$PROD" && ship_tree').trim(), `${dir}/prod`);
    assert.equal(ok(dir, 'cd / && ship_tree').trim(), `${dir}/prod`);
    // a separate clone (not a worktree of production's .git) is not shipped from
    assert.equal(ok(dir, 'cd "$D/work" && ship_tree').trim(), `${dir}/prod`);
    rm(dir);
});

test('wiring: the guard runs before ship/staging/promote/train/land; owner gates are unchanged', () => {
    const main = fn('main');
    assert.match(main, /staging\) require_clean_tree staging; staging_locked "\$@" ;;/);
    assert.match(main, /land\) land "\$@" ;;/);
    assert.match(main, /doctor\) doctor ;;/);
    const promote = fn('promote');
    assert.ok(promote.indexOf('require_clean_tree') > 0 && promote.indexOf('require_clean_tree') < promote.indexOf('take_prod_lock'));
    assert.match(promote, /\[ "\$\(ci_state "\$sha"\)" = success \]/, 'green CI still required');
    assert.match(promote, /staging-ok\/\$sha" \] \|\| die/, 'a passed staging still required');
    assert.ok(promote.indexOf('check_prod_migrations') < promote.indexOf('take_prod_lock'), 'migrations still gated');
    assert.ok(promote.indexOf('wait_quiet') > promote.indexOf('take_prod_lock') && promote.indexOf('wait_quiet') < promote.indexOf('g merge -q --ff-only "$sha"'), 'quiet window before anything changes');
    assert.ok(promote.indexOf('g merge -q --ff-only "$sha"') < promote.indexOf('g tag -a'), 'the files before the tag');
    assert.doesNotMatch(fn('train_run'), /sync_main|g merge -q/, 'a train changes production only through promote');
    assert.match(fn('ship'), /require_clean_tree "ship \(in \$PROD\)"/);
    assert.match(fn('train_run'), /require_clean_tree "\$who"/);
    assert.match(fn('land'), /require_clean_tree "land"/);
    assert.match(fn('wait_quiet'), /CF_DEPLOY_QUIET_TIMEOUT/);
    // doctor and status never take, test or break a lock
    for (const f of ['doctor', 'status', 'lock_report']) assert.doesNotMatch(fn(f), /flock -|lock_create|take_prod_lock|rm -f|rm -rf/, f);
    assert.match(fn('status'), /lock_report/);
});

// Batching (2026-12-29): deploys that restart the bots within CF_DEPLOY_BOT_GAP minutes of each other go live in one restart.
const LAND = `staging_locked() { touch "$STATE/staging-ok/$1"; }; promote() { git -C "$PROD" tag "prod-$(( $(git -C "$PROD" tag -l 'prod-*' | wc -l) ))" "$1"; echo "$1" >> $D/promoted; rm -f "$STATE/held"; }
    prod_tags() { git -C "$PROD" tag -l 'prod-*' | sort -r; }; CF_DEPLOY_CI_POLL=0.2
    push() { commit "$1"; git -C $D/work push -q origin HEAD:main; setci HEAD success; }; tip() { git -C $D/work rev-parse HEAD; }
    restarted() { echo $(( $(date +%s) - $1 * 60 )) > "$STATE/last-bot-restart"; }`;
const promoted = (dir) => (fs.existsSync(`${dir}/promoted`) ? fs.readFileSync(`${dir}/promoted`, 'utf8').trim().split('\n') : []);

// Each land runs in its own shell, as in real life: the train lock is freed when the process ends.
test('batching: a deploy soon after a bot restart is tested and queued; the next train takes everything in one go', () => {
    const dir = tmp();
    const out = ok(dir, `mkrepos; ${LAND}
        echo "CertiFriedUtility cf-bots cf-dashboard" > $D/apps; restarted 10
        push B; ( land "$(tip)"; echo RC=$? ); push C; ( land "$(tip)"; echo RC=$? ); train_run train; echo "outcome=$TRAIN_OUTCOME"; held_report
        restarted 51; train_run train; echo "outcome=$TRAIN_OUTCOME"; echo "report=[$(held_report)]"; echo "C=$(tip)"`);
    assert.equal(out.match(/RC=0/g).length, 2, 'being queued is not a failure');
    assert.match(out, /outcome=held\n[0-9a-f]{7} \(2 commit\(s\)\) is tested and goes live from \d\d:\d\d UTC/);
    assert.match(out, /outcome=promoted\nreport=\[\]/);
    assert.deepEqual(promoted(dir), [out.match(/^C=([0-9a-f]+)/m)[1]], 'one promote, of the newest commit');
    const log = logOf(dir);
    assert.equal(log.match(/^land: [0-9a-f]{7} is queued: live from \d\d:\d\d UTC/gm).length, 2);
    assert.equal(log.match(/is tested and ready/g).length, 2, 'logged once per commit, not on every train');
    assert.doesNotMatch(log.match(/^land: .* is queued.*$/m)[0], /prod-/, 'never names an older deploy');
    rm(dir);
});

test('batching: --now, a change that leaves the bots running, a long enough gap and an unreadable time all go out at once', () => {
    for (const [name, setup] of Object.entries({
        now: 'restarted 5; export CF_DEPLOY_NOW=1', 'dashboard only': 'restarted 5; echo cf-dashboard > $D/apps', 'gap over': 'restarted 50', off: 'restarted 1; export CF_DEPLOY_BOT_GAP=0',
        'no record yet': 'true', unreadable: 'echo oops > "$STATE/last-bot-restart"',
    })) {
        const dir = tmp();
        const out = ok(dir, `mkrepos; ${LAND}
            echo "CertiFriedUtility cf-bots" > $D/apps; ${setup}; push B; land "$(tip)"; echo RC=$?`);
        assert.match(out, /RC=0/, name);
        assert.equal(promoted(dir).length, 1, name);
        rm(dir);
    }
});

test('batching: a pending migration is reported when it is landed, not after the wait', () => {
    const dir = tmp();
    const r = run(dir, `mkrepos; ${LAND}
        echo CertiFriedUtility > $D/apps; restarted 5; echo 600_x.js > $D/pending; push B; land "$(tip)"`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /lacks migration\(s\) of this commit: 600_x\.js/);
    assert.equal(fs.existsSync(`${dir}/state/held`), false);
    rm(dir);
});

test('--now is taken off land and train wherever it stands, and other commands keep their arguments', () => {
    const main = (args) => execFileSync('bash', ['-c', `set -Eeuo pipefail
        land() { echo "land [$*] now=\${CF_DEPLOY_NOW:-0}"; }; train() { echo "train [$*] now=\${CF_DEPLOY_NOW:-0}"; }; ship() { echo "ship [$*] now=\${CF_DEPLOY_NOW:-0}"; }
        ${fn('main')}\nmain ${args}`], { encoding: 'utf8', env: { ...process.env, CF_DEPLOY_NOW: '' } }).trim();
    assert.equal(main('land abc --now'), 'land [abc] now=1');
    assert.equal(main('land --now abc'), 'land [abc] now=1');
    assert.equal(main('land abc'), 'land [abc] now=0');
    assert.equal(main('train --now'), 'train [] now=1');
    assert.equal(main('train'), 'train [] now=0');
    assert.equal(main('ship -m --now a.js'), 'ship [-m --now a.js] now=0');
});

// The new files come with the restart (2026-12-29). Pages are read from disk at once, so pulling main first gave people
// new pages on the old program while CI ran and the restart waited, and for good when CI failed.
const REAL = `${['promote', 'prod_pending_migrations', 'parse_pending_migrations', 'prod_migrate', 'env_value', 'workers_need_restart'].map(fn).join('\n')}
    check_prod_migrations() ${fn('check_prod_migrations').slice(fn('check_prod_migrations').indexOf('{'))}
    STAGING_MIGRATE_AFTER_DEFAULT=477; NPM_DIRS_LOCKS=package-lock.json; LOG=$D/deploy.log; prod_node_bin() { dirname "$(command -v node)"; }
    staging_locked() { touch "$STATE/staging-ok/$1"; }; prod_tags() { git -C "$PROD" tag -l 'prod-*' --sort=-creatordate --sort=-version:refname; }
    at() { echo "$1 $(git -C "$PROD" log -1 --format=%s) $(ls "$PROD" | grep -c "^B.txt$" || true)" >> $D/steps; }
    take_prod_lock() { at lock; }; wait_quiet() { at quiet; }; apply_apps() { at restart; }; wait_health() { at healthy; }; wait_edge() { :; }
    first_edge_cutover() { return 1; }; workers_enabled() { return 1; }; build_activities() { :; }; is_rolling() { return 1; }
    CF_DEPLOY_CI_POLL=0.2; push() { commit "$1"; git -C $D/work push -q origin HEAD:main; setci HEAD "\${2:-success}"; }; tip() { git -C $D/work rev-parse HEAD; }
    restarted() { echo $(( $(date +%s) - $1 * 60 )) > "$STATE/last-bot-restart"; }; show() { echo "$1: $(git -C "$PROD" log -1 --format=%s) on $(git -C "$PROD" branch --show-current), $(git -C "$PROD" status --porcelain | wc -l) changes"; }`;
const steps = (dir) => (fs.existsSync(`${dir}/steps`) ? fs.readFileSync(`${dir}/steps`, 'utf8').trim().split('\n') : []);

test('production keeps its files until the restart: while a deploy waits, and when CI fails', () => {
    const dir = tmp();
    const out = ok(dir, `mkrepos; ${REAL}
        echo CertiFriedUtility > $D/apps; restarted 10; push B; ( land "$(tip)" ); show waiting
        restarted 51; ( train_run train ); show live; prod_tags | head -1
        push C failure; ( land "$(tip)" ) || echo refused; show failed`);
    assert.match(out, /^waiting: A on main, 0 changes$/m);
    assert.deepEqual(steps(dir), ['lock A 0', 'quiet A 0', 'restart B 1', 'healthy B 1'], 'the new files are there for the restart and not a moment earlier');
    assert.match(out, /^live: B on main, 0 changes\nprod-2\d{7}-\d{6}$/m);
    assert.match(out, /^refused\nfailed: B on main, 0 changes$/m, 'C is nowhere');
    rm(dir);
});

test('migrations are read and run from the waiting commit; production\'s files stay', () => {
    const dir = tmp();
    // A runner like migrations/run.js: lists or runs the files next to it that are not in $D/applied, for the database in .env.
    const runner = `import fs from 'node:fs'; import path from 'node:path';
        const here = path.dirname(new URL(import.meta.url).pathname); const a = process.argv.join(' '); // --pending-after
        const db = fs.readFileSync(path.join(here, '../.env'), 'utf8').match(/DB_NAME=(.*)/)[1]; const done = '${dir}/applied';
        const pending = fs.readdirSync(here).filter((f) => /^\\d/.test(f) && !(fs.existsSync(done) ? fs.readFileSync(done, 'utf8') : '').includes(f));
        console.log('Database check: connected to ' + db + '.');
        for (const f of pending) { console.log('  ' + f); if (!a.includes('--dry-run')) fs.appendFileSync(done, f + ' from ' + here + '\\n'); }`;
    fs.mkdirSync(`${dir}/files`); fs.writeFileSync(`${dir}/files/run.js`, runner);
    const out = ok(dir, `printf '.env\\nnode_modules\\n' > $D/ign; mkrepos; cat $D/ign >> $D/work/.gitignore; mkdir -p $D/work/migrations; cp $D/files/run.js $D/work/migrations/; echo '{"type":"module"}' > $D/work/package.json
        ${REAL}
        push A1; g fetch -q; g merge -q --ff-only origin/main; g tag -f prod-0 >/dev/null; echo DB_NAME=live > $PROD/.env; mkdir $PROD/node_modules
        echo CertiFriedUtility > $D/apps; restarted 60
        echo x > $D/work/migrations/700_new_table.js; push B
        ( land "$(tip)" ) 2>&1 | tail -1 || true; show stopped; [ -e $PROD/migrations/700_new_table.js ] || echo "not in production"
        prod_migrate --dry-run; [ -e $D/applied ] || echo "a dry run runs nothing"; prod_migrate; cat $D/applied; show migrated
        ( land "$(tip)" ); show live; echo "tree=$(migrate_tree)"; readlink $STATE/next/.env $STATE/next/node_modules`);
    assert.match(out, /lacks migration\(s\) of this commit: 700_new_table\.js/);
    assert.match(out, /^stopped: A1 on main, 0 changes\nnot in production\na dry run runs nothing$/m);
    assert.match(out, new RegExp(`^700_new_table\\.js from ${dir}/state/next/migrations\nmigrated: A1 on main, 0 changes\nlive: B on main, 0 changes\ntree=${dir}/prod$`, 'm'));
    assert.match(out, new RegExp(`^${dir}/prod/\\.env\n${dir}/prod/\\./node_modules$`, 'm'));
    rm(dir);
});

test('promote refuses a commit production\'s tree is ahead of, and changes nothing when the tree got dirty while it waited', () => {
    const dir = tmp();
    const r = run(dir, `mkrepos; ${REAL}
        push B; g fetch -q; g merge -q --ff-only origin/main; setci HEAD~1 success; staging_locked "$(git -C $D/work rev-parse HEAD~1)"; promote "$(git -C $D/work rev-parse HEAD~1)"`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /the production working copy is at [0-9a-f]{7}, which [0-9a-f]{7} does not contain/);
    rm(dir);
    const two = tmp();
    const d = run(two, `mkrepos; ${REAL}
        push B; g fetch -q; staging_locked "$(tip)"; wait_quiet() { echo edit >> $PROD/A.txt; }; promote "$(tip)"`);
    assert.notEqual(d.status, 0);
    assert.match(d.stderr, /promote REFUSED/);
    assert.equal(ok(two, `git -C "$PROD" log -1 --format=%s; git -C "$PROD" tag -l`).trim(), 'A\nprod-0', 'no tag, no new files');
    rm(two);
});
