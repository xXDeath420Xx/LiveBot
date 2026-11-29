/**
 * Auto-fix: bring a proposed fix commit out of the cfautofix clone and check it, without trusting that clone.
 *
 * The clone is writable by `cfautofix` (whose Claude run is untrusted) but these commands run as `death`. A repo that
 * someone else can write is not safe to run git in: its config, attributes, replace refs, hooks, partial-clone and
 * alternates settings can all make git run code or show something other than what is really there.
 *
 * So git is never used for inspection inside the clone. `importFix` does one tightly-configured fetch of the fix branch
 * into a death-owned bare repo, and fetches the trusted base (production main) into the same bare repo; `inspectFix`
 * and the later apply step then work only there. The bare repo is never configured by anyone but us (and is mode 0700).
 *
 * Why the clone side of the fetch runs as `cfautofix`, not as `death`: a fetch makes git run `upload-pack` inside the
 * clone, and that process follows the clone's objects/info/alternates. If it ran as `death`, a fix could point alternates at
 * any death-readable repository and reference its blobs by sha, and the secrets would travel into the bare repo, the DM patch
 * and the diff. As `cfautofix` the same trick can read only what cfautofix can read. The default `uploadPack` is therefore
 * a sudo rule onto a root-owned wrapper (installed by the setup script) that ignores its arguments and serves only the
 * cfautofix clone. Tests pass `plainUploadPack(clone)` instead, which runs as the current user.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sensitivePath } from './paths.js';

export const DEFAULT_BARE = '/home/death/cf-deploy/autofix-fixes.git';
export const DEFAULT_PROD_REPO = '/home/death/CertiFriedUtility';
export const MAX_PATCH_BYTES = 1024 * 1024; // "small fixes": a bigger diff is not one
export const GIT_TIMEOUT_MS = 120000;
export const DEFAULT_UPLOAD_PACK = '/usr/bin/sudo -n -u cfautofix /usr/local/sbin/cfautofix-upload-pack';

/** Upload-pack for tests: runs as the current user, trusts the one clone, runs nothing the clone's config names. */
export const plainUploadPack = (clone) =>
    `git -c safe.directory=${clone} -c core.alternateRefsCommand=true -c core.hooksPath=/dev/null -c core.fsmonitor=false upload-pack`;

/** Refs inside the bare repo: the imported fix and the trusted base. */
export const fixRef = (branch) => `refs/fixes/${branch}`;
export const TRUSTED_MAIN = 'refs/trusted/main';

const BRANCH_RE = /^autofix-\d{8}-\d{1,6}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const PATH_RE = /^\/[A-Za-z0-9._/-]+$/; // absolute, and nothing a shell could read as syntax

/** Every inherited GIT_* variable is dropped; config from the system and the user is switched off. */
function cleanEnv(extra = {}) {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
    return {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_ATTR_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
        ...extra,
    };
}

const BASE_CONFIG = Object.freeze(['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']);

/**
 * Run git without a shell, in its own process group, with a hard time limit: on timeout the whole group is killed (git and
 * whatever it started, e.g. upload-pack stuck reading a FIFO) and the call rejects with `timedOut` at once.
 *
 * Never wait for the pipes to close once git is gone or the time is up: a process the group kill cannot reach (the
 * clone-side upload-pack runs as cfautofix under root's sudo, and could also setsid away) may hold git's stderr open for
 * as long as it likes. So the call settles when git has exited and its stdout has reached EOF (stderr gets a short grace),
 * or at the time limit with both pipes destroyed, whichever comes first.
 */
const STDERR_GRACE_MS = 500;
function run(args, { cwd, extraEnv, timeoutMs = GIT_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn('git', args, { cwd, env: cleanEnv(extraEnv), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        let size = 0;
        let settled = false;
        let exited = null; // { code, signal } once git itself has exited
        let outDone = false;
        let errDone = false;
        let grace = null;
        let timer = null;
        const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
        const release = () => {
            clearTimeout(timer);
            clearTimeout(grace);
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
        };
        const fail = (message, { code = null, signal = null, timedOut = false } = {}) => {
            if (settled) return;
            settled = true;
            release();
            const stderr = Buffer.concat(err).toString('utf8');
            // stderr may mention paths from the clone: keep it in the local log, never in the DM.
            if (stderr) process.stderr.write(`autofix git: ${stderr.trim().split('\n').slice(0, 3).join(' | ')}\n`);
            reject(Object.assign(new Error(message), { code, signal, stderr, timedOut }));
        };
        const finish = () => {
            if (settled) return;
            const { code, signal } = exited;
            if (code !== 0) return fail(`git exited ${code ?? signal}`, { code, signal });
            settled = true;
            release();
            resolve(Buffer.concat(out).toString('utf8'));
        };
        const maybeFinish = () => {
            if (settled || !exited || !outDone) return;
            if (errDone) finish();
            else if (!grace) grace = setTimeout(finish, STDERR_GRACE_MS);
        };
        const abort = (message) => { killGroup(); fail(message, { signal: 'SIGKILL', timedOut: true }); };
        timer = setTimeout(() => abort('git timed out'), timeoutMs);
        child.stdout.on('data', (d) => { size += d.length; if (size > 16 * 1024 * 1024) abort('git output too large'); else out.push(d); });
        child.stderr.on('data', (d) => { if (err.length < 64) err.push(d); });
        child.stdout.on('end', () => { outDone = true; maybeFinish(); });
        child.stderr.on('end', () => { errDone = true; maybeFinish(); });
        child.on('exit', (code, signal) => { exited = { code, signal }; maybeFinish(); });
        child.on('error', (e) => { if (!settled) { settled = true; release(); reject(e); } });
    });
}

/** git --git-dir=<gitDir> <args> -> stdout. For the bare repo only. */
export function safeGit(gitDir, args, opts = {}) {
    return run([...BASE_CONFIG, '-c', 'core.attributesFile=/dev/null', '-c', 'diff.external=', '-c', 'protocol.allow=never', '--git-dir', gitDir, ...args], { cwd: gitDir, ...opts });
}

const fixed = (reason) => ({ ok: false, reason });

/** Refs of the production repo that may become the trusted base: its main, or Forgejo main as last fetched into it. */
const TRUSTED_SOURCES = new Set(['refs/heads/main', 'refs/remotes/origin/main']);

/**
 * Set refs/trusted/main in the bare repo to `from` in the (death-owned, trusted) production repo. importFix uses the
 * production tree's main; the applier passes refs/remotes/origin/main right after fetching Forgejo main, so a fix is
 * checked again against the main it is about to be put on. Rejects (throws) on a bad argument or a failed fetch.
 */
export async function refreshTrustedMain({ bare = DEFAULT_BARE, prodRepo = DEFAULT_PROD_REPO, from = 'refs/heads/main', extraEnv, timeoutMs = GIT_TIMEOUT_MS } = {}) {
    if (![bare, prodRepo].every((p) => PATH_RE.test(p ?? '')) || !TRUSTED_SOURCES.has(from)) throw new Error('bad trusted base');
    await run([...BASE_CONFIG, '-c', `safe.directory=${prodRepo}`, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
        '--git-dir', bare, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules',
        prodRepo, `+${from}:${TRUSTED_MAIN}`], { cwd: dirname(bare), extraEnv, timeoutMs });
}

/**
 * Copy `branch` out of the clone into the bare repo (refs/fixes/<branch>) and refresh the trusted base
 * (refs/trusted/main from the production repo). Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export async function importFix({ clone, bare = DEFAULT_BARE, prodRepo = DEFAULT_PROD_REPO, branch, sha, extraEnv, uploadPack = DEFAULT_UPLOAD_PACK, timeoutMs = GIT_TIMEOUT_MS }) {
    if (!BRANCH_RE.test(branch ?? '') || !SHA_RE.test(sha ?? '') || ![clone, bare, prodRepo].every((p) => PATH_RE.test(p ?? ''))) return fixed('bad fix reference');
    try {
        await mkdir(bare, { recursive: true, mode: 0o700 });
        await chmod(bare, 0o700);
        if (!existsSync(join(bare, 'HEAD'))) await run(['init', '--bare', '-q', bare], { cwd: dirname(bare), timeoutMs });
        // The clone is another account's: allow only the local transport; the clone side runs as cfautofix (see the header).
        try {
            await run([...BASE_CONFIG, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
                '--git-dir', bare, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', `--upload-pack=${uploadPack}`,
                clone, `+refs/heads/${branch}:${fixRef(branch)}`], { cwd: dirname(bare), extraEnv, timeoutMs });
        } catch (e) {
            return fixed(/couldn't find remote ref/.test(String(e.stderr)) ? 'branch does not exist' : 'git check failed');
        }
        await refreshTrustedMain({ bare, prodRepo, extraEnv, timeoutMs });
        const got = (await safeGit(bare, ['rev-parse', '--verify', '--quiet', `${fixRef(branch)}^{commit}`], { timeoutMs })).trim();
        return got === sha ? { ok: true } : fixed('branch does not point at sha');
    } catch {
        return fixed('git check failed');
    }
}

/**
 * Check one imported fix commit (run importFix first). Returns `{ ok: false, reason }` or
 * `{ ok: true, base, changed, sensitive, diffstat, patch }`: `changed` lists every path the commit touches (a rename lists
 * both its old and new path), `sensitive` is the first of them that a button press may not ship, if any.
 */
export async function inspectFix({ bare = DEFAULT_BARE, branch, sha, files, timeoutMs = GIT_TIMEOUT_MS }) {
    const safe = (args) => safeGit(bare, args, { timeoutMs });
    if (!BRANCH_RE.test(branch ?? '') || !SHA_RE.test(sha ?? '')) return fixed('bad fix reference');
    try {
        let head;
        try {
            head = (await safe(['rev-parse', '--verify', '--quiet', `${fixRef(branch)}^{commit}`])).trim();
        } catch (e) {
            if (e.code === 1 && !String(e.stderr || '').trim()) return fixed('branch does not exist');
            throw e;
        }
        if (head !== sha) return fixed('branch does not point at sha');

        const base = (await safe(['merge-base', sha, TRUSTED_MAIN])).trim();
        if (!base) return fixed('no common base with main');

        // The applier cherry-picks one sha and the DM shows one patch: it must be exactly one commit on top of the base.
        const count = (await safe(['rev-list', '--count', `${base}..${sha}`])).trim();
        const parents = (await safe(['rev-list', '--parents', '-n', '1', sha])).trim().split(/\s+/).slice(1);
        if (count !== '1' || parents.length !== 1 || parents[0] !== base) return fixed('not a single commit');

        // --no-renames: a rename lists both its old and its new path. --text: no "binary" shortcut hides a change.
        const changed = (await safe(['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--text', '-z', '--name-only', base, sha]))
            .split('\0').filter(Boolean);
        if (!changed.length) return fixed('branch changes nothing');
        const declared = new Set(files);
        if (changed.some((p) => !declared.has(p))) return fixed('files mismatch');

        const patch = await safe(['format-patch', '-1', '--stdout', '--no-signature', '--no-ext-diff', '--no-textconv', '--text', sha]);
        if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) return fixed('diff too large');
        const diffstat = (await safe(['diff', '--stat', '--no-ext-diff', '--no-textconv', '--text', base, sha])).trimEnd();

        return { ok: true, base, changed, sensitive: changed.find(sensitivePath), diffstat, patch };
    } catch {
        return fixed('git check failed');
    }
}
