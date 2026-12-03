/*
 * Stream bot music: "pick up where I left off on Spotify". Reads the streamer's own Spotify (spotify-web.js) and
 * returns the songs to play next, in order, as sp:<id> items for the normal audio path (Spotify-direct or the
 * YouTube Music match). The player caches the list (player.js), so Spotify is read once per list, not per song.
 *
 *   createContinuation({ accounts, now?, logger?, limits? })
 *     .linked(profileId) → bool                 cached a minute
 *     .load(profileId, { ownKeys }) → { items[], label, anchor, source: 'context'|'recent' } | { items: [], reason }
 *     .forget(profileId)                         after a link or unlink
 *
 * Where it starts:
 *   1. GET /me/player: a context playing (or paused) on the streamer's Spotify, and its track;
 *   2. else GET /me/player/recently-played?limit=50: the newest play and its context.
 *   Songs CertiFried itself just played on stream (`ownKeys`, Spotify-direct shows up in Spotify's history) are not
 *   taken as the streamer's own last play.
 * The context (a playlist the streamer owns or collaborates on, an album, Liked Songs) is read and play continues in order
 * to the end of the context. 2026-12-02: from Spotify's player state it starts with THAT song, at its progress (items[0]
 * carries startMs), unless it was within RESUME_END_MS of its end; from recently played (no progress there) with the
 * song after it. Spotify-made playlists (37i9dQZF1…: Daily Mix,
 * Discover Weekly, editorial lists), other people's playlists (Spotify answers 403 since February 2026) and artist
 * pages cannot be read: then the recently played songs themselves are used, newest first, without repeats.
 * `anchor` names the play the list was built from, so the player can tell when nothing new was played on Spotify.
 */
export const CONTINUE_LIMITS = Object.freeze({ maxSongs: 500, pageSize: 50, linkedCacheMs: 60_000, resumeEndMs: 10_000 });

const SP_ID = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_MADE = /^37i9dQZF1/;

/** A Spotify track object (full or simplified) → a player item, or null (episodes, local files, no id). */
export function trackItem(t, album = null) {
    if (!t || (t.type && t.type !== 'track') || t.is_local || !SP_ID.test(String(t.id || ''))) return null;
    const images = (t.album?.images || album?.images || []);
    return {
        source: 'spotify', title: String(t.name || 'Unknown').slice(0, 300), artist: (t.artists || []).map((a) => a?.name).filter(Boolean).join(', ').slice(0, 300),
        url: `https://open.spotify.com/track/${t.id}`, trackKey: `sp:${t.id}`,
        durationMs: Number(t.duration_ms) > 0 ? Number(t.duration_ms) : null, explicit: typeof t.explicit === 'boolean' ? t.explicit : null,
        thumbnail: images[0]?.url || null,
    };
}

/** 'spotify:playlist:ID' → { type: 'playlist', id }; 'spotify:user:x:collection' → { type: 'collection' }. */
export function parseContext(ctx) {
    const uri = String(ctx?.uri || '');
    let m = uri.match(/^spotify:(playlist|album|artist|show):([A-Za-z0-9]+)$/);
    if (m) return { type: m[1], id: m[2], uri };
    if (/^spotify:user:[^:]+:collection$/.test(uri) || ctx?.type === 'collection') return { type: 'collection', id: null, uri };
    return null;
}

export function createContinuation({ accounts, now = () => Date.now(), logger = null, limits = {} } = {}) {
    const L = { ...CONTINUE_LIMITS, ...limits };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    const linkedCache = new Map();   // profileId -> { at, linked }

    async function linked(profileId) {
        const hit = linkedCache.get(profileId);
        if (hit && now() - hit.at < L.linkedCacheMs) return hit.linked;
        let ok = false;
        try { ok = !!(accounts && (await accounts.status(profileId)).linked); } catch { ok = false; }
        linkedCache.set(profileId, { at: now(), linked: ok });
        return ok;
    }
    const forget = (profileId) => linkedCache.delete(profileId);

    /** Page through a Spotify list endpoint (limit 50) up to maxSongs; `pick(entry)` → a track object. */
    async function pages(profileId, path, pick, album = null) {
        const out = [];
        for (let offset = 0; out.length < L.maxSongs; offset += L.pageSize) {
            const r = await accounts.get(profileId, path, { limit: L.pageSize, offset });
            if (r.status !== 200) return { ok: offset > 0, items: out, status: r.status };
            const list = Array.isArray(r.data?.items) ? r.data.items : [];
            for (const e of list) { const it = trackItem(pick(e), album); if (it) out.push(it); }
            if (!r.data?.next || list.length < L.pageSize) break;
        }
        return { ok: true, items: out.slice(0, L.maxSongs), status: 200 };
    }

    async function contextSongs(profileId, ctx) {
        if (ctx.type === 'playlist') {
            if (SPOTIFY_MADE.test(ctx.id)) return { ok: false, why: 'a Spotify-made playlist (Spotify does not let apps read it)' };
            const meta = await accounts.get(profileId, `/playlists/${ctx.id}`, { fields: 'name' }).catch(() => null);
            // February 2026: /items, each entry's song under `item` (was `track`); only the streamer's own or collaborative playlists.
            const r = await pages(profileId, `/playlists/${ctx.id}/items`, (e) => e?.item || e?.track);
            if (!r.ok) return { ok: false, why: r.status === 403 ? "someone else's playlist (Spotify only lets apps read your own)" : `the playlist (Spotify answered ${r.status})` };
            return { ok: true, items: r.items, label: meta?.status === 200 && meta.data?.name ? `Spotify: ${String(meta.data.name).slice(0, 80)}` : 'Spotify playlist' };
        }
        if (ctx.type === 'album') {
            const a = await accounts.get(profileId, `/albums/${ctx.id}`);
            if (a.status !== 200) return { ok: false, why: `the album (Spotify answered ${a.status})` };
            const r = await pages(profileId, `/albums/${ctx.id}/tracks`, (e) => e, a.data);
            if (!r.ok) return { ok: false, why: `the album's songs (Spotify answered ${r.status})` };
            return { ok: true, items: r.items, label: `Spotify album: ${String(a.data?.name || 'album').slice(0, 80)}` };
        }
        if (ctx.type === 'collection') {
            const r = await pages(profileId, '/me/tracks', (e) => e?.track);
            if (!r.ok) return { ok: false, why: `Liked Songs (Spotify answered ${r.status})` };
            return { ok: true, items: r.items, label: 'Spotify: Liked Songs' };
        }
        return { ok: false, why: ctx.type === 'artist' ? 'an artist page (Spotify no longer shares top tracks with apps)' : `a ${ctx.type}` };
    }

    async function load(profileId, { ownKeys = new Set() } = {}) {
        if (!(await linked(profileId))) return { items: [], reason: 'Spotify is not connected' };
        const own = (id) => ownKeys.has(`sp:${id}`);
        let ctx = null, lastId = null, anchor = null;
        let resume = null;   // the song Spotify's player is on, and where in it: it plays first, from there
        const player = await accounts.get(profileId, '/me/player');
        if (player.status === 200 && player.data?.item?.id && !own(player.data.item.id)) {
            const item = trackItem(player.data.item);
            const progress = Math.max(0, Number(player.data.progress_ms) || 0);
            if (item && !(item.durationMs && progress > item.durationMs - L.resumeEndMs)) resume = { ...item, startMs: progress };
            ctx = parseContext(player.data.context);
            if (ctx) { lastId = player.data.item.id; anchor = `player:${ctx.uri}:${lastId}`; }
            else if (resume) anchor = `player:none:${resume.trackKey}`;
        }
        let recent = null;
        if (!ctx) {
            const r = await accounts.get(profileId, '/me/player/recently-played', { limit: 50 });
            if (r.status !== 200) return { items: [], reason: `Spotify's recently played list answered ${r.status}` };
            recent = (Array.isArray(r.data?.items) ? r.data.items : []).filter((e) => e?.track?.id && !own(e.track.id));
            if (!recent.length) return { items: [], reason: 'nothing new was played on Spotify' };
            const first = recent[0];
            if (!lastId) { lastId = first.track.id; anchor = `recent:${first.played_at || ''}:${lastId}`; }
            ctx = parseContext(first.context);
        }
        let why = 'no playlist or album was playing';
        if (ctx) {
            const c = await contextSongs(profileId, ctx);
            if (c.ok) {
                const i = c.items.findIndex((it) => it.trackKey === `sp:${lastId}`);
                let items = c.items.slice(i + 1);
                // the song Spotify's player is on goes first, from where it was (also when the list came from recently played)
                if (resume) items = [resume, ...items.filter((x) => x.trackKey !== resume.trackKey)];
                if (items.length) return { items, label: c.label, anchor, source: 'context' };
                why = 'that was the last song of it';
            } else why = `it was ${c.why}`;
        }
        if (!recent) {
            const r = await accounts.get(profileId, '/me/player/recently-played', { limit: 50 });
            recent = r.status === 200 ? (r.data?.items || []).filter((e) => e?.track?.id && !own(e.track.id)) : [];
        }
        const seen = new Set();
        const items = [];
        if (resume) { items.push(resume); seen.add(resume.trackKey); }   // no readable context: still the song it is on first
        for (const e of recent) {
            const it = trackItem(e.track);
            if (!it || seen.has(it.trackKey)) continue;
            seen.add(it.trackKey);
            items.push(it);
        }
        log('info', 'spotify continue: using recently played songs', { profileId, why, songs: items.length });
        return items.length ? { items, label: 'Spotify: recently played', anchor, source: 'recent' } : { items: [], reason: why };
    }

    return { linked, load, forget };
}

export default { createContinuation, trackItem, parseContext, CONTINUE_LIMITS };
