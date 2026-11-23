/*
 * Stream bot wave 3 (W3.5, E31): "7TV or BetterTTV emote added / removed" for a linked Twitch channel. Both services have
 * public, keyless read APIs; the channel's emote list is read every few minutes and compared with the last read:
 *
 *   7TV        GET https://7tv.io/v3/users/twitch/<twitch id>                 { emote_set: { emotes: [{ id, name }] } }
 *   BetterTTV  GET https://api.betterttv.net/3/cached/users/twitch/<id>      { channelEmotes: [{ id, code }], sharedEmotes: [ … ] }
 *
 *   createEmoteWatch({ db, prefix, io, raise, fetchImpl, now, everyMs, logger })
 *     start() / stop()     a poll every everyMs (3 minutes), only for profiles with an emote.added or emote.removed automation on
 *     pollOnce()           one round (tests); the first read of a channel only records the list
 *     diff(before, after)  → { added: [{ id, name }], removed: [...] }   (pure)
 * A round raises at most MAX_CHANGES events per channel and service (a whole set swapped at once is reported in part).
 * Polling, rather than the services' socket APIs, keeps one code path for both and needs no long-lived connection.
 * Tested in tests/stream-bot-wave3.test.js.
 */
const MAX_CHANGES = 10;
const TWITCH_ID = /^\d{1,20}$/;

export function diff(before, after) {
    const a = new Map(before.map((e) => [e.id, e]));
    const b = new Map(after.map((e) => [e.id, e]));
    return { added: after.filter((e) => !a.has(e.id)), removed: before.filter((e) => !b.has(e.id)) };
}

export function createEmoteWatch({ db, prefix = 'stream_bot_', io, raise, fetchImpl = globalThis.fetch, now = () => Date.now(), everyMs = 3 * 60_000, logger = null, timeoutMs = 8000 } = {}) {
    const seen = new Map();   // `${provider}:${twitchId}` → [{ id, name }]
    let timer = null;
    let busy = false;
    const T = (n) => `\`${prefix}${n}\``;

    async function getJson(url) {
        const r = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
    }
    const readers = {
        '7tv': async (id) => {
            const j = await getJson(`https://7tv.io/v3/users/twitch/${id}`);
            return (j?.emote_set?.emotes || []).map((e) => ({ id: String(e.id).slice(0, 40), name: String(e.name || e.data?.name || '').slice(0, 60) })).filter((e) => e.id && e.name);
        },
        bttv: async (id) => {
            const j = await getJson(`https://api.betterttv.net/3/cached/users/twitch/${id}`);
            return [...(j?.channelEmotes || []), ...(j?.sharedEmotes || [])].map((e) => ({ id: String(e.id).slice(0, 40), name: String(e.code || '').slice(0, 60) })).filter((e) => e.id && e.name);
        },
    };

    async function watchedProfiles() {
        const [rows] = await db.query(`SELECT DISTINCT a.profile_id FROM ${T('automations')} a JOIN ${T('profiles')} p ON p.id = a.profile_id
            WHERE a.enabled = 1 AND p.enabled = 1 AND a.trigger_type IN ('emote.added', 'emote.removed')`);
        return rows.map((r) => Number(r.profile_id));
    }

    async function pollOnce() {
        if (busy) return 0;
        busy = true;
        let raised = 0;
        try {
            for (const pid of await watchedProfiles()) {
                const chans = (await io.channelsFor(pid).catch(() => [])).filter((c) => c.platform === 'twitch' && TWITCH_ID.test(String(c.platform_user_id)));
                for (const c of chans) {
                    for (const [provider, read] of Object.entries(readers)) {
                        const key = `${provider}:${c.platform_user_id}`;
                        let list;
                        try { list = await read(c.platform_user_id); } catch (err) { logger?.debug?.(`[StreamBotEmotes] ${provider} ${c.platform_user_id}: ${err?.message}`); continue; }
                        if (list == null) continue;
                        const before = seen.get(key);
                        seen.set(key, list);
                        if (!before) continue;
                        const d = diff(before, list);
                        for (const [type, items] of [['emote.added', d.added], ['emote.removed', d.removed]]) {
                            for (const e of items.slice(0, MAX_CHANGES)) {
                                raised++;
                                await raise(pid, { platform: 'twitch', type, channelId: String(c.platform_user_id), user: null, amount: null, currency: null,
                                    message: e.name, metadata: { emote: e.name, emoteId: e.id, provider }, raw: null, occurredAt: new Date(now()),
                                    dedupeKey: `${provider}:${type}:${c.platform_user_id}:${e.id}:${Math.floor(now() / 60_000)}`, internal: true });
                            }
                        }
                    }
                }
            }
        } catch (err) {
            logger?.warn?.(`[StreamBotEmotes] poll failed: ${err?.message}`);
        } finally {
            busy = false;
        }
        if (seen.size > 2000) seen.clear();
        return raised;
    }

    return {
        pollOnce, diff,
        start() { if (!timer) { timer = setInterval(() => { pollOnce().catch(() => {}); }, everyMs); timer.unref?.(); } },
        stop() { if (timer) clearInterval(timer); timer = null; },
        _seen: seen,
    };
}

export default { createEmoteWatch, diff };
