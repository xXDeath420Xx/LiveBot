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
const fetchedMembers = new Set();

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

async function apply(member, role, action, reason) {
    if (action === 'add') await member.roles.add(role, reason);
    else if (action === 'remove') await member.roles.remove(role, reason);
}

/** One member's presence changed. Never throws. */
export async function syncPresenceLiveRole(newPresence) {
    try {
        const guild = newPresence?.guild;
        const member = newPresence?.member;
        if (!guild || !member) return;
        const roleId = await getPresenceLiveRole(guild.id);
        if (!roleId) return;
        const role = guild.roles.cache.get(roleId);
        if (!role) return warnOnce(guild, roleId, 'The role no longer exists');
        if (!canGive(guild, role)) return warnOnce(guild, roleId, 'The bot cannot give this role (Manage Roles, or the role sits above the bot)');
        const action = presenceRoleAction({ streaming: isPresenceStreaming(newPresence), hasRole: member.roles.cache.has(roleId), isBot: member.user.bot });
        if (!action) return;
        await apply(member, role, action, action === 'add' ? 'Streaming role: started streaming' : 'Streaming role: stopped streaming');
        logger.debug(`[StreamingRole] ${action} ${member.user.tag} in ${guild.id}`, { guildId: guild.id, category: 'streams' });
    } catch (error) {
        logger.warn('[StreamingRole] Could not update a member', { error: error.message, guildId: newPresence?.guild?.id, category: 'streams' });
    }
}

/** A whole-server pass. Returns { added, removed } or null when the feature is off there. Never throws. */
export async function reconcileGuildPresenceLiveRole(guild) {
    try {
        const roleId = await getPresenceLiveRole(guild.id);
        if (!roleId) return null;
        const role = guild.roles.cache.get(roleId);
        if (!role) { warnOnce(guild, roleId, 'The role no longer exists'); return null; }
        if (!canGive(guild, role)) { warnOnce(guild, roleId, 'The bot cannot give this role (Manage Roles, or the role sits above the bot)'); return null; }
        if (!fetchedMembers.has(guild.id)) {
            await guild.members.fetch();
            fetchedMembers.add(guild.id);
        }
        const holders = new Set(role.members.keys());
        const streaming = new Set();
        for (const [userId, presence] of guild.presences.cache) if (isPresenceStreaming(presence)) streaming.add(userId);
        const bots = new Set([...holders, ...streaming].filter(id => guild.members.cache.get(id)?.user.bot));
        const { add, remove } = reconcilePlan({ holders, streaming, bots });
        let added = 0, removed = 0;
        for (const id of add) {
            const m = guild.members.cache.get(id);
            if (m) { await apply(m, role, 'add', 'Streaming role: streaming (check)').then(() => added++, () => {}); }
        }
        for (const id of remove) {
            const m = guild.members.cache.get(id);
            if (m) { await apply(m, role, 'remove', 'Streaming role: not streaming (check)').then(() => removed++, () => {}); }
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
