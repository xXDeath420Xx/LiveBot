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
    'lock_report', 'train_wait_ci', 'train_run', 'sync_main', 'wait_ci', 'ship_tree', 'in_prod', 'land', 'prod_tags'];
const GITENV = {
    ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'init.defaultBranch', GIT_CONFIG_VALUE_1: 'main', GIT_TERMINAL_PROMPT: '0',
};
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-')));
// ci_state is stubbed: $D/ci/<full sha> holds the state (none when missing)
const prelude = (dir) => `set -Eeuo pipefail
D=${dir}; PROD=$D/prod; STATE=$D/state; LOCKDIR=$D/lockdir; mkdir -p "$STATE/staging-ok" "$LOCKDIR" "$D/ci"
RUNTIME_DIRS="logs data dashboard/data temp_audio uploads .secrets"
log() { printf '%s\\n' "$*" >> $D/log; }
die() { log "DIE $*"; printf 'DIE %s\\n' "$*" >&2; exit 1; }
g() { git -C "$PROD" "$@"; }
ci_state() { cat "$D/ci/$1" 2>/dev/null || echo none; }
setci() { echo "$2" > "$D/ci/$(git -C "$D/work" rev-parse "$1")"; }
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
    assert.ok(promote.indexOf('wait_quiet') > promote.indexOf('take_prod_lock') && promote.indexOf('wait_quiet') < promote.indexOf('g tag -a'), 'quiet window before the tag');
    assert.match(fn('ship'), /require_clean_tree "ship \(in \$PROD\)"/);
    assert.match(fn('train_run'), /require_clean_tree "\$who"/);
    assert.match(fn('land'), /require_clean_tree "land"/);
    assert.match(fn('wait_quiet'), /CF_DEPLOY_QUIET_TIMEOUT/);
    // doctor and status never take, test or break a lock
    for (const f of ['doctor', 'status', 'lock_report']) assert.doesNotMatch(fn(f), /flock -|lock_create|take_prod_lock|rm -f|rm -rf/, f);
    assert.match(fn('status'), /lock_report/);
});
