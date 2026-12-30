/*
 * Stream bot: how many followers and subs the streamer's own channels have, as each platform says it. One place for {stream.followers} and
 * {stream.subs} (wave4/steps.js) and for the Goal overlays that show a real number (overlays/goal-numbers.js).
 *
 *   createChannelTotals({ store, helix, kick, youtube, now, ttlMs }).get(profileId, key, { fresh }) → { key, name, value, at, why, off }
 *     twitch.followers, twitch.subs   Helix, on the streamer's Stream bot sign-in
 *     kick.subs                       active subs, gifted ones included (Kick's API has no number of followers)
 *     youtube.subs                    channels.list, 1 unit of the daily allowance; YouTube rounds it to three digits
 *   value null: never read. at: when it was read. why: what stands in the way, in plain words; null when all is well. off: not linked.
 *
 * A number is read again after two minutes (YouTube: 15), with `fresh` after ten seconds. A read that fails keeps the last number. Kept in
 * memory only: YouTube's rules set a limit on storing its numbers.
 * Tested in tests/stream-bot-goal-numbers.test.js.
 */
const FRESH_MS = 10_000;
const YOUTUBE_MS = 15 * 60_000;

export const TOTALS = Object.freeze({
    'twitch.followers': { platform: 'twitch', site: 'Twitch', name: 'Twitch followers' },
    'twitch.subs': { platform: 'twitch', site: 'Twitch', name: 'Twitch subs' },
    'kick.subs': { platform: 'kick', site: 'Kick', name: 'Kick subs' },
    'youtube.subs': { platform: 'youtube', site: 'YouTube', name: 'YouTube subscribers' },
});

/** Why a platform did not answer, for the streamer. */
export function plainReason(site, err) {
    if (err?.code === 'missing_scope') return `CertiFried is not allowed to read this yet. Approve ${site} again under Connections.`;
    if (['no_grant', 'needs_reauth'].includes(err?.code)) return err.message;
    return `${site} did not give this number. CertiFried asks again by itself.`;
}

export function createChannelTotals({ store = null, helix = null, kick = null, youtube = null, now = () => Date.now(), ttlMs = 120_000 }) {
    const cache = new Map();   // 'pid:key' → { value, at, why, off, askedAt }
    const asking = new Map();

    async function ask(pid, key) {
        const { platform, site } = TOTALS[key];
        const channel = store ? (await store.listChannels(pid)).find((c) => c.platform === platform) : null;
        if (store && !channel) return { why: `${site} is not linked. Link it under Connections.`, off: true };
        if (platform === 'twitch') {
            const [path, need] = key === 'twitch.followers' ? ['/channels/followers', 'moderator:read:followers'] : ['/subscriptions', 'channel:read:subscriptions'];
            const { data } = await helix.call(pid, 'GET', path, { query: (me) => ({ broadcaster_id: me.userId, first: 1 }), need: [need] });
            return { value: Number(data?.total) };
        }
        if (platform === 'kick') return { value: await kick.subscribers(String(channel.platform_user_id)) };
        const r = await youtube(pid);
        return { value: r?.count, why: r?.error || null };
    }

    async function get(profileId, key, { fresh = false } = {}) {
        const pid = Number(profileId);
        const k = `${pid}:${key}`;
        const hit = cache.get(k);
        const ttl = fresh ? FRESH_MS : key === 'youtube.subs' ? YOUTUBE_MS : ttlMs;
        if (!hit || now() - hit.askedAt >= ttl) {
            if (!asking.has(k)) asking.set(k, (async () => {
                const next = { value: hit?.value ?? null, at: hit?.at ?? null, why: null, off: false, askedAt: now() };
                try {
                    const r = await ask(pid, key);
                    if (Number.isFinite(r.value) && r.value >= 0) Object.assign(next, { value: r.value, at: now() });
                    else Object.assign(next, { why: r.why || plainReason(TOTALS[key].site), ...(r.off ? { value: null, at: null, off: true } : {}) });
                } catch (err) { next.why = plainReason(TOTALS[key].site, err); }
                cache.set(k, next);
                if (cache.size > 5000) cache.delete(cache.keys().next().value);
            })().finally(() => asking.delete(k)));
            await asking.get(k);
        }
        const { value, at, why, off } = cache.get(k) || hit;
        return { key, name: TOTALS[key].name, value, at, why, off };
    }
    return { get };
}

export default { createChannelTotals, TOTALS, plainReason };
