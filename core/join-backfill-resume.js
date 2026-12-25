/*
 * Join-gate backfills that never ran (2026-12-25).
 *
 * Switching on the rejoin limit or alt detection starts a one-off backfill: past joins counted
 * (core/join-history.js backfillGuild, sets rejoin_backfilled_at) and the server's bans put on the alt watch list
 * (core/alt-detection.js backfillGuild, sets alt_backfilled_at). The dashboard starts it only when a bot in its own
 * process has the server cached, so a server served by a custom bot in another process, or a setting written straight
 * to the database, kept the column NULL for good: the rejoin limit counted only joins after it was switched on and
 * alt detection never knew the server's existing bans.
 *
 * Each bot now runs what is pending for its own servers once, a minute after it connects (events/ready.js), one server
 * and one backfill at a time. The default bot skips servers a custom bot serves. A backfill that fails leaves its
 * column NULL, so the next start tries again.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

const CHUNK = 500;

/** The servers among guildIds with a backfill still to run: [{ guildId, rejoin, alt }]. */
export async function pendingBackfills(guildIds, { query = (sql, params) => pool.query(sql, params) } = {}) {
    const out = [];
    for (let i = 0; i < guildIds.length; i += CHUNK) {
        const [rows] = await query(
            `SELECT guild_id,
                    (rejoin_limit_enabled = 1 AND rejoin_backfilled_at IS NULL) AS rejoin,
                    (alt_enabled = 1 AND alt_backfilled_at IS NULL) AS alt
               FROM join_gate_config
              WHERE guild_id IN (?)
                AND ((rejoin_limit_enabled = 1 AND rejoin_backfilled_at IS NULL) OR (alt_enabled = 1 AND alt_backfilled_at IS NULL))`,
            [guildIds.slice(i, i + CHUNK)]);
        for (const r of rows) out.push({ guildId: String(r.guild_id), rejoin: !!Number(r.rejoin), alt: !!Number(r.alt) });
    }
    return out;
}

/**
 * Run the pending backfills for this client's servers. Returns what was run: [{ guildId, kind, ok, error? }].
 * @param {object} client  a discord.js client (guilds.cache)
 * @param {{ skip?: (guildId:string)=>Promise<boolean>|boolean, query?: Function, rejoin?: Function, alt?: Function, log?: object }} [opts]
 */
export async function resumePendingBackfills(client, { skip = null, query, rejoin = null, alt = null, log = logger } = {}) {
    const ids = [];
    for (const id of client?.guilds?.cache?.keys?.() || []) {
        if (skip && await skip(id)) continue;
        ids.push(String(id));
    }
    if (!ids.length) return [];
    const pending = await pendingBackfills(ids, query ? { query } : {});
    const run = {
        rejoin: rejoin || (async (guild) => (await import('./join-history.js')).backfillGuild(guild)),
        alt: alt || (async (guild) => (await import('./alt-detection.js')).backfillGuild(guild)),
    };
    const results = [];
    for (const p of pending) {
        const guild = client.guilds.cache.get(p.guildId);
        if (!guild) continue;
        for (const kind of ['rejoin', 'alt']) {
            if (!p[kind]) continue;
            try {
                await run[kind](guild);
                results.push({ guildId: p.guildId, kind, ok: true });
                log.info?.(`[JoinGate] ran the pending ${kind === 'rejoin' ? 'rejoin-limit' : 'alt-detection'} backfill for ${p.guildId}`);
            } catch (err) {
                results.push({ guildId: p.guildId, kind, ok: false, error: err.message });
                log.warn?.(`[JoinGate] pending ${kind} backfill for ${p.guildId} failed (next start retries): ${err.message}`);
            }
        }
    }
    return results;
}

export default { pendingBackfills, resumePendingBackfills };
