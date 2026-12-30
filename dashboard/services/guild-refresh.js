/**
 * A server's roles and channels, asked from Discord again before a dashboard page reads them. The gateway keeps the cache up to date; this covers changes
 * the bot missed while it was away, which showed as an incomplete role or channel list.
 *
 * Discord allows about ten of these a minute per server and discord.js waits silently for the next minute, so the eleventh page somebody opened within a
 * minute took up to a minute to appear (2026-12-29). Now: asked at most once per FRESH_MS and server, one request for everybody who waits, and a page
 * never waits longer than MAX_WAIT_MS. The request goes on in the background; the next page has its answer.
 */
import logger from '../../utils/logger.js';

export const FRESH_MS = 15_000;
export const MAX_WAIT_MS = 1_500;
const runs = new Map();   // guild id → { at: when it was answered, settled, done: Promise }

export async function refreshGuild(guild, { now = Date.now, freshMs = FRESH_MS, maxWaitMs = MAX_WAIT_MS, log = logger } = {}) {
    let run = runs.get(guild.id);
    if (!run || (run.settled && now() - run.at >= freshMs)) {
        if (runs.size > 2000) runs.clear();
        run = { at: now(), settled: false };
        run.done = Promise.all([guild.roles.fetch(), guild.channels.fetch()])
            .then(() => true, (err) => { log.warn('[Manage] role/channel refresh failed, showing what the bot knows', { guildId: guild.id, error: err.message }); return false; })
            .then((ok) => { run.settled = true; run.at = now(); return ok; });
        runs.set(guild.id, run);
    }
    if (run.settled) return 'fresh';
    let timer;
    const waited = await Promise.race([run.done.then((ok) => (ok ? 'asked' : 'failed')), new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs, 'late'); })]);
    clearTimeout(timer);
    return waited;
}

export const _reset = () => runs.clear();
