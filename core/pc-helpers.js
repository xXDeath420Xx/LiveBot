/*
 * The helpers on the owner's PC: when each of them last spoke to the server, and what stopped it last. One that keeps failing
 * can tell nobody, its log stays on that PC: the two workers crashed at every start for five weeks before somebody looked. So
 * silence is what counts. Also here: whether clips in a member's own voice can be marked. Where it shows, and the words:
 * core/pc-helpers-logic.js.
 *
 *   helperSeen(key, { error })   a helper has just called (core/voice-clone, core/highlights, core/vault-relay); error: { at, text },
 *                                what stopped it last, which the workers send with the next request that works
 *   clipMarked(err)              a clip was marked, or could not be (core/voice-clone/audio.js)
 *   startPcHelpers()             once, in the bot process: notes since when the helpers are watched, and looks every ten minutes at
 *                                what does not call by itself: the link to the language model, and marking after it had failed
 *   pcHelpers() · ownerAttention()
 *
 * The first two never throw. Stored in cron_job_runs (migration 385). Tested in tests/pc-helpers.test.js.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { HELPERS, MARKS, ROWS, attentionFrom, helpersFrom } from './pc-helpers-logic.js';

const WRITE_EVERY_MS = 5 * 60_000, LOOK_EVERY_MS = 10 * 60_000;
const MODEL_LINK = 'http://127.0.0.1:11434/api/version';

const written = new Map();   // key -> when it was last written: a helper may call many times a minute, and a voice speak as often

const oneLine = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
/** What a worker says about its last error, as it is stored: "<time> <text>". Null when it says nothing. */
function errorText(error, now) {
    const text = oneLine(error?.text).slice(0, 400), at = new Date(error?.at ?? NaN).getTime();
    return text ? `${new Date(at <= now ? at : now).toISOString()} ${text}` : null;
}

export async function helperSeen(key, { error = null, now = Date.now() } = {}) {
    const said = errorText(error, now);
    if (!said && now - (written.get(key) ?? -Infinity) < WRITE_EVERY_MS) return;
    written.set(key, now);
    try {
        await pool.execute(
            `INSERT INTO cron_job_runs (job_key, last_started_at, last_finished_at, last_ok, last_error) VALUES (?, ?, ?, 1, ?)
             ON DUPLICATE KEY UPDATE last_finished_at = VALUES(last_finished_at), last_ok = 1, last_error = COALESCE(VALUES(last_error), last_error)`,
            [`pc:${key}`, new Date(now), new Date(now), said]);
    } catch (err) {
        written.delete(key);
        logger.debug(`[PcHelpers] ${key} not noted: ${err.message}`);
    }
}

export async function clipMarked(err = null, now = Date.now()) {
    if (!err && now - (written.get(MARKS) ?? -Infinity) < WRITE_EVERY_MS) return;
    if (err) written.delete(MARKS); else written.set(MARKS, now);   // the first one that works after a failure is written at once
    try {
        if (err) {
            await pool.execute(
                `INSERT INTO cron_job_runs (job_key, last_started_at, last_ok, last_error) VALUES (?, ?, 0, ?)
                 ON DUPLICATE KEY UPDATE last_started_at = IF(last_ok = 0, last_started_at, VALUES(last_started_at)), last_ok = 0, last_error = VALUES(last_error)`,
                [MARKS, new Date(now), oneLine(err.message).slice(0, 400) || 'unknown']);
        } else await pool.execute('UPDATE cron_job_runs SET last_ok = 1, last_finished_at = ? WHERE job_key = ? AND last_ok = 0', [new Date(now), MARKS]);
    } catch (e) {
        written.delete(MARKS);
        logger.debug(`[PcHelpers] marking not noted: ${e.message}`);
    }
}

/** What does not call by itself. deps: for the tests. */
export async function look({ reachable = async (url) => (await fetch(url, { signal: AbortSignal.timeout(5_000) })).ok, marks = async () => (await import('./voice-clone/audio.js')).createSidecar().health() } = {}) {
    try { if (await reachable(MODEL_LINK)) await helperSeen('model-link'); } catch { /* closed: the owner is live, or the PC is off */ }
    try {
        const [rows] = await pool.query(ROWS);
        // Repaired while nobody speaks: without this the line would stay until somebody does.
        if (rows.some((r) => r.job_key === MARKS && Number(r.last_ok) === 0) && await marks()) { written.delete(MARKS); await clipMarked(); }
    } catch (err) { logger.debug(`[PcHelpers] marking not looked at: ${err.message}`); }
}

let timer = null;
export async function startPcHelpers({ env = process.env, deps } = {}) {
    if (timer) return;
    timer = setInterval(() => look(deps), LOOK_EVERY_MS);
    timer.unref?.();
    for (const [key, { token }] of Object.entries(HELPERS)) {
        if (!token) continue;   // watched from the first time it is there
        const [sql, args] = (env[token] ?? '').length >= 32
            ? ['INSERT IGNORE INTO cron_job_runs (job_key, last_started_at) VALUES (?, ?)', [`pc:${key}`, new Date()]]
            : ['DELETE FROM cron_job_runs WHERE job_key = ?', [`pc:${key}`]];   // not set up (any more): nobody has to answer
        await pool.execute(sql, args).catch((err) => logger.debug(`[PcHelpers] ${key} not watched: ${err.message}`));
    }
    await look(deps);
}
export function stopPcHelpers() { clearInterval(timer); timer = null; }

export const pcHelpers = async (now = Date.now()) => helpersFrom((await pool.query(ROWS))[0], now);
export const ownerAttention = async (now = Date.now()) => attentionFrom((await pool.query(ROWS))[0], now);

export default { helperSeen, clipMarked, look, startPcHelpers, stopPcHelpers, pcHelpers, ownerAttention };
