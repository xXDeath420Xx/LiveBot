/**
 * Auto-fix, step 3 CLI: validate Claude's answer, store the items and send the owner one DM with Ship/Skip buttons.
 *
 *   node scripts/autofix/propose.mjs --run <id> [--dry] [--failed "<reason>"] [--repo <path>] [--bare <path>] [--prod <path>]
 *                                    [--candidates <file>] [--upload-pack <cmd>] < result.json
 *
 *   stdin          Claude's JSON answer (not read with --failed)
 *   --run          autofix_runs.id written by candidates.mjs; its `candidates` column is what the answer is checked against
 *   --failed       the run did not produce an answer: mark it failed and DM "Auto-fix didn't run: <reason>"
 *   --repo         the cfautofix clone that holds the fix branches (default /home/cfautofix/repo); git is never run inside it for
 *                  inspection, each fix is fetched into --bare (default /home/death/cf-deploy/autofix-fixes.git) and checked there
 *                  against --prod's main (default /home/death/CertiFriedUtility)
 *   --dry          print the payload, write nothing, send nothing
 *   --candidates   (--dry only) read { days, candidates } from this JSON file instead of the database
 *   --upload-pack  (--dry only) clone-side upload-pack command instead of the cfautofix sudo wrapper (for trying a dry run
 *                  before the wrapper is installed); a real run always uses the wrapper
 *
 * Runs as `death`. The Discord token and owner id come from the environment at send time and are never printed.
 */
import { readFileSync, writeSync } from 'node:fs';
import { buildRunMessage } from '../../core/autofix/message.js';
import { DEFAULT_BARE, DEFAULT_PROD_REPO, importFix, inspectFix } from '../../core/autofix/git.js';
import { parseResult } from '../../core/autofix/result.js';

export const DEFAULT_REPO = '/home/cfautofix/repo';
const NOTE_MAX = 500;

// The app logger and dotenv write to stdout. Keep stdout for our own JSON (--dry).
process.stdout.write = (...args) => process.stderr.write(...args);
await import('dotenv/config');

function arg(name) {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

const dry = process.argv.includes('--dry');
const runId = Number(arg('--run'));
const failedReason = arg('--failed');
const repo = arg('--repo') || DEFAULT_REPO;
const bare = arg('--bare') || DEFAULT_BARE; // death-owned bare repo the fixes are imported into and inspected in
const uploadPack = arg('--upload-pack'); // dev/dry-run only: the default is the cfautofix sudo wrapper
const prodRepo = arg('--prod') || DEFAULT_PROD_REPO; // the trusted base: production main
const candidatesFile = arg('--candidates');

const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const note = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
const out = (obj) => writeSync(1, JSON.stringify(obj, null, 2) + '\n'); // fd 1 directly: process.stdout is redirected above

/** Send via discord.js REST: open the owner's DM channel, post one message (files attached). Returns { channelId, messageId }. */
async function sendDm(payload, files) {
    const { REST, Routes } = await import('discord.js');
    const { getMainBotToken } = await import('../../utils/bot-resolver.js');
    const { SUPER_ADMIN_ID } = await import('../../utils/constants.js');
    const token = getMainBotToken();
    if (!token) throw new Error('DISCORD_TOKEN is not set');
    if (!SUPER_ADMIN_ID) throw new Error('BOT_OWNER_ID is not set');
    const rest = new REST({ version: '10' }).setToken(token);
    const channel = await rest.post(Routes.userChannels(), { body: { recipient_id: SUPER_ADMIN_ID } });
    const msg = await rest.post(Routes.channelMessages(channel.id), {
        body: { ...payload, allowed_mentions: { parse: [] } },
        files: files.map((f) => ({ name: f.name, data: Buffer.from(f.data) })),
    });
    return { channelId: channel.id, messageId: msg.id };
}

async function loadPool() {
    return (await import('../../utils/db.js')).default;
}

/** Mark a still-running run failed and tell the owner. Returns false (and sends nothing) when the run was already settled. */
async function failRun(pool, reason) {
    const [res] = await pool.query("UPDATE autofix_runs SET status = 'failed', finished_at = NOW(), note = ? WHERE id = ? AND status = 'running'", [note(reason), runId]);
    if (!res.affectedRows) return false;
    await sendDm({ content: `Auto-fix didn't run: ${note(reason)}` }, []);
    return true;
}

async function main() {
    if (!Number.isInteger(runId) || runId < 0) throw new Error('--run <id> is required');
    if (candidatesFile && !dry) throw new Error('--candidates is only for --dry');
    if (uploadPack !== undefined && !dry) throw new Error('--upload-pack is only for --dry');

    let pool = null;
    try {
        // ---- the run did not produce an answer
        if (failedReason !== undefined) {
            if (dry) return out({ dry: true, failed: true, content: `Auto-fix didn't run: ${note(failedReason)}` });
            pool = await loadPool();
            if (!(await failRun(pool, failedReason))) throw new Error(`run ${runId} is not running`);
            return;
        }

        // ---- candidates: exactly what candidates.mjs stored for this run
        let candidates;
        let days;
        if (candidatesFile) {
            const f = JSON.parse(readFileSync(candidatesFile, 'utf8'));
            candidates = f.candidates;
            days = f.days;
        } else {
            pool = await loadPool();
            const [[row]] = await pool.query('SELECT days, candidates FROM autofix_runs WHERE id = ?', [runId]);
            if (!row) throw new Error(`no autofix run ${runId}`);
            candidates = asJson(row.candidates);
            days = asJson(row.days);
        }
        if (!Array.isArray(candidates) || !Array.isArray(days)) throw new Error('run has no candidates/days');

        const parsed = parseResult(readFileSync(0, 'utf8'), candidates);
        const failure = parsed.ok ? null : `answer unreadable (${parsed.error})`;
        if (failure) {
            process.exitCode = 1;
            if (dry) return out({ dry: true, failed: true, content: `Auto-fix didn't run: ${failure}` });
            pool ??= await loadPool();
            await failRun(pool, failure);
            return;
        }

        // ---- verify each fix in the clone
        const rejected = [...parsed.rejected];
        const rows = [];
        for (const it of parsed.items) {
            const cand = candidates.find((c) => c.signature === it.signature);
            const row = { ...it, day: cand.day, sample: cand.sample ?? null, status: it.verdict, diffstat: '', patch: null };
            if (it.verdict !== 'fix') { rows.push(row); continue; }
            const imported = await importFix({ clone: repo, bare, prodRepo, branch: it.branch, sha: it.sha, ...(uploadPack ? { uploadPack } : {}) });
            const r = imported.ok ? await inspectFix({ bare, branch: it.branch, sha: it.sha, files: it.files }) : imported;
            if (!r.ok) { rejected.push({ signature: it.signature, reason: r.reason }); continue; }
            const held = Boolean(r.sensitive);
            rows.push({
                ...row, status: held ? 'needs_owner' : 'proposed', verdict: held ? 'needs_owner' : 'fix',
                summary: held ? `Touches ${r.sensitive}: ${it.summary}` : it.summary, diffstat: r.diffstat, patch: r.patch,
            });
        }

        const attachments = () => rows.filter((r) => r.patch).map((r) => ({ name: `autofix-${r.id}.diff`, data: r.patch }));

        if (dry) {
            rows.forEach((r, i) => { r.id = i + 1; }); // stand-in ids; real ones come from the insert
            return out({
                dry: true, run: runId, days, rejected,
                items: rows.map(({ patch, ...r }) => ({ ...r, patchBytes: patch ? Buffer.byteLength(patch) : 0 })),
                message: buildRunMessage({ items: rows, rejected, days }),
                attachments: attachments().map((f) => ({ name: f.name, bytes: Buffer.byteLength(f.data) })),
            });
        }

        // ---- store and settle the run first (one DM per run, ever), then send, then record where the DM is
        pool ??= await loadPool();
        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            const [[run]] = await conn.query('SELECT status FROM autofix_runs WHERE id = ? FOR UPDATE', [runId]);
            if (!run) throw new Error(`no autofix run ${runId}`);
            if (run.status !== 'running') throw new Error(`run ${runId} is already ${run.status}`);
            for (const r of rows) {
                const [res] = await conn.query(
                    `INSERT INTO autofix_items (run_id, day, level, signature, sample, verdict, cause, summary, branch, sha, files, tests, status)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [runId, r.day, r.level, r.signature, r.sample, r.verdict, r.cause, r.summary, r.branch ?? null, r.sha ?? null,
                        r.files ? JSON.stringify(r.files) : null, r.tests ? JSON.stringify(r.tests) : null, r.status]);
                r.id = res.insertId;
            }
            const summary = `${rows.length} item(s), ${rows.filter((r) => r.status === 'proposed').length} fix(es), ${rejected.length} dropped`;
            await conn.query("UPDATE autofix_runs SET status = 'done', finished_at = NOW(), note = ? WHERE id = ?", [note(summary), runId]);
            await conn.commit();
        } catch (e) {
            await conn.rollback().catch(() => {});
            throw e;
        } finally {
            conn.release();
        }

        const message = buildRunMessage({ items: rows, rejected, days });
        if (!message) return;
        let sent;
        try {
            sent = await sendDm({ content: message.content, components: message.components }, attachments());
        } catch (e) {
            // No DM, so the owner saw nothing: forget this run's undecided items (they would keep their signatures quiet for 14 days and
            // leave buttons nobody can press) and fail the run, so the next run covers these days again.
            await pool.query('DELETE FROM autofix_items WHERE run_id = ? AND decided_at IS NULL', [runId]);
            await pool.query("UPDATE autofix_runs SET status = 'failed', finished_at = NOW(), note = ? WHERE id = ?", [note(`DM could not be sent: ${e.message}`), runId]);
            throw e;
        }
        // Outside the try: a DB error here must not delete rows whose buttons are live in a delivered DM.
        await pool.query('UPDATE autofix_items SET dm_channel_id = ?, dm_message_id = ? WHERE run_id = ?', [sent.channelId, sent.messageId, runId]);
    } finally {
        if (pool) await pool.end().catch(() => {});
    }
}

try {
    await main();
} catch (e) {
    process.stderr.write(`autofix propose failed: ${e.message}\n`); // the token is only ever handed to REST, never to a message
    process.exitCode = 1;
}
