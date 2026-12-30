/*
 * Departed-server data purge (2026-11-22, privacy): the second pass after core/departed-message-purge.js. Once the LAST
 * of our bots has been out of a server for DEPARTED_DATA_GRACE_DAYS (30), everything CertiFried stored for that server
 * goes: its settings and every guild-scoped table (levels, economy, achievements, activity statistics, tickets, forms,
 * feeds, games...), and before them the tables that only belong to a row of one (core/child-tables.js). The privacy page
 * promises "server configurations: until bot removal" and this makes it true.
 *
 * Kept (KEEP_AFTER_DEPARTURE, and every moderation / safety table core/privacy-tables.js lists): the global ban list and
 * its action log, cross-server spam / scam / phishing detections and the server's own moderation records, which each
 * expire on their own data_retention_policy window; server_backups (owner decision 2026-11-18); payment records (Ko-fi,
 * accounting); and the `guilds` row itself, which records that the bot left (needed to recognise a re-add).
 * message_logs and its children belong to the 7-day message purge; subscriptions and streamers to the departure
 * sweeper's own retire step.
 *
 * Same presence evidence and holds as the message purge (departedMessagePurgePlan in core/guild-presence-logic.js), the
 * same per-run ceiling, and a fresh presence check just before each server. Counts are logged; nothing is backed up
 * (the point is deletion). Runs from jobs/streamer-departure-sweeper.js after the message purge.
 */
import realPool from '../utils/db.js';
import logger from '../utils/logger.js';
import { departedMessagePurgePlan } from './guild-presence-logic.js';
import { SAFETY_TABLES, SAFETY_NAME } from './privacy-tables.js';
import { presenceFromBotManager, MAX_GUILDS_PER_RUN } from './departed-message-purge.js';
import { CHILD_TABLES, countChildrenSql, deleteChildrenSql } from './child-tables.js';

let pool = realPool;
/** Tests: use a fake pool (query), or the real one again with no argument. */
export function _setDbForTests(next) { pool = next || realPool; }

export const DEPARTED_DATA_GRACE_DAYS = 30;
export const DEPARTED_DATA_GRACE_MS = DEPARTED_DATA_GRACE_DAYS * 86_400_000;
const BATCH = 5000;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_]+$/;

/** Guild-keyed tables this pass never touches, with why (the privacy page lists the same). */
export const KEEP_AFTER_DEPARTURE = Object.freeze({
    guilds: 'records that the bot left; needed to recognise a re-add',
    guild_bot_mapping: 'which custom bot serves the server (no member data); needed if it is added back',
    guild_retire_state: 'the owner\'s retire tooling state',
    server_backups: 'kept by owner decision (2026-11-18)',
    kofi_transactions: 'payment record, kept for accounting',
    kofi_supporters: 'payment record, kept for accounting',
    twitch_action_audit_log: 'audit of actions taken with a streamer\'s Twitch grant',
    message_logs: 'owned by the 7-day message purge (core/departed-message-purge.js)',
    message_revisions: 'owned by the 7-day message purge',
    message_attachments: 'owned by the 7-day message purge',
    subscriptions: 'owned by the departure sweeper\'s retire step',
    streamers: 'owned by the departure sweeper\'s retire step',
    data_retention_policy: 'not server data',
    log_retention_policy: 'a server\'s own retention choice; removed by its own sweep',
});

/** Is this guild-keyed table purged on departure? */
export function purgedOnDeparture(table) {
    const t = String(table).toLowerCase();
    if (!SAFE_IDENTIFIER.test(t)) return false;
    if (Object.prototype.hasOwnProperty.call(KEEP_AFTER_DEPARTURE, t)) return false;
    if (SAFETY_TABLES.has(t) || SAFETY_NAME.test(t)) return false;   // safety records keep their own retention window
    return true;
}

const tableMissing = (e) => e?.code === 'ER_NO_SUCH_TABLE' || /doesn't exist/i.test(e?.message || '');

/** Every base table with a guild_id column that this pass purges. */
export async function guildTables() {
    const [rows] = await pool.query(
        `SELECT c.TABLE_NAME AS t FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() AND c.COLUMN_NAME = 'guild_id' AND tb.TABLE_TYPE = 'BASE TABLE'
          ORDER BY c.TABLE_NAME`);
    return rows.map((r) => r.t).filter(purgedOnDeparture);
}

/** Departed servers past the grace period that still have rows in a purged table. */
export async function loadDataCandidates({ graceMs = DEPARTED_DATA_GRACE_MS, now = Date.now() } = {}) {
    const cutoff = new Date(now - graceMs);
    const [guilds] = await pool.query(
        'SELECT guild_id, guild_name, left_at, last_seen, data_purged_at FROM guilds WHERE left_at IS NOT NULL AND left_at < ?', [cutoff]);
    return guilds
        .filter((g) => !g.data_purged_at || new Date(g.data_purged_at).getTime() < new Date(g.left_at).getTime())
        .map((g) => ({ ...g, guild_id: String(g.guild_id) }));
}

/** The tables without a server id that belong to rows of these tables. */
const childTables = (tables) => Object.keys(CHILD_TABLES).filter((t) => tables.includes(CHILD_TABLES[t][1]));

/** Row counts per purged table for one server (only tables with rows). */
export async function dataCountsFor(guildId, tables = null) {
    const out = {};
    const all = tables || await guildTables();
    const count = async (t, sql) => {
        try {
            const [[r]] = await pool.query(sql, [guildId]);
            if (Number(r?.n)) out[t] = Number(r.n);
        } catch (e) { if (!tableMissing(e)) throw e; }
    };
    for (const t of childTables(all)) await count(t, countChildrenSql(t));
    for (const t of all) await count(t, `SELECT COUNT(*) AS n FROM \`${t}\` WHERE guild_id = ?`);
    return out;
}

async function purgeGuildData(guildId, tables) {
    const deleted = {};
    const retry = [];
    const run = async (t) => {
        let n = 0;
        for (let i = 0; i < 1000; i++) {
            const [r] = await pool.query(`DELETE FROM \`${t}\` WHERE guild_id = ? LIMIT ?`, [guildId, BATCH]);
            n += r.affectedRows;
            if (r.affectedRows < BATCH) break;
        }
        if (n) deleted[t] = (deleted[t] || 0) + n;
    };
    // First what only belongs to a row of this server: without that row nothing would lead to it any more.
    for (const t of childTables(tables)) {
        try {
            const [r] = await pool.query(deleteChildrenSql(t), [guildId]);
            if (r.affectedRows) deleted[t] = r.affectedRows;
        } catch (e) { if (!tableMissing(e)) throw e; }
    }
    for (const t of tables) {
        try { await run(t); } catch (e) {
            if (tableMissing(e)) continue;
            if (/foreign key|ER_ROW_IS_REFERENCED/i.test(`${e.code} ${e.message}`)) { retry.push(t); continue; }
            throw e;
        }
    }
    const failed = [];
    for (const t of retry) {   // a parent refused while its children were still there: children are gone now
        try { await run(t); } catch (e) { failed.push(t); logger.warn(`[DepartedDataPurge] ${t} for ${guildId}: ${e.message}`); }
    }
    await pool.query('UPDATE guilds SET data_purged_at = NOW() WHERE guild_id = ?', [guildId]);
    return { deleted, failed };
}

/**
 * The pass. With dryRun nothing is deleted and the plan (with counts) is returned.
 * Options as purgeDepartedGuildMessages (presence, presentNow, now).
 */
export async function purgeDepartedGuildData({ dryRun = false, presence = undefined, presentNow = undefined, now = Date.now() } = {}) {
    const stats = { dryRun, candidates: 0, eligible: 0, purged: 0, rows: 0, tables: 0, aborted: false, held: [], plan: [] };
    const p = presence === undefined ? presenceFromBotManager(global.botManager) : presence;
    if (!p) return { ...stats, skipped: 'no bot manager with a ready main bot in this process' };
    const candidates = await loadDataCandidates({ now });
    stats.candidates = candidates.length;
    if (!candidates.length) return stats;
    const [maps] = await pool.query('SELECT guild_id, bot_id FROM guild_bot_mapping');
    const [known] = await pool.query('SELECT bot_id FROM custom_bots');
    const { eligible, held } = departedMessagePurgePlan({
        candidates, presentGuildIds: p.presentGuildIds, readyBotIds: p.readyBotIds,
        mapping: new Map(maps.map((m) => [String(m.guild_id), String(m.bot_id)])), knownBotIds: new Set(known.map((k) => String(k.bot_id))),
        mainBotId: p.mainBotId, now, graceMs: DEPARTED_DATA_GRACE_MS,
    });
    stats.eligible = eligible.length;
    stats.held = held;
    const tables = await guildTables();
    const byId = new Map(candidates.map((c) => [c.guild_id, c]));
    if (dryRun) {
        for (const id of eligible) {
            const counts = await dataCountsFor(id, tables);
            stats.plan.push({ guildId: id, name: byId.get(id)?.guild_name || null, leftAt: byId.get(id)?.left_at || null, counts });
        }
        stats.rows = stats.plan.reduce((s, r) => s + Object.values(r.counts).reduce((a, n) => a + n, 0), 0);
        return stats;
    }
    if (eligible.length > MAX_GUILDS_PER_RUN) {
        stats.aborted = true;
        logger.error(`[DepartedDataPurge] ABORTING: ${eligible.length} departed servers qualify, ceiling is ${MAX_GUILDS_PER_RUN}. Nothing deleted — check guild presence.`, { guildIds: eligible });
        return stats;
    }
    const recheck = presentNow || (() => presenceFromBotManager(global.botManager)?.presentGuildIds || null);
    for (const id of eligible) {
        const present = recheck();
        if (!present) { logger.warn('[DepartedDataPurge] presence unavailable mid-run; stopping'); break; }
        if (present.has(id)) { logger.info(`[DepartedDataPurge] ${id} has a bot of ours again; skipped`); continue; }
        try {
            const { deleted, failed } = await purgeGuildData(id, tables);
            const rows = Object.values(deleted).reduce((s, n) => s + n, 0);
            stats.purged++;
            stats.rows += rows;
            stats.tables += Object.keys(deleted).length;
            const c = byId.get(id);
            logger.info(`[DepartedDataPurge] ${c?.guild_name || 'server'} (${id}), left ${c?.left_at ? new Date(c.left_at).toISOString().slice(0, 10) : '?'}: removed ${rows} row(s) from ${Object.keys(deleted).length} table(s)${failed.length ? `; not removed: ${failed.join(', ')}` : ''}`, { guildId: id, deleted });
        } catch (e) {
            logger.error(`[DepartedDataPurge] purge of ${id} failed: ${e.message}`);
        }
    }
    if (stats.purged || stats.eligible) logger.info(`[DepartedDataPurge] done: ${stats.purged}/${stats.eligible} departed server(s), ${stats.rows} row(s) (${held.length} held back)`);
    return stats;
}

export default { purgeDepartedGuildData, purgedOnDeparture, guildTables, KEEP_AFTER_DEPARTURE, DEPARTED_DATA_GRACE_DAYS };
