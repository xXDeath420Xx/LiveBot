/*
 * Small updates that go to main by themselves (docs/dependencies.md): which packages may, what the check of an update refuses, and that
 * scripts/deploy.sh small-updates only ever makes main the very commit that was tested, never while a release is being installed.
 * The shell functions run against made-up repositories in a temporary folder; no network, no database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { judge, tooYoung } from '../scripts/renovate/check-small.mjs';

const require = createRequire(import.meta.url);
const { SMALL, ASK, isHeart } = require('../scripts/renovate/small-packages.cjs');
const config = require('../scripts/renovate/config.cjs');
const json = (f) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

test('every package of the bot and the dashboard is in exactly one list, and what matters is never in the small one', () => {
    const declared = new Set(['package.json', 'dashboard/package.json'].flatMap((f) => { const p = json(f); return Object.keys({ ...p.dependencies, ...p.devDependencies }); }));
    assert.deepEqual([...SMALL, ...ASK].sort(), [...declared].sort(), 'decide in scripts/renovate/small-packages.cjs what a new package is');
    for (const name of ['discord.js', 'discord-voip', '@snazzah/davey', 'mysql2', 'ioredis', 'express', 'passport', 'ws', 'socket.io']) assert.ok(ASK.includes(name), name);
    for (const name of ['@discordjs/voice', 'engine.io', 'sql-escaper']) assert.ok(isHeart(name), name);
    assert.ok(!SMALL.some(isHeart));
});

test('Renovate collects them in a group of their own, once a week, and still merges nothing itself', () => {
    const rule = config.packageRules.findLast((r) => r.groupSlug === 'small');
    assert.deepEqual(rule.matchPackageNames, SMALL);
    assert.deepEqual(rule.matchUpdateTypes, ['minor', 'patch']);
    assert.equal(rule.matchCurrentVersion, '!/^0/', 'before 1.0.0 a minor update may change anything');
    assert.deepEqual(rule.matchRepositories, ['certifried/CertiFriedUtility']);
    assert.ok(config.packageRules.indexOf(rule) > config.packageRules.findIndex((r) => r.groupSlug === 'minor-patch'), 'the later rule wins');
    assert.ok(!config.packageRules.some((r) => r.matchPackageNames?.includes('mysql2')), 'the driver is not held back at 3.22 any more');
    assert.match(fs.readFileSync(new URL('../scripts/renovate/run.sh', import.meta.url), 'utf8'), /small-packages\.cjs:\/config\/small-packages\.cjs:ro/, 'the container has only what it is given');
});

const entry = (version, more = {}) => ({ version, resolved: `https://registry.npmjs.org/x/-/x-${version}.tgz`, integrity: `sha512-${version}`, ...more });
function change({ deps = {}, lock = {}, files = ['package.json', 'package-lock.json'], pkg = {} } = {}) {
    const a = { name: 'x', dependencies: { chalk: '^5.4.1', express: '^4.21.2' } };
    const b = { ...a, dependencies: { ...a.dependencies, chalk: '^5.5.0', ...deps }, ...pkg };
    const packages = { '': {}, 'node_modules/chalk': entry('5.4.1'), 'node_modules/express': entry('4.22.3'), 'node_modules/tiny': entry('1.0.0') };
    return { files, before: { 'package.json': a, 'package-lock.json': { packages } }, after: { 'package.json': b, 'package-lock.json': { packages: { ...packages, 'node_modules/chalk': entry('5.5.0'), ...lock } } } };
}

test('the check lets a small step of a small package through, with what it brings along', () => {
    assert.deepEqual(judge(change({ lock: { 'node_modules/tiny': entry('1.0.1') } })), { problems: [], packages: ['chalk@5.5.0', 'tiny@1.0.1'] });
});

test('and refuses everything else, however it got in', () => {
    const why = (c) => judge(change(c)).problems.join('; ');
    assert.match(why({ files: ['package.json', 'package-lock.json', 'index.js'] }), /it changes index\.js/);
    assert.match(why({ deps: { express: '^4.22.0' } }), /express is not a small package/);
    assert.match(why({ deps: { chalk: '^6.0.0' } }), /chalk: \^5\.4\.1 to \^6\.0\.0 is no small step/);
    assert.match(why({ deps: { chalk: '^5.3.0' } }), /no small step/, 'not backwards');
    assert.match(why({ deps: { chalk: 'github:x/y' } }), /chalk: \^5\.4\.1 to github/);
    assert.match(why({ pkg: { scripts: { test: 'true' } } }), /more than versions changes/);
    assert.match(why({ lock: { 'node_modules/express': entry('4.22.4') } }), /it touches express/);
    assert.match(why({ lock: { 'node_modules/chalk/node_modules/ws': entry('8.0.0') } }), /it touches ws: nothing to 8\.0\.0/);
    assert.match(why({ lock: { 'node_modules/tiny': entry('1.0.1', { hasInstallScript: true }) } }), /tiny runs a program/);
    assert.match(why({ lock: { 'node_modules/tiny': entry('1.0.0', { integrity: 'sha512-other' }) } }), /other content than before/);
    assert.match(why({ lock: { 'node_modules/tiny': entry('1.0.1', { resolved: 'https://example.org/tiny.tgz' }) } }), /does not come from the npm registry/);
    assert.match(why({ lock: { 'node_modules/evil': entry('1.0.0', { name: 'discord.js' }) } }), /it touches discord\.js/, 'under another name');
    assert.match(judge({ files: [], before: {}, after: {} }).problems.join(), /updates no package of ours/);
});

test('two weeks old, all of them; an unknown age counts as too young', async () => {
    const now = Date.UTC(2026, 11, 29);
    const dates = { 'chalk@5.5.0': '2026-12-15T00:00:00Z', 'tiny@1.0.1': '2026-12-16T00:00:00Z' };
    const published = async (name, version) => dates[`${name}@${version}`];
    assert.deepEqual(await tooYoung(['chalk@5.5.0'], { published, now }), []);
    assert.deepEqual(await tooYoung(['chalk@5.5.0', 'tiny@1.0.1', '@a/b@1.0.0'], { published, now }), ['tiny@1.0.1 is 13 days old', '@a/b@1.0.0 is of unknown age']);
    assert.equal((await tooYoung(['x@1.0.0'], { published: async () => { throw new Error('no network'); }, now })).length, 1);
});

// ── the way to main ─────────────────────────────────────────────────────────────────────────────

const deploy = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const part = deploy.slice(deploy.indexOf('SMALL_FROM=renovate/small'), deploy.indexOf('\nstatus() {'));

/**
 * main with one update waiting; `body` runs with the functions of deploy.sh, ANSWER is what CI says; stage: what staging does.
 * It gets no variable of the outside (CI containers have CI=true), no input, and every wait and the whole of it have a limit.
 */
function land(body, { stage = 'true', check = 'process.exit(0)' } = {}) {
    const D = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-small-'));
    const script = `set -Eeuo pipefail
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true
D="$1"; PROD=$D/prod; STATE=$D/state; LOCKDIR=$D/locks; mkdir -p $STATE $LOCKDIR; touch $STATE/small-updates.on
git init -q --bare -b main $D/origin.git; git clone -q $D/origin.git $D/work 2>/dev/null; cd $D/work; git checkout -q -b main
mkdir -p scripts/renovate; echo '${check}' > scripts/renovate/check-small.mjs; echo 1 > lock; git add .; git commit -qm main; git push -q origin main
git checkout -q -b renovate/small; echo 2 > lock; git commit -qam update; git push -q origin renovate/small; git checkout -q main
git clone -q $D/origin.git $PROD
g() { git -C "$PROD" "$@"; }
log() { echo "$*" >&2; }; die() { log "ERROR: $*"; exit 1; }
foreign_locks() { :; }
ci_state() { echo "\${ANSWER:-success}"; }
staging_locked() { echo "$1" >> $D/staged; ${stage}; }
main_moves() { (cd $D/work && git pull -q --ff-only origin main && echo "$1" > "$1" && git add . && git commit -qm "$1" && git push -q origin main); }
${part}
export CF_DEPLOY_CI_POLL=0.1 CF_LAND_WAIT=1 CF_SMALL_MAX_WAIT=10
BEFORE="$(git -C $D/origin.git rev-parse main)"
at_main() { git -C $D/origin.git show "main:$1" 2>/dev/null || echo none; }
${body}`;
    // `timeout` ends the whole group, also what runs beside it; the limit of spawnSync would leave that behind and wait for its output
    const r = spawnSync('timeout', ['-k', '2', '25', 'bash', '-c', script, 'x', D], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: D, TMPDIR: os.tmpdir() } });
    assert.notEqual(r.status, 124, `took longer than 25 seconds: ${r.stderr}`);
    fs.rmSync(D, { recursive: true, force: true });
    return { out: r.stdout.trim(), log: r.stderr, code: r.status };
}
const UNTOUCHED = '[ "$(git -C $D/origin.git rev-parse main)" = "$BEFORE" ] && echo untouched; [ ! -e $STATE/agent-ship.lock ] && echo free';

test('green tests and a green staging: main becomes the very commit that was tested, once', () => {
    const r = land('( small_updates ); at_main lock; [ "$(git -C $D/origin.git rev-parse main)" = "$(cat $D/staged)" ] && echo same; git -C $D/origin.git branch --list "small-updates/*"; ( small_updates ); wc -l < $D/staged; [ ! -e $STATE/agent-ship.lock ] && echo free');
    assert.equal(r.out, '2\nsame\n1\nfree', r.log);
    assert.match(r.log, /is in main already/);
});

test('red tests, a red staging, a check that says no: main stays, they are a request', () => {
    let r = land(`ANSWER=failure small_updates; ${UNTOUCHED}; [ ! -e $D/staged ] && echo "not staged"`);
    assert.equal(r.out, 'untouched\nfree\nnot staged', r.log);
    r = land(`small_updates; ${UNTOUCHED}; tail -n 1 $D/staged | grep -q "$BEFORE" && echo "main is back on staging"`, { stage: '[ "$1" = "$BEFORE" ] || die "smoke failed"' });
    assert.equal(r.out, 'untouched\nfree\nmain is back on staging', r.log);
    r = land(`small_updates; ${UNTOUCHED}`, { check: 'console.log("ws is not a small package"); process.exit(1)' });
    assert.equal(r.out, 'untouched\nfree', r.log);
    assert.match(r.log, /stays a request: ws is not a small package/);
});

test('main moves while the update is tested, or while it is on staging: again with the new main, never past it', () => {
    let r = land('N=$D/n; ci_state() { if [ ! -e $N ]; then touch $N; main_moves first; echo running; else echo success; fi; }; small_updates; at_main lock; at_main first; wc -l < $D/staged');
    assert.equal(r.out, '2\nfirst\n1', r.log);
    r = land('small_updates; at_main lock; at_main second; wc -l < $D/staged; [ "$(git -C $D/origin.git rev-parse main)" = "$(tail -n 1 $D/staged)" ] && echo same', { stage: '[ -e $D/n ] || { touch $D/n; main_moves second; }' });
    assert.equal(r.out, '2\nsecond\n2\nsame', r.log);
});

test('never while a release is being installed or an agent is on the way to main', () => {
    const wait = (setup) => land(`${setup}; small_updates; [ "$(git -C $D/origin.git rev-parse main)" = "$BEFORE" ] && echo untouched`);
    assert.equal(wait('( flock 9; sleep 4 ) 9>>$STATE/train.lock & sleep 0.5').out, 'untouched', 'a train');
    assert.equal(wait('touch $LOCKDIR/LOCK.prod-switch').out, 'untouched', 'a promote');
    const r = wait('mkdir $STATE/agent-ship.lock; echo me > $STATE/agent-ship.lock/owner');
    assert.equal(r.out, 'untouched', r.log);
    assert.match(land('mkdir $STATE/agent-ship.lock; echo me > $STATE/agent-ship.lock/owner; small_updates; cat $STATE/agent-ship.lock/owner').out, /^me$/, 'its lock is left alone');
});

test('switched off it changes nothing, and nothing in the repository starts it', () => {
    const r = land(`rm $STATE/small-updates.on; small_updates; ${UNTOUCHED}; [ ! -e $D/staged ] && echo "not staged"; git -C $D/origin.git branch --list "small-updates/*"; small_updates --dry-run`);
    assert.equal(r.out, 'untouched\nfree\nnot staged', r.log);
    assert.match(r.log, /switched off/);
    assert.match(r.log, /dry run/, 'looking is always allowed');
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
    const callers = spawnSync('git', ['-C', root, 'grep', '-lE', 'deploy\\.sh[" ]+small-updates|small_updates'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).stdout.split('\n').filter((f) => f && !/^(docs|tests)\//.test(f));
    assert.deepEqual(callers.filter((f) => !['AGENTS.md', 'scripts/deploy.sh', 'scripts/renovate/config.cjs', 'scripts/renovate/check-small.mjs', 'scripts/renovate/small-packages.cjs'].includes(f)), []);
    assert.equal((deploy.match(/^\s*[^#\n]*\bsmall_updates\b/gm) || []).length, 2, 'its definition and the command itself; no train or land starts it');
});

test('tests that never finish: it gives up after its limit and lets go of everything', () => {
    const r = land(`CF_SMALL_MAX_WAIT=1 ANSWER=running small_updates; ${UNTOUCHED}`);
    assert.equal(r.out, 'untouched\nfree', r.log);
    assert.match(r.log, /did not finish in time/);
});

test('nothing waiting, an update that no longer fits, a dry run', () => {
    assert.match(land(`git -C $D/work push -q origin --delete renovate/small; small_updates; ${UNTOUCHED}`).log, /none waiting/);
    assert.match(land(`(cd $D/work && echo 9 > lock && git commit -qam other && git push -q origin main); small_updates; at_main lock`).log, /does not fit main/);
    const r = land(`small_updates --dry-run; ${UNTOUCHED}; git -C $D/origin.git branch --list "small-updates/*"`);
    assert.equal(r.out, 'untouched\nfree', r.log);
    assert.match(r.log, /dry run/);
});
