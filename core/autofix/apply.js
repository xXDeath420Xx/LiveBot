/**
 * Auto-fix, step 5: ship ONE fix the owner approved with the Ship button.
 *
 * This is the only auto-fix code that pushes to Forgejo main, and whatever is on main goes out with the next deploy train.
 * So nothing reaches `git push` unless every step before it succeeded, and what is pushed is checked to be exactly one
 * commit on top of main that touches only the files the owner was shown (none of them sensitive). The recipe is
 * docs/agent-deploy.md; $P is the production repo, the fix store is the death-owned bare repo of core/autofix/git.js.
 *
 *   claim        SELECT ... status='approved' ORDER BY decided_at LIMIT 1 FOR UPDATE, then 'shipping' (one transaction)
 *   check        branch, sha, files and tests are well formed again (tests: tests/*.test.js paths, never commands)
 *   fetch        git -C $P fetch origin main
 *   inspect      refs/trusted/main := Forgejo main in the fix store; inspectFix there again (the cfautofix clone is never
 *                touched): still a single commit that changes exactly the declared files, none sensitive
 *   worktree     git -C $P worktree add --no-track -b autofix-ship-<id> /home/death/scratch/autofix-<id> origin/main
 *   fetch-fix    git fetch <fix store> refs/fixes/<branch> (scrubbed env, file transport only); FETCH_HEAD must be the sha
 *   cherry-pick  git cherry-pick <sha>              verify: one commit on the base, only declared files, and the same
 *                patch-id as <sha>^..<sha> (diffPatchId: git diff -U0 --full-index, as bytes, into git patch-id --verbatim)
 *   lock         mkdir /home/death/cf-deploy/agent-ship.lock + owner file; retry every 30 s, give up after 45 min
 *   tests        ln -s $P/node_modules, node --test <tests...> (argv entries, no shell)
 *   rebase       git fetch origin main, git rebase <that main>   recheck: one commit on it, only declared files, same patch-id
 *   scan         bash scripts/internal-git/scan-check.sh <gitleaks>   the secret gate CI and deploy.sh run (CF_SCAN_ENV_ROOT=$P)
 *   syntax       node --experimental-vm-modules --no-warnings scripts/publish/syntax-check.mjs .   CI's syntax check
 *   push         git push origin HEAD:main (fast-forward only, never forced)
 *   land         scripts/deploy.sh land <sha>
 * Git runs without system or global config (GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL=/dev/null), except the commands that
 * talk to Forgejo (fetch origin, push, deploy.sh land): they need death's credential helper from ~/.gitconfig.
 * and always: release the lock (only when it is ours), remove the node_modules link, the worktree and the branch.
 *
 * Any failing step: the row is 'failed', `result` is the step, the reason and the last 20 lines of output, the owner gets a
 * reply on the proposal DM. A failure after the push says so: the commit is on main, and the owner is pointed at
 * `scripts/deploy.sh doctor` (a red CI blocks main until it is fixed or reverted).
 *
 * Crash safety: before each step `result` is set to "shipping pid <pid> step <step>" (plus "pushed <sha>" once pushed). A
 * row still 'shipping' whose applier pid is gone is settled by the next run, never retried: it becomes 'failed', our own
 * lock (owner file names this item and a dead pid) and the item's worktree and branch are removed, and the owner is told
 * whether anything may have reached main. A lock anyone else holds is never touched.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BARE, DEFAULT_PROD_REPO, fixRef, inspectFix, refreshTrustedMain } from './git.js';
import { sensitivePath } from './paths.js';
import { isFilePath, isTestPath, MAX_FILES, MAX_TESTS } from './result.js';

export const SHIP_LOCK = '/home/death/cf-deploy/agent-ship.lock';
export const SCRATCH = '/home/death/scratch';
export const LOCK_WAIT_MS = 45 * 60_000;
export const LOCK_POLL_MS = 30_000;
export const EXPIRE_DAYS = 7;
export const TEST_TIMEOUT_MS = 15 * 60_000;
export const GIT_STEP_TIMEOUT_MS = 5 * 60_000;
export const GATE_TIMEOUT_MS = 10 * 60_000; // the secret scan and the syntax check (CI gives the scan job 10 minutes)
export const DEFAULT_GITLEAKS = `${os.homedir()}/.local/bin/gitleaks`;
export const SCAN_CHECK = 'scripts/internal-git/scan-check.sh';
export const SYNTAX_ARGS = Object.freeze(['--experimental-vm-modules', '--no-warnings', 'scripts/publish/syntax-check.mjs', '.']);
const LAND_HINT = "Run `scripts/deploy.sh doctor`; if CI is red, main is blocked until it's fixed or reverted";
const PATCH_ID_MAX_BYTES = 16 * 1024 * 1024; // a diff cut short could hide a difference: refuse instead
// The flush preload (tests/fixtures/flush-before-exit.js) by absolute path from this checkout, so it loads whatever the
// test cwd is; without it --test-force-exit can drop a child's last results and a test can pass by vanishing.
export const FLUSH_PRELOAD = fileURLToPath(new URL('../../tests/fixtures/flush-before-exit.js', import.meta.url));
export const TEST_ARGS = Object.freeze(['--import', FLUSH_PRELOAD, '--test', '--test-force-exit', '--test-timeout=60000']); // as CI runs them

const DAY_MS = 86_400_000;
const TAIL_LINES = 20;
const RESULT_MAX = 8000;
const BRANCH_RE = /^autofix-\d{8}-\d{1,6}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const TAG_RE = /\bprod-\d{8}-\d{6}\b/g;
const QUEUED_RE = /land: [0-9a-f]{7,40} is queued: live from (\d\d:\d\d) UTC/;   // scripts/deploy.sh land, while deploys are batched
const PROGRESS_RE = /^shipping pid (\d+) step ([a-z-]+)(?: pushed ([0-9a-f]{40}))?$/;

export const worktreeOf = (id, scratch = SCRATCH) => `${scratch}/autofix-${id}`;
export const shipBranchOf = (id) => `autofix-ship-${id}`;
const ownerPrefix = (id) => `autofix-${id} by autofix-apply pid `;
const progress = (pid, step, pushed) => `shipping pid ${pid} step ${step}${pushed ? ` pushed ${pushed}` : ''}`;

class StepError extends Error {
    constructor(step, reason, detail = '') {
        super(reason);
        this.step = step;
        this.detail = detail;
    }
}

const asList = (v) => {
    if (Array.isArray(v)) return v;
    if (typeof v !== 'string') return null;
    try { const x = JSON.parse(v); return Array.isArray(x) ? x : null; } catch { return null; }
};
// Reasons can carry a path from the fix commit: one line, no control characters, capped, before it reaches the DM.
const sentence = (s) => { const t = String(s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 400); return `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? '' : '.'}`; };
const msOf = (t) => (t instanceof Date ? t.getTime() : Number(t));

/** Last `n` non-empty lines of a run's output, control characters stripped, each line capped. */
export function tail(r, n = TAIL_LINES) {
    const text = `${r?.stdout ?? ''}\n${r?.stderr ?? ''}`.replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    return text.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-n).map((l) => l.slice(0, 300)).join('\n');
}

/** Validate a claimed row again (the database is not trusted to still hold what propose stored). */
export function checkRow(row) {
    const bad = (reason) => ({ ok: false, reason });
    const id = Number(row?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return bad('bad id');
    if (typeof row.branch !== 'string' || !BRANCH_RE.test(row.branch)) return bad('bad branch');
    if (typeof row.sha !== 'string' || !SHA_RE.test(row.sha)) return bad('bad sha');
    const files = asList(row.files);
    if (!files || !files.length || files.length > MAX_FILES || !files.every(isFilePath)) return bad('bad files');
    const sensitive = files.find(sensitivePath);
    if (sensitive) return bad(`it touches ${sensitive}`);
    const tests = asList(row.tests);
    if (!tests || !tests.length || tests.length > MAX_TESTS || !tests.every(isTestPath)) return bad('bad tests (must be tests/*.test.js paths)');
    return { ok: true, id, files: [...new Set(files)], tests: [...new Set(tests)] };
}

/** Environment for commands that talk to Forgejo: no inherited GIT_* (or a test runner's context), no prompts, no replace refs. */
function remoteEnv(base) {
    const env = {};
    for (const [k, v] of Object.entries(base ?? {})) if (v !== undefined && !k.startsWith('GIT_') && k !== 'NODE_TEST_CONTEXT') env[k] = v;
    return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' };
}
/** Everything else: the same, and no system or global git config either (repo config only). */
const localEnv = (remote) => ({ ...remote, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });

/**
 * Content identity of the change `from`..`to` in repo `cwd`: `git diff -U0 --full-index ...` read as raw bytes and fed
 * (stdin, no shell) to `git patch-id --verbatim`. Verbatim: whitespace and a missing final newline count; --full-index:
 * a binary change is identified by its full blob ids (patch-id stops reading binary content at a NUL). No --text.
 * Returns { ok: true, id } or { ok: false, reason, detail }; a diff that hit the size cap is refused, never hashed.
 */
export async function diffPatchId({ run = runCommand, cwd, from, to, env = localEnv(remoteEnv(process.env)), timeoutMs = GIT_STEP_TIMEOUT_MS }) {
    const diff = await run('git', ['-C', cwd, 'diff', '-U0', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', from, to],
        { cwd, env, timeoutMs, maxBytes: PATCH_ID_MAX_BYTES, raw: true });
    if (diff.code !== 0) return { ok: false, reason: "couldn't diff the fix", detail: tail({ stderr: diff.stderr }) };
    const bytes = Buffer.isBuffer(diff.stdout) ? diff.stdout : Buffer.from(String(diff.stdout ?? ''), 'utf8');
    if (diff.truncated || !bytes.length) return { ok: false, reason: "couldn't read the fix's change" };
    const r = await run('git', ['-C', cwd, 'patch-id', '--verbatim'], { cwd, env, timeoutMs, input: bytes });
    const id = String(r.stdout ?? '').trim().split(/\s+/)[0] ?? '';
    if (r.code !== 0 || !SHA_RE.test(id)) return { ok: false, reason: "couldn't hash the fix", detail: tail(r) };
    return { ok: true, id };
}

/**
 * Default `run`: no shell, own process group, output kept to the last `maxBytes`. `timeoutMs` 0 means no limit; on timeout
 * the whole group is killed and the call returns at once (code 124, timedOut). It never waits for pipes held open by a
 * grandchild: once the command has exited, output gets a short grace and the call returns. `killGroup` also kills what the
 * command left running in its group when it exits (used for the fix's tests).
 */
export function runCommand(cmd, args, { cwd, env = process.env, timeoutMs = 0, killGroup = false, maxBytes = 1024 * 1024, input, raw = false } = {}) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(cmd, args, { cwd, env, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
        } catch (e) {
            resolve({ code: 127, stdout: '', stderr: String(e?.message ?? e), timedOut: false });
            return;
        }
        if (input !== undefined) {
            child.stdin.on('error', () => {}); // a command that exits without reading must not crash us (EPIPE)
            child.stdin.end(input);
        }
        const keep = { out: [], err: [], outLen: 0, errLen: 0, truncated: false };
        const add = (which, d) => {
            const arr = keep[which];
            arr.push(d);
            keep[`${which}Len`] += d.length;
            if (which === 'out' && keep.outLen > maxBytes) keep.truncated = true; // stdout lost bytes: callers that hash it must not trust it
            while (keep[`${which}Len`] > maxBytes && arr.length > 1) keep[`${which}Len`] -= arr.shift().length;
        };
        let done = false;
        let exitCode = null;
        let ends = 0;
        let timer = null;
        let grace = null;
        const killAll = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };
        const settle = (code, { timedOut = false, note = '' } = {}) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(grace);
            if (timedOut || killGroup) killAll();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
            const stderr = Buffer.concat(keep.err).toString('utf8') + note;
            const out = Buffer.concat(keep.out); // raw: the bytes as they came (no UTF-8 decoding), e.g. a diff to hash
            resolve({ code, stdout: raw ? out : out.toString('utf8'), stderr, timedOut, truncated: keep.truncated });
        };
        const maybe = () => {
            if (done || exitCode === null) return;
            if (ends >= 2) settle(exitCode);
            else if (!grace) grace = setTimeout(() => settle(exitCode), 1000);
        };
        child.stdout.on('data', (d) => add('out', d));
        child.stderr.on('data', (d) => add('err', d));
        child.stdout.on('end', () => { ends++; maybe(); });
        child.stderr.on('end', () => { ends++; maybe(); });
        child.on('error', (e) => settle(127, { note: `\n${e?.message ?? e}` }));
        child.on('exit', (code, signal) => { exitCode = code ?? (signal ? 128 : 1); maybe(); });
        if (timeoutMs > 0) timer = setTimeout(() => settle(124, { timedOut: true, note: `\ntimed out after ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    });
}

/** True when `pid` is a live auto-fix applier (not merely some process that reused the pid). */
export function applierAlive(pid) {
    try {
        process.kill(pid, 0);
    } catch (e) {
        if (e?.code === 'ESRCH') return false;
    }
    try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('autofix/apply');
    } catch {
        return false;
    }
}

/**
 * Environment for the pre-push gates. scan-check.sh calls a bare `node`, and cron's PATH has no /usr/local/bin, so the
 * node binary's own directory goes first. TMPDIR keeps scan-check's mktemp inside the worktree (removed with it).
 */
export function gateEnv(d, wt) {
    return {
        ...d.env,
        PATH: [path.dirname(d.nodeBin), d.env.PATH].filter(Boolean).join(':'),
        CF_SCAN_ENV_ROOT: d.prodRepo,
        TMPDIR: `${wt}/.gate-tmp`,
    };
}

function withDefaults(o) {
    if (!o?.db) throw new Error('applyNext needs db');
    if (typeof o.send !== 'function') throw new Error('applyNext needs send');
    const now = o.now ?? (() => new Date());
    return {
        db: o.db,
        run: o.run ?? runCommand,
        send: o.send,
        nowMs: () => msOf(typeof now === 'function' ? now() : now),
        fs: o.fs ?? nodeFs,
        sleep: o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        inspect: o.inspect ?? inspectFix,
        refreshMain: o.refreshMain ?? refreshTrustedMain,
        isAlive: o.isAlive ?? applierAlive,
        pid: o.pid ?? process.pid,
        prodRepo: o.prodRepo ?? DEFAULT_PROD_REPO,
        bare: o.bare ?? DEFAULT_BARE,
        lockDir: o.lockDir ?? SHIP_LOCK,
        scratch: o.scratch ?? SCRATCH,
        nodeBin: o.nodeBin ?? process.execPath,
        gitleaks: o.gitleaks ?? DEFAULT_GITLEAKS,
        remoteEnv: remoteEnv(o.env ?? process.env),
        env: localEnv(remoteEnv(o.env ?? process.env)),
        lockWaitMs: o.lockWaitMs ?? LOCK_WAIT_MS,
        pollMs: o.pollMs ?? LOCK_POLL_MS,
        log: o.log ?? ((m) => process.stderr.write(`autofix apply: ${m}\n`)),
    };
}

/** `proposed` rows older than 7 days become `expired` (decided_at = now, so the quiet period starts there). */
export async function expireOld({ db, now = () => new Date() }) {
    const t = msOf(typeof now === 'function' ? now() : now);
    const [res] = await db.query(
        "UPDATE autofix_items SET status = 'expired', decided_at = ?, result = ? WHERE status = 'proposed' AND created_at < ?",
        [new Date(t), `expired: not decided within ${EXPIRE_DAYS} days`, new Date(t - EXPIRE_DAYS * DAY_MS)],
    );
    return res?.affectedRows ?? 0;
}

/** The steps applyNext runs for `row`, as text (apply.mjs --dry). Placeholders in <> are only known at run time. */
export function describePlan(row, opts = {}) {
    const P = opts.prodRepo ?? DEFAULT_PROD_REPO;
    const bare = opts.bare ?? DEFAULT_BARE;
    const id = Number(row?.id);
    const wt = worktreeOf(id, opts.scratch ?? SCRATCH);
    const br = shipBranchOf(id);
    const v = checkRow(row);
    if (!v.ok) return [`check: ${v.reason} -> failed, nothing runs`];
    return [
        `claim #${id}: approved -> shipping`,
        `git -C ${P} fetch -q origin main`,
        `inspect ${row.branch} ${row.sha} in ${bare} against Forgejo main (files: ${v.files.join(', ')})`,
        `git -C ${P} worktree add --no-track -b ${br} ${wt} origin/main`,
        `git -C ${wt} -c protocol.allow=never -c protocol.file.allow=always fetch -q --no-tags --no-recurse-submodules ${bare} ${fixRef(row.branch)}`,
        `git -C ${wt} cherry-pick ${row.sha}`,
        `verify: one commit on the base, only the declared files, same patch-id (diff -U0 --full-index | patch-id --verbatim) as ${row.sha.slice(0, 7)}^..${row.sha.slice(0, 7)}`,
        `mkdir ${opts.lockDir ?? SHIP_LOCK} + owner file (wait up to ${Math.round((opts.lockWaitMs ?? LOCK_WAIT_MS) / 60000)} min)`,
        `ln -s ${P}/node_modules ${wt}/node_modules`,
        `${opts.nodeBin ?? process.execPath} ${[...TEST_ARGS, ...v.tests].join(' ')}`,
        `git -C ${wt} fetch -q origin main`,
        `git -C ${wt} rebase <origin-main>`,
        `recheck: one commit on main, only the declared files, same patch-id (--verbatim)`,
        `bash ${SCAN_CHECK} ${opts.gitleaks ?? DEFAULT_GITLEAKS}`,
        `${opts.nodeBin ?? process.execPath} ${SYNTAX_ARGS.join(' ')}`,
        `git -C ${wt} push origin HEAD:main`,
        `${P}/scripts/deploy.sh land <head>`,
        `release the lock, remove the link`,
        `git -C ${P} worktree remove --force ${wt}`,
        `git -C ${P} branch -D ${br}`,
    ];
}

/**
 * Settle one stuck row, or ship the oldest approved one. Returns 'idle' (nothing to do, or another applier is at work),
 * 'shipped' or 'failed'.
 */
export async function applyNext(opts) {
    const d = withDefaults(opts);
    const [stuck] = await d.db.query(
        "SELECT id, branch, sha, result, dm_channel_id, dm_message_id FROM autofix_items WHERE status = 'shipping' ORDER BY id LIMIT 1",
    );
    if (stuck?.length) {
        const row = stuck[0];
        const pid = Number(String(row.result ?? '').match(PROGRESS_RE)?.[1]);
        if (pid && pid !== d.pid && d.isAlive(pid)) return 'idle';
        await recover(row, d);
        return 'failed';
    }
    const row = await claim(d);
    if (!row) return 'idle';
    return ship(row, d);
}

async function claim(d) {
    const conn = await d.db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.query("SELECT * FROM autofix_items WHERE status = 'approved' ORDER BY decided_at, id LIMIT 1 FOR UPDATE");
        const row = rows?.[0];
        if (!row) {
            await conn.commit();
            return null;
        }
        const [res] = await conn.query(
            "UPDATE autofix_items SET status = 'shipping', result = ? WHERE id = ? AND status = 'approved'",
            [progress(d.pid, 'claim'), row.id],
        );
        await conn.commit();
        return res?.affectedRows ? row : null;
    } catch (e) {
        await conn.rollback().catch(() => {});
        throw e;
    } finally {
        conn.release();
    }
}

async function ship(row, d) {
    const id = Number(row.id);
    const P = d.prodRepo;
    const wt = worktreeOf(id, d.scratch);
    const br = shipBranchOf(id);
    const st = { step: 'check', pushed: null, worktree: false, lock: false };
    const git = (args, opts = {}) => d.run('git', args, { cwd: P, env: d.env, timeoutMs: GIT_STEP_TIMEOUT_MS, ...opts });
    const must = async (reason, args, opts) => {
        const r = await git(args, opts);
        if (r.code !== 0) throw new StepError(st.step, reason, tail(r));
        return r;
    };
    const mark = async (step) => {
        st.step = step;
        await d.db.query("UPDATE autofix_items SET result = ? WHERE id = ? AND status = 'shipping'", [progress(d.pid, step, st.pushed), id]);
    };
    const patchId = async (from, to) => {
        const r = await diffPatchId({ run: d.run, cwd: wt, from, to, env: d.env });
        if (!r.ok) throw new StepError(st.step, r.reason, r.detail);
        return r.id;
    };
    /**
     * HEAD must be exactly one commit whose only parent is `base`, changing only declared, non-sensitive files, and the
     * same lines the owner approved (a clean 3-way merge can drop a hunk main already has, or merge=union can blend).
     */
    const verify = async (base, files, approvedId) => {
        const line = (await must("couldn't read the commit", ['-C', wt, 'rev-list', '--parents', '-n', '1', 'HEAD'], { cwd: wt })).stdout.trim().split(/\s+/);
        if (line.length !== 2 || line[1] !== base) throw new StepError(st.step, 'it is not exactly one commit on top of main');
        const names = (await must("couldn't list the changed files", ['-C', wt, 'diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', base, 'HEAD'], { cwd: wt }))
            .stdout.split('\0').filter(Boolean);
        if (!names.length) throw new StepError(st.step, 'it changes nothing on current main');
        const declared = new Set(files);
        const extra = names.find((p) => !declared.has(p));
        if (extra) throw new StepError(st.step, `it now touches ${extra}, which was not approved`);
        const sensitive = names.find(sensitivePath);
        if (sensitive) throw new StepError(st.step, `it touches ${sensitive}`);
        if ((await patchId(base, 'HEAD')) !== approvedId) throw new StepError('verify', 'it changed while being put on current main');
    };
    const resolve = async (ref, reason) => {
        const sha = (await must(reason, ['-C', wt, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: wt })).stdout.trim();
        if (!SHA_RE.test(sha)) throw new StepError(st.step, reason);
        return sha;
    };

    let outcome;
    try {
        const v = checkRow(row);
        if (!v.ok) throw new StepError('check', v.reason);

        await mark('fetch');
        await must("couldn't fetch main from Forgejo", ['-C', P, 'fetch', '-q', 'origin', 'main'], { env: d.remoteEnv });

        await mark('inspect');
        try {
            await d.refreshMain({ bare: d.bare, prodRepo: P, from: 'refs/remotes/origin/main' });
        } catch (e) {
            throw new StepError('inspect', "couldn't put current main into the fix store", String(e?.message ?? e));
        }
        const seen = await d.inspect({ bare: d.bare, branch: row.branch, sha: row.sha, files: v.files });
        if (!seen?.ok) throw new StepError('inspect', `it changed since it was proposed (${seen?.reason ?? 'unknown'})`);
        if (seen.sensitive) throw new StepError('inspect', `it touches ${seen.sensitive}`);

        await mark('worktree');
        st.worktree = true;
        await must("couldn't create the worktree", ['-C', P, 'worktree', 'add', '--no-track', '-b', br, wt, 'origin/main']);
        const base = await resolve('HEAD', "couldn't read the worktree's main");

        await mark('fetch-fix');
        await must("couldn't fetch the fix from the fix store", ['-C', wt, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
            'fetch', '-q', '--no-tags', '--no-recurse-submodules', d.bare, fixRef(row.branch)], { cwd: wt });
        if ((await resolve('FETCH_HEAD', "couldn't read the fetched fix")) !== row.sha) {
            throw new StepError('fetch-fix', 'the fix branch moved since it was approved');
        }
        const approvedId = await patchId(`${row.sha}^`, row.sha); // what the owner saw: the fix against its own parent

        await mark('cherry-pick');
        const cp = await git(['-C', wt, 'cherry-pick', row.sha], { cwd: wt });
        if (cp.code !== 0) {
            await git(['-C', wt, 'cherry-pick', '--abort'], { cwd: wt });
            throw new StepError('cherry-pick', 'it no longer applies on current main (conflict)', tail(cp));
        }
        await mark('verify');
        await verify(base, v.files, approvedId);

        await mark('lock');
        await takeLock(d, id, st);

        await mark('tests');
        await d.fs.symlink(`${P}/node_modules`, `${wt}/node_modules`);
        const t = await d.run(d.nodeBin, [...TEST_ARGS, ...v.tests], { cwd: wt, env: d.env, timeoutMs: TEST_TIMEOUT_MS, killGroup: true });
        if (t.code !== 0) {
            throw new StepError('tests', t.timedOut ? `its tests did not finish in ${Math.round(TEST_TIMEOUT_MS / 60000)} minutes` : 'its tests failed on current main', tail(t));
        }

        await mark('rebase');
        await must("couldn't fetch main from Forgejo", ['-C', wt, 'fetch', '-q', 'origin', 'main'], { cwd: wt, env: d.remoteEnv });
        const main = await resolve('origin/main', "couldn't read main");
        const rb = await git(['-C', wt, 'rebase', main], { cwd: wt });
        if (rb.code !== 0) {
            await git(['-C', wt, 'rebase', '--abort'], { cwd: wt });
            throw new StepError('rebase', 'main moved and it no longer applies (conflict)', tail(rb));
        }
        await mark('recheck');
        await verify(main, v.files, approvedId);
        const head = await resolve('HEAD', "couldn't read the rebased commit");

        // the gates CI runs on main, on exactly what is about to be pushed: a fix that would turn main red stays here
        await mark('scan');
        const gateTmp = `${wt}/.gate-tmp`;
        await d.fs.mkdir(gateTmp, { recursive: true }); // scan-check's mktemp lands here, so a SIGKILLed scan leaves nothing in /tmp
        const genv = gateEnv(d, wt);
        const sc = await d.run('bash', [SCAN_CHECK, d.gitleaks], { cwd: wt, env: genv, timeoutMs: GATE_TIMEOUT_MS, killGroup: true });
        if (sc.code !== 0) throw new StepError('scan', sc.timedOut ? 'the secret scan did not finish; nothing was pushed' : sc.code === 1 ? 'the secret scan found something new; nothing was pushed' : 'the secret scan could not run; nothing was pushed', tail(sc));
        await mark('syntax');
        const sy = await d.run(d.nodeBin, [...SYNTAX_ARGS], { cwd: wt, env: genv, timeoutMs: GATE_TIMEOUT_MS, killGroup: true });
        if (sy.code !== 0) throw new StepError('syntax', sy.timedOut ? 'the syntax check did not finish; nothing was pushed' : sy.code === 1 ? 'the syntax check failed; nothing was pushed' : 'the syntax check could not run; nothing was pushed', tail(sy));

        await mark('push');
        const p = await git(['-C', wt, 'push', 'origin', 'HEAD:main'], { cwd: wt, env: d.remoteEnv });
        if (p.code !== 0) {
            // A push that timed out may still have reached Forgejo: never claim "nothing was pushed" then.
            throw new StepError('push', p.timedOut ? 'the push timed out; it may already be on main: check before shipping it by hand'
                : 'Forgejo refused the push (main moved?); nothing was pushed', tail(p));
        }
        st.pushed = head;

        await mark('land');
        const l = await d.run(`${P}/scripts/deploy.sh`, ['land', head], { cwd: P, env: d.remoteEnv, timeoutMs: 0 }); // never killed mid-promote
        if (l.code !== 0) {
            const last = tail(l, 1).slice(0, 200).replace(/[.\s]+$/, '') || `deploy.sh exited ${l.timedOut ? 'on a timeout' : `with ${l.code}`}`;
            throw new StepError('land', `pushed to main as ${head.slice(0, 7)} but landing stopped: ${last}. ${LAND_HINT}`, tail(l));
        }
        const out = `${l.stdout ?? ''}\n${l.stderr ?? ''}`;
        const queued = out.match(QUEUED_RE)?.[1];   // tested, waiting to go live in one restart with other deploys
        const tag = out.match(TAG_RE)?.at(-1) ?? 'production';
        outcome = queued ? { status: 'shipped', result: `shipped as ${head} (queued, live from ${queued} UTC)`, text: `Shipped #${id}: tested, and live from ${queued} UTC with the next deploy.` }
            : { status: 'shipped', result: `shipped as ${head} (${tag})`, text: `Shipped #${id} (${tag}).` };
    } catch (e) {
        const known = e instanceof StepError;
        const step = known ? e.step : st.step;
        let reason = known ? e.message : `unexpected error (${String(e?.message ?? e).slice(0, 200)})`;
        if (st.pushed && !reason.includes(st.pushed.slice(0, 7))) reason += `; pushed to main as ${st.pushed.slice(0, 7)} but not landed. ${LAND_HINT}`;
        const detail = known ? e.detail : '';
        outcome = { status: 'failed', result: [`${step}: ${reason}`, detail].filter(Boolean).join('\n'), text: `#${id} didn't ship: ${step}. ${sentence(reason)}` };
        d.log(`#${id} failed at ${step}: ${reason}`);
    }

    const problems = await cleanup(d, { id, wt, br, lock: st.lock, worktree: st.worktree, lockPid: d.pid });
    if (problems.length) {
        outcome.result += `\ncleanup: ${problems.join('; ')}`;
        d.log(`#${id} cleanup: ${problems.join('; ')}`);
    }
    await d.db.query("UPDATE autofix_items SET status = ?, result = ? WHERE id = ? AND status = 'shipping'",
        [outcome.status, outcome.result.slice(0, RESULT_MAX), id]);
    await notify(d, row, outcome.text);
    return outcome.status;
}

async function takeLock(d, id, st) {
    const start = d.nowMs();
    for (;;) {
        try {
            await d.fs.mkdir(d.lockDir);
            st.lock = true;
            break;
        } catch (e) {
            if (e?.code !== 'EEXIST') throw new StepError('lock', "couldn't create the ship lock", String(e?.message ?? e));
        }
        if (d.nowMs() - start >= d.lockWaitMs) {
            throw new StepError('lock', `the agents' ship lock stayed busy for ${Math.round(d.lockWaitMs / 60000)} minutes`);
        }
        await d.sleep(d.pollMs);
    }
    await d.fs.writeFile(`${d.lockDir}/owner`, `${ownerPrefix(id)}${d.pid} at ${new Date(d.nowMs()).toISOString()}\n`);
}

/**
 * Remove the ship lock if it is ours: the owner file names this item and `pid` (or is missing because we died between
 * mkdir and writing it, which only we can be: `ours` says we made the dir). Never a lock someone else holds.
 */
async function releaseLock(d, id, { pid, ours }) {
    const ownerFile = `${d.lockDir}/owner`;
    let owner = null;
    try {
        owner = String(await d.fs.readFile(ownerFile, 'utf8'));
    } catch (e) {
        if (e?.code !== 'ENOENT') return `lock: ${e?.message ?? e}`;
        if (!ours) return null; // no owner file and not known to be ours: leave it
    }
    if (owner !== null) {
        const m = owner.match(/^autofix-(\d+) by autofix-apply pid (\d+) /);
        if (!m || Number(m[1]) !== id) return null; // someone else's
        const holder = Number(m[2]);
        if (pid !== undefined ? holder !== pid : (holder !== d.pid && d.isAlive(holder))) return null;
        await d.fs.unlink(ownerFile);
    }
    await d.fs.rmdir(d.lockDir);
    return null;
}

/** Lock (when ours), node_modules link (before the worktree), worktree, branch. Never throws; returns what went wrong. */
async function cleanup(d, { id, wt, br, lock, worktree, lockPid, anyLockPid = false }) {
    const problems = [];
    const P = d.prodRepo;
    const git = (args) => d.run('git', args, { cwd: P, env: d.env, timeoutMs: GIT_STEP_TIMEOUT_MS });
    const attempt = async (label, fn) => {
        try {
            const r = await fn();
            if (typeof r === 'string') problems.push(r);
            return r;
        } catch (e) {
            const msg = `${label}: ${e?.message ?? e}`;
            problems.push(msg);
            return msg;
        }
    };
    if (lock || anyLockPid) await attempt('lock', () => releaseLock(d, id, { pid: anyLockPid ? undefined : lockPid, ours: lock }));
    if (!worktree) return problems;
    await attempt('gate-tmp', async () => { await d.fs.rm(`${wt}/.gate-tmp`, { recursive: true, force: true }); return null; });
    let linkLeft = false;
    await attempt('node_modules', async () => {
        const link = `${wt}/node_modules`;
        let s;
        try { s = await d.fs.lstat(link); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; }
        if (!s.isSymbolicLink()) { linkLeft = true; return 'node_modules is not our link; worktree left in place'; }
        await d.fs.unlink(link);
        return null;
    });
    if (linkLeft) return problems;
    await attempt('worktree', async () => {
        const list = await git(['-C', P, 'worktree', 'list', '--porcelain']);
        if (list.code === 0 && !list.stdout.split('\n').includes(`worktree ${wt}`)) return null;
        const r = await git(['-C', P, 'worktree', 'remove', '--force', wt]);
        if (r.code === 0) return null;
        await git(['-C', P, 'worktree', 'prune']);
        return `worktree remove failed: ${tail(r, 3).replace(/\n/g, ' | ')}`;
    });
    await attempt('branch', async () => {
        const has = await git(['-C', P, 'rev-parse', '--verify', '-q', `refs/heads/${br}`]);
        if (has.code !== 0) return null;
        const r = await git(['-C', P, 'branch', '-D', br]);
        return r.code === 0 ? null : `branch -D failed: ${tail(r, 3).replace(/\n/g, ' | ')}`;
    });
    return problems;
}

/** A row left 'shipping' by an applier that is gone: fail it, never retry it, clean up what it left. */
async function recover(row, d) {
    const id = Number(row.id);
    const m = String(row.result ?? '').match(PROGRESS_RE);
    const step = m?.[2] ?? 'unknown';
    const pushed = m?.[3] ?? null;
    let problems = [];
    if (Number.isSafeInteger(id) && id > 0) {
        problems = await cleanup(d, { id, wt: worktreeOf(id, d.scratch), br: shipBranchOf(id), lock: false, worktree: true, anyLockPid: true });
    }
    let text;
    if (pushed) text = `Pushed to main as ${pushed.slice(0, 7)} but landing may not have finished. ${LAND_HINT}.`;
    else if (step === 'push') text = 'It may already be on main: check before shipping it by hand.';
    else text = 'Nothing was pushed.';
    const result = [`interrupted: the applier (pid ${m?.[1] ?? '?'}) stopped during ${step}. ${text}`, problems.length ? `cleanup: ${problems.join('; ')}` : '']
        .filter(Boolean).join('\n');
    d.log(`#${id} ${result.replace(/\n/g, ' ')}`);
    await d.db.query("UPDATE autofix_items SET status = ?, result = ? WHERE id = ? AND status = 'shipping'", ['failed', result.slice(0, RESULT_MAX), id]);
    await notify(d, row, `#${id} didn't ship: interrupted during ${step}. ${text}`);
}

async function notify(d, row, text) {
    try {
        await d.send(row, text);
    } catch (e) {
        d.log(`#${row.id} could not send the reply: ${e?.message ?? e}`);
    }
}
