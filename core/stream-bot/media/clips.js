/*
 * Wave D clips (#3, #51): which clip a shoutout plays, the order the clip player rotates your own clips in, and where clips
 * come from. The Helix calls are core/twitch-clips.js (the one clip fetcher, shared with the analytics cron).
 *
 *   pickShoutoutClip(clips, { pick, maxSec, featuredFirst, avoid, rand })   → one clip view or null
 *       pick 'top' (most watched), 'recent' (newest) or 'random' (one of the ten most watched); featured clips first when any;
 *       clips no longer than maxSec first when any; clips in `avoid` (played lately) only when nothing else is left
 *   rotationList(clips, { source, count, rand }) → the order the clip player rotates in ('featured' keeps featured ones only)
 *   createClipSource({ fetchClips, appToken, lookupUser, catalog, now, ttlMs, logger })
 *       forLogin(login, { days })      → { user: { id, login, name } | null, clips: [clipView] }   another channel's clips (cached)
 *       forChannel(id, { days, featured, first, after, from, to })   → { clips, cursor }               live, for the clip browser
 *       own(broadcasterId, { days, count })   → [clipView]   the analytics catalog (twitch_clips_catalog) when it has rows, else live
 *       byIds(ids) → [clipView]                                          clips by id (a replay, a pasted link)
 *
 * Tested in tests/wave-d-clips.test.js.
 */
import { fetchClips as realFetchClips, clipView } from '../../twitch-clips.js';

export const CLIP_PICKS = Object.freeze(['top', 'recent', 'random']);
export const CLIP_PICK_LABEL = Object.freeze({ top: 'Their most watched clip', recent: 'Their newest clip', random: 'One of their ten most watched, at random' });

const byViews = (a, b) => b.views - a.views || String(b.createdAt).localeCompare(String(a.createdAt));
const byNew = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || b.views - a.views;

export function pickShoutoutClip(clips, { pick = 'top', maxSec = 30, featuredFirst = true, avoid = [], rand = Math.random } = {}) {
    let list = (Array.isArray(clips) ? clips : []).filter((c) => c && c.id);
    if (!list.length) return null;
    const avoidSet = new Set(avoid);
    const fresh = list.filter((c) => !avoidSet.has(c.id));
    if (fresh.length) list = fresh;
    if (featuredFirst && list.some((c) => c.featured)) list = list.filter((c) => c.featured);
    const short = list.filter((c) => Number(c.durationSec) <= Number(maxSec) + 0.5);
    if (short.length) list = short;
    if (pick === 'recent') return [...list].sort(byNew)[0];
    const top = [...list].sort(byViews);
    if (pick === 'random') return top[Math.min(top.length - 1, Math.floor(Number(rand()) * Math.min(10, top.length)))];
    return top[0];
}

export function rotationList(clips, { source = 'top', count = 20, rand = Math.random } = {}) {
    let list = (Array.isArray(clips) ? clips : []).filter((c) => c && c.id);
    if (source === 'featured') list = list.filter((c) => c.featured);
    if (source === 'recent') list = [...list].sort(byNew);
    else if (source === 'random') {
        list = [...list];
        for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Number(rand()) * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
    } else list = [...list].sort(byViews);
    return list.slice(0, Math.max(1, Number(count) || 20));
}

const LOGIN = /^[a-z0-9_]{1,25}$/;

/** A twitch_clips_catalog row → the same shape as clipView(). */
export function catalogView(r) {
    return clipView({ id: r.clip_id, url: r.url, broadcaster_id: r.broadcaster_id, creator_name: r.creator_name, title: r.title, game_id: r.game_id,
        view_count: r.view_count, duration: r.duration_seconds, thumbnail_url: r.thumbnail_url, created_at: r.created_at_twitch ? new Date(r.created_at_twitch).toISOString() : null });
}

export function createClipSource({ fetchClips = realFetchClips, appToken = null, lookupUser = null, catalog = null, now = () => Date.now(), ttlMs = 10 * 60_000, logger = null } = {}) {
    const cache = new Map();   // key -> { at, value }
    const remember = (k, value) => { if (cache.size > 500) cache.delete(cache.keys().next().value); cache.set(k, { at: now(), value }); return value; };
    const cached = (k) => { const h = cache.get(k); return h && now() - h.at < ttlMs ? h.value : undefined; };
    const token = async () => (appToken ? appToken() : null);
    const window = (days) => (Number(days) > 0 ? { startedAt: new Date(now() - Number(days) * 86400_000), endedAt: new Date(now()) } : {});

    async function forChannel(broadcasterId, { days = 0, featured = null, first = 100, after = null, from = null, to = null } = {}) {
        const range = from || to ? { startedAt: from ? new Date(from) : new Date(now() - 3650 * 86400_000), endedAt: to ? new Date(to) : new Date(now()) } : window(days);
        const r = await fetchClips({ token: await token(), broadcasterId: String(broadcasterId), first, after, isFeatured: featured === true ? true : null, ...range });
        return { clips: r.clips.map(clipView).filter(Boolean), cursor: r.cursor };
    }

    async function forLogin(login, { days = 365 } = {}) {
        const l = String(login || '').replace(/^@/, '').trim().toLowerCase();
        if (!LOGIN.test(l)) return { user: null, clips: [] };
        const k = `login:${l}:${days}`;
        const hit = cached(k);
        if (hit !== undefined) return hit;
        const u = lookupUser ? await lookupUser(l).catch(() => null) : null;
        if (!u?.id) return remember(k, { user: null, clips: [] });
        const user = { id: String(u.id), login: String(u.login || l), name: String(u.display_name || u.login || l).slice(0, 40) };
        let clips = [];
        try {
            clips = (await forChannel(user.id, { days, first: 100 })).clips;
            // A quiet channel may have no clip in the window: try all time once.
            if (!clips.length && Number(days) > 0) clips = (await forChannel(user.id, { days: 0, first: 100 })).clips;
        } catch (err) { logger?.debug?.(`[StreamBotMedia] clips for ${l} failed: ${err?.message}`); return { user, clips: [] }; }
        return remember(k, { user, clips });
    }

    async function own(broadcasterId, { days = 90, count = 100 } = {}) {
        const id = String(broadcasterId || '');
        if (!/^\d{1,20}$/.test(id)) return [];
        const k = `own:${id}:${days}:${count}`;
        const hit = cached(k);
        if (hit !== undefined) return hit;
        let list = [];
        if (catalog) {
            try {
                const since = Number(days) > 0 ? new Date(now() - Number(days) * 86400_000) : null;
                list = (await catalog(id, since, Math.min(500, Math.max(count, 50)))).map(catalogView).filter(Boolean);
            } catch { list = []; }
        }
        if (!list.length) {
            try { list = (await forChannel(id, { days, first: 100 })).clips; } catch (err) { logger?.debug?.(`[StreamBotMedia] own clips failed: ${err?.message}`); list = []; }
        }
        return remember(k, list);
    }

    async function byIds(ids) {
        const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean).slice(0, 100);
        if (!list.length) return [];
        const r = await fetchClips({ token: await token(), ids: list });
        return r.clips.map(clipView).filter(Boolean);
    }

    return { forLogin, forChannel, own, byIds, forget: () => cache.clear(), _cache: cache };
}

export default { pickShoutoutClip, rotationList, createClipSource, catalogView, CLIP_PICKS };
