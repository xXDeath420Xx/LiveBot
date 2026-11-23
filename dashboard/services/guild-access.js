/*
 * Live guild-admin check for the dashboard and its sockets (audit 2026-11-22 H4, H5).
 *
 * The OAuth `guilds` bitfield in the session is a snapshot from login. A moderator who is demoted or removed
 * kept full dashboard control for as long as the (rolling) session lived. Every guild page/API request now
 * also confirms the member LIVE through the bot (core/protection-exempt.js liveConfigAccess: owner,
 * Administrator, Manage Server or a bot-manager role), cached per (guild, user) for 5 minutes.
 *
 *   { ok: true }               member may configure this server
 *   { ok: false }              not a member any more, or no longer has the rights
 *   { ok: null }               Discord could not be asked (outage): the caller decides; checkGuildAdmin falls back
 *                              to the login snapshot then, so an API hiccup does not lock every admin out
 *
 * The snapshot is still what builds the server list; this only gates entry.
 */
import { liveConfigAccess } from '../../core/protection-exempt.js';

export const LIVE_ACCESS_TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 20_000;
const cache = new Map(); // `${guildId}:${userId}` -> { ok, viaManager, at }

// Discord: Unknown Member / Unknown User
const GONE_CODES = new Set([10007, 10013]);

export async function liveGuildAccess(guild, userId, { now = Date.now(), access = liveConfigAccess } = {}) {
    if (!guild || !userId) return { ok: false, viaManager: false, cached: false };
    const key = `${guild.id}:${userId}`;
    const hit = cache.get(key);
    if (hit && now - hit.at < LIVE_ACCESS_TTL_MS) return { ok: hit.ok, viaManager: hit.viaManager, cached: true };

    try {
        await guild.members.fetch(userId);
    } catch (err) {
        if (GONE_CODES.has(Number(err?.code)) || err?.status === 404) {
            remember(key, { ok: false, viaManager: false, at: now });
            return { ok: false, viaManager: false, cached: false };
        }
        return { ok: null, viaManager: false, cached: false, error: err?.message || String(err) };
    }
    let r;
    try { r = await access(guild, userId); } catch (err) { return { ok: null, viaManager: false, cached: false, error: err?.message }; }
    remember(key, { ok: !!r.ok, viaManager: !!r.viaManager, at: now });
    return { ok: !!r.ok, viaManager: !!r.viaManager, cached: false };
}

function remember(key, value) {
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    cache.set(key, value);
}

/** Drop cached answers (tests; or a user's, after a permission change we know about). */
export function forgetGuildAccess({ guildId = null, userId = null } = {}) {
    if (!guildId && !userId) return cache.clear();
    for (const k of cache.keys()) {
        const [g, u] = k.split(':');
        if ((!guildId || g === guildId) && (!userId || u === userId)) cache.delete(k);
    }
}

export default { liveGuildAccess, forgetGuildAccess, LIVE_ACCESS_TTL_MS };
