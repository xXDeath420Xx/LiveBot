/*
 * What CertiFried's channel bot (services/certifried-bot: the Twitch IRC client and the Kick bot) asks the stream bot's Wave B
 * moderation settings. The channel bot has no stream bot profile of its own; a Twitch or Kick channel belongs to at most one
 * profile (stream_bot_channels), whose `moderation` settings decide.
 *
 *   trustedFor({ platform, channelId, userId, login, command })   → true when that viewer is a trusted viewer allowed to run
 *                              `command` (permit, title, game …) in that channel (liveOnly entries: only while live)
 *   gateFor({ platform, channelId, userId, login, roles })        → { blocked, reason } for a chat command (the participation gate)
 *
 * Both answer false / not blocked on any error or when the stream bot is not loaded: they can only ever add permission or hold a
 * command back, never break chat. Lookups are cached 30 seconds per channel. Tested in tests/wave-b-viewers.test.js.
 */
import { settingsOf } from './settings.js';
import { isTrusted } from './viewer-rules.js';

const CACHE_MS = 30_000;
const cache = new Map();   // 'platform:channelId' -> { at, profile }

let getSb = async () => (await import('../index.js')).getStreamBot();
export function _setStreamBotForTests(fn) { getSb = fn; cache.clear(); }

async function profileFor(platform, channelId) {
    const k = `${platform}:${channelId}`;
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.profile;
    let profile = null;
    try {
        const sb = await getSb();
        const [t] = await sb.store.profilesForChannel(platform, String(channelId));
        profile = t ? await sb.store.getProfile(t.profileId) : null;
    } catch { profile = null; }
    if (cache.size > 5000) cache.clear();
    cache.set(k, { at: Date.now(), profile });
    return profile;
}

async function liveNow(profile) {
    try { const sb = await getSb(); const i = await sb.io.streamInfo?.(profile.id, { platform: 'twitch' }); return i ? !!i.live : true; } catch { return true; }
}

export async function trustedFor({ platform, channelId, userId = null, login = null, command }) {
    try {
        if (!channelId || !command) return false;
        const profile = await profileFor(platform, channelId);
        if (!profile?.enabled) return false;
        const s = settingsOf(profile);
        const user = { id: userId == null ? null : String(userId), login: String(login || '').toLowerCase() };
        if (!isTrusted(s, platform, user, command, { live: true })) return false;
        const entry = s.trusted.find((t) => t.platform === platform && (t.login === user.login || (t.id && t.id === user.id)));
        return entry?.liveOnly ? await liveNow(profile) : true;
    } catch { return false; }
}

export async function gateFor({ platform, channelId, userId = null, login = null, roles = [] }) {
    try {
        const profile = await profileFor(platform, channelId);
        if (!profile?.enabled) return { blocked: false };
        const s = settingsOf(profile);
        if (!s.gate.on) return { blocked: false };
        const sb = await getSb();
        if (!sb.moderation?.rules) return { blocked: false };
        return await sb.moderation.rules.gate(profile, s, { platform, user: { id: userId == null ? null : String(userId), login: String(login || '').toLowerCase(), roles }, roles, live: true });
    } catch { return { blocked: false }; }
}

export default { trustedFor, gateFor };
