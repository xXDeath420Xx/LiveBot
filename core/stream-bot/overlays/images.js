/*
 * Stream bot overlays: chat emotes and badges served from CertiFried's own address, so the overlay in OBS loads
 * nothing from another site (design §9).
 *
 *   createImageProxy({ fetchImpl, appToken, clientId, now, limits })
 *     .get(kind, parts, { twitchChannelId }) → { body: Buffer, type } | null
 *        tw-emote   [id]            static-cdn.jtvnw.net/emoticons/v2/<id>/default/dark/2.0
 *        kick-emote [id]            files.kick.com/emotes/<id>/fullsize
 *        tw-badge   [set, version]  the image Twitch lists for that badge (channel badges first, then global), read with
 *                                   the app token from Helix GET /chat/badges and /chat/badges/global (cached 6 hours)
 *        tw-cheer   [prefix, tier]  the picture of a cheer (the channel's own ones too), read the same way from GET /bits/cheermotes
 *        7tv-emote  [id]            cdn.7tv.app/emote/<id>/2x.webp
 *        bttv-emote [id]            cdn.betterttv.net/emote/<id>/2x
 *        ffz-emote  [id]            cdn.frankerfacez.com/emote/<id>/2
 *        giphy      [id, file]      media.giphy.com/media/<id>/<file> (file 200.webp, 200.gif, 200w.webp or 200w.gif; Wave D !gif, up to 4 MB)
 *        steam-ach  [appid, file]   cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/<appid>/<sha1>.jpg (Wave D
 *                                   Steam achievements overlay: the achievement's icon)
 *
 * Only those hosts are fetched (also after redirects), 5 s timeout, images only, at most 1 MB each (animated 7TV emotes).
 * A small in-memory cache (400 images or 32 MB, 6 hours) keeps a busy chat from fetching the same emote twice.
 */
export const IMAGE_LIMITS = Object.freeze({ items: 400, bytes: 32 * 1024 * 1024, ttlMs: 6 * 60 * 60 * 1000, fileBytes: 1024 * 1024, timeoutMs: 5000, badgeTtlMs: 6 * 60 * 60 * 1000 });
const HOSTS = new Set(['static-cdn.jtvnw.net', 'd3aqoihi2n8ty8.cloudfront.net', 'files.kick.com', 'cdn.7tv.app', 'cdn.betterttv.net', 'cdn.frankerfacez.com', 'cdn2.frankerfacez.com',
    // Wave D: GIFs found with !gif (GIPHY's own image hosts) and Steam achievement icons
    'media.giphy.com', 'i.giphy.com', 'media0.giphy.com', 'media1.giphy.com', 'media2.giphy.com', 'media3.giphy.com', 'media4.giphy.com',
    'cdn.akamai.steamstatic.com', 'steamcdn-a.akamaihd.net', 'shared.akamai.steamstatic.com']);
const GIPHY_ID = /^[A-Za-z0-9]{6,40}$/;
const GIPHY_FILE = /^200w?\.(?:webp|gif)$/;
const STEAM_APP = /^\d{1,10}$/;
const STEAM_ICON = /^[a-f0-9]{40}\.jpg$/;
const GIF_BYTES = 4 * 1024 * 1024;
const STV = /^[A-Za-z0-9]{1,40}$/;
const BTTV = /^[a-f0-9]{24}$/;
const FFZ = /^\d{1,12}$/;
const TW_EMOTE = /^[A-Za-z0-9_]{1,80}$/;
const KICK_EMOTE = /^\d{1,12}$/;
const BADGE_PART = /^[A-Za-z0-9_-]{1,40}$/;
const CHEER = /^[a-z0-9]{1,40}$/;
const BITS = /^\d{1,7}$/;
const EMPTY_MS = 5 * 60 * 1000;   // a list Twitch did not give is asked for again after this
// Wave 4: a Twitch profile picture (the file name under static-cdn.jtvnw.net/jtv_user_pictures/), for the shoutout card.
const TW_PIC = /^[A-Za-z0-9_.-]{1,160}\.(?:png|jpe?g|gif|webp)$/;

export function createImageProxy({ fetchImpl = (...a) => fetch(...a), appToken = null, clientId = process.env.TWITCH_CLIENT_ID, now = () => Date.now(), limits = {}, logger = null } = {}) {
    const L = { ...IMAGE_LIMITS, ...limits };
    const cache = new Map();   // url -> { at, body, type }
    let bytes = 0;
    const lists = new Map();   // 'global' | channelId | 'cheer:<channelId>' -> { at, map: Map<'set/version' | 'prefix/tier', url>, pending }

    const evict = () => {
        for (const [k, v] of cache) {
            if (cache.size <= L.items && bytes <= L.bytes && now() - v.at < L.ttlMs) break;
            cache.delete(k);
            bytes -= v.body.length;
        }
    };

    async function fetchImage(url, { maxBytes = L.fileBytes } = {}) {
        let u;
        try { u = new URL(url); } catch { return null; }
        if (u.protocol !== 'https:' || !HOSTS.has(u.hostname)) return null;
        const hit = cache.get(url);
        if (hit && now() - hit.at < L.ttlMs) { cache.delete(url); cache.set(url, hit); return hit; }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), L.timeoutMs);
        try {
            const res = await fetchImpl(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': 'CertiFried overlay images' } });
            const final = new URL(res.url || url);
            if (!res.ok || final.protocol !== 'https:' || !HOSTS.has(final.hostname)) return null;
            const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
            if (!/^image\/(png|gif|webp|jpeg|avif)$/.test(type)) return null;
            const len = Number(res.headers.get('content-length') || 0);
            if (len > maxBytes) return null;
            const body = Buffer.from(await res.arrayBuffer());
            if (body.length > maxBytes || !body.length) return null;
            const item = { at: now(), body, type };
            cache.set(url, item);
            bytes += body.length;
            evict();
            return item;
        } catch (err) {
            logger?.debug?.(`[StreamBotOverlay] image fetch failed: ${err?.message}`);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Which address belongs to which badge or cheer: a list from Helix; read(data, map) fills it. */
    async function listOf(scope, path, read) {
        const hit = lists.get(scope);
        if (hit?.map && now() - hit.at < (hit.map.size ? L.badgeTtlMs : EMPTY_MS)) return hit.map;
        if (hit?.pending) return hit.pending;
        const pending = (async () => {
            const map = new Map();
            try {
                const token = appToken ? await appToken() : await (await import('../../../utils/platforms/twitch.js')).getAccessToken();
                if (!token) return map;
                const res = await fetchImpl(`https://api.twitch.tv/helix${path}`, { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${token}` } });
                if (!res.ok) return map;
                const data = (await res.json())?.data;
                for (const x of Array.isArray(data) ? data : []) read(x, map);
            } catch (err) { logger?.debug?.(`[StreamBotOverlay] picture list failed: ${err?.message}`); }
            return map;
        })();
        lists.set(scope, { at: 0, map: null, pending });
        const map = await pending;
        lists.set(scope, { at: now(), map, pending: null });
        return map;
    }
    const badgeMap = (scope) => listOf(scope, scope === 'global' ? '/chat/badges/global' : `/chat/badges?broadcaster_id=${encodeURIComponent(scope)}`, (set, map) => {
        for (const v of Array.isArray(set?.versions) ? set.versions : []) {
            const url = v?.image_url_2x || v?.image_url_1x;
            if (BADGE_PART.test(String(set.set_id)) && BADGE_PART.test(String(v.id)) && url) map.set(`${set.set_id}/${v.id}`, String(url));
        }
    });
    const cheerMap = (channelId) => listOf(`cheer:${channelId}`, `/bits/cheermotes?broadcaster_id=${encodeURIComponent(channelId)}`, (cheer, map) => {
        for (const t of Array.isArray(cheer?.tiers) ? cheer.tiers : []) {
            const url = t?.images?.dark?.animated?.['2'] || t?.images?.dark?.static?.['2'];
            if (url) map.set(`${String(cheer.prefix).toLowerCase()}/${t.min_bits}`, String(url));
        }
    });

    return {
        async get(kind, parts = [], { twitchChannelId = null } = {}) {
            const [a, b] = parts;
            if (kind === 'tw-emote' && TW_EMOTE.test(String(a))) return fetchImage(`https://static-cdn.jtvnw.net/emoticons/v2/${a}/default/dark/2.0`);
            if (kind === 'kick-emote' && KICK_EMOTE.test(String(a))) return fetchImage(`https://files.kick.com/emotes/${a}/fullsize`);
            if (kind === '7tv-emote' && STV.test(String(a))) return fetchImage(`https://cdn.7tv.app/emote/${a}/2x.webp`);
            if (kind === 'bttv-emote' && BTTV.test(String(a))) return fetchImage(`https://cdn.betterttv.net/emote/${a}/2x`);
            if (kind === 'ffz-emote' && FFZ.test(String(a))) return fetchImage(`https://cdn.frankerfacez.com/emote/${a}/2`);
            if (kind === 'giphy' && GIPHY_ID.test(String(a)) && GIPHY_FILE.test(String(b))) return fetchImage(`https://media.giphy.com/media/${a}/${b}`, { maxBytes: GIF_BYTES });
            if (kind === 'steam-ach' && STEAM_APP.test(String(a)) && STEAM_ICON.test(String(b))) return fetchImage(`https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/${a}/${b}`);
            if (kind === 'tw-pic' && TW_PIC.test(String(a)) && !String(a).startsWith('.')) return fetchImage(`https://static-cdn.jtvnw.net/jtv_user_pictures/${a}`);
            const channelId = /^\d{1,20}$/.test(String(twitchChannelId ?? '')) ? String(twitchChannelId) : null;
            if (kind === 'tw-cheer' && channelId && CHEER.test(String(a)) && BITS.test(String(b))) {
                const url = (await cheerMap(channelId)).get(`${a}/${b}`);
                return url ? fetchImage(url) : null;
            }
            if (kind === 'tw-badge' && BADGE_PART.test(String(a)) && BADGE_PART.test(String(b))) {
                const key = `${a}/${b}`;
                let url = null;
                if (channelId) url = (await badgeMap(channelId)).get(key) || null;
                if (!url) url = (await badgeMap('global')).get(key) || null;
                return url ? fetchImage(url) : null;
            }
            return null;
        },
        _cache: cache,
    };
}

export default { createImageProxy, IMAGE_LIMITS };
