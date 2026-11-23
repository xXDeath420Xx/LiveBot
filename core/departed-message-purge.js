/*
 * Departed-server message purge (2026-11-22). message_logs keeps copies with no time limit while CertiFried is in a
 * server; once the LAST of our bots has left a server, its copies go after a grace period, in case we are re-added:
 * message_logs rows, their edit versions (message_revisions) and attachment rows (message_attachments; both ON DELETE
 * CASCADE), and cached evidence image files (data/evidence-cache). Nothing is backed up (privacy); counts are logged.
 *
 * It runs as a pass of the streamer departure sweeper (jobs/streamer-departure-sweeper.js: daily 04:40 and once per
 * boot), next to the guild_left subscription pause, using the same presence evidence. The decision is
 * departedMessagePurgePlan in core/guild-presence-logic.js (pure, tests/departed-message-purge.test.js). Re-added
 * within the grace period: guildCreate clears guilds.left_at and nothing is deleted.
 *
 * scripts/departed-message-purge.mjs --dry-run prints the plan with counts from outside the bot process (presence
 * from Discord's guild lists for every bot token, never printed).
 */
import realPool from '../utils/db.js';
import logger from '../utils/logger.js';
import { departedMessagePurgePlan } from './guild-presence-logic.js';
import { purgeGuildEvidenceCache } from './evidence-capture.js';

let pool = realPool;
/** Tests: use a fake pool (query/execute), or the real one again with no argument. */
export function _setDbForTests(next) { pool = next || realPool; }

export const DEPARTED_PURGE_GRACE_DAYS = 7;
export const DEPARTED_PURGE_GRACE_MS = DEPARTED_PURGE_GRACE_DAYS * 86_400_000;
/** More servers than this qualifying in one run means presence is wrong somewhere, not a wave of departures. */
export const MAX_GUILDS_PER_RUN = 25;
const BATCH = 5000;

/** Presence from the bot process's bot manager: ready clients (local and remote) and auxiliary bots. */
export function presenceFromBotManager(bm) {
    const readyBotIds = new Set();
    const presentGuildIds = new Set();
    if (!bm?.clients?.size) return null;
    for (const [botId, client] of (bm.allClientEntries?.() || bm.clients)) {
        if (!client?.isReady?.()) continue;
        readyBotIds.add(botId);
        for (const id of client.guilds.cache.keys()) presentGuildIds.add(id);
    }
    for (const aux of bm.auxClients?.values?.() || []) {
        for (const id of aux?.client?.guilds?.cache?.keys?.() || []) presentGuildIds.add(id);
    }
    if (!readyBotIds.has(bm.defaultBotId)) return null;
    return { readyBotIds, presentGuildIds, mainBotId: bm.defaultBotId };
}

const tableMissing = (e) => e?.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(e?.message || '');
async function count(sql, params) {
    try { const [[r]] = await pool.query(sql, params); return Number(r?.n || 0); } catch (e) { if (tableMissing(e)) return 0; throw e; }
}

/** Departed servers that still have stored messages, with what is stored. */
export async function loadCandidates({ graceMs = DEPARTED_PURGE_GRACE_MS, now = Date.now() } = {}) {
    const cutoff = new Date(now - graceMs);
    const [guilds] = await pool.query(
        `SELECT guild_id, guild_name, left_at, last_seen FROM guilds WHERE left_at IS NOT NULL AND left_at < ?`, [cutoff]);
    if (!guilds.length) return [];
    const ids = guilds.map((g) => g.guild_id);
    const [stored] = await pool.query(
        `SELECT guild_id, COUNT(*) AS n, MAX(timestamp) AS last_message_at FROM message_logs WHERE guild_id IN (?) GROUP BY guild_id`, [ids]);
    const byGuild = new Map(stored.map((r) => [String(r.guild_id), r]));
    return guilds
        .filter((g) => byGuild.has(String(g.guild_id)))
        .map((g) => ({ ...g, guild_id: String(g.guild_id), messages: Number(byGuild.get(String(g.guild_id)).n), last_message_at: byGuild.get(String(g.guild_id)).last_message_at }));
}

/** What a purge of one server would remove. */
export async function countsFor(guildId) {
    return {
        messages: await count('SELECT COUNT(*) AS n FROM message_logs WHERE guild_id = ?', [guildId]),
        revisions: await count('SELECT COUNT(*) AS n FROM message_revisions WHERE guild_id = ?', [guildId]),
        attachments: await count('SELECT COUNT(*) AS n FROM message_attachments ma JOIN message_logs ml ON ml.id = ma.message_log_id WHERE ml.guild_id = ?', [guildId]),
        cachedFiles: await count('SELECT COUNT(*) AS n FROM message_attachments ma JOIN message_logs ml ON ml.id = ma.message_log_id WHERE ml.guild_id = ? AND ma.cache_path IS NOT NULL', [guildId]),
    };
}

async function mappingAndKnownBots() {
    const [maps] = await pool.query('SELECT guild_id, bot_id FROM guild_bot_mapping');
    const [known] = await pool.query('SELECT bot_id FROM custom_bots');
    return { mapping: new Map(maps.map((m) => [String(m.guild_id), String(m.bot_id)])), knownBotIds: new Set(known.map((k) => String(k.bot_id))) };
}

/** Delete one server's stored messages. Re-check presence first (presentNow) — deleting has no undo. */
async function purgeGuild(guildId, purgeCache = purgeGuildEvidenceCache) {
    const before = await countsFor(guildId);
    const files = await purgeCache(guildId).catch((e) => { logger.warn(`[DepartedMessagePurge] cache files for ${guildId}: ${e.message}`); return 0; });
    let messages = 0;
    for (let i = 0; i < 1000; i++) {
        const [r] = await pool.query('DELETE FROM message_logs WHERE guild_id = ? LIMIT ?', [guildId, BATCH]);
        messages += r.affectedRows;
        if (r.affectedRows < BATCH) break;
    }
    // Versions and attachment rows went with their messages (ON DELETE CASCADE); anything left is an orphan.
    try { await pool.query('DELETE FROM message_revisions WHERE guild_id = ?', [guildId]); } catch (e) { if (!tableMissing(e)) throw e; }
    return { ...before, messages, cachedFiles: files };
}

/**
 * The pass. With dryRun nothing is deleted and the plan (with counts) is returned.
 * @param {object} [o]
 * @param {boolean} [o.dryRun]
 * @param {{ readyBotIds: Set<string>, presentGuildIds: Set<string>, mainBotId: string }|null} [o.presence]  default: the bot manager's
 * @param {() => Set<string>} [o.presentNow]  re-read presence just before each delete (default: the bot manager's)
 */
export async function purgeDepartedGuildMessages({ dryRun = false, presence = undefined, presentNow = undefined, now = Date.now(), purgeCache = purgeGuildEvidenceCache } = {}) {
    const stats = { dryRun, candidates: 0, eligible: 0, purged: 0, messages: 0, revisions: 0, attachments: 0, cachedFiles: 0, aborted: false, held: [], plan: [] };
    const p = presence === undefined ? presenceFromBotManager(global.botManager) : presence;
    if (!p) return { ...stats, skipped: 'no bot manager with a ready main bot in this process' };
    const candidates = await loadCandidates({ now });
    stats.candidates = candidates.length;
    if (!candidates.length) return stats;
    const { mapping, knownBotIds } = await mappingAndKnownBots();
    const { eligible, held } = departedMessagePurgePlan({
        candidates, presentGuildIds: p.presentGuildIds, readyBotIds: p.readyBotIds, mapping, knownBotIds,
        mainBotId: p.mainBotId, now, graceMs: DEPARTED_PURGE_GRACE_MS,
    });
    stats.eligible = eligible.length;
    stats.held = held;
    const byId = new Map(candidates.map((c) => [c.guild_id, c]));
    if (dryRun) {
        for (const id of eligible) {
            const c = byId.get(id);
            stats.plan.push({ guildId: id, name: c?.guild_name || null, leftAt: c?.left_at || null, ...(await countsFor(id)) });
        }
        for (const k of ['messages', 'revisions', 'attachments', 'cachedFiles']) stats[k] = stats.plan.reduce((s, r) => s + r[k], 0);
        return stats;
    }
    if (eligible.length > MAX_GUILDS_PER_RUN) {
        stats.aborted = true;
        logger.error(`[DepartedMessagePurge] ABORTING: ${eligible.length} departed servers qualify, ceiling is ${MAX_GUILDS_PER_RUN}. Nothing deleted — check guild presence.`, { guildIds: eligible });
        return stats;
    }
    const recheck = presentNow || (() => presenceFromBotManager(global.botManager)?.presentGuildIds || null);
    for (const id of eligible) {
        const present = recheck();
        if (!present) { logger.warn('[DepartedMessagePurge] presence unavailable mid-run; stopping'); break; }
        if (present.has(id)) { logger.info(`[DepartedMessagePurge] ${id} has a bot of ours again; skipped`); continue; }
        try {
            const r = await purgeGuild(id, purgeCache);
            const c = byId.get(id);
            stats.purged++;
            for (const k of ['messages', 'revisions', 'attachments', 'cachedFiles']) stats[k] += r[k];
            logger.info(`[DepartedMessagePurge] ${c?.guild_name || 'server'} (${id}), left ${c?.left_at ? new Date(c.left_at).toISOString().slice(0, 10) : '?'}: removed ${r.messages} stored message(s), ${r.revisions} edit version(s), ${r.attachments} attachment row(s), ${r.cachedFiles} cached file(s); no backup kept`);
        } catch (e) {
            logger.error(`[DepartedMessagePurge] purge of ${id} failed: ${e.message}`);
        }
    }
    if (stats.purged || stats.eligible) {
        logger.info(`[DepartedMessagePurge] done: ${stats.purged}/${stats.eligible} departed server(s) purged — ${stats.messages} messages, ${stats.revisions} versions, ${stats.attachments} attachment rows, ${stats.cachedFiles} cached files (${held.length} held back)`);
    }
    return stats;
}

export default { purgeDepartedGuildMessages, loadCandidates, countsFor, presenceFromBotManager, DEPARTED_PURGE_GRACE_DAYS, MAX_GUILDS_PER_RUN };
