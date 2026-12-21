/**
 * The Streaming role (guilds.presence_live_role_id, migration 546): any member whose Discord status shows
 * Streaming (any platform) holds the role, and loses it when the status ends. Bots never get it. Nothing is
 * posted. The live events (events/presenceUpdate.js) handle each change; a reconcile every 10 minutes and once
 * after startup fixes what was missed while the bot was down or the member cache was cold.
 */
import { ActivityType } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';

const CACHE_TTL_MS = 60_000;
const RECONCILE_EVERY_MS = 10 * 60_000;
const SNOWFLAKE = /^\d{17,20}$/;
const roleCache = new Map(); // guildId -> { roleId, ts }
const warned = new Set();     // `${guildId}:${roleId}` that could not be given, warned once per process
// guildId -> ids holding the role, from the last whole-server pass plus our own changes since. Custom bots cache at
// most 200 members and 200 presences per server (core/bot-manager.js), so in a bigger server a presence update often
// arrives with no member, and role.members misses people: this list answers "do they hold it?" for those.
const holdersByGuild = new Map();

/** True when the presence has a Streaming activity (Twitch, YouTube or anything else Discord shows as streaming). */
export function isPresenceStreaming(presence) {
    return !!presence?.activities?.some(a => a?.type === ActivityType.Streaming);
}

/** 'add', 'remove' or null for one member. */
export function presenceRoleAction({ streaming, hasRole, isBot = false }) {
    if (isBot) return hasRole ? 'remove' : null;
    if (streaming && !hasRole) return 'add';
    if (!streaming && hasRole) return 'remove';
    return null;
}

/**
 * Who to change in a whole-server pass. holders: ids holding the role; streaming: ids streaming now;
 * bots: ids of bots. A bot holding the role loses it; a streaming bot never gets it.
 */
export function reconcilePlan({ holders, streaming, bots = new Set() }) {
    const add = [...streaming].filter(id => !holders.has(id) && !bots.has(id));
    const remove = [...holders].filter(id => !streaming.has(id) || bots.has(id));
    return { add, remove };
}

/**
 * Whether a member holds the role: from the cached member when there is one, else from the last pass's list.
 * undefined when neither knows (no pass has run yet in that server).
 */
export function knownHasRole({ member, roleId, holders, userId }) {
    if (member) return member.roles.cache.has(roleId);
    if (holders) return holders.has(userId);
    return undefined;
}

/** Ids streaming in one raw GUILD_MEMBERS_CHUNK payload (the presences the gateway sent with it). */
export function streamingIdsFromChunk(data) {
    const ids = [];
    for (const p of data?.presences ?? []) {
        const id = p?.user?.id;
        if (id && isPresenceStreaming(p)) ids.push(id);
    }
    return ids;
}

export async function getPresenceLiveRole(guildId, { db = pool, now = Date.now() } = {}) {
    const hit = roleCache.get(guildId);
    if (hit && now - hit.ts < CACHE_TTL_MS) return hit.roleId;
    try {
        const [rows] = await db.execute('SELECT presence_live_role_id FROM guilds WHERE guild_id = ?', [guildId]);
        const roleId = SNOWFLAKE.test(String(rows[0]?.presence_live_role_id || '')) ? String(rows[0].presence_live_role_id) : null;
        roleCache.set(guildId, { roleId, ts: now });
        return roleId;
    } catch (error) {
        // Before migration 546 the column does not exist: the feature is simply off.
        if (!/presence_live_role_id/.test(error.message)) logger.warn('[StreamingRole] Could not read the role', { guildId, error: error.message, category: 'streams' });
        roleCache.set(guildId, { roleId: null, ts: now });
        return null;
    }
}

function invalidatePresenceLiveRoleInProcess(guildId) { roleCache.delete(guildId); }
export function invalidatePresenceLiveRole(...args) { const r = invalidatePresenceLiveRoleInProcess(...args); publishInvalidate('core/presence-live-role.js#invalidatePresenceLiveRole', args); return r; }
registerInvalidator('core/presence-live-role.js#invalidatePresenceLiveRole', invalidatePresenceLiveRoleInProcess);

function canGive(guild, role) {
    const me = guild.members.me;
    return !!role && !role.managed && !!me && me.permissions.has('ManageRoles') && me.roles.highest.comparePositionTo(role) > 0;
}

function warnOnce(guild, roleId, why) {
    const key = `${guild.id}:${roleId}`;
    if (warned.has(key)) return;
    warned.add(key);
    logger.warn(`[StreamingRole] ${why} in ${guild.name} (${guild.id}); the Streaming role is not being managed there`, { guildId: guild.id, roleId, category: 'streams' });
}

// By id, so a member the cache dropped can still be changed.
async function apply(guild, userId, role, action, reason) {
    if (action === 'add') await guild.members.addRole({ user: userId, role, reason });
    else if (action === 'remove') await guild.members.removeRole({ user: userId, role, reason });
    const holders = holdersByGuild.get(guild.id);
    if (holders) { if (action === 'add') holders.add(userId); else holders.delete(userId); }
}

/** One member's presence changed. Never throws. */
export async function syncPresenceLiveRole(newPresence) {
    try {
        const guild = newPresence?.guild;
        const userId = newPresence?.userId;
        if (!guild || !userId) return;
        const roleId = await getPresenceLiveRole(guild.id);
        if (!roleId) return;
        const role = guild.roles.cache.get(roleId);
        if (!role) return warnOnce(guild, roleId, 'The role no longer exists');
        if (!canGive(guild, role)) return warnOnce(guild, roleId, 'The bot cannot give this role (Manage Roles, or the role sits above the bot)');
        const streaming = isPresenceStreaming(newPresence);
        let member = newPresence.member;
        let hasRole = knownHasRole({ member, roleId, holders: holdersByGuild.get(guild.id), userId });
        if (hasRole === undefined) {
            if (!streaming) return; // nothing known yet; the next pass removes it if they hold it
            member = await guild.members.fetch(userId).catch(() => null);
            if (!member) return;
            hasRole = member.roles.cache.has(roleId);
        }
        const isBot = !!(member?.user ?? newPresence.user)?.bot;
        const action = presenceRoleAction({ streaming, hasRole, isBot });
        if (!action) return;
        await apply(guild, userId, role, action, action === 'add' ? 'Streaming role: started streaming' : 'Streaming role: stopped streaming');
        logger.debug(`[StreamingRole] ${action} ${userId} in ${guild.id}`, { guildId: guild.id, category: 'streams' });
    } catch (error) {
        logger.warn('[StreamingRole] Could not update a member', { error: error.message, guildId: newPresence?.guild?.id, category: 'streams' });
    }
}

/**
 * A whole-server pass. Returns { added, removed } or null when the feature is off there. Never throws.
 * Members and presences come from one fresh member request, not from the caches, which are capped at 200
 * per server: the holders from the members it returns, the streamers from the raw presences sent with it.
 */
export async function reconcileGuildPresenceLiveRole(guild) {
    try {
        const roleId = await getPresenceLiveRole(guild.id);
        if (!roleId) return null;
        const role = guild.roles.cache.get(roleId);
        if (!role) { warnOnce(guild, roleId, 'The role no longer exists'); return null; }
        if (!canGive(guild, role)) { warnOnce(guild, roleId, 'The bot cannot give this role (Manage Roles, or the role sits above the bot)'); return null; }

        const nonce = `slr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const streaming = new Set();
        const onRaw = (packet) => {
            if (packet?.t !== 'GUILD_MEMBERS_CHUNK' || packet.d?.nonce !== nonce) return;
            for (const id of streamingIdsFromChunk(packet.d)) streaming.add(id);
        };
        guild.client.on('raw', onRaw);
        let members;
        try {
            members = await guild.members.fetch({ withPresences: true, nonce });
        } finally {
            guild.client.off('raw', onRaw);
        }

        const holders = new Set(members.filter(m => m.roles.cache.has(roleId)).keys());
        const bots = new Set(members.filter(m => m.user.bot).keys());
        holdersByGuild.set(guild.id, holders);
        const { add, remove } = reconcilePlan({ holders, streaming, bots });
        let added = 0, removed = 0;
        for (const id of add) {
            if (!members.has(id)) continue; // left the server
            await apply(guild, id, role, 'add', 'Streaming role: streaming (check)').then(() => added++, () => {});
        }
        for (const id of remove) {
            await apply(guild, id, role, 'remove', 'Streaming role: not streaming (check)').then(() => removed++, () => {});
        }
        if (added || removed) logger.info(`[StreamingRole] Check in ${guild.name}: +${added} -${removed}`, { guildId: guild.id, category: 'streams' });
        return { added, removed };
    } catch (error) {
        logger.warn('[StreamingRole] Check failed', { guildId: guild?.id, error: error.message, category: 'streams' });
        return null;
    }
}

const timers = new Map(); // client -> interval

/** Every server this client serves that has a Streaming role, now and every 10 minutes. */
export async function reconcileClientPresenceLiveRoles(client) {
    let rows = [];
    try {
        [rows] = await pool.execute('SELECT guild_id FROM guilds WHERE presence_live_role_id IS NOT NULL');
    } catch { return; } // before migration 546
    for (const { guild_id: guildId } of rows) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;
        if (client.isDefaultBot && await shouldIgnoreGuild(guildId)) continue; // that server's own bot does it
        await reconcileGuildPresenceLiveRole(guild);
    }
}

export function startPresenceLiveRoleReconciler(client) {
    if (timers.has(client)) return;
    void reconcileClientPresenceLiveRoles(client);
    const t = setInterval(() => { void reconcileClientPresenceLiveRoles(client); }, RECONCILE_EVERY_MS);
    t.unref?.();
    timers.set(client, t);
}
