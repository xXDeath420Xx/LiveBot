import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_UPLOAD_PACK, TRUSTED_MAIN, fixRef, importFix, inspectFix, plainUploadPack, refreshTrustedMain } from '../core/autofix/git.js';
import { sensitivePath } from '../core/autofix/paths.js';

const GENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GENV }).trim();
function put(dir, rel, text) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
}
function identity(dir) {
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
}

/** prod (production main) + clone (the cfautofix clone of it) + bare (where fixes get imported). */
function world() {
    const root = mkdtempSync(join(tmpdir(), 'autofix-git-'));
    const prod = join(root, 'prod');
    mkdirSync(prod);
    git(prod, 'init', '-q', '-b', 'main');
    identity(prod);
    put(prod, 'core/a.js', 'one\n');
    put(prod, 'migrations/512_x.js', 'm\n');
    git(prod, 'add', '-A');
    git(prod, 'commit', '-qm', 'base');
    const clone = join(root, 'clone');
    execFileSync('git', ['clone', '-q', prod, clone], { env: GENV });
    identity(clone);
    return { root, prod, clone, bare: join(root, 'bare.git') };
}
const withWorld = (fn) => async () => {
    const w = world();
    try { await fn(w); } finally { rmSync(w.root, { recursive: true, force: true }); }
};
/** One commit on a new branch in the clone, from origin/main; returns its sha. */
function branch(w, name, fn) {
    git(w.clone, 'checkout', '-q', '-b', name, 'origin/main');
    fn();
    git(w.clone, 'add', '-A');
    git(w.clone, 'commit', '-qm', name);
    const sha = git(w.clone, 'rev-parse', 'HEAD');
    git(w.clone, 'checkout', '-q', 'main');
    return sha;
}
const imp = (w, b, sha, extra = {}) => importFix({ clone: w.clone, bare: w.bare, prodRepo: w.prod, branch: b, sha, uploadPack: plainUploadPack(w.clone), ...extra });
const check = (w, b, sha, files) => inspectFix({ bare: w.bare, branch: b, sha, files });
async function both(w, b, sha, files) {
    const i = await imp(w, b, sha);
    return i.ok ? check(w, b, sha, files) : i;
}
const evilScript = (w) => {
    const mark = join(w.root, 'MARK');
    const script = join(w.root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
    return { mark, script };
};

test('a clean single commit imports and passes', withWorld(async (w) => {
    const b = 'autofix-20261127-1';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const r = await both(w, b, sha, ['core/a.js']);
    assert.equal(r.ok, true);
    assert.deepEqual(r.changed, ['core/a.js']);
    assert.equal(r.sensitive, undefined);
    assert.ok(r.patch.includes('+two'));
    assert.ok(r.diffstat.includes('1 file changed'));
    assert.equal(git(w.bare, 'rev-parse', fixRef(b)), sha);
}));

test('a rename out of migrations lists both paths and is not hidden', withWorld(async (w) => {
    const b = 'autofix-20261127-2';
    const sha = branch(w, b, () => git(w.clone, 'mv', 'migrations/512_x.js', 'core/x.js'));
    assert.deepEqual(await both(w, b, sha, ['core/x.js']), { ok: false, reason: 'files mismatch' });
    const r = await check(w, b, sha, ['core/x.js', 'migrations/512_x.js']);
    assert.deepEqual([...r.changed].sort(), ['core/x.js', 'migrations/512_x.js']);
    assert.equal(r.sensitive, 'migrations/512_x.js');
}));

test('two commits are not a single commit', withWorld(async (w) => {
    const b = 'autofix-20261127-3';
    git(w.clone, 'checkout', '-q', '-b', b, 'origin/main');
    put(w.clone, 'core/a.js', 'two\n'); git(w.clone, 'commit', '-qam', 'one');
    put(w.clone, 'core/b.js', 'b\n'); git(w.clone, 'add', '-A'); git(w.clone, 'commit', '-qm', 'two');
    const sha = git(w.clone, 'rev-parse', 'HEAD');
    assert.deepEqual(await both(w, b, sha, ['core/a.js', 'core/b.js']), { ok: false, reason: 'not a single commit' });
}));

test('a merge commit is not a single commit', withWorld(async (w) => {
    const b = 'autofix-20261127-4';
    git(w.clone, 'checkout', '-q', '-b', b, 'origin/main');
    put(w.clone, 'core/a.js', 'two\n'); git(w.clone, 'commit', '-qam', 'fix');
    put(w.prod, 'core/c.js', 'c\n'); git(w.prod, 'add', '-A'); git(w.prod, 'commit', '-qm', 'main moves');
    git(w.clone, 'fetch', '-q', 'origin');
    git(w.clone, 'merge', '-q', '--no-ff', '-m', 'merge', 'origin/main');
    const sha = git(w.clone, 'rev-parse', 'HEAD');
    assert.deepEqual(await both(w, b, sha, ['core/a.js', 'core/c.js']), { ok: false, reason: 'not a single commit' });
}));

test('wrong sha and missing branch', withWorld(async (w) => {
    const b = 'autofix-20261127-5';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    assert.equal((await imp(w, b, 'b'.repeat(40))).reason, 'branch does not point at sha');
    assert.equal((await imp(w, 'autofix-20261127-9', sha)).reason, 'branch does not exist');
    assert.equal((await check(w, 'autofix-20261127-8', sha, ['core/a.js'])).reason, 'branch does not exist');
    assert.equal((await imp(w, 'main', sha)).reason, 'bad fix reference');
}));

test('a replace ref in the clone cannot swap what is inspected', withWorld(async (w) => {
    const real = 'autofix-20261127-6';
    const sha = branch(w, real, () => put(w.clone, 'migrations/512_x.js', 'changed\n'));
    const fake = branch(w, 'fake', () => put(w.clone, 'core/a.js', 'harmless\n'));
    git(w.clone, 'replace', sha, fake);
    assert.ok(git(w.clone, 'show', '--stat', '--format=', sha).includes('core/a.js'), 'the clone itself is fooled');
    const r = await both(w, real, sha, ['migrations/512_x.js']);
    assert.equal(r.ok, true);
    assert.equal(r.sensitive, 'migrations/512_x.js');
    assert.ok(r.patch.includes('+changed'));
}));

test('a real partial clone with a missing blob and an evil uploadpack does not execute', withWorld(async (w) => {
    const { mark, script } = evilScript(w);
    git(w.prod, 'config', 'uploadpack.allowFilter', 'true');
    git(w.prod, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const partial = join(w.root, 'partial');
    execFileSync('git', ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${w.prod}`, partial], { env: GENV });
    identity(partial);
    assert.equal(git(partial, 'config', 'remote.origin.promisor'), 'true');
    // a fix commit whose tree is the base tree: its blobs are all missing from this clone
    const b = 'autofix-20261127-7';
    const sha = git(partial, 'commit-tree', '-p', 'origin/main', '-m', 'x', 'origin/main^{tree}');
    git(partial, 'update-ref', `refs/heads/${b}`, sha);
    appendFileSync(join(partial, '.git', 'config'), `[remote "origin"]
	uploadpack = ${script}
[core]
	fsmonitor = ${script}
`);
    const r = await importFix({ clone: partial, bare: w.bare, prodRepo: w.prod, branch: b, sha, uploadPack: plainUploadPack(partial) });
    assert.deepEqual(r, { ok: false, reason: 'git check failed' });
    assert.equal(existsSync(mark), false, 'planted command ran');
}));

test('the bare repo is created 0700, and tightened if it already exists', withWorld(async (w) => {
    const b = 'autofix-20261127-16';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    assert.equal((await imp(w, b, sha)).ok, true);
    assert.equal(statSync(w.bare).mode & 0o777, 0o700);
    chmodSync(w.bare, 0o755);
    assert.equal((await imp(w, b, sha)).ok, true);
    assert.equal(statSync(w.bare).mode & 0o777, 0o700);
}));

test('a clone that blocks git (FIFO as packed-refs) times out instead of hanging', withWorld(async (w) => {
    const b = 'autofix-20261127-17';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const packed = join(w.clone, '.git', 'packed-refs');
    if (existsSync(packed)) unlinkSync(packed);
    execFileSync('mkfifo', [packed]);
    const t0 = Date.now();
    const r = await imp(w, b, sha, { timeoutMs: 2000 });
    assert.deepEqual(r, { ok: false, reason: 'git check failed' });
    assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
}));

/**
 * An upload-pack whose helper escapes the process-group kill (as the real cfautofix one does: it runs under root's sudo)
 * and keeps git's stderr open for 20 s. Returns the command and a cleanup that kills the helper.
 */
function strayUploadPack(w, clone = w.clone) {
    const pidFile = join(w.root, 'stray.pid');
    const cmd = `setsid sh -c 'echo $$ > ${pidFile}; exec sleep 20 1>&2' & ${plainUploadPack(clone)}`;
    const cleanup = () => {
        try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* not started or gone */ }
    };
    return { cmd, pidFile, cleanup };
}

test('a timed-out fetch returns on time even when an unkillable helper holds stderr', withWorld(async (w) => {
    const b = 'autofix-20261127-18';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const packed = join(w.clone, '.git', 'packed-refs');
    if (existsSync(packed)) unlinkSync(packed);
    execFileSync('mkfifo', [packed]);
    const stray = strayUploadPack(w);
    try {
        const t0 = Date.now();
        const r = await imp(w, b, sha, { timeoutMs: 2000, uploadPack: stray.cmd });
        const took = Date.now() - t0;
        assert.deepEqual(r, { ok: false, reason: 'git check failed' });
        assert.ok(took < 4000, `took ${took} ms`);
        assert.ok(existsSync(stray.pidFile), 'the stray helper did start');
    } finally { stray.cleanup(); }
}));

test('a finished fetch does not wait for an unkillable helper holding stderr', withWorld(async (w) => {
    const b = 'autofix-20261127-19';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const stray = strayUploadPack(w);
    try {
        const t0 = Date.now();
        const r = await imp(w, b, sha, { timeoutMs: 15000, uploadPack: stray.cmd });
        const took = Date.now() - t0;
        assert.deepEqual(r, { ok: true });
        assert.ok(took < 8000, `took ${took} ms`);
        assert.ok(existsSync(stray.pidFile), 'the stray helper did start');
        assert.equal((await check(w, b, sha, ['core/a.js'])).ok, true);
    } finally { stray.cleanup(); }
}));

test('the default upload-pack is the cfautofix sudo wrapper', () => {
    assert.equal(DEFAULT_UPLOAD_PACK, '/usr/bin/sudo -n -u cfautofix /usr/local/sbin/cfautofix-upload-pack');
});

test('alternateRefsCommand with alternates in the clone does not execute', withWorld(async (w) => {
    const { mark, script } = evilScript(w);
    const b = 'autofix-20261127-10';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    appendFileSync(join(w.clone, '.git', 'objects', 'info', 'alternates'), `${join(w.prod, '.git', 'objects')}\n`);
    appendFileSync(join(w.clone, '.git', 'config'), `[core]\n\talternateRefsCommand = ${script}\n`);
    const r = await both(w, b, sha, ['core/a.js']);
    assert.equal(existsSync(mark), false, 'planted command ran');
    assert.equal(r.ok, true);
}));

test('format.signatureFile in the clone does not put a file into the patch', withWorld(async (w) => {
    const canary = join(w.root, 'canary.txt');
    writeFileSync(canary, 'CANARY-SECRET-VALUE\n');
    const b = 'autofix-20261127-11';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    appendFileSync(join(w.clone, '.git', 'config'), `[format]\n\tsignatureFile = ${canary}\n`);
    const r = await both(w, b, sha, ['core/a.js']);
    assert.equal(r.ok, true);
    assert.equal(r.patch.includes('CANARY-SECRET-VALUE'), false);
}));

test('attributes in the clone and in the tree cannot hide the change', withWorld(async (w) => {
    const b = 'autofix-20261127-12';
    const sha = branch(w, b, () => {
        put(w.clone, '.gitattributes', 'core/a.js -diff\n*.js binary\n');
        put(w.clone, 'core/a.js', 'two\n');
    });
    mkdirSync(join(w.clone, '.git', 'info'), { recursive: true });
    writeFileSync(join(w.clone, '.git', 'info', 'attributes'), 'core/a.js -diff\n');
    appendFileSync(join(w.clone, '.git', 'config'), `[core]\n\tattributesFile = ${join(w.root, 'nothing')}\n`);
    const r = await both(w, b, sha, ['core/a.js', '.gitattributes']);
    assert.equal(r.ok, true);
    assert.ok(r.patch.includes('+two') && r.patch.includes('-one'), 'diff lines must be visible');
}));

test('a clone whose .git is a gitfile / uses worktree config cannot redirect execution', withWorld(async (w) => {
    const { mark, script } = evilScript(w);
    const b = 'autofix-20261127-13';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    appendFileSync(join(w.clone, '.git', 'config'), `[extensions]\n\tworktreeConfig = true\n[core]\n\talternateRefsCommand = ${script}\n\tfsmonitor = ${script}\n`);
    writeFileSync(join(w.clone, '.git', 'config.worktree'), `[core]\n\tfsmonitor = ${script}\n\tpager = ${script}\n`);
    renameSync(join(w.clone, '.git'), join(w.root, 'real.git'));
    writeFileSync(join(w.clone, '.git'), `gitdir: ${join(w.root, 'real.git')}\n`);
    await imp(w, b, sha);
    assert.equal(existsSync(mark), false, 'planted command ran');
}));

// GIT_TEST_ASSUME_DIFFERENT_OWNER only exists in git 2.40+; CI's node:22-bookworm image has 2.39 (safe.directory refuses the clone).
const GIT_VERSION = execFileSync('git', ['--version'], { encoding: 'utf8' }).match(/(\d+)\.(\d+)/);
const GIT_BEFORE_2_40 = !GIT_VERSION || Number(GIT_VERSION[1]) < 2 || (Number(GIT_VERSION[1]) === 2 && Number(GIT_VERSION[2]) < 40);

test('a clone owned by someone else still imports', { skip: GIT_BEFORE_2_40 ? 'needs git 2.40+ (GIT_TEST_ASSUME_DIFFERENT_OWNER)' : false }, withWorld(async (w) => {
    const b = 'autofix-20261127-14';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const r = await imp(w, b, sha, { extraEnv: { GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' } });
    assert.deepEqual(r, { ok: true });
    assert.equal((await check(w, b, sha, ['core/a.js'])).ok, true);
}));

test('inherited GIT_* variables are ignored', withWorld(async (w) => {
    const decoy = join(w.root, 'decoy.git');
    execFileSync('git', ['init', '--bare', '-q', decoy], { env: GENV });
    const b = 'autofix-20261127-15';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_DIR: decoy, GIT_WORK_TREE: decoy, GIT_INDEX_FILE: join(decoy, 'idx'), GIT_OBJECT_DIRECTORY: join(decoy, 'objects') });
    try {
        const r = await both(w, b, sha, ['core/a.js']);
        assert.equal(r.ok, true);
    } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
    }
    assert.equal(git(w.bare, 'rev-parse', fixRef(b)), sha);
    assert.equal(git(decoy, 'for-each-ref').trim(), '', 'the decoy repo was not touched');
}));

test('refreshTrustedMain moves the trusted base to Forgejo main as fetched into the production repo, and nothing else', withWorld(async (w) => {
    const b = 'autofix-20261127-16';
    const sha = branch(w, b, () => put(w.clone, 'core/a.js', 'two\n'));
    assert.equal((await imp(w, b, sha)).ok, true);
    const prodMain = git(w.prod, 'rev-parse', 'main');
    assert.equal(git(w.bare, 'rev-parse', TRUSTED_MAIN), prodMain);
    // Forgejo main (as fetched into the production repo) is ahead of the production tree's main
    put(w.prod, 'core/z.js', 'z\n');
    git(w.prod, 'add', '-A');
    git(w.prod, 'commit', '-qm', 'ahead');
    const ahead = git(w.prod, 'rev-parse', 'HEAD');
    git(w.prod, 'update-ref', 'refs/remotes/origin/main', ahead);
    git(w.prod, 'reset', '-q', '--hard', prodMain);
    await refreshTrustedMain({ bare: w.bare, prodRepo: w.prod, from: 'refs/remotes/origin/main' });
    assert.equal(git(w.bare, 'rev-parse', TRUSTED_MAIN), ahead);
    const r = await check(w, b, sha, ['core/a.js']);
    assert.equal(r.ok, true, 'still one commit on a base that is in main');
    for (const from of ['refs/heads/autofix-20261127-16', 'HEAD', '+refs/heads/main', 'refs/heads/main:refs/heads/x']) {
        await assert.rejects(refreshTrustedMain({ bare: w.bare, prodRepo: w.prod, from }), /bad trusted base/, from);
    }
    await assert.rejects(refreshTrustedMain({ bare: 'relative.git', prodRepo: w.prod }), /bad trusted base/);
}));

test('sensitive paths: git attribute/submodule files anywhere, and the owner id / bot token modules', () => {
    for (const p of ['.gitattributes', 'core/.gitattributes', 'a/b/.gitattributes', '.gitmodules', 'web/.gitmodules', 'utils/constants.js', 'utils/bot-resolver.js', './utils/constants.js']) {
        assert.equal(sensitivePath(p), true, p);
    }
    for (const p of ['utils/constants-extra.js', 'core/constants.js', 'utils/bot-resolver-helpers.js', 'docs/gitattributes.md', 'core/x.gitattributes.js']) {
        assert.equal(sensitivePath(p), false, p);
    }
});

test('a fix that adds a .gitattributes is reported sensitive by inspectFix', withWorld(async (w) => {
    const b = 'autofix-20261127-17';
    const sha = branch(w, b, () => { put(w.clone, 'core/a.js', 'two\n'); put(w.clone, 'core/.gitattributes', '*.js merge=union\n'); });
    const r = await both(w, b, sha, ['core/a.js', 'core/.gitattributes']);
    assert.equal(r.ok, true);
    assert.equal(r.sensitive, 'core/.gitattributes');
}));
