/*
 * "Never announce these streamers" lists: each server's own (guild_streamer_blocklist, migration 479) and
 * the network-wide one (global_streamer_blocklist, migration 556) that applies in every server on top.
 * Both are edited on the dashboard page "Blocked streamers" (dashboard/routes/features/streamer-blocklist.js);
 * the network-wide section is for super-admins only.
 *
 * Who honours it:
 *   core/stream-manager.js           go-live posts of every kind (stream alerts, shoutout-channel
 *                                    subscriptions, auto-tracked members, team members), because blocked
 *                                    subscriptions are dropped before the live check runs
 *   events/presenceUpdate.js         auto-track does not subscribe a blocked streamer
 *   utils/streamer-cross-pollinate.js  cross-server auto-subscribe skips them
 *   core/community-support-manager.js  the monthly rotation leaves them out of the shoutout
 *   core/shoutout-list.js            /alerts shoutout add and the Auto Shoutouts page refuse them
 *   core/showcase-manager.js         the media showcase does not repost their uploads
 *   core/stream-manager.js           the orphan sweep takes down a post that was up when the block was added
 *   core/team-live-board.js          the team board leaves them off
 *   jobs/cross-network-scheduler.js  the cross-network cards leave them out
 *
 * The whole table is small (an entry per blocked account per server), so it is read in one query
 * and cached for a minute; every write clears the cache. A read failure (table missing, DB down)
 * blocks nothing and is logged once: announcing as before is the safe side of an outage here.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { findBlock, findBlockByDiscordId, splitBlockedSubscriptions, entriesForGuild, blockedRows, normLogin, BLOCK_PLATFORMS } from './streamer-blocklist-logic.js';
import { serverLink, signedInAccounts } from './streamer-links.js';

const TTL_MS = 60_000;
export const MAX_ENTRIES_PER_GUILD = 500;
export const MAX_GLOBAL_ENTRIES = 2000;
let cache = null;          // { at, byGuild: Map<guildId, entry[]>, global: entry[] }
let loading = null;
let warned = false;

function invalidateStreamerBlocklistInProcess() { cache = null; }

/** Network-wide entries; a missing table (migration 556 not run yet) is an empty list. */
async function loadGlobal() {
    try {
        const [rows] = await pool.query(
            'SELECT id, platform, platform_user_id, username, streamer_discord_id FROM global_streamer_blocklist');
        return (rows || []).map(r => ({ ...r, scope: 'global' }));
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') throw error;
        return [];
    }
}

/** { byGuild, global } from the cache, reading both tables at most once a minute. */
async function load() {
    if (cache && Date.now() - cache.at < TTL_MS) return cache;
    if (loading) return loading;
    loading = (async () => {
        try {
            const [rows] = await pool.query(
                'SELECT id, guild_id, platform, platform_user_id, username, streamer_discord_id FROM guild_streamer_blocklist');
            const byGuild = new Map();
            for (const r of rows) {
                const g = String(r.guild_id);
                if (!byGuild.has(g)) byGuild.set(g, []);
                byGuild.get(g).push(r);
            }
            cache = { at: Date.now(), byGuild, global: await loadGlobal() };
            warned = false;
            return cache;
        } catch (error) {
            if (!warned) {
                warned = true;
                logger.warn(`[StreamerBlocklist] could not read the block list (${error.code || error.message}); nothing is blocked until it can`, { category: 'streams' });
            }
            return { byGuild: new Map(), global: [] };
        } finally {
            loading = null;
        }
    })();
    return loading;
}

/** This server's entries plus the network-wide ones. */
async function entriesFor(guildId) {
    const { byGuild, global } = await load();
    return entriesForGuild(byGuild, global, guildId);
}

/** The entry blocking this account in this server, or null. */
export async function findBlockedStreamer(guildId, { platform, platformUserId = null, username = null }) {
    return findBlock(await entriesFor(guildId), { platform, platformUserId, username });
}

/** Whether a streamers row is blocked in this server (looks the row up by id). */
export async function isStreamerIdBlocked(guildId, streamerId) {
    const entries = await entriesFor(guildId);
    if (!entries.length || !streamerId) return false;
    try {
        const [[s]] = await pool.execute(
            'SELECT platform, platform_user_id, username FROM streamers WHERE streamer_id = ?', [streamerId]);
        return !!(s && findBlock(entries, { platform: s.platform, platformUserId: s.platform_user_id, username: s.username }));
    } catch {
        return false;
    }
}

/** Whether a Discord member is a blocked streamer in this server (by the Discord id stored on the entry). */
export async function isDiscordUserBlocked(guildId, discordUserId) {
    return !!findBlockByDiscordId(await entriesFor(guildId), discordUserId);
}

/** Remove blocked subscriptions from the stream manager's rows. Never throws. */
export async function dropBlockedSubscriptions(subscriptions) {
    if (!Array.isArray(subscriptions) || !subscriptions.length) return { kept: subscriptions || [], dropped: [] };
    const { byGuild, global } = await load();
    if (!byGuild.size && !global.length) return { kept: subscriptions, dropped: [] };
    return splitBlockedSubscriptions(subscriptions, byGuild, global);
}

/**
 * The rows (live posts: guild_id, platform, username, platform_user_id) whose streamer is blocked in the
 * row's server, or in guildOf(row) when given, or network-wide. Never throws.
 */
export async function blockedLiveRows(rows, guildOf = undefined) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const { byGuild, global } = await load();
    if (!byGuild.size && !global.length) return [];
    return blockedRows(rows, byGuild, global, guildOf);
}

// ── Dashboard side ────────────────────────────────────────────────

export async function listBlockedStreamers(guildId) {
    const [rows] = await pool.execute(
        `SELECT id, platform, platform_user_id, username, display_name, streamer_discord_id, reason, added_by, created_at
           FROM guild_streamer_blocklist WHERE guild_id = ? ORDER BY username`, [String(guildId)]);
    return rows;
}

export class BlocklistError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

/**
 * Add an account to one server's list (see resolveAccount for how the input is matched to an account).
 * @param {{guildId:string, platform:string, login:string, reason?:string|null, addedBy?:string|null,
 *          resolveTwitch?: (login:string) => Promise<{id:string, login:string, display_name?:string}|null>}} opts
 */
export async function addBlockedStreamer({ guildId, platform, login, reason = null, addedBy = null, resolveTwitch = null }) {
    const [[count]] = await pool.execute('SELECT COUNT(*) AS n FROM guild_streamer_blocklist WHERE guild_id = ?', [String(guildId)]);
    if (Number(count.n) >= MAX_ENTRIES_PER_GUILD) throw new BlocklistError(`The list holds up to ${MAX_ENTRIES_PER_GUILD} streamers`);
    const who = await resolveAccount({ platform, login, resolveTwitch, guildId: String(guildId) });

    try {
        const [r] = await pool.execute(
            `INSERT INTO guild_streamer_blocklist
               (guild_id, platform, platform_user_id, username, display_name, streamer_discord_id, reason, added_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [String(guildId), who.platform, who.platformUserId, who.username, who.displayName, who.discordUserId,
             reason ? String(reason).slice(0, 255) : null, addedBy ? String(addedBy) : null]);
        invalidateStreamerBlocklist();
        return entryOut(r.insertId, who);
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') throw new BlocklistError(`${who.username} is already on the list`, 409);
        throw e;
    }
}

function entryOut(id, who) {
    return { id, platform: who.platform, platform_user_id: who.platformUserId, username: who.username,
             display_name: who.displayName, streamer_discord_id: who.discordUserId };
}

/**
 * Who an admin's input names: Twitch logins are resolved to their user id (so a rename keeps the block);
 * for other platforms the id comes from our streamers table when we already track the account.
 */
async function resolveAccount({ platform, login, resolveTwitch, guildId = null }) {
    platform = String(platform || '').toLowerCase();
    if (!BLOCK_PLATFORMS.includes(platform)) throw new BlocklistError('Unknown platform');
    let username = normLogin(login);
    if (!username) throw new BlocklistError('Enter the streamer\'s name or channel link');

    let platformUserId = null;
    let displayName = null;
    if (platform === 'twitch' && resolveTwitch) {
        const user = await resolveTwitch(username);   // may throw BlocklistError (Twitch down)
        if (!user) throw new BlocklistError(`No Twitch channel called "${username.slice(0, 40)}"`);
        platformUserId = String(user.id);
        username = normLogin(user.login || username);
        displayName = user.display_name || null;
    }
    // What we already know about the account: its id (other platforms) and whose it is: the person who signed in to it, else
    // the member this server links to it (core/streamer-links.js). The network-wide list knows only sign-ins.
    let discordUserId = null;
    try {
        const [rows] = await pool.execute(
            `SELECT streamer_id, platform_user_id FROM streamers
              WHERE platform = ? AND (LOWER(username) = ? OR (? IS NOT NULL AND platform_user_id = ?))
              ORDER BY streamer_id LIMIT 1`,
            [platform, username, platformUserId, platformUserId]);
        if (rows[0]) {
            platformUserId = platformUserId || rows[0].platform_user_id || null;
            discordUserId = (await signedInAccounts()).get(`${platform}:${platformUserId}`)?.userId
                || (guildId ? (await serverLink(guildId, rows[0].streamer_id)).userId : null);
        }
    } catch { /* streamers lookup is best effort */ }
    return { platform, platformUserId, username, displayName, discordUserId };
}

export async function removeBlockedStreamer(guildId, id) {
    const [r] = await pool.execute('DELETE FROM guild_streamer_blocklist WHERE id = ? AND guild_id = ?', [id, String(guildId)]);
    invalidateStreamerBlocklist();
    if (!r.affectedRows) throw new BlocklistError('Not on the list', 404);
}

export async function updateBlockedStreamerReason(guildId, id, reason) {
    const [r] = await pool.execute('UPDATE guild_streamer_blocklist SET reason = ? WHERE id = ? AND guild_id = ?',
        [reason ? String(reason).slice(0, 255) : null, id, String(guildId)]);
    if (!r.affectedRows) throw new BlocklistError('Not on the list', 404);
}

// ── Network-wide list (super-admin only; the route checks) ──────────

export async function listGlobalBlockedStreamers() {
    const [rows] = await pool.execute(
        `SELECT id, platform, platform_user_id, username, display_name, streamer_discord_id, reason, added_by, created_at
           FROM global_streamer_blocklist ORDER BY username`);
    return rows;
}

/** Block an account in every server. Same input rules as addBlockedStreamer. */
export async function addGlobalBlockedStreamer({ platform, login, reason = null, addedBy = null, resolveTwitch = null }) {
    const [[count]] = await pool.execute('SELECT COUNT(*) AS n FROM global_streamer_blocklist');
    if (Number(count.n) >= MAX_GLOBAL_ENTRIES) throw new BlocklistError(`The list holds up to ${MAX_GLOBAL_ENTRIES} streamers`);
    const who = await resolveAccount({ platform, login, resolveTwitch });
    try {
        const [r] = await pool.execute(
            `INSERT INTO global_streamer_blocklist
               (platform, platform_user_id, username, display_name, streamer_discord_id, reason, added_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [who.platform, who.platformUserId, who.username, who.displayName, who.discordUserId,
             reason ? String(reason).slice(0, 255) : null, addedBy ? String(addedBy) : null]);
        invalidateStreamerBlocklist();
        return entryOut(r.insertId, who);
    } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') throw new BlocklistError(`${who.username} is already on the network-wide list`, 409);
        throw e;
    }
}

export async function removeGlobalBlockedStreamer(id) {
    const [r] = await pool.execute('DELETE FROM global_streamer_blocklist WHERE id = ?', [id]);
    invalidateStreamerBlocklist();
    if (!r.affectedRows) throw new BlocklistError('Not on the list', 404);
}

export async function updateGlobalBlockedStreamerReason(id, reason) {
    const [r] = await pool.execute('UPDATE global_streamer_blocklist SET reason = ? WHERE id = ?',
        [reason ? String(reason).slice(0, 255) : null, id]);
    if (!r.affectedRows) throw new BlocklistError('Not on the list', 404);
}

export default {
    findBlockedStreamer, isStreamerIdBlocked, isDiscordUserBlocked, dropBlockedSubscriptions, blockedLiveRows,
    listBlockedStreamers, addBlockedStreamer, removeBlockedStreamer, updateBlockedStreamerReason,
    listGlobalBlockedStreamers, addGlobalBlockedStreamer, removeGlobalBlockedStreamer, updateGlobalBlockedStreamerReason,
    invalidateStreamerBlocklist,
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateStreamerBlocklist(...args) { const r = invalidateStreamerBlocklistInProcess(...args); publishInvalidate('core/streamer-blocklist.js#invalidateStreamerBlocklist', args); return r; }
registerInvalidator('core/streamer-blocklist.js#invalidateStreamerBlocklist', invalidateStreamerBlocklistInProcess);
