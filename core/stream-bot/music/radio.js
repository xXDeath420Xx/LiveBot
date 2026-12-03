/*
 * Stream bot music: the radio. When requests, playlists and the Spotify continuation have nothing left, keep playing
 * songs like the ones that just played, each matched to a Spotify track with CertiFried's own client-credentials search
 * (core/spotify-resolver.js searchSpotifyTrack, a confident match only) so it plays through the normal audio path.
 * Spotify's own recommendations and related artists are closed to apps (November 2024) and are not used.
 *
 * Where the similar songs come from (free, no account):
 *   1. Deezer's public API (no key): the seed's artist (track search, else artist search), then that artist's radio
 *      (/artist/{id}/radio: songs by it and by similar artists), else the top songs of its related artists.
 *   2. Last.fm (LASTFM_API_KEY; track.getSimilar, else artist.getSimilar + artist.getTopTracks), only when Deezer had
 *      nothing. Checked 2026-12-01: Last.fm answers every method with error 33 "Pro Required" for CertiFried's key, so
 *      after that answer Last.fm is left alone for a day (one log line), and Deezer carries the radio.
 *
 *   createRadio({ apiKey?, lastfm?, deezer?, search?, now?, logger?, limits?, offline? })
 *     .configured()   false in tests and staging (NODE_TEST_CONTEXT, CF_OFFLINE_MODE=1) unless sources are injected
 *     .batch({ seeds, avoidKeys, avoidNames, accept, want }) → { items[], reason }
 *        seeds       [{ title, artist }] newest first (the songs that just played on the stream)
 *        avoidKeys   Set of track keys not to play (recently played, failed)   avoidNames  Set of nameKey()s
 *        accept      async (item) → bool (bans, the explicit setting)
 *
 * Bounded: `seeds` seeds per batch, a few calls each (answers cached 6 hours), at most `maxLookups` Spotify searches;
 * after an error a source waits (1, 2, 4 … 30 minutes) before it is asked again. The Last.fm key goes in a POST body,
 * never in a URL or a log line. Tested in tests/stream-bot-music-autoplay.test.js (fake Deezer, Last.fm and search).
 */
import { normalise } from './text.js';

export const RADIO_LIMITS = Object.freeze({
    seeds: 3, perSeed: 25, maxLookups: 8, want: 3, perArtist: 1, cacheMs: 6 * 60 * 60_000, cacheMax: 500,
    backoffMs: 60_000, backoffMaxMs: 30 * 60_000, proRequiredMs: 24 * 60 * 60_000,
});
const LASTFM = 'https://ws.audioscrobbler.com/2.0/';
const DEEZER = 'https://api.deezer.com';
const SP_TRACK = /open\.spotify\.com\/track\/([A-Za-z0-9]{22})/;

/** "Rock 'n' Roll Fantasy - 2009 Remaster" → "Rock 'n' Roll Fantasy" (the plain title matches best everywhere). */
export function cleanTitle(t) {
    return String(t || '')
        .replace(/\s+-\s+[^-]*\b(remaster(ed)?|version|edit|mix|mono|stereo|live|single|demo|acoustic|bonus)\b.*$/i, '')
        .replace(/\s*[([][^)\]]*\b(remaster(ed)?|version|edit|feat\.?|ft\.?|with|mono|stereo|live|bonus)\b[^)\]]*[)\]]/gi, '')
        .trim() || String(t || '').trim();
}
export const primary = (artist) => String(artist || '').split(/,|&| feat\.? | ft\.? | x /i)[0].trim();
/** The same song under any spelling: primary artist + cleaned title, normalised. */
export const nameKey = (title, artist) => `${normalise(primary(artist))}|${normalise(cleanTitle(title))}`;

/** POST to Last.fm (the key in the form body). → { status, data } */
export function lastfmHttp(fetchImpl = (...a) => globalThis.fetch(...a)) {
    return async (form) => {
        const res = await fetchImpl(LASTFM, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(10_000) });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        return { status: res.status, data };
    };
}
/** GET from Deezer's public API (no key). path like '/artist/1385/radio'. → { status, data } */
export function deezerHttp(fetchImpl = (...a) => globalThis.fetch(...a)) {
    return async (path, query = {}) => {
        const res = await fetchImpl(`${DEEZER}${path}?${new URLSearchParams(query)}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        return { status: res.status, data };
    };
}

async function defaultSearch(q) {
    const m = await import('../../spotify-resolver.js');
    return m.searchSpotifyTrack(q);
}

export function createRadio({
    apiKey = () => process.env.LASTFM_API_KEY, lastfm = null, deezer = null, search = defaultSearch, now = () => Date.now(), logger = null, limits = {},
    offline = !!(process.env.NODE_TEST_CONTEXT || process.env.CF_OFFLINE_MODE === '1'),
} = {}) {
    const L = { ...RADIO_LIMITS, ...limits };
    const injected = !!(lastfm || deezer);
    const lf = lastfm || lastfmHttp();
    const dz = deezer || deezerHttp();
    const key = () => String((typeof apiKey === 'function' ? apiKey() : apiKey) || '');
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    const cache = new Map();     // source|call|args -> { at, list }
    const rest = { deezer: { failures: 0, until: 0 }, lastfm: { failures: 0, until: 0 } };
    const stats = { deezerCalls: 0, lastfmCalls: 0, searches: 0 };

    const configured = () => injected || !offline;

    function remember(ck, list) {
        if (cache.size >= L.cacheMax) cache.delete(cache.keys().next().value);
        cache.set(ck, { at: now(), list });
    }
    function failed(source, msg, waitMs = null) {
        const r = rest[source];
        r.failures++;
        r.until = now() + (waitMs ?? Math.min(L.backoffMaxMs, L.backoffMs * 2 ** (r.failures - 1)));
        return Object.assign(new Error(msg), { code: source });
    }
    const resting = (source) => Object.assign(new Error(`${source === 'lastfm' ? 'Last.fm' : 'Deezer'} is resting after an error`), { code: 'backoff' });
    const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);

    // ── Deezer ──
    async function dzCall(path, query, pick) {
        const ck = `dz|${path}|${JSON.stringify(query).toLowerCase()}`;
        const hit = cache.get(ck);
        if (hit && now() - hit.at < L.cacheMs) return hit.list;
        if (rest.deezer.until > now()) throw resting('deezer');
        stats.deezerCalls++;
        let r;
        try { r = await dz(path, query); } catch (e) { r = { status: 0, data: null, error: e?.message }; }
        if (r.status !== 200 || !r.data || r.data.error) throw failed('deezer', `Deezer ${path.split('/').slice(0, 2).join('/')} failed (${r.data?.error ? `${r.data.error.type || 'error'} ${r.data.error.code ?? ''}`.trim() : `HTTP ${r.status}`})`);
        rest.deezer.failures = 0;
        const list = pick(r.data);
        remember(ck, list);
        return list;
    }
    const dzTrack = (t) => ({ title: t?.title_short || t?.title, artist: t?.artist?.name });
    async function deezerSimilar(seed) {
        const artist = primary(seed.artist), track = cleanTitle(seed.title);
        if (!artist) return [];
        let ids = track ? await dzCall('/search', { q: `artist:"${artist}" track:"${track}"`, limit: '1' }, (d) => arr(d.data).map((t) => t?.artist?.id).filter(Boolean)) : [];
        if (!ids.length) ids = await dzCall('/search/artist', { q: artist, limit: '1' }, (d) => arr(d.data).filter((a) => normalise(a?.name) === normalise(artist)).map((a) => a.id));
        const id = ids[0];
        if (!id) return [];
        const radio = await dzCall(`/artist/${id}/radio`, { limit: String(L.perSeed) }, (d) => arr(d.data).map(dzTrack).filter((t) => t.title && t.artist));
        if (radio.length) return radio;
        const related = await dzCall(`/artist/${id}/related`, { limit: '5' }, (d) => arr(d.data).map((a) => a?.id).filter(Boolean));
        const out = [];
        for (const rid of related.slice(0, 3)) out.push(...await dzCall(`/artist/${rid}/top`, { limit: '5' }, (d) => arr(d.data).map(dzTrack).filter((t) => t.title && t.artist)));
        return out;
    }

    // ── Last.fm (only when Deezer had nothing) ──
    async function lfCall(method, args, pick) {
        const ck = `lf|${method}|${JSON.stringify(args).toLowerCase()}`;
        const hit = cache.get(ck);
        if (hit && now() - hit.at < L.cacheMs) return hit.list;
        if (rest.lastfm.until > now()) throw resting('lastfm');
        stats.lastfmCalls++;
        let r;
        try { r = await lf({ method, ...args, api_key: key(), format: 'json', autocorrect: '1' }); } catch (e) { r = { status: 0, data: null, error: e?.message }; }
        const code = Number(r?.data?.error) || 0;
        if (code === 6) { remember(ck, []); return []; }   // not found: a normal answer
        if (code === 33) {
            log('warn', 'radio: Last.fm answered "Pro Required" (error 33) for this API key; Last.fm is not asked again for a day, Deezer carries the radio');
            throw failed('lastfm', 'Last.fm needs a paid Pro subscription for this key (error 33)', L.proRequiredMs);
        }
        if (r.status !== 200 || code || !r.data) throw failed('lastfm', `Last.fm ${method} failed (${code ? `error ${code}` : `HTTP ${r.status}`})`);
        rest.lastfm.failures = 0;
        const list = pick(r.data);
        remember(ck, list);
        return list;
    }
    async function lastfmSimilar(seed) {
        if (!key()) return [];
        const artist = primary(seed.artist), track = cleanTitle(seed.title);
        if (!artist || !track) return [];
        const list = await lfCall('track.getSimilar', { artist, track, limit: String(L.perSeed) },
            (d) => arr(d?.similartracks?.track).map((t) => ({ title: t?.name, artist: t?.artist?.name })).filter((t) => t.title && t.artist));
        if (list.length) return list;
        const artists = await lfCall('artist.getSimilar', { artist, limit: '5' }, (d) => arr(d?.similarartists?.artist).map((a) => a?.name).filter(Boolean));
        const out = [];
        for (const a of artists.slice(0, 3)) {
            out.push(...await lfCall('artist.getTopTracks', { artist: a, limit: '5' }, (d) => arr(d?.toptracks?.track).map((t) => ({ title: t?.name, artist: t?.artist?.name || a })).filter((t) => t.title)));
        }
        return out;
    }

    async function similarTo(seed) {
        let dzErr = null;
        try {
            const d = await deezerSimilar(seed);
            if (d.length) return d;
        } catch (e) { dzErr = e; }
        try { return await lastfmSimilar(seed); } catch (e) { throw dzErr || e; }
    }

    /** A Spotify search hit (mapTrack shape) → a player item. */
    function toItem(hit) {
        const id = (String(hit?.url || '').match(SP_TRACK) || [])[1];
        if (!id) return null;
        return {
            source: 'spotify', title: String(hit.title || 'Unknown').slice(0, 300), artist: String(hit.artist || '').slice(0, 300), url: `https://open.spotify.com/track/${id}`,
            trackKey: `sp:${id}`, durationMs: Number(hit.durationMs) > 0 ? Number(hit.durationMs) : null, explicit: typeof hit.explicit === 'boolean' ? hit.explicit : null, thumbnail: hit.thumbnail || null,
        };
    }

    async function batch({ seeds = [], avoidKeys = new Set(), avoidNames = new Set(), accept = async () => true, want = L.want } = {}) {
        if (!configured()) return { items: [], reason: 'the radio is off in tests and staging' };
        const picked = [];
        const seen = new Set();
        for (const s of seeds) {
            if (!s?.title || !s?.artist) continue;
            const k = nameKey(s.title, s.artist);
            if (seen.has(k)) continue;
            seen.add(k);
            picked.push(s);
            if (picked.length >= L.seeds) break;
        }
        if (!picked.length) return { items: [], reason: 'no songs have played on this stream yet to find similar ones' };
        const lists = [];
        let lastError = null;
        for (const s of picked) {
            try { lists.push(await similarTo(s)); } catch (e) { lastError = e; lists.push([]); }
        }
        // Round-robin over the seeds so one seed does not fill the batch; each list is already best match first.
        const candidates = [];
        const names = new Set(avoidNames);
        const perArtist = new Map();
        for (let i = 0; candidates.length < L.maxLookups * 3 && lists.some((l) => i < l.length); i++) {
            for (const l of lists) {
                const c = l[i];
                if (!c) continue;
                const nk = nameKey(c.title, c.artist);
                const ak = normalise(primary(c.artist));
                if (names.has(nk) || (perArtist.get(ak) || 0) >= L.perArtist) continue;
                names.add(nk);
                perArtist.set(ak, (perArtist.get(ak) || 0) + 1);
                candidates.push(c);
            }
        }
        if (!candidates.length) return { items: [], reason: lastError ? lastError.message : 'no similar songs were found for what just played' };
        const items = [];
        const keys = new Set(avoidKeys);
        let lookups = 0;
        for (const c of candidates) {
            if (items.length >= want || lookups >= L.maxLookups) break;
            lookups++;
            stats.searches++;
            const hit = await Promise.resolve(search(`${cleanTitle(c.title)} ${primary(c.artist)}`)).catch(() => null);
            const it = toItem(hit);
            if (!it || keys.has(it.trackKey)) continue;
            const hk = nameKey(it.title, it.artist);
            if (hk !== nameKey(c.title, c.artist) && names.has(hk)) continue;   // the search landed on a song already played or picked
            keys.add(it.trackKey);
            names.add(hk);
            if (!(await Promise.resolve(accept(it)).catch(() => false))) continue;
            items.push(it);
        }
        if (!items.length) return { items: [], reason: `none of ${lookups} similar songs could be matched on Spotify or played here` };
        log('info', 'radio found songs', { songs: items.length, seeds: picked.length, lookups });
        return { items, reason: null };
    }

    return { configured, batch, _stats: stats, _cache: cache };
}

export default { createRadio, lastfmHttp, deezerHttp, cleanTitle, nameKey, primary, RADIO_LIMITS };
