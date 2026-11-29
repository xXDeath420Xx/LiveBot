import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWeather, weatherView, WMO_CODES, createSteam, steamView, steamIcon, createGifSearch } from '../core/stream-bot/media/sources.js';

/*
 * Wave D outside data with a fake fetch (no network): Open-Meteo weather and places (#30), the Steam Web API and store (#37), GIPHY (#29).
 * Keys come from the getKey function and never appear in an error or a view.
 */
function fakeFetch(route) {
    const calls = [];
    const fn = async (url) => {
        calls.push(String(url));
        const a = route(new URL(String(url)));
        if (a instanceof Error) throw a;
        return { ok: (a.status || 200) < 400, status: a.status || 200, json: async () => a.body };
    };
    fn.calls = calls;
    return fn;
}
const FORECAST = { timezone: 'Europe/London', current: { temperature_2m: 4.7, apparent_temperature: 2.2, relative_humidity_2m: 81, weather_code: 63, wind_speed_10m: 12.4, is_day: 1 } };

test('weather: places from Open-Meteo geocoding, the current weather in °C or °F, cached ten minutes, plain words and an icon name', async () => {
    let t = 0;
    const f = fakeFetch((u) => {
        if (u.hostname === 'geocoding-api.open-meteo.com') return { body: { results: [{ name: 'Springfield', admin1: 'Missouri', country: 'United States', latitude: 37.21533, longitude: -93.29824, timezone: 'America/Chicago' }, { name: 'Nowhere', latitude: 'x' }] } };
        if (u.hostname === 'api.open-meteo.com') return { body: FORECAST };
        return { status: 404, body: {} };
    });
    const w = createWeather({ fetchImpl: f, now: () => t });
    const places = await w.geocode('Springfield');
    assert.deepEqual(places, [{ name: 'Springfield', label: 'Springfield, Missouri, United States', lat: 37.2153, lon: -93.2982, timeZone: 'America/Chicago' }], 'bad rows dropped');
    const gu = new URL(f.calls[0]);
    assert.equal(gu.pathname, '/v1/search');
    assert.equal(gu.searchParams.get('name'), 'Springfield');
    assert.deepEqual(await w.geocode('x'), [], 'too short: no call');

    const now = await w.current({ lat: 51.5, lon: -0.12, place: 'London', units: 'metric' });
    assert.deepEqual({ temp: now.temp, feels: now.feels, humidity: now.humidity, wind: now.wind, unit: now.unit, windUnit: now.windUnit, words: now.words, icon: now.icon, place: now.place, timeZone: now.timeZone },
        { temp: 5, feels: 2, humidity: 81, wind: 12, unit: '°C', windUnit: 'km/h', words: 'Rain', icon: 'rain', place: 'London', timeZone: 'Europe/London' });
    const fu = new URL(f.calls[f.calls.length - 1]);
    assert.equal(fu.hostname, 'api.open-meteo.com');
    assert.equal(fu.searchParams.get('temperature_unit'), 'celsius');
    assert.match(fu.searchParams.get('current'), /weather_code/);
    assert.equal(fu.searchParams.get('apikey'), null, 'no key: Open-Meteo is free');
    const before = f.calls.length;
    await w.current({ lat: 51.5, lon: -0.12, place: 'London' });
    assert.equal(f.calls.length, before, 'cached');
    t += 11 * 60_000;
    const imp = await w.current({ lat: 51.5, lon: -0.12, units: 'imperial' });
    assert.equal(imp.unit, '°F');
    assert.equal(new URL(f.calls[f.calls.length - 1]).searchParams.get('wind_speed_unit'), 'mph');
    assert.match((await w.current({ lat: '', lon: '' })).error, /Pick a place/);

    const down = createWeather({ fetchImpl: fakeFetch(() => new Error('ECONNRESET')) });
    assert.match((await down.current({ lat: 1, lon: 2 })).error, /did not answer/);
    assert.deepEqual(await down.geocode('London'), []);
    assert.equal(weatherView({ current: { temperature_2m: 1, weather_code: 0, is_day: 0 } }).icon, 'clear-night');
    assert.equal(weatherView({}), null);
    assert.ok(Object.values(WMO_CODES).every(([words, icon]) => words && ['clear', 'partly', 'cloudy', 'fog', 'drizzle', 'rain', 'snow', 'storm'].includes(icon)));
});

const SCHEMA = { game: { gameName: 'Maple Quest', availableGameStats: { achievements: [
    { name: 'FIRST', displayName: 'First steps', description: 'Finish the first level.', icon: 'https://steamcdn-a.akamaihd.net/steamcommunity/public/images/apps/440/0123456789abcdef0123456789abcdef01234567.jpg' },
    { name: 'BOSS', displayName: 'Boss down', description: 'Beat the boss.', icon: 'https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/440/fedcba9876543210fedcba9876543210fedcba98.jpg' },
    { name: 'ALL', displayName: 'Everything', description: '', icon: 'https://evil.example/a.jpg' }] } } };
const PLAYER = { playerstats: { steamID: '76561198000000001', gameName: 'Maple Quest', success: true, achievements: [
    { apiname: 'FIRST', achieved: 1, unlocktime: 1000 }, { apiname: 'BOSS', achieved: 1, unlocktime: 2000 }, { apiname: 'ALL', achieved: 0, unlocktime: 0 }] } };

test('Steam: a profile name is resolved, the game being played is followed, achievements with names and our own icon paths; the key stays out of views', async () => {
    let visible = 3;
    let playing = '440';
    const f = fakeFetch((u) => {
        if (u.pathname.includes('ResolveVanityURL')) return { body: { response: u.searchParams.get('vanityurl') === 'maplehollow' ? { success: 1, steamid: '76561198000000001' } : { success: 42 } } };
        if (u.pathname.includes('GetPlayerSummaries')) return { body: { response: { players: [{ steamid: '76561198000000001', communityvisibilitystate: visible, gameid: playing || undefined, gameextrainfo: playing ? 'Maple Quest' : undefined }] } } };
        if (u.pathname.includes('GetPlayerAchievements')) return { body: PLAYER };
        if (u.pathname.includes('GetSchemaForGame')) return { body: SCHEMA };
        return { status: 404, body: {} };
    });
    const s = createSteam({ fetchImpl: f, getKey: () => 'SECRETKEY0123456789', now: () => 0 });
    assert.equal(s.available(), true);
    assert.equal(await s.resolve('76561198000000001'), '76561198000000001', 'a Steam ID needs no call');
    assert.equal(await s.resolve('maplehollow'), '76561198000000001');
    assert.equal(await s.resolve('nobody'), null);
    const p = await s.progress({ steamId: 'maplehollow', recent: 2 });
    assert.equal(p.game, 'Maple Quest');
    assert.equal(p.appId, '440');
    assert.deepEqual([p.total, p.unlocked, p.percent], [3, 2, 66.7]);
    assert.deepEqual(p.recent.map((a) => a.name), ['Boss down', 'First steps'], 'newest first');
    assert.equal(p.recent[0].icon, 'img/steam-ach/440/fedcba9876543210fedcba9876543210fedcba98.jpg');
    assert.equal(p.latestAt, 2000);
    assert.doesNotMatch(JSON.stringify(p), /SECRETKEY/);
    const achUrl = new URL(f.calls.find((c) => c.includes('GetPlayerAchievements')));
    assert.equal(achUrl.searchParams.get('appid'), '440');
    assert.equal(achUrl.searchParams.get('key'), 'SECRETKEY0123456789', 'the key goes only to api.steampowered.com');
    assert.ok(f.calls.every((c) => !c.includes('SECRETKEY') || new URL(c).hostname === 'api.steampowered.com'));

    playing = '';
    assert.equal((await s.progress({ steamId: '76561198000000002' })).idle, true, 'not in a game');
    visible = 1;
    assert.match((await s.progress({ steamId: '76561198000000003' })).error, /private/);
    assert.match((await s.progress({ steamId: 'nobody' })).error, /not found/);
    assert.equal((await s.progress({ steamId: '76561198000000004', appId: '440', recent: 0 })).recent.length, 0, 'a fixed game needs no summary');

    const none = createSteam({ fetchImpl: f, getKey: () => '' });
    assert.equal(none.available(), false);
    assert.match((await none.progress({ steamId: 'x' })).error, /not set up/);
    assert.equal(steamIcon('https://evil.example/apps/1/0123456789abcdef0123456789abcdef01234567.jpg'), 'img/steam-ach/1/0123456789abcdef0123456789abcdef01234567.jpg', 'only the file name is kept; images.js fetches it from Steam');
    assert.equal(steamIcon('https://x/y.png'), null);
    assert.equal(steamView({ achievements: [] }, null).percent, 0);
});

test('Steam store line for !gameinfo: the exact name first, a short plain description and the store link (no key)', async () => {
    const f = fakeFetch((u) => {
        if (u.pathname === '/api/storesearch/') return { body: { items: [{ id: 1, name: 'Terraria: Otherworld' }, { id: 105600, name: 'Terraria' }] } };
        if (u.pathname === '/api/appdetails') return { body: { 105600: { success: true, data: { name: 'Terraria', short_description: 'Dig, fight, explore, <b>build</b>! &quot;Nothing&quot; is impossible.' } } } };
        return { status: 404, body: {} };
    });
    const s = createSteam({ fetchImpl: f, getKey: () => '' });
    const r = await s.storeInfo('Terraria');
    assert.deepEqual(r, { appId: '105600', name: 'Terraria', short: 'Dig, fight, explore, build ! Nothing is impossible.', url: 'https://store.steampowered.com/app/105600/' });
    assert.ok(f.calls.every((c) => new URL(c).hostname === 'store.steampowered.com' && !/key=/.test(c)));
    const empty = createSteam({ fetchImpl: fakeFetch(() => ({ body: { items: [] } })), getKey: () => '' });
    assert.equal(await empty.storeInfo('Just Chatting'), null);
});

test('GIPHY: rated G only, a random one of the first ten, cached per search; no key means "not set up"', async () => {
    const f = fakeFetch(() => ({ body: { data: [
        { id: 'AbCdEf123', rating: 'g', title: 'Happy dance', images: { fixed_height: { webp: 'https://media1.giphy.com/x.webp', url: 'u' } } },
        { id: 'ZzZzZz999', rating: 'pg-13', title: 'Nope', images: { fixed_height: { url: 'u' } } },
        { id: 'GifOnly77', rating: 'g', title: 'Gif only', images: { fixed_height: { url: 'u' } } },
        { id: 'bad id', rating: 'g', images: { fixed_height: {} } }] } }));
    const g = createGifSearch({ fetchImpl: f, getKey: () => 'GIPHYKEY', rand: () => 0 });
    assert.deepEqual(await g.find('Happy Dance'), { id: 'AbCdEf123', file: '200.webp', title: 'Happy dance' });
    const u = new URL(f.calls[0]);
    assert.equal(u.searchParams.get('rating'), 'g');
    assert.equal(u.searchParams.get('q'), 'happy dance');
    const g2 = createGifSearch({ fetchImpl: f, getKey: () => 'GIPHYKEY', rand: () => 0.99 });
    assert.deepEqual(await g2.find('happy dance'), { id: 'GifOnly77', file: '200.gif', title: 'Gif only' }, 'the pg-13 one is never picked');
    await g.find('happy dance');
    assert.equal(f.calls.length, 2, 'the first search is cached');
    assert.match((await createGifSearch({ fetchImpl: f, getKey: () => '' }).find('cat')).error, /not set up/);
    assert.equal((await createGifSearch({ fetchImpl: fakeFetch(() => ({ body: { data: [] } })), getKey: () => 'k' }).find('cat')).error, 'none');
});
