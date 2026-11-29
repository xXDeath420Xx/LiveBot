/*
 * Twitch clips and videos through Helix with any token (the app token is enough: GET /clips and GET /videos need no scope).
 * One fetcher for the whole codebase (Wave D, 2026-11-23): the analytics cron's daily clip view snapshot
 * (core/twitch-analytics-cron.js) and the stream bot's clip player, clip browser and away-screen player
 * (core/stream-bot/media) all call these, so there is no second clip fetcher.
 *
 *   fetchClips({ token, ids | broadcasterId | gameId, first, after, startedAt, endedAt, isFeatured, fetchImpl, clientId, timeoutMs })
 *       → { clips: [raw Helix clip], cursor }                  GET /helix/clips   (ids: up to 100 per call)
 *   fetchVideos({ token, userId | ids, type, first, after, period, sort, fetchImpl, clientId, timeoutMs })
 *       → { videos: [raw Helix video], cursor }                GET /helix/videos
 *   clipView(raw) / videoView(raw)   the fields CertiFried uses, plain and bounded
 *   parseTwitchDuration('1h2m3s') → 3723
 *   clipSlug(text) → the clip id in a clips.twitch.tv or twitch.tv/<channel>/clip/ link, or null
 *
 * Errors throw TwitchMediaError with Twitch's status (never the token). Tested in tests/wave-d-clips.test.js.
 */
export const HELIX = 'https://api.twitch.tv/helix';
export const CLIP_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const VIDEO_ID = /^\d{1,20}$/;

export class TwitchMediaError extends Error {
    constructor(status, message) { super(message); this.status = status; this.code = 'twitch_media'; }
}

const s = (v, max) => (v == null ? '' : String(v).slice(0, max));
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const iso = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

async function helixGet(path, qs, { token, clientId = process.env.TWITCH_CLIENT_ID, fetchImpl = (...a) => fetch(...a), timeoutMs = 10_000 } = {}) {
    if (!token) throw new TwitchMediaError(0, 'no Twitch token');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    let res;
    try {
        res = await fetchImpl(`${HELIX}${path}?${qs}`, { headers: { 'Client-ID': String(clientId || ''), Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: ctrl.signal });
    } catch (err) {
        throw new TwitchMediaError(0, err?.name === 'AbortError' ? 'Twitch did not answer in time' : 'Twitch could not be reached');
    } finally { clearTimeout(timer); }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok) throw new TwitchMediaError(res.status, s(body?.message || `Twitch answered HTTP ${res.status}`, 200));
    return { data: Array.isArray(body?.data) ? body.data : [], cursor: body?.pagination?.cursor ? s(body.pagination.cursor, 400) : null };
}

/** GET /helix/clips. Exactly one of ids, broadcasterId or gameId. */
export async function fetchClips({ ids = null, broadcasterId = null, gameId = null, first = 20, after = null, startedAt = null, endedAt = null, isFeatured = null, ...opts } = {}) {
    const qs = new URLSearchParams();
    const list = Array.isArray(ids) ? ids.map(String).filter((x) => CLIP_ID.test(x)).slice(0, 100) : [];
    if (list.length) for (const id of list) qs.append('id', id);
    else if (broadcasterId && /^\d{1,20}$/.test(String(broadcasterId))) qs.set('broadcaster_id', String(broadcasterId));
    else if (gameId && /^\d{1,20}$/.test(String(gameId))) qs.set('game_id', String(gameId));
    else throw new TwitchMediaError(400, 'a clip id, a channel or a game is needed');
    if (!list.length) {
        qs.set('first', String(Math.min(100, Math.max(1, Math.round(Number(first) || 20)))));
        if (after) qs.set('after', String(after));
        if (startedAt) qs.set('started_at', new Date(startedAt).toISOString());
        if (endedAt) qs.set('ended_at', new Date(endedAt).toISOString());
        if (isFeatured === true || isFeatured === false) qs.set('is_featured', String(isFeatured));
    }
    const r = await helixGet('/clips', qs, opts);
    return { clips: r.data, cursor: r.cursor };
}

/** GET /helix/videos for a user (type all | archive | highlight | upload) or by ids. */
export async function fetchVideos({ userId = null, ids = null, type = 'all', first = 20, after = null, period = null, sort = null, ...opts } = {}) {
    const qs = new URLSearchParams();
    const list = Array.isArray(ids) ? ids.map(String).filter((x) => VIDEO_ID.test(x)).slice(0, 100) : [];
    if (list.length) for (const id of list) qs.append('id', id);
    else if (userId && /^\d{1,20}$/.test(String(userId))) qs.set('user_id', String(userId));
    else throw new TwitchMediaError(400, 'a video id or a channel is needed');
    if (!list.length) {
        qs.set('first', String(Math.min(100, Math.max(1, Math.round(Number(first) || 20)))));
        qs.set('type', ['all', 'archive', 'highlight', 'upload'].includes(type) ? type : 'all');
        if (after) qs.set('after', String(after));
        if (['all', 'day', 'week', 'month'].includes(period)) qs.set('period', period);
        if (['time', 'trending', 'views'].includes(sort)) qs.set('sort', sort);
    }
    const r = await helixGet('/videos', qs, opts);
    return { videos: r.data, cursor: r.cursor };
}

/** '1h2m3s' / '45m10s' / '59s' → seconds. */
export function parseTwitchDuration(v) {
    const m = String(v || '').match(/^(?:(\d{1,4})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?$/);
    if (!m || !m[0]) return 0;
    return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

export function clipView(c) {
    if (!c || !CLIP_ID.test(String(c.id || ''))) return null;
    return {
        id: String(c.id), url: s(c.url, 300) || `https://clips.twitch.tv/${encodeURIComponent(c.id)}`,
        broadcasterId: s(c.broadcaster_id, 20), broadcasterName: s(c.broadcaster_name, 60), creatorName: s(c.creator_name, 60),
        title: s(c.title, 200), gameId: s(c.game_id, 20), views: Math.max(0, Math.round(n(c.view_count))),
        durationSec: Math.max(0, Math.round(n(c.duration) * 10) / 10), thumbnail: /^https:\/\/[a-z0-9.-]*jtvnw\.net\//.test(String(c.thumbnail_url || '')) ? String(c.thumbnail_url).slice(0, 400) : null,
        createdAt: iso(c.created_at), featured: c.is_featured === true, vodId: c.video_id ? s(c.video_id, 20) : null, vodOffset: c.vod_offset == null ? null : n(c.vod_offset),
    };
}

export function videoView(v) {
    if (!v || !VIDEO_ID.test(String(v.id || ''))) return null;
    return {
        id: String(v.id), title: s(v.title, 200), type: s(v.type, 12), url: s(v.url, 300), userName: s(v.user_name, 60), views: Math.max(0, Math.round(n(v.view_count))),
        durationSec: parseTwitchDuration(v.duration), createdAt: iso(v.created_at), publishedAt: iso(v.published_at),
        thumbnail: /^https:\/\/[a-z0-9.-]*jtvnw\.net\//.test(String(v.thumbnail_url || '')) ? String(v.thumbnail_url).replace('%{width}', '320').replace('%{height}', '180').slice(0, 400) : null,
    };
}

const SLUG_LINK = /(?:https?:\/\/)?(?:clips\.twitch\.tv\/(?:embed\?clip=)?|(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]{1,25})\/clip\/)([A-Za-z0-9_-]{6,128})/i;
/** The clip id (and the channel login when the link names it) in a message: { slug, channel } or null. */
export function clipSlug(text) {
    const m = String(text || '').match(SLUG_LINK);
    if (!m) return null;
    return { slug: m[2], channel: m[1] ? m[1].toLowerCase() : null };
}

export default { fetchClips, fetchVideos, clipView, videoView, parseTwitchDuration, clipSlug, TwitchMediaError, HELIX };
