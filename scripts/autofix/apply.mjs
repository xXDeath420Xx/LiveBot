/**
 * Auto-fix, step 5 CLI: expire old proposals, then ship at most one fix the owner approved (core/autofix/apply.js).
 *
 *   node scripts/autofix/apply.mjs [--dry] [--row <file>]
 *
 *   (no flags)  one expireOld (proposals older than 7 days -> expired) and one applyNext (settle a row a dead applier left
 *               'shipping', or claim the oldest approved row and ship it by docs/agent-deploy.md). Cron runs it every 2 min
 *               as death; an flock on /home/death/cf-deploy/autofix-apply.flock makes an overlapping run exit at once.
 *   --dry       write nothing, run nothing, send nothing: print what would expire and the plan for the next approved row
 *   --row FILE  (--dry only) plan for this autofix_items row (JSON) instead of reading the database
 *
 * The Discord token comes from the environment at send time and is never printed. Child processes (git, the fix's tests,
 * deploy.sh) get the environment this process started with, not what dotenv adds from .env.
 */
import { openSync, readFileSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const startEnv = { ...process.env }; // before dotenv: children never see the .env secrets

// The app logger and dotenv write to stdout. Keep stdout for our own JSON (--dry).
process.stdout.write = (...args) => process.stderr.write(...args);
await import('dotenv/config');

const { applyNext, checkRow, describePlan, expireOld, EXPIRE_DAYS } = await import('../../core/autofix/apply.js');

const FLOCK_FILE = '/home/death/cf-deploy/autofix-apply.flock';
const SNOWFLAKE_RE = /^\d{1,20}$/;

function arg(name) {
    const i = process.argv.indexOf(name);
    return i >= 0 ? process.argv[i + 1] : undefined;
}
const dry = process.argv.includes('--dry');
const rowFile = arg('--row');
const out = (obj) => writeSync(1, JSON.stringify(obj, null, 2) + '\n'); // fd 1 directly: process.stdout is redirected above
const stamp = () => new Date().toISOString();

/**
 * Take an exclusive flock for the life of this process: flock(1) locks the open file description we hand it as fd 3,
 * and that lock stays with our copy of the descriptor after flock(1) exits. Returns false when another run holds it.
 */
function holdFlock(file) {
    const fd = openSync(file, 'a', 0o600);
    const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'inherit', fd] });
    if (r.error) throw r.error;
    return r.status === 0; // fd stays open (and locked) until this process exits
}

/** Reply on the row's proposal DM (message_reference), or a fresh DM to the owner when the row has none. */
async function sendReply(row, text) {
    const { REST, Routes } = await import('discord.js');
    const { getMainBotToken } = await import('../../utils/bot-resolver.js');
    const { SUPER_ADMIN_ID } = await import('../../utils/constants.js');
    const token = getMainBotToken();
    if (!token) throw new Error('DISCORD_TOKEN is not set');
    const rest = new REST({ version: '10' }).setToken(token);
    const channelOk = SNOWFLAKE_RE.test(String(row.dm_channel_id ?? ''));
    let channelId = channelOk ? String(row.dm_channel_id) : null;
    if (!channelId) {
        if (!SUPER_ADMIN_ID) throw new Error('BOT_OWNER_ID is not set');
        channelId = (await rest.post(Routes.userChannels(), { body: { recipient_id: SUPER_ADMIN_ID } })).id;
    }
    const body = { content: text, allowed_mentions: { parse: [] } };
    if (channelOk && SNOWFLAKE_RE.test(String(row.dm_message_id ?? ''))) {
        body.message_reference = { message_id: String(row.dm_message_id), fail_if_not_exists: false };
    }
    await rest.post(Routes.channelMessages(channelId), { body });
}

async function loadPool() {
    return (await import('../../utils/db.js')).default;
}

async function dryRun() {
    if (rowFile) {
        const row = JSON.parse(readFileSync(rowFile, 'utf8'));
        return out({ dry: true, row: row.id, check: checkRow(row), plan: describePlan(row) });
    }
    const pool = await loadPool();
    try {
        const [[exp]] = await pool.query(
            "SELECT COUNT(*) AS n FROM autofix_items WHERE status = 'proposed' AND created_at < ?", [new Date(Date.now() - EXPIRE_DAYS * 86_400_000)]);
        const [stuck] = await pool.query("SELECT id, result FROM autofix_items WHERE status = 'shipping' ORDER BY id LIMIT 1");
        const [rows] = await pool.query("SELECT * FROM autofix_items WHERE status = 'approved' ORDER BY decided_at, id LIMIT 1");
        out({
            dry: true, wouldExpire: Number(exp?.n ?? 0), stuckShipping: stuck[0] ?? null,
            next: rows[0] ? { id: rows[0].id, check: checkRow(rows[0]), plan: describePlan(rows[0]) } : null,
        });
    } finally {
        await pool.end().catch(() => {});
    }
}

async function main() {
    if (rowFile && !dry) throw new Error('--row is only for --dry');
    if (dry) return dryRun();
    if (!holdFlock(FLOCK_FILE)) return; // another apply run is still going
    const pool = await loadPool();
    try {
        const expired = await expireOld({ db: pool });
        const outcome = await applyNext({ db: pool, send: sendReply, env: startEnv });
        if (expired || outcome !== 'idle') process.stderr.write(`${stamp()} autofix apply: expired ${expired}, ${outcome}\n`);
    } finally {
        await pool.end().catch(() => {});
    }
}

try {
    await main();
} catch (e) {
    process.stderr.write(`${stamp()} autofix apply failed: ${e?.message ?? e}\n`); // the token is only ever handed to REST
    process.exitCode = 1;
}
