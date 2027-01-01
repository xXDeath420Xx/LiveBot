/**
 * Auto-track rules (guild_streamer_auto_track), DB-free so they can be tested without a database or Discord.
 *
 * Auto-track subscribes a member's stream when they go live, as a fallback for members nobody added by hand
 * (events/presenceUpdate.js). Migration 517 added three per-mapping options:
 *   grant_streamer_role  1 (default, every existing row) = the first auto-track also gives the member the server's
 *                        role named "Streamer" (see findStreamerRole). 0 = leave roles alone (a server whose
 *                        "Streamer" role is a self-assign identity role).
 *   track_youtube        0 (default) = Twitch only, as before. 1 = a Discord "Streaming" status pointing at YouTube
 *                        subscribes that member's YouTube channel too (live checks: utils/platforms/youtube.js).
 *   track_kick           0 (default). 1 = members who linked a Kick channel (a streamers row with their Discord id,
 *                        from stream signup, self-promo or a moderator) are subscribed on Kick. Kick has no Discord
 *                        presence, so this runs as a sweep (core/auto-track-platforms.js), not on a status change.
 */

const SNOWFLAKE = /^\d{17,20}$/;
const UC_RE = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

// Discord's ActivityType.Streaming (discord.js enum value), kept here so this file needs no discord.js import.
export const STREAMING_ACTIVITY = 1;

const flag = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    if (typeof v === 'string') return ['1', 'true', 'on', 'yes'].includes(v.trim().toLowerCase()) ? 1 : 0;
    return v ? 1 : 0;
};

/**
 * A config row with the option columns filled in. A database that has not run migration 517 yet (no columns) reads
 * exactly as today: grant the Streamer role, Twitch only.
 */
export function normalizeAutoTrackConfig(row = {}) {
    return {
        ...row,
        grant_streamer_role: flag(row.grant_streamer_role, 1),
        track_youtube: flag(row.track_youtube, 0),
        track_kick: flag(row.track_kick, 0),
        min_level: Number(row.min_level) || 0,
    };
}

const TWITCH_HOSTS = new Set(['twitch.tv', 'www.twitch.tv', 'm.twitch.tv']);

/**
 * The Twitch login in the address of a channel page on Twitch itself (twitch.tv, www. or m.), in lower case; null for anything else.
 * Read from the path of the address, so the mobile site gives the same login as the others.
 */
export function twitchLoginFromUrl(url) {
    let u;
    try { u = new URL(String(url)); } catch { return null; }
    if (!/^https?:$/.test(u.protocol) || !TWITCH_HOSTS.has(u.hostname.toLowerCase())) return null;
    const m = /^\/([A-Za-z0-9_]{2,25})(?:\/|$)/.exec(u.pathname);
    return m ? m[1].toLowerCase() : null;
}
/**
 * Whether a status URL is a channel page on Twitch itself. A text that only has "twitch.tv" somewhere in it is not: nobody is put
 * on a server's list for an address on another site.
 */
export function isTwitchChannelUrl(url) {
    return twitchLoginFromUrl(url) !== null;
}

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'gaming.youtube.com']);

/**
 * What a YouTube URL in a Discord streaming status points at. One of:
 *   { channelId }   /channel/UC…
 *   { videoId }     /watch?v=…, youtu.be/…, /live/…, /shorts/…, /embed/…
 *   { url }         an @handle, /c/… or /user/… page (resolved by fetching it)
 * null when it is not a YouTube URL or names nothing usable. Never fetches anything.
 */
export function parseYouTubeStreamUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    let s = raw.trim();
    if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
    let u;
    try { u = new URL(s); } catch { return null; }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'youtu.be') {
        const id = u.pathname.split('/')[1] || '';
        return VIDEO_ID_RE.test(id) ? { videoId: id } : null;
    }
    if (!YT_HOSTS.has(host)) return null;
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') {
        const v = u.searchParams.get('v') || '';
        return VIDEO_ID_RE.test(v) ? { videoId: v } : null;
    }
    if (['live', 'shorts', 'embed', 'v'].includes(parts[0])) {
        return VIDEO_ID_RE.test(parts[1] || '') ? { videoId: parts[1] } : null;
    }
    if (parts[0] === 'channel') return UC_RE.test(parts[1] || '') ? { channelId: parts[1] } : null;
    if (parts[0]?.startsWith('@') && parts[0].length > 1) return { url: `https://www.youtube.com/${parts[0]}` };
    if ((parts[0] === 'c' || parts[0] === 'user') && parts[1]) return { url: `https://www.youtube.com/${parts[0]}/${parts[1]}` };
    return null;
}

/** Which platform a streaming status URL belongs to: 'twitch', 'youtube' or null. */
export function streamingPlatform(url) {
    if (twitchLoginFromUrl(url)) return 'twitch';
    if (parseYouTubeStreamUrl(url)) return 'youtube';
    return null;
}

/** The member's Streaming activity on `platform` from a presence's activities, or null. */
export function streamingActivity(activities, platform) {
    if (!Array.isArray(activities)) return null;
    return activities.find(a => a?.type === STREAMING_ACTIVITY && streamingPlatform(a.url) === platform) || null;
}

/**
 * The first enabled mapping this member falls under for `platform` ('twitch' = every mapping, as before;
 * 'youtube' / 'kick' = only mappings that opted in). `hasRole(id)` answers whether the member holds a role.
 */
export function matchAutoTrackConfig(configs, platform, hasRole) {
    for (const raw of configs || []) {
        const c = normalizeAutoTrackConfig(raw);
        if (platform === 'youtube' && !c.track_youtube) continue;
        if (platform === 'kick' && !c.track_kick) continue;
        if (!c.role_id || hasRole(c.role_id)) return c;
    }
    return null;
}

// A role counts as the server's Streamer role only when, emoji and symbols aside, its name IS "Streamer(s)", optionally
// after a platform. "Contains Streamer" handed out one server's "<--Streamer Roles-->" divider (2026-12-22) and could equally
// have picked "Non Streamer", "Live Streamer" (a while-live role) or "StreamerAnnouncement" (a ping role).
const STREAMER_ROLE_NAME = /^(?:(?:Twitch|Kick|YouTube) )?Streamers?$/;
const streamerRoleWords = (name) => name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The role the first auto-track gives: an unmanaged role named "Streamer" (or "Streamers"), or else one named for a
 * platform ("Twitch Streamer"). Emoji and symbols around the name don't matter; dividers and other roles that merely
 * contain the word never match. Case-sensitive, as before.
 */
export function findStreamerRole(roles) {
    let platformRole = null;
    for (const r of roles || []) {
        if (typeof r?.name !== 'string' || r.managed) continue;
        const words = streamerRoleWords(r.name);
        if (!STREAMER_ROLE_NAME.test(words)) continue;
        if (/^Streamers?$/.test(words)) return r;
        platformRole ??= r;
    }
    return platformRole;
}

/** Whether to give the Streamer role: the option is on and the member does not have it yet. */
export function shouldGrantStreamerRole(config, role, memberHasRole) {
    return Boolean(normalizeAutoTrackConfig(config).grant_streamer_role && role && !memberHasRole);
}

/**
 * Kick sweep candidates: one Kick account per linked Discord user (the oldest row), leaving out users who already
 * have a Kick or team subscription in the server and accounts already subscribed there.
 * @param rows [{ streamer_id, username, discord_user_id }]
 * @param skipUserIds Set of Discord ids to leave out
 * @param subscribedStreamerIds Set of streamer ids already subscribed in the server
 */
export function pickKickCandidates(rows, { skipUserIds = new Set(), subscribedStreamerIds = new Set() } = {}) {
    const byUser = new Map();
    const sorted = [...(rows || [])].sort((a, b) => Number(a.streamer_id) - Number(b.streamer_id));
    for (const r of sorted) {
        const uid = String(r.discord_user_id ?? '');
        if (!SNOWFLAKE.test(uid) || !r.username) continue;
        if (skipUserIds.has(uid) || byUser.has(uid)) continue;
        if (subscribedStreamerIds.has(Number(r.streamer_id)) || subscribedStreamerIds.has(String(r.streamer_id))) {
            byUser.set(uid, null);   // this user's Kick is already in the server: none of their Kick accounts
            continue;
        }
        byUser.set(uid, r);
    }
    return [...byUser.values()].filter(Boolean);
}

/**
 * Option columns a dashboard/API body sets: { columns: ['grant_streamer_role = ?', …], values: [1, …] }.
 * A field that is absent is left alone, so an older page (or the slash command) never resets it.
 */
export function autoTrackOptionUpdates(body = {}) {
    const columns = [];
    const values = [];
    for (const key of ['grant_streamer_role', 'track_youtube', 'track_kick']) {
        if (body[key] === undefined) continue;
        columns.push(`${key} = ?`);
        values.push(flag(body[key], key === 'grant_streamer_role' ? 1 : 0));
    }
    // Migration 553: the role pinged when a member this mapping subscribed goes live (core/auto-track-ping.js).
    if (body.ping_role_id !== undefined) {
        columns.push('ping_role_id = ?');
        values.push(normalizePingRole(body.ping_role_id));
    }
    return { columns, values };
}

/** What autoTrackOptionUpdates writes, as the row will have it: { track_youtube: 1 } */
export const optionRow = ({ columns, values }) => Object.fromEntries(columns.map((c, i) => [c.replace(' = ?', ''), values[i]]));

/** A ping role as the dashboard sends it: a role id or 'everyone'; null for none or anything else. */
export function normalizePingRole(value) {
    if (value === undefined || value === null) return null;
    const v = String(value).trim();
    return /^(\d{17,20}|everyone)$/.test(v) ? v : null;
}

/**
 * Twitch auto-track skips a member who already has a subscription in the server. On a mapping that also tracks
 * YouTube or Kick, those auto-tracked subscriptions must not block the member's Twitch, so only a Twitch or team
 * subscription counts there. Every other mapping keeps "any subscription" (today's rule).
 * @returns {'any'|'twitch'}
 */
export function twitchSkipScope(config) {
    const c = normalizeAutoTrackConfig(config);
    return c.track_youtube || c.track_kick ? 'twitch' : 'any';
}

/** The list starting at `offset` (wrapping), so a capped sweep does not always spend its budget on the same rows. */
export function rotate(list, offset) {
    const a = [...(list || [])];
    if (!a.length) return a;
    const k = ((Math.trunc(Number(offset) || 0) % a.length) + a.length) % a.length;
    return [...a.slice(k), ...a.slice(0, k)];
}

/** One line for /systems autotrack status: which platforms and whether the Streamer role is given. */
export function describeAutoTrackOptions(row) {
    const c = normalizeAutoTrackConfig(row);
    const platforms = ['Twitch', c.track_youtube && 'YouTube', c.track_kick && 'Kick'].filter(Boolean).join(', ');
    return `${platforms} · ${c.grant_streamer_role ? 'gives the Streamer role' : 'no Streamer role'}`;
}
