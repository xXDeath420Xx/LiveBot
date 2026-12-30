/*
 * Stream XP scheduler (core/stream-xp): runs in every process that holds bot gateway sessions (the bot process and
 * each cf-bots worker). Each pays only the servers whose bot session it holds (processOwnsGuild + the local client's
 * leveling manager), so no server is paid twice and level-ups post through the serving bot.
 *
 * Nothing connects to Twitch until a server this process serves has Stream XP on AND one of its linked members is
 * live (signed in, admin-linked, or seen streaming by Discord; name matches never open a stream): the chat connection opens for live streams only and closes when none are left.
 */
import axios from 'axios';
import tmi from 'tmi.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { createStreamXp, REFRESH_MS, SAMPLE_MS } from '../core/stream-xp/service.js';
import { everyone } from '../core/all-members.js';

let service = null;
let refreshTimer = null;
let sampleTimer = null;

const FIRST_REFRESH_MS = 30_000;

async function appHeaders() {
    const { getAccessToken } = await import('../utils/platforms/twitch-api.js');
    const token = await getAccessToken();
    if (!token) throw new Error('no Twitch app token');
    return { 'Client-ID': process.env.TWITCH_CLIENT_ID, Authorization: `Bearer ${token}` };
}

/** GET /helix/streams for up to 100 ids a request (app token; no user scope needed). → Map<id, login> */
export async function liveStreams(ids) {
    const out = new Map();
    const headers = await appHeaders();
    for (let i = 0; i < ids.length; i += 100) {
        const q = ids.slice(i, i + 100).map((id) => `user_id=${encodeURIComponent(id)}`).join('&');
        const r = await axios.get(`https://api.twitch.tv/helix/streams?first=100&type=live&${q}`, { headers, timeout: 15_000 });
        for (const s of r.data?.data || []) if (s?.user_id && s?.user_login) out.set(String(s.user_id), String(s.user_login).toLowerCase());
    }
    return out;
}

async function usersByIds(ids) {
    const { getTwitchUsers } = await import('../utils/platforms/twitch-api.js');
    return getTwitchUsers(ids, 'id');
}

function localClient(guildId) {
    return globalThis.botManager?.getLocalClientForGuild?.(guildId) || null;
}

const USERNAMES_TTL_MS = 10 * 60_000;
const FULL_FETCH_EVERY_MS = 6 * 60 * 60_000;
const usernameCache = new Map();   // guildId -> { at, map }
const fullFetch = new Map();       // guildId -> { at, map }

/**
 * Map<lower-case Discord username, discordId> of a server's members (bots left out), for name matching
 * (core/stream-xp/rules.js nameMatch). Kept in memory only, 10 minutes. The bot has a sample of a larger server's
 * members in memory, so there the full list is fetched, at most every 6 hours, and the names in it are kept.
 */
async function usernamesOf(guildId) {
    const hit = usernameCache.get(guildId);
    if (hit && Date.now() - hit.at < USERNAMES_TTL_MS) return hit.map;
    const guild = localClient(guildId)?.guilds?.cache?.get(guildId);
    if (!guild) return new Map();
    const names = (members) => {
        const map = new Map();
        for (const m of members.values()) {
            if (m.user?.bot) continue;
            const u = String(m.user?.username || '').toLowerCase();
            if (u) map.set(u, String(m.id));
        }
        return map;
    };
    if (guild.members.cache.size < (guild.memberCount || 0) * 0.9 && Date.now() - (fullFetch.get(guildId)?.at || 0) > FULL_FETCH_EVERY_MS) {
        const { members, complete } = await everyone(guild, { timeMs: 60_000 });
        fullFetch.set(guildId, { at: Date.now(), map: complete ? names(members) : new Map() });
    }
    const map = new Map([...(fullFetch.get(guildId)?.map || []), ...names(guild.members.cache)]);
    usernameCache.set(guildId, { at: Date.now(), map });
    return map;
}

export async function startStreamXp() {
    if (service) return service;
    // staging (offline mode) never pays XP or connects to Twitch for it
    if (process.env.CF_OFFLINE_MODE === '1') return null;
    const { processOwnsGuild } = await import('../core/bot-workers.js');
    const optouts = await import('../core/viewer-optouts.js');
    const { isNoXp } = await import('../core/leveling-settings.js');
    optouts.startViewerOptOuts();

    service = createStreamXp({
        db: { query: (sql, params) => pool.execute(sql, params) },
        helix: { liveStreams, usersByIds },
        // Read-only and anonymous: never sends, never listed among the channel's viewers. skipMembership false asks
        // Twitch for JOIN / PART and the NAMES list (who is connected to chat, lurkers included).
        makeChat: () => new tmi.Client({
            options: { skipMembership: false, skipUpdatingEmotesets: true, joinInterval: 600 },
            connection: { reconnect: true, secure: true },
            logger: { info() {}, warn: (m) => logger.debug(`[StreamXP] tmi: ${m}`), error: (m) => logger.debug(`[StreamXP] tmi: ${m}`) },
            channels: [],
        }),
        ownsGuild: (guildId) => processOwnsGuild(guildId),
        levelingFor: (guildId) => localClient(guildId)?.levelingManager || null,
        memberOf: async (guildId, discordId) => {
            const guild = localClient(guildId)?.guilds?.cache?.get(guildId);
            if (!guild) return null;
            const m = guild.members.cache.get(discordId) || await guild.members.fetch(discordId).catch(() => null);
            if (!m || m.user?.bot) return null;
            return { roleIds: [...m.roles.cache.keys()] };
        },
        noXp: (row, roleIds) => isNoXp(row, { roleIds }),
        optOutLevel: optouts.levelOf,
        optOutLevelLogin: optouts.levelOfLogin,
        usernamesOf,
        optOutsLoaded: optouts.isLoaded,
        logger,
    });

    const refresh = () => service?.refresh();
    setTimeout(refresh, FIRST_REFRESH_MS).unref?.();
    refreshTimer = setInterval(refresh, REFRESH_MS);
    refreshTimer.unref?.();
    sampleTimer = setInterval(() => {
        service?.sample().then((paid) => {
            if (paid.length) logger.info(`[StreamXP] watch XP: ${paid.length} member(s) in ${new Set(paid.map((p) => p.guildId)).size} server(s)`);
        }).catch((err) => logger.warn(`[StreamXP] sample failed: ${err.message}`));
    }, SAMPLE_MS);
    sampleTimer.unref?.();
    logger.info('[StreamXP] scheduler started');
    return service;
}

export async function stopStreamXp() {
    if (refreshTimer) clearInterval(refreshTimer);
    if (sampleTimer) clearInterval(sampleTimer);
    refreshTimer = sampleTimer = null;
    const s = service;
    service = null;
    if (s) await s.stop();
}
