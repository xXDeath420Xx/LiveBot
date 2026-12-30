/*
 * Jobs that run for minutes and that every process must know about (table long_jobs, migration 600).
 *
 * The dashboard is two processes and the bots run in others. A job that one process keeps in memory looks stopped to the
 * rest, and a second one can start beside it. A long job therefore claims its place here, gives a sign of life every few
 * seconds, and anybody can ask how it stands:
 *
 *   const job = await claimJob('backup-restore', guildId);     // null: one is running already, in whichever process
 *   if (job.lost()) stop;                                      // before each step: another run has taken over
 *   await job.finish('done');                                  // always, also after an error
 *
 *   const state = await jobState('backup-restore', guildId);   // null, or { runId, running, startedAt, outcome }
 *
 * A job whose process died gives no more signs: a minute later `running` is false and the next claim gets the place. What a
 * job needs to go on where it stopped is its own business (core/backup-restore.js keeps a run file).
 *
 * Before the migration has run, claimJob() hands out a job only this process knows and jobState() answers null.
 */
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const SIGN_MS = 10_000;
const SILENT_MS = 60_000;
const SILENT_S = SILENT_MS / 1000;
const noTable = (err) => err?.code === 'ER_NO_SUCH_TABLE';

/**
 * Start a job, unless one of its kind runs for this server.
 * @param {string} kind   'backup-restore', ...
 * @param {string} guildId
 * @returns {Promise<{ runId: string, lost: () => boolean, finish: (outcome: string) => Promise<void> }|null>}
 */
export async function claimJob(kind, guildId, { db = pool, signMs = SIGN_MS } = {}) {
    const runId = crypto.randomUUID();
    const place = [kind, String(guildId)];
    try {
        const [first] = await db.execute('INSERT IGNORE INTO long_jobs (kind, guild_id, run_id, started_at, signed_at) VALUES (?, ?, ?, NOW(3), NOW(3))', [...place, runId]);
        if (!first.affectedRows) {
            const [next] = await db.execute(
                `UPDATE long_jobs SET run_id = ?, started_at = NOW(3), signed_at = NOW(3), finished_at = NULL, outcome = NULL
                  WHERE kind = ? AND guild_id = ? AND (finished_at IS NOT NULL OR signed_at < NOW(3) - INTERVAL ? SECOND)`, [runId, ...place, SILENT_S]);
            if (!next.affectedRows) return null;
        }
    } catch (err) {
        if (!noTable(err)) throw err;
        return { runId, lost: () => false, finish: async () => {} };
    }

    let signedAt = Date.now();
    let taken = false;
    const timer = setInterval(async () => {
        try {
            const [r] = await db.execute('UPDATE long_jobs SET signed_at = NOW(3) WHERE kind = ? AND guild_id = ? AND run_id = ? AND finished_at IS NULL', [...place, runId]);
            if (r.affectedRows) signedAt = Date.now(); else taken = true;
        } catch (err) { logger.warn(`[LongJobs] No sign of life saved for ${kind} in ${guildId}: ${err.message}`); }
    }, signMs);
    timer.unref?.();
    return {
        runId,
        // Also when this process could not sign for so long that another one may have taken the job over by now.
        lost: () => taken || Date.now() - signedAt > SILENT_MS,
        finish: async (outcome) => {
            clearInterval(timer);
            await db.execute('UPDATE long_jobs SET finished_at = NOW(3), outcome = ? WHERE kind = ? AND guild_id = ? AND run_id = ?', [String(outcome).slice(0, 30), ...place, runId])
                .catch((err) => logger.warn(`[LongJobs] The end of ${kind} in ${guildId} was not saved: ${err.message}`));
        },
    };
}

/** How the newest job of this kind in a server stands; null when there never was one. */
export async function jobState(kind, guildId, { db = pool } = {}) {
    try {
        const [[row]] = await db.execute(
            'SELECT run_id, started_at, outcome, finished_at IS NULL AND signed_at >= NOW(3) - INTERVAL ? SECOND AS running FROM long_jobs WHERE kind = ? AND guild_id = ?',
            [SILENT_S, kind, String(guildId)]);
        return row ? { runId: row.run_id, running: !!Number(row.running), startedAt: row.started_at, outcome: row.outcome } : null;
    } catch (err) {
        if (noTable(err)) return null;
        throw err;
    }
}
