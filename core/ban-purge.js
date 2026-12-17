/*
 * Ban + 14-day message purge for staff Ban buttons on detection / report cards (H-879).
 *
 * Discord's ban can delete at most 7 days of the member's messages (delete_message_seconds <= 604800), but bulk
 * delete still works on messages up to 14 days old. So a staff ban asks Discord for the full 7 days and then this
 * module removes the rest of the last 14 days:
 *   1. message_logs keeps every guild message (utils/message-cache.js), so the member's older messages are known
 *      exactly: their ids, grouped by channel, bulk-deleted 100 at a time.
 *   2. Gaps (a member who opted out of message logging, a server with a shorter log retention): message_stats says
 *      which channels they posted in on which days; only those channels' histories are read, with a page cap.
 * Automatic bans are unchanged; only a person's Ban click calls this.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

export const PURGE_DAYS = 14;
export const BAN_DELETE_SECONDS = 7 * 24 * 3600;          // Discord's maximum for a ban
const DAY_MS = 24 * 3600 * 1000;
/** Bulk delete refuses anything older than 14 days; stay 10 minutes inside that. */
export const BULK_LIMIT_MS = PURGE_DAYS * DAY_MS - 10 * 60 * 1000;
const OVERLAP_MS = 60 * 1000;                              // a minute of overlap with what the ban deleted
const DISCORD_EPOCH = 1420070400000n;
const MAX_SCAN_CHANNELS = 10;
const MAX_SCAN_PAGES = 10;                                 // 100 messages a page

export function snowflakeMs(id) {
    try { return Number((BigInt(String(id)) >> 22n) + DISCORD_EPOCH); } catch { return NaN; }
}

/** A snowflake for a moment, to page channel history from. */
export function snowflakeAt(ms) {
    return String((BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH) << 22n);
}

/** The window still to purge after a ban that deleted `nativeSeconds`: [from, to] in ms. */
export function purgeWindow(now, nativeSeconds) {
    return { from: now - BULK_LIMIT_MS, to: now - Math.max(0, Number(nativeSeconds) || 0) * 1000 + OVERLAP_MS };
}

/** Logged rows → Map(channelId → [messageId]) for the messages inside the window, oldest dropped, no repeats. */
export function planPurge(rows, window) {
    const out = new Map();
    const seen = new Set();
    for (const r of rows || []) {
        const id = String(r.message_id ?? '');
        const ms = snowflakeMs(id);
        if (!id || seen.has(id) || !(ms >= window.from && ms <= window.to)) continue;
        seen.add(id);
        const ch = String(r.channel_id);
        if (!out.has(ch)) out.set(ch, []);
        out.get(ch).push(id);
    }
    return out;
}

async function resolveChannel(guild, id) {
    return guild.channels?.cache?.get(id) ?? await guild.client?.channels?.fetch?.(id).catch(() => null) ?? null;
}

/** Delete these ids in one channel: bulk 100 at a time (a lone message on its own). @returns number deleted */
async function deleteIds(channel, ids) {
    let n = 0;
    for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        try {
            if (chunk.length === 1) { await channel.messages.delete(chunk[0]); n++; }
            else { const res = await channel.bulkDelete(chunk, true); n += res?.size ?? chunk.length; }
        } catch (err) {
            if (err?.code !== 10008) logger.debug?.(`[BanPurge] delete failed in ${channel.id}: ${err.message}`);
        }
    }
    return n;
}

/** Read one channel's history inside the window for the member's messages (a gap in message_logs). */
async function scanChannel(channel, userId, window) {
    const found = [];
    let before = snowflakeAt(window.to);
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
        const batch = await channel.messages.fetch({ limit: 100, before }).catch(() => null);
        if (!batch?.size) break;
        let oldest = null;
        for (const m of batch.values()) {
            if (m.createdTimestamp >= window.from && m.author?.id === userId) found.push(m.id);
            if (!oldest || m.createdTimestamp < oldest.createdTimestamp) oldest = m;
        }
        if (!oldest || oldest.createdTimestamp < window.from || batch.size < 100) break;
        before = oldest.id;
    }
    return found;
}

/**
 * Remove the member's messages from the last 14 days that the ban itself did not delete.
 * @param {number} opts.nativeSeconds what the ban already deleted (Discord's delete_message_seconds)
 * @returns {Promise<{deleted:number, channels:number, scanned:number}>}
 */
export async function purgeAfterBan(guild, userId, { nativeSeconds = BAN_DELETE_SECONDS, now = Date.now(), db = pool } = {}) {
    const uid = String(userId);
    const window = purgeWindow(now, nativeSeconds);
    const out = { deleted: 0, channels: 0, scanned: 0 };
    if (window.to <= window.from) return out;

    const [rows] = await db.execute(
        `SELECT channel_id, message_id FROM message_logs
          WHERE guild_id = ? AND author_id = ? AND deleted_at IS NULL AND timestamp >= NOW() - INTERVAL ${PURGE_DAYS + 1} DAY`,
        [guild.id, uid]);
    const plan = planPurge(rows, window);

    // Channels they posted in during the window that the log has nothing for: read those histories.
    const [stats] = await db.execute(
        `SELECT DISTINCT channel_id FROM message_stats
          WHERE guild_id = ? AND user_id = ? AND stat_date >= ? AND stat_date <= ?`,
        [guild.id, uid, new Date(window.from).toISOString().slice(0, 10), new Date(window.to).toISOString().slice(0, 10)]);
    const loggedChannels = new Set((rows || []).map(r => String(r.channel_id)));
    const gaps = (stats || []).map(r => String(r.channel_id)).filter(c => !loggedChannels.has(c)).slice(0, MAX_SCAN_CHANNELS);

    for (const [chId, ids] of plan) {
        const ch = await resolveChannel(guild, chId);
        if (!ch?.messages) continue;
        const n = await deleteIds(ch, ids);
        if (n) { out.deleted += n; out.channels++; }
    }
    for (const chId of gaps) {
        const ch = await resolveChannel(guild, chId);
        if (!ch?.messages) continue;
        out.scanned++;
        const ids = await scanChannel(ch, uid, window);
        const n = ids.length ? await deleteIds(ch, ids) : 0;
        if (n) { out.deleted += n; out.channels++; }
    }
    logger.info(`[BanPurge] ${guild.id} ${uid}: removed ${out.deleted} older message(s) in ${out.channels} channel(s)${out.scanned ? `, read ${out.scanned} unlogged channel(s)` : ''}`);
    return out;
}

/** Fire-and-forget after a staff ban: the purge can take a while and must never fail the ban. */
export function purgeAfterBanInBackground(guild, userId, opts = {}) {
    purgeAfterBan(guild, userId, opts).catch(err =>
        logger.warn(`[BanPurge] ${guild?.id} ${userId}: ${err.message}`));
}
