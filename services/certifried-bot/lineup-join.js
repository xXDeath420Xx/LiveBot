/*
 * Kick chat: does the stream bot answer `!join` in this channel? Then Kick Defender's own `!join` (an "enroll your channel"
 * line, services/certifried-bot/defender/commands/info-commands.js) stays quiet, so a viewer joining the line-up does not
 * get two replies (command-handler.js).
 *
 *   joinAutomationOn(automations, platform) → true when an enabled chat automation on that platform runs the line-up's
 *     `!join` (the seeded "Games: !join": trigger text !join, action games.command / join; core/stream-bot/community/seed.js)
 *   createLineupJoinCheck({ streamBot, ttlMs, now }) → async (platform, channelId) → boolean, cached per channel for ttlMs
 *     (30 s): the profile that owns the channel (store.profilesForChannel, switched-on profiles only) and its enabled chat
 *     automations. Anything that cannot be read counts as "no" (Defender answers as before).
 *
 * Tested in tests/kick/lineup-join.test.js.
 */
const DEFAULT_TTL_MS = 30_000;
const CACHE_MAX = 2000;
const defaultStreamBot = async () => (await import('../../core/stream-bot/index.js')).getStreamBot();

export function joinAutomationOn(automations, platform) {
    return (Array.isArray(automations) ? automations : []).some((a) => {
        if (!a || a.enabled === false || a.trigger_type !== 'chat') return false;
        const tc = a.trigger_config || {};
        if (Array.isArray(tc.platforms) && !tc.platforms.includes(platform)) return false;
        if (String(tc.match?.text || '').trim().toLowerCase() !== '!join') return false;
        return (Array.isArray(a.actions) ? a.actions : []).some((x) => x?.type === 'games.command' && x.command === 'join');
    });
}

export function createLineupJoinCheck({ streamBot = defaultStreamBot, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
    const cache = new Map(); // `${platform}:${channelId}` → { at, on }
    return async function lineupJoinOn(platform, channelId) {
        const key = `${platform}:${channelId}`;
        const hit = cache.get(key);
        if (hit && now() - hit.at < ttlMs) return hit.on;
        let on = false;
        try {
            const sb = await streamBot();
            for (const p of (await sb?.store?.profilesForChannel(platform, String(channelId))) || []) {
                if (joinAutomationOn(await sb.store.enabledAutomationsFor(p.profileId, 'chat'), platform)) { on = true; break; }
            }
        } catch { on = false; }
        if (cache.size >= CACHE_MAX) cache.clear();
        cache.set(key, { at: now(), on });
        return on;
    };
}

export const lineupJoinOn = createLineupJoinCheck();

export default { joinAutomationOn, createLineupJoinCheck, lineupJoinOn };
