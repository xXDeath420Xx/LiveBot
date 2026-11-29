// scripts/deploy.sh locks, migration guard and train (2026-11-22): atomic LOCK.prod-switch, the staging queue,
// the pending-migration parser. The functions are cut out of deploy.sh and run in bash against a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const src = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const fn = (name) => {
    const m = src.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'));
    assert.ok(m, `${name}() is in deploy.sh`);
    return m[0];
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-locks-'));
const prelude = (dir) => `set -Eeuo pipefail
LOCKDIR=${dir}/state; STATE=${dir}/cf-deploy; mkdir -p "$LOCKDIR" "$STATE/staging-ok"
log() { printf '%s\\n' "$*" >> ${dir}/log; }
die() { log "DIE $*"; exit 1; }
resolve() { echo "$1"; }
${fn('lock_create')}
${fn('foreign_locks')}
${fn('take_prod_lock')}
${fn('staging_locked')}
${fn('parse_pending_migrations')}
`;
const bash = (dir, body) => execFileSync('bash', ['-c', `${prelude(dir)}\n${body}`], { encoding: 'utf8' });
const runAsync = (dir, body) => new Promise((resolve) => {
    const p = spawn('bash', ['-c', `${prelude(dir)}\n${body}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
});

test('LOCK.prod-switch: of 12 promotes started together exactly one gets the lock', async () => {
    const dir = tmp();
    const body = `if lock_create "$LOCKDIR/LOCK.prod-switch" "deploy.sh promote pid $$ at now"; then echo WON; sleep 5; else echo LOST; fi`;   // the winner stays alive, so its lock is never stale here
    const res = await Promise.all(Array.from({ length: 12 }, () => runAsync(dir, body)));
    assert.equal(res.filter((r) => r.out.includes('WON')).length, 1, JSON.stringify(res) + (fs.existsSync(`${dir}/log`) ? fs.readFileSync(`${dir}/log`, 'utf8') : ''));
    assert.equal(res.filter((r) => r.out.includes('LOST')).length, 11);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a lock left by a dead deploy.sh is cleared; a live one is respected', () => {
    const dir = tmp();
    fs.mkdirSync(`${dir}/state`, { recursive: true });
    // a pid that cannot exist (above pid_max on Linux)
    fs.writeFileSync(`${dir}/state/LOCK.prod-switch`, 'deploy.sh promote abc by death pid 99999999 at 2026-11-22T00:00:00Z\n');
    assert.match(bash(dir, 'lock_create "$LOCKDIR/LOCK.prod-switch" "deploy.sh promote x pid $$ at now" && echo TAKEN'), /TAKEN/);
    assert.match(fs.readFileSync(`${dir}/log`, 'utf8'), /clearing a stale LOCK\.prod-switch/);
    // a live process whose command line names deploy.sh
    const live = spawn('bash', ['-c', 'sleep 5; true', 'deploy.sh'], { stdio: 'ignore' });
    fs.writeFileSync(`${dir}/state/LOCK.prod-switch`, `deploy.sh promote def by death pid ${live.pid} at now\n`);
    assert.match(bash(dir, 'lock_create "$LOCKDIR/LOCK.prod-switch" "deploy.sh promote y pid $$ at now" && echo TAKEN || echo HELD'), /HELD/);
    assert.match(fs.readFileSync(`${dir}/state/LOCK.prod-switch`, 'utf8'), new RegExp(`pid ${live.pid} `));
    live.kill();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('take_prod_lock refuses while another agent holds a LOCK.* file, and frees its own lock on exit', () => {
    const dir = tmp();
    fs.mkdirSync(`${dir}/state`, { recursive: true });
    fs.writeFileSync(`${dir}/state/LOCK.db-sync`, 'someone\n');
    assert.throws(() => bash(dir, 'take_prod_lock "promote abc"'));
    assert.match(fs.readFileSync(`${dir}/log`, 'utf8'), /other agents hold locks: LOCK\.db-sync/);
    fs.rmSync(`${dir}/state/LOCK.db-sync`);
    bash(dir, 'take_prod_lock "promote abc"; test -e "$LOCKDIR/LOCK.prod-switch"');
    assert.equal(fs.existsSync(`${dir}/state/LOCK.prod-switch`), false, 'removed by the EXIT trap');
    assert.equal(bash(dir, 'foreign_locks').trim(), '', 'the .guard file is not a foreign lock');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('staging deploys queue one after another, and an already staged commit is not staged again', async () => {
    const dir = tmp();
    const body = (sha) => `staging_deploy() { echo "start $1 $(date +%s.%N)" >> ${dir}/runs; sleep 0.6; echo "end $1 $(date +%s.%N)" >> ${dir}/runs; touch "$STATE/staging-ok/$1"; }
staging_locked ${sha}`;
    const res = await Promise.all(['aaa', 'bbb', 'ccc'].map((s) => runAsync(dir, body(s))));
    assert.deepEqual(res.map((r) => r.code), [0, 0, 0]);
    const ev = fs.readFileSync(`${dir}/runs`, 'utf8').trim().split('\n').map((l) => l.split(' '));
    assert.equal(ev.length, 6);
    for (let i = 0; i < 6; i += 2) {   // strictly start, end, start, end, ...: no overlap
        assert.equal(ev[i][0], 'start'); assert.equal(ev[i + 1][0], 'end'); assert.equal(ev[i][1], ev[i + 1][1]);
    }
    assert.match(fs.readFileSync(`${dir}/log`, 'utf8'), /queued, waiting/);
    bash(dir, `staging_deploy() { echo SHOULD-NOT-RUN >> ${dir}/runs; }; staging_locked aaa`);
    assert.doesNotMatch(fs.readFileSync(`${dir}/runs`, 'utf8'), /SHOULD-NOT-RUN/);
    // a failed staging deploy returns non-zero and frees the queue
    assert.throws(() => bash(dir, 'staging_deploy() { return 1; }; staging_locked ddd || exit 7'), (e) => e.status === 7);
    bash(dir, `staging_deploy() { echo eee-ran >> ${dir}/runs; }; CF_DEPLOY_STAGING_WAIT=2 staging_locked eee`);
    assert.match(fs.readFileSync(`${dir}/runs`, 'utf8'), /eee-ran/);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('parse_pending_migrations reads the runner --dry-run output (pending .js and by-hand .sql only)', () => {
    const dir = tmp();
    const out = [
        '\u001b[90m[2026-11-22]\u001b[0m INFO [Database] Successfully connected',
        '    host: 127.0.0.1',
        'Database check: connected to cert_CertiFriedUtility.',
        '  apply by hand (.sql, not run): 497_big_index.sql',
        '2 pending .js migration(s) above 477 (dry run: nothing is run):',
        '  498_new_table.js',
        '  499_other.js',
    ].join('\n');
    fs.writeFileSync(`${dir}/out`, out);
    assert.deepEqual(bash(dir, `parse_pending_migrations < ${dir}/out`).trim().split('\n'), ['497_big_index.sql', '498_new_table.js', '499_other.js']);
    fs.writeFileSync(`${dir}/none`, 'Database check: connected to x.\nNo pending .js migrations above 477.\n');
    assert.equal(bash(dir, `parse_pending_migrations < ${dir}/none`).trim(), '');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('promote checks migrations before it takes the lock; train and prod-migrate are wired up; ship uses the queue', () => {
    const promote = fn('promote');
    assert.ok(promote.indexOf('check_prod_migrations') > 0 && promote.indexOf('check_prod_migrations') < promote.indexOf('take_prod_lock'));
    assert.match(fn('ship'), /staging_locked "\$sha"/);
    assert.doesNotMatch(fn('ship'), /staging_deploy "\$sha"/);
    assert.match(fn('main'), /train\) train ;;/);
    assert.match(fn('main'), /prod-migrate\) prod_migrate "\$@" ;;/);
    assert.match(fn('main'), /staging\) require_clean_tree staging; staging_locked "\$@" ;;/);
    const train = fn('train');
    assert.match(train, /flock -n "\$fd"/);
    assert.match(train, /train_run train/);
    const rounds = fn('train_run');   // the rounds, shared by train and land (2026-11-23)
    assert.match(rounds, /promote "\$head"/);
    assert.match(rounds, /train_wait_ci "\$head"/);
    assert.match(rounds, /staging_locked "\$head"/);
    assert.match(fn('check_prod_migrations'), /CF_DEPLOY_ALLOW_PENDING_MIGRATIONS/);
    assert.doesNotMatch(fn('take_prod_lock'), /\[ -e "\$f" \]/, 'no check-then-write');
});
