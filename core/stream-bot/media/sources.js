/*
 * Wave D outside data, all free: Open-Meteo (weather, no key), the Steam Web API (achievements; the server's existing
 * STEAM_API_KEY, never logged or sent to a page), the Steam store (game info, no key) and GIPHY (GIFs; the server's existing
 * GIPHY_API_KEY, rating G). Every call has a timeout and a small in-memory cache; nothing is stored. A failure returns null or
 * an { error } the pages can show; it never throws into the overlay service.
 *
 *   createWeather({ fetchImpl, now, ttlMs })
 *     .geocode(name) → [{ name, label, lat, lon, timeZone }]          geocoding-api.open-meteo.com/v1/search
 *     .current(cfg)  → weatherView | { error }                        api.open-meteo.com/v1/forecast (current conditions)
 *   weatherView(json, cfg) / WMO_CODES                                 pure: code → words and an icon name the overlay draws itself
 *   createSteam({ fetchImpl, getKey, now, ttlMs })
 *     .resolve(steamIdOrName) → steamid64 | null                      ISteamUser/ResolveVanityURL
 *     .progress({ steamId, appId, recent }) → steamView | { error }   GetPlayerSummaries (the game being played), GetPlayerAchievements,
 *                                                                      GetSchemaForGame (names and icons)
 *     .storeInfo(name) → { appId, name, short, url } | null           store.steampowered.com storesearch + appdetails
 *   steamView(player, schema, { recent, appId, game }) pure
 *   createGifSearch({ fetchImpl, getKey, rand }) .find(words) → { id, file, title } | { error }   api.giphy.com/v1/gifs/search
 *
 * Tested in tests/wave-d-sources.test.js with a fake fetch.
 */

async function getJson(fetchImpl, url, { timeoutMs = 8000, headers = {} } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
        const res = await fetchImpl(url, { signal: ctrl.signal, headers: { Accept: 'application/json', 'User-Agent': 'CertiFried stream overlays', ...headers } });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        return { ok: res.ok, status: res.status, body };
    } catch (err) {
        return { ok: false, status: 0, body: null, error: err?.name === 'AbortError' ? 'timeout' : 'unreachable' };
    } finally { clearTimeout(timer); }
}
const memo = (now, ttlMs) => {
    const m = new Map();
    return {
        get(k) { const h = m.get(k); return h && now() - h.at < ttlMs ? h.v : undefined; },
        set(k, v) { if (m.size > 500) m.delete(m.keys().next().value); m.set(k, { at: now(), v }); return v; },
        clear() { m.clear(); },
    };
};
const str = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max));

// ── weather ──────────────────────────────────────────────────────────────────────────────

/** WMO weather codes (Open-Meteo's weather_code) → [words, icon]. Icons: clear, partly, cloudy, fog, drizzle, rain, snow, storm. */
export const WMO_CODES = Object.freeze({
    0: ['Clear', 'clear'], 1: ['Mostly clear', 'partly'], 2: ['Partly cloudy', 'partly'], 3: ['Cloudy', 'cloudy'],
    45: ['Fog', 'fog'], 48: ['Freezing fog', 'fog'],
    51: ['Light drizzle', 'drizzle'], 53: ['Drizzle', 'drizzle'], 55: ['Heavy drizzle', 'drizzle'], 56: ['Freezing drizzle', 'drizzle'], 57: ['Freezing drizzle', 'drizzle'],
    61: ['Light rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'], 66: ['Freezing rain', 'rain'], 67: ['Freezing rain', 'rain'],
    71: ['Light snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow grains', 'snow'],
    80: ['Showers', 'rain'], 81: ['Showers', 'rain'], 82: ['Heavy showers', 'rain'], 85: ['Snow showers', 'snow'], 86: ['Heavy snow showers', 'snow'],
    95: ['Thunderstorm', 'storm'], 96: ['Thunderstorm with hail', 'storm'], 99: ['Thunderstorm with hail', 'storm'],
});

export function weatherView(json, cfg = {}) {
    const c = json?.current;
    if (!c || !Number.isFinite(Number(c.temperature_2m))) return null;
    const code = Number(c.weather_code);
    const [words, icon] = WMO_CODES[code] || ['', 'cloudy'];
    const imperial = cfg.units === 'imperial';
    const r = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
    return {
        place: str(cfg.place, 80), temp: r(c.temperature_2m), feels: r(c.apparent_temperature), humidity: r(c.relative_humidity_2m), wind: r(c.wind_speed_10m),
        unit: imperial ? '°F' : '°C', windUnit: imperial ? 'mph' : 'km/h', words, icon: Number(c.is_day) === 0 && (icon === 'clear' || icon === 'partly') ? `${icon}-night` : icon,
        timeZone: str(json.timezone || cfg.timeZone, 64), at: new Date().toISOString(),
    };
}

export function createWeather({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), ttlMs = 10 * 60_000 } = {}) {
    const cache = memo(now, ttlMs);
    const places = memo(now, 24 * 3600_000);
    return {
        async geocode(name) {
            const q = str(name, 80);
            if (q.length < 2) return [];
            const hit = places.get(q.toLowerCase());
            if (hit) return hit;
            const r = await getJson(fetchImpl, `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name: q, count: '6', language: 'en', format: 'json' })}`);
            if (!r.ok) return [];
            const out = (Array.isArray(r.body?.results) ? r.body.results : []).slice(0, 6).map((p) => ({
                name: str(p.name, 60), label: [p.name, p.admin1, p.country].map((x) => str(x, 40)).filter(Boolean).join(', ').slice(0, 80),
                lat: Math.round(Number(p.latitude) * 10000) / 10000, lon: Math.round(Number(p.longitude) * 10000) / 10000, timeZone: str(p.timezone, 64),
            })).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
            return places.set(q.toLowerCase(), out);
        },
        async current(cfg = {}) {
            const lat = Number(cfg.lat);
            const lon = Number(cfg.lon);
            if (cfg.lat === '' || cfg.lon === '' || !Number.isFinite(lat) || !Number.isFinite(lon)) return { error: 'Pick a place in the overlay settings.' };
            const imperial = cfg.units === 'imperial';
            const k = `${lat},${lon},${imperial ? 'i' : 'm'}`;
            const hit = cache.get(k);
            if (hit) return { ...hit, place: str(cfg.place, 80) };
            const qs = new URLSearchParams({
                latitude: String(lat), longitude: String(lon), current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day',
                timezone: 'auto', temperature_unit: imperial ? 'fahrenheit' : 'celsius', wind_speed_unit: imperial ? 'mph' : 'kmh',
            });
            const r = await getJson(fetchImpl, `https://api.open-meteo.com/v1/forecast?${qs}`);
            const v = r.ok ? weatherView(r.body, cfg) : null;
            if (!v) return { error: 'The weather service did not answer. It tries again in a few minutes.' };
            return cache.set(k, v);
        },
        _cache: cache,
    };
}

// ── Steam ────────────────────────────────────────────────────────────────────────────────

const STEAM_API = 'https://api.steampowered.com';
const STEAM64 = /^7656\d{13}$/;
const ICON = /\/apps\/(\d{1,10})\/([a-f0-9]{40}\.jpg)$/;

/** Achievement icon URL → the overlay's own img/steam-ach/<appid>/<file> path (images.js fetches it), or null. */
export const steamIcon = (url) => { const m = String(url || '').match(ICON); return m ? `img/steam-ach/${m[1]}/${m[2]}` : null; };

export function steamView(player, schema, { recent = 3, appId = '', game = '' } = {}) {
    const list = Array.isArray(player?.achievements) ? player.achievements : [];
    const defs = new Map((schema?.game?.availableGameStats?.achievements || []).map((a) => [a.name, a]));
    const unlocked = list.filter((a) => Number(a.achieved) === 1);
    const mapA = (a) => {
        const d = defs.get(a.apiname) || {};
        return { id: str(a.apiname, 120), name: str(d.displayName || a.name || a.apiname, 120), description: str(d.description || a.description, 200), icon: steamIcon(d.icon), at: Number(a.unlocktime) || 0 };
    };
    return {
        appId: String(appId || ''), game: str(player?.gameName || schema?.game?.gameName || game, 120), total: list.length, unlocked: unlocked.length,
        percent: list.length ? Math.round(unlocked.length / list.length * 1000) / 10 : 0,
        recent: unlocked.sort((a, b) => (Number(b.unlocktime) || 0) - (Number(a.unlocktime) || 0)).slice(0, Math.max(0, Number(recent) || 0)).map(mapA),
        latestAt: unlocked.reduce((m, a) => Math.max(m, Number(a.unlocktime) || 0), 0),
    };
}

export function createSteam({ fetchImpl = (...a) => fetch(...a), getKey = () => process.env.STEAM_API_KEY || '', now = () => Date.now(), ttlMs = 60_000 } = {}) {
    const cache = memo(now, ttlMs);
    const ids = memo(now, 24 * 3600_000);
    const schemas = memo(now, 12 * 3600_000);
    const api = async (path, params) => {
        const key = String(getKey() || '');
        if (!key) return { ok: false, status: 0, body: null, error: 'no_key' };
        return getJson(fetchImpl, `${STEAM_API}${path}?${new URLSearchParams({ ...params, key })}`);
    };
    async function resolve(idOrName) {
        const v = String(idOrName || '').trim();
        if (STEAM64.test(v)) return v;
        if (!/^[A-Za-z0-9_-]{2,32}$/.test(v)) return null;
        const hit = ids.get(v.toLowerCase());
        if (hit !== undefined) return hit;
        const r = await api('/ISteamUser/ResolveVanityURL/v1/', { vanityurl: v });
        const id = r.ok && Number(r.body?.response?.success) === 1 && STEAM64.test(String(r.body.response.steamid)) ? String(r.body.response.steamid) : null;
        return r.ok ? ids.set(v.toLowerCase(), id) : null;
    }
    return {
        available: () => !!getKey(),
        resolve,
        async progress({ steamId, appId = '', recent = 3 } = {}) {
            if (!getKey()) return { error: 'Steam is not set up on this server.' };
            const id = await resolve(steamId);
            if (!id) return { error: 'That Steam profile was not found. Check the Steam ID in the overlay settings.' };
            let app = /^\d{1,10}$/.test(String(appId)) ? String(appId) : '';
            let game = '';
            if (!app) {
                const s = await api('/ISteamUser/GetPlayerSummaries/v2/', { steamids: id });
                const p = s.body?.response?.players?.[0];
                if (!p) return { error: 'Steam did not answer. It tries again in a minute.' };
                if (Number(p.communityvisibilitystate) !== 3) return { error: 'Your Steam profile is private. Set it and your game details to public in Steam.' };
                if (!p.gameid) return { idle: true, error: null, game: '', total: 0, unlocked: 0, percent: 0, recent: [], latestAt: 0 };
                app = String(p.gameid);
                game = str(p.gameextrainfo, 120);
            }
            const k = `${id}:${app}:${recent}`;
            const hit = cache.get(k);
            if (hit) return hit;
            const [pl, sc] = await Promise.all([
                api('/ISteamUserStats/GetPlayerAchievements/v1/', { appid: app, steamid: id, l: 'english' }),
                (async () => { const h = schemas.get(app); if (h) return { ok: true, body: h }; const r = await api('/ISteamUserStats/GetSchemaForGame/v2/', { appid: app, l: 'english' }); if (r.ok) schemas.set(app, r.body); return r; })(),
            ]);
            const ps = pl.body?.playerstats;
            if (!pl.ok || ps?.success === false) {
                const msg = String(ps?.error || '');
                if (/not public|private/i.test(msg)) return { error: 'Your Steam game details are private. Set them to public in Steam.' };
                if (/no stats|stats/i.test(msg) || pl.status === 400) return { ...steamView({ achievements: [] }, sc.body, { recent, appId: app, game }), none: true };
                return { error: 'Steam did not answer. It tries again in a minute.' };
            }
            return cache.set(k, steamView(ps, sc.body, { recent, appId: app, game }));
        },
        async storeInfo(name) {
            const q = str(name, 100);
            if (!q) return null;
            const hit = cache.get(`store:${q.toLowerCase()}`);
            if (hit !== undefined) return hit;
            const s = await getJson(fetchImpl, `https://store.steampowered.com/api/storesearch/?${new URLSearchParams({ term: q, l: 'english', cc: 'US' })}`);
            const items = Array.isArray(s.body?.items) ? s.body.items : [];
            const pick = items.find((i) => String(i.name || '').toLowerCase() === q.toLowerCase()) || items[0];
            if (!pick?.id || !/^\d{1,10}$/.test(String(pick.id))) return cache.set(`store:${q.toLowerCase()}`, null);
            const d = await getJson(fetchImpl, `https://store.steampowered.com/api/appdetails?${new URLSearchParams({ appids: String(pick.id), filters: 'basic', l: 'english' })}`);
            const data = d.body?.[String(pick.id)]?.data || {};
            const short = str(String(data.short_description || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' '), 300);
            return cache.set(`store:${q.toLowerCase()}`, { appId: String(pick.id), name: str(data.name || pick.name, 120), short, url: `https://store.steampowered.com/app/${pick.id}/` });
        },
        _cache: cache,
    };
}

// ── GIPHY ────────────────────────────────────────────────────────────────────────────────

const GIPHY_ID = /^[A-Za-z0-9]{6,40}$/;
export function createGifSearch({ fetchImpl = (...a) => fetch(...a), getKey = () => process.env.GIPHY_API_KEY || '', rand = Math.random, now = () => Date.now() } = {}) {
    const cache = memo(now, 10 * 60_000);
    return {
        available: () => !!getKey(),
        async find(words) {
            const q = str(words, 60).toLowerCase();
            if (!q) return { error: 'empty' };
            const key = String(getKey() || '');
            if (!key) return { error: 'GIF search is not set up on this server.' };
            let list = cache.get(q);
            if (!list) {
                const r = await getJson(fetchImpl, `https://api.giphy.com/v1/gifs/search?${new URLSearchParams({ api_key: key, q, limit: '10', rating: 'g', lang: 'en' })}`);
                if (!r.ok) return { error: 'GIPHY did not answer.' };
                list = (Array.isArray(r.body?.data) ? r.body.data : []).filter((g) => GIPHY_ID.test(String(g?.id || '')) && g.rating === 'g' && g.images?.fixed_height)
                    .map((g) => ({ id: String(g.id), file: g.images.fixed_height.webp ? '200.webp' : '200.gif', title: str(g.title, 120) }));
                cache.set(q, list);
            }
            if (!list.length) return { error: 'none' };
            return list[Math.min(list.length - 1, Math.floor(Number(rand()) * list.length))];
        },
    };
}

export default { createWeather, weatherView, WMO_CODES, createSteam, steamView, steamIcon, createGifSearch };
