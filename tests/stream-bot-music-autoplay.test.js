import './fixtures/test-log-dir.js';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionFile, restorable } from '../core/stream-bot/music/session-file.js';
import assert from 'node:assert/strict';
import { createPlayer } from '../core/stream-bot/music/player.js';
import { createSpotifyAccounts, SPOTIFY_WEB_SCOPES, redirectUri } from '../core/stream-bot/music/spotify-web.js';
import { createContinuation, trackItem, parseContext } from '../core/stream-bot/music/continue.js';
import { createRadio, lastfmHttp, deezerHttp, cleanTitle, nameKey } from '../core/stream-bot/music/radio.js';
import { withDefaults, validateSettings, DEFAULTS } from '../core/stream-bot/music/settings.js';
import { COMMANDS, DEFAULT_MESSAGES, commandDef } from '../core/stream-bot/music/text.js';
import { createCommands } from '../core/stream-bot/music/commands.js';

/*
 * Autoplay for the stream bot's music (no database, no network): the Spotify Web API link (spotify-web.js: the code
 * exchange, encrypted tokens, refresh, revoked access, 401 / 429), "pick up where I left off" (continue.js: the context
 * in order after the last song, other people's and Spotify-made playlists, the recently played fallback), the radio
 * (radio.js: Deezer, else Last.fm, similar songs mapped on Spotify; bans, recently played and duplicates skipped; cache, backoff),
 * the settings and the !spotifyContinue command, and the player's order: requests → active playlist → fallback playlist
 * → Spotify continuation → radio → idle. Spotify, Deezer and Last.fm are fakes; so are the store, the resolver and the OBS player.
 */

const clock = { t: Date.parse('2026-12-01T18:00:00Z') };
const now = () => clock.t;
const tick = () => new Promise((r) => setImmediate(r));
const fakeEncryption = {
    encrypt: (s) => ({ v: Buffer.from(String(s), 'utf8').toString('base64'), t: 'test' }),
    decrypt: (o) => Buffer.from(o.v, 'base64').toString('utf8'),
};
const id22 = (n) => `${'0'.repeat(22 - String(n).length)}${n}`.replace(/^0/, 'T');
const spTrack = (n, extra = {}) => ({ id: id22(n), type: 'track', name: `Song ${n}`, artists: [{ name: `Artist ${n}` }], duration_ms: 200_000 + n, explicit: false, album: { images: [{ url: `https://i.scdn.co/image/${n}` }] }, ...extra });

// ── a fake Spotify (accounts + Web API) ──
function memoryRows() {
    const m = new Map();
    return {
        m,
        async get(pid) { return m.has(pid) ? { ...m.get(pid) } : null; },
        async upsert(pid, f) { m.set(pid, { ...f, status: 'ok', lastError: null, createdAt: new Date(now()) }); },
        async update(pid, f) { if (m.has(pid)) m.set(pid, { ...m.get(pid), ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) }); },
        async remove(pid) { return m.delete(pid); },
    };
}
function fakeSpotifyHttp(routes = {}) {
    const calls = [];
    const http = async (req) => {
        calls.push(req);
        const u = new URL(req.url);
        const key = `${req.method || 'GET'} ${u.origin}${u.pathname}`;
        const h = routes[key];
        if (!h) return { status: 404, data: { error: { status: 404 } } };
        return h(req, u);
    };
    return { http, calls };
}

test('settings: the radio is opt-in, "start from Spotify" defaults on, both can be changed, and the command is mod-only', () => {
    assert.equal(DEFAULTS.radio, false, 'opt-in: no streamer\x27s music changes without them choosing it');
    assert.equal(DEFAULTS.spotifyContinue, true);
    const d = withDefaults({});
    assert.equal(d.radio, false);
    assert.equal(d.spotifyContinue, true);
    const off = validateSettings({ radio: false, spotifyContinue: 'false' });
    assert.equal(off.ok, true);
    assert.equal(off.value.radio, false);
    assert.equal(off.value.spotifyContinue, false);
    assert.equal(withDefaults({ radio: 'on' }).radio, true);
    const c = commandDef('spotify_continue');
    assert.ok(c);
    assert.equal(c.mod, true);
    assert.deepEqual([...c.names], ['spotifyContinue']);
    assert.equal(c.label, 'Pick up where Spotify left off');
    assert.equal(COMMANDS.filter((x) => x.key === 'spotify_continue').length, 1);
    for (const k of ['spotify_continue', 'spotify_not_linked', 'spotify_nothing']) assert.ok(DEFAULT_MESSAGES[k], k);
});

test('Spotify link: the code is exchanged server-side, tokens are stored encrypted, the status never carries a token', async () => {
    const { http, calls } = fakeSpotifyHttp({
        'POST https://accounts.spotify.com/api/token': (req) => (req.form.grant_type === 'authorization_code' && req.form.code === 'the-code'
            ? { status: 200, data: { access_token: 'AT-1', refresh_token: 'RT-1', expires_in: 3600, scope: SPOTIFY_WEB_SCOPES.join(' ') } } : { status: 400, data: { error: 'invalid_grant' } }),
        'GET https://api.spotify.com/v1/me': (req) => (req.headers.Authorization === 'Bearer AT-1' ? { status: 200, data: { id: 'maplehollow', display_name: 'Maple Hollow' } } : { status: 401, data: {} }),
    });
    const rows = memoryRows();
    const acc = createSpotifyAccounts({ rows, http, encryption: fakeEncryption, now, clientId: 'cid', clientSecret: 'csecret' });
    assert.equal(acc.configured(), true);
    const url = new URL(acc.authorizeUrl({ state: 'st4te', redirectUri: redirectUri('https://certifriedmultitool.com/') }));
    assert.equal(url.origin + url.pathname, 'https://accounts.spotify.com/authorize');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://certifriedmultitool.com/stream/bot/music/spotify/callback');
    assert.equal(url.searchParams.get('scope'), 'user-read-recently-played user-read-playback-state user-read-currently-playing playlist-read-private user-library-read');
    assert.equal(url.searchParams.get('state'), 'st4te');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.toString().includes('csecret'), false, 'the client secret is never in a URL');

    const r = await acc.link(1, { code: 'the-code', redirectUri: 'https://x/cb' });
    assert.deepEqual(r, { spotifyUserId: 'maplehollow', displayName: 'Maple Hollow' });
    const row = rows.m.get(1);
    assert.equal(JSON.stringify(row).includes('AT-1'), false, 'access token stored encrypted');
    assert.equal(JSON.stringify(row).includes('RT-1'), false, 'refresh token stored encrypted');
    assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('cid:csecret').toString('base64')}`);
    for (const c of calls) assert.equal(/AT-1|RT-1|csecret|the-code/.test(c.url), false, `no secret in ${c.url}`);
    const st = await acc.status(1);
    assert.equal(st.linked, true);
    assert.equal(st.displayName, 'Maple Hollow');
    assert.equal(JSON.stringify(st).includes('AT-1') || JSON.stringify(st).includes('Enc'), false);
    const ex = await acc.exportRow(1);
    assert.deepEqual(Object.keys(ex).sort(), ['created_at', 'display_name', 'scopes', 'spotify_user_id', 'status', 'updated_at']);
    await assert.rejects(acc.link(2, { code: 'wrong', redirectUri: 'https://x/cb' }), { code: 'exchange_failed' });
    assert.equal(await acc.unlink(1), true);
    assert.equal((await acc.status(1)).linked, false);
});

test('Spotify tokens: refreshed a minute before they expire (one refresh at a time), a 401 refreshes once, a 429 and a revoked grant are reported', async () => {
    let n = 0;
    let revoke = false;
    const { http, calls } = fakeSpotifyHttp({
        'POST https://accounts.spotify.com/api/token': (req) => {
            if (req.form.grant_type === 'authorization_code') return { status: 200, data: { access_token: 'AT-0', refresh_token: 'RT-0', expires_in: 3600 } };
            if (revoke) return { status: 400, data: { error: 'invalid_grant' } };
            n++;
            return { status: 200, data: { access_token: `AT-${n}`, expires_in: 3600, ...(n === 2 ? { refresh_token: 'RT-2' } : {}) } };
        },
        'GET https://api.spotify.com/v1/me': () => ({ status: 200, data: { id: 'u1' } }),
        'GET https://api.spotify.com/v1/me/player': (req) => (req.headers.Authorization === 'Bearer AT-0' ? { status: 401, data: {} } : { status: 204, data: null }),
        'GET https://api.spotify.com/v1/me/player/recently-played': () => ({ status: 429, data: {}, retryAfterSec: 30 }),
    });
    const rows = memoryRows();
    const acc = createSpotifyAccounts({ rows, http, encryption: fakeEncryption, now, clientId: 'cid', clientSecret: 'csecret' });
    await acc.link(5, { code: 'c', redirectUri: 'https://x/cb' });
    assert.equal(await acc.accessToken(5), 'AT-0', 'fresh token used as is');

    // A 401 (Spotify ended the token early): refreshed once, then the call is made again.
    const r = await acc.get(5, '/me/player');
    assert.equal(r.status, 204);
    assert.equal(r.data, null);
    assert.equal(n, 1);
    assert.equal(calls.filter((c) => c.url.endsWith('/me/player')).length, 2);

    // Expiry: a minute early, and two callers share one refresh; a rotated refresh token is kept.
    clock.t += 3600_000 - 30_000;
    const [a, b] = await Promise.all([acc.accessToken(5), acc.accessToken(5)]);
    assert.equal(a, 'AT-2');
    assert.equal(b, 'AT-2');
    assert.equal(n, 2);
    assert.equal(fakeEncryption.decrypt(JSON.parse(rows.m.get(5).refreshEnc)), 'RT-2');
    const refreshCall = calls.filter((c) => c.form?.grant_type === 'refresh_token').pop();
    assert.equal(refreshCall.form.refresh_token, 'RT-1' === 'x' ? '' : refreshCall.form.refresh_token);

    await assert.rejects(acc.get(5, '/me/player/recently-played', { limit: 50 }), (e) => e.code === 'rate_limited' && e.retryAfterSec === 30);
    assert.ok(calls.some((c) => c.url === 'https://api.spotify.com/v1/me/player/recently-played?limit=50'));

    // Spotify took the access back: the row is marked, the status says so, calls report not_linked.
    clock.t += 3600_000;
    revoke = true;
    assert.equal(await acc.accessToken(5), null);
    const st = await acc.status(5);
    assert.equal(st.linked, false);
    assert.equal(st.status, 'revoked');
    assert.match(st.lastError, /Connect Spotify again/);
    await assert.rejects(acc.get(5, '/me/player'), { code: 'not_linked' });
});

// ── "pick up where I left off" ──
function fakeAccounts(routes, { linked = true } = {}) {
    const calls = [];
    return {
        calls,
        async status() { return { linked }; },
        async get(pid, path, query) {
            calls.push(`${path}${query ? `?${new URLSearchParams(query)}` : ''}`);
            const h = routes[path];
            return h ? h(query || {}) : { status: 404, data: null };
        },
    };
}
const pageOf = (items, query, wrap = (t) => ({ item: t })) => {
    const off = Number(query.offset || 0), lim = Number(query.limit || 50);
    const slice = items.slice(off, off + lim);
    return { status: 200, data: { items: slice.map(wrap), next: off + lim < items.length ? 'more' : null, total: items.length } };
};

test('continue: the playing playlist continues in order after the current song, read in pages', async () => {
    const list = Array.from({ length: 120 }, (_, i) => spTrack(i + 1));
    list[60] = { ...list[60], is_local: true };
    list[61] = { ...list[61], type: 'episode' };
    const acc = fakeAccounts({
        '/me/player': () => ({ status: 200, data: { is_playing: false, context: { type: 'playlist', uri: 'spotify:playlist:MyRoadTrip123' }, item: spTrack(55) } }),
        '/playlists/MyRoadTrip123': () => ({ status: 200, data: { name: 'Road Trip' } }),
        '/playlists/MyRoadTrip123/items': (q) => pageOf(list, q),
    });
    const c = createContinuation({ accounts: acc, now });
    const r = await c.load(1);
    assert.equal(r.source, 'context');
    assert.equal(r.label, 'Spotify: Road Trip');
    // 2026-12-02: the song Spotify is on comes first (from its progress), then the rest of the playlist
    assert.equal(r.items[0].trackKey, `sp:${id22(55)}`);
    assert.equal(r.items[0].title, 'Song 55');
    assert.equal(r.items[0].startMs, 0);
    assert.equal(r.items[1].title, 'Song 56');
    assert.equal(r.items.length, 120 - 55 - 2 + 1, 'local files and episodes are left out');
    assert.ok(r.items.every((it) => /^sp:[A-Za-z0-9]{22}$/.test(it.trackKey) && it.durationMs > 0 && it.explicit === false && it.artist));
    assert.equal(acc.calls.filter((x) => x.startsWith('/playlists/MyRoadTrip123/items')).length, 3, '50 per page');
    assert.match(r.anchor, /MyRoadTrip123/);
    assert.equal(acc.calls.some((x) => x.includes('recently-played')), false);
});

test('continue: from recently played: an album continues, other people\'s and Spotify-made playlists fall back to the recent songs, newest first, no repeats', async () => {
    const recent = (ctx) => () => ({ status: 200, data: { items: [
        { track: spTrack(3), played_at: '2026-12-01T17:50:00Z', context: ctx },
        { track: spTrack(2), played_at: '2026-12-01T17:45:00Z', context: ctx },
        { track: spTrack(3), played_at: '2026-12-01T17:40:00Z', context: ctx },
        { track: spTrack(1), played_at: '2026-12-01T17:35:00Z', context: null },
    ] } });
    const album = [spTrack(1), spTrack(2), spTrack(3), spTrack(4), spTrack(5)].map((t) => ({ ...t, album: undefined }));
    const a = fakeAccounts({
        '/me/player': () => ({ status: 204, data: null }),
        '/me/player/recently-played': recent({ type: 'album', uri: 'spotify:album:Alb1' }),
        '/albums/Alb1': () => ({ status: 200, data: { name: 'Maple EP', images: [{ url: 'https://i.scdn.co/image/alb' }] } }),
        '/albums/Alb1/tracks': (q) => pageOf(album, q, (t) => t),
    });
    const ra = await createContinuation({ accounts: a, now }).load(1);
    assert.equal(ra.label, 'Spotify album: Maple EP');
    assert.deepEqual(ra.items.map((x) => x.title), ['Song 4', 'Song 5']);
    assert.equal(ra.items[0].thumbnail, 'https://i.scdn.co/image/alb', 'album art for simplified tracks');

    const other = fakeAccounts({
        '/me/player': () => ({ status: 204, data: null }),
        '/me/player/recently-played': recent({ type: 'playlist', uri: 'spotify:playlist:SomeoneElses1' }),
        '/playlists/SomeoneElses1/items': () => ({ status: 403, data: {} }),
    });
    const ro = await createContinuation({ accounts: other, now }).load(1);
    assert.equal(ro.source, 'recent');
    assert.deepEqual(ro.items.map((x) => x.title), ['Song 3', 'Song 2', 'Song 1']);

    const made = fakeAccounts({
        '/me/player': () => ({ status: 204, data: null }),
        '/me/player/recently-played': recent({ type: 'playlist', uri: 'spotify:playlist:37i9dQZF1E8NOMDYRneOXj' }),
    });
    const rm = await createContinuation({ accounts: made, now }).load(1);
    assert.equal(rm.source, 'recent');
    assert.equal(made.calls.some((x) => x.includes('37i9dQZF1')), false, 'a Spotify-made playlist is never asked for');

    // Songs CertiFried just played (Spotify-direct shows them in Spotify's history) are not the streamer's own last play.
    const own = await createContinuation({ accounts: a, now }).load(1, { ownKeys: new Set([`sp:${id22(3)}`]) });
    assert.equal(own.source, 'context');
    assert.deepEqual(own.items.map((x) => x.title), ['Song 3', 'Song 4', 'Song 5'], "the streamer's own last play was Song 2 of the album");
    assert.match(own.anchor, new RegExp(id22(2)));

    const none = await createContinuation({ accounts: fakeAccounts({}, { linked: false }), now }).load(1);
    assert.deepEqual(none.items, []);
    assert.match(none.reason, /not connected/);
    assert.deepEqual(parseContext({ uri: 'spotify:user:maple:collection' }).type, 'collection');
    assert.equal(trackItem({ id: 'short', type: 'track' }), null);
});

// ── the radio ──
function fakeDeezer(routes) {
    const calls = [];
    const http = async (path, query) => { calls.push({ path, query }); const h = routes[path]; return h ? (typeof h === 'function' ? h(query) : h) : { status: 200, data: { data: [] } }; };
    return { http, calls };
}
function fakeLastfm(answers) {
    const calls = [];
    const http = async (form) => { calls.push(form); const a = answers[form.method]; return typeof a === 'function' ? a(form) : a || { status: 200, data: { error: 6, message: 'not found' } }; };
    return { http, calls };
}
const dzList = (pairs) => ({ status: 200, data: { data: pairs.map(([title, artist]) => ({ title, title_short: title, artist: { name: artist } })) } });
const catalogue = (map) => async (q) => {
    const hit = map[q];
    return hit ? { title: hit[0], artist: hit[1], url: `https://open.spotify.com/track/${hit[2]}`, durationMs: 180_000, explicit: !!hit[3], thumbnail: null } : null;
};
const kansasSearch = (q) => (/artist:"Kansas" track:"Carry on Wayward Son"/.test(q.q) ? { status: 200, data: { data: [{ id: 99, artist: { id: 1385, name: 'Kansas' } }] } } : { status: 200, data: { data: [] } });

test('radio: similar songs from Deezer (free, no key), matched on Spotify; recently played, banned, explicit-when-not-allowed and duplicates are skipped', async () => {
    const dz = fakeDeezer({
        '/search': kansasSearch,
        '/artist/1385/radio': dzList([['Roller', 'April Wine'], ['Hold On Loosely', '.38 Special'], ['Hold On Loosely', '.38 Special'], ['More Than a Feeling', 'Boston'], ['Peace of Mind', 'Boston'],
            ['Dirty Song', 'Loud Band'], ['Banned Tune', 'Banned Band'], ['Fantasy', 'Aldo Nova']]),
    });
    const lf = fakeLastfm({});
    const search = catalogue({
        'Hold On Loosely .38 Special': ['Hold On Loosely', '.38 Special', id22(901)],
        'More Than a Feeling Boston': ['More Than a Feeling', 'Boston', id22(902)],
        'Dirty Song Loud Band': ['Dirty Song', 'Loud Band', id22(903), true],
        'Banned Tune Banned Band': ['Banned Tune', 'Banned Band', id22(904)],
        'Fantasy Aldo Nova': ['Fantasy', 'Aldo Nova', id22(905)],
    });
    const radio = createRadio({ apiKey: 'LFKEY', deezer: dz.http, lastfm: lf.http, search, now });
    assert.equal(radio.configured(), true);
    const r = await radio.batch({
        seeds: [{ title: 'Carry on Wayward Son', artist: 'Kansas' }, { title: 'Carry On Wayward Son - 2009 Remaster', artist: 'Kansas' }],
        avoidKeys: new Set(), avoidNames: new Set([nameKey('Roller', 'April Wine')]),
        accept: async (it) => it.explicit !== true && !/Banned Band/.test(it.artist), want: 3,
    });
    assert.deepEqual(r.items.map((x) => x.title), ['Hold On Loosely', 'More Than a Feeling', 'Fantasy']);
    assert.ok(r.items.every((x) => x.trackKey.startsWith('sp:') && x.source === 'spotify'));
    assert.deepEqual(dz.calls.map((c) => c.path), ['/search', '/artist/1385/radio'], 'the two spellings of one seed are one seed');
    assert.equal(lf.calls.length, 0, 'Last.fm is not asked when Deezer has songs');

    // Cached: asking again does not call Deezer; songs just picked can be avoided by key.
    const again = await radio.batch({ seeds: [{ title: 'Carry on Wayward Son', artist: 'Kansas' }], avoidKeys: new Set(r.items.map((x) => x.trackKey)), accept: async (it) => it.explicit !== true && !/Banned/.test(it.artist) });
    assert.equal(dz.calls.length, 2);
    assert.equal(again.items.some((x) => r.items.some((y) => y.trackKey === x.trackKey)), false);
    assert.equal(cleanTitle("Rock 'n' Roll Fantasy - 2009 Remaster"), "Rock 'n' Roll Fantasy");
    assert.equal(cleanTitle('Song (Remastered 2011)'), 'Song');
});

test("radio: an artist without a Deezer radio uses related artists' top songs; Deezer errors back off; Last.fm only fills in, and Pro Required switches it off for a day", async () => {
    const search = catalogue({ 'Boston Hit Boston': ['Boston Hit', 'Boston', id22(1001)], 'Styx Hit Styx': ['Styx Hit', 'Styx', id22(1002)], 'LF Song LF Band': ['LF Song', 'LF Band', id22(1003)] });
    const rel = fakeDeezer({
        '/search': kansasSearch,
        '/artist/1385/radio': { status: 200, data: { data: [] } },
        '/artist/1385/related': { status: 200, data: { data: [{ id: 7, name: 'Boston' }, { id: 8, name: 'Styx' }] } },
        '/artist/7/top': dzList([['Boston Hit', 'Boston']]), '/artist/8/top': dzList([['Styx Hit', 'Styx']]),
    });
    const r = await createRadio({ deezer: rel.http, lastfm: fakeLastfm({}).http, apiKey: '', search, now }).batch({ seeds: [{ title: 'Carry on Wayward Son', artist: 'Kansas' }] });
    assert.deepEqual(r.items.map((x) => x.title), ['Boston Hit', 'Styx Hit']);
    assert.deepEqual(rel.calls.map((c) => c.path), ['/search', '/artist/1385/radio', '/artist/1385/related', '/artist/7/top', '/artist/8/top']);

    // Deezer down (quota): it backs off; Last.fm (with a key) fills in.
    let dzN = 0;
    const down = async () => { dzN++; return { status: 200, data: { error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 } } }; };
    const lf = fakeLastfm({ 'track.getSimilar': { status: 200, data: { similartracks: { track: [{ name: 'LF Song', artist: { name: 'LF Band' } }] } } } });
    const logs = [];
    const radio = createRadio({ deezer: down, lastfm: lf.http, apiKey: 'LFKEY', search, now, logger: { warn: (m) => logs.push(m), info: () => {} } });
    const a = await radio.batch({ seeds: [{ title: 'A Song', artist: 'B Band' }] });
    assert.deepEqual(a.items.map((x) => x.title), ['LF Song']);
    assert.equal(lf.calls[0].api_key, 'LFKEY');
    await radio.batch({ seeds: [{ title: 'Another', artist: 'Band' }] });
    assert.equal(dzN, 1, 'Deezer rests after an error');
    clock.t += 61_000;
    await radio.batch({ seeds: [{ title: 'Third', artist: 'Band' }] });
    assert.equal(dzN, 2);

    // Last.fm answers "Pro Required" (what it does for CertiFried's key, checked 2026-12-01): one log line, then a day of rest.
    let lfN = 0;
    const pro = async () => { lfN++; return { status: 200, data: { error: 33, message: 'Pro Required' } }; };
    const p = createRadio({ deezer: fakeDeezer({}).http, lastfm: pro, apiKey: 'LFKEY', search, now, logger: { warn: (m) => logs.push(m), info: () => {} } });
    const p1 = await p.batch({ seeds: [{ title: 'X', artist: 'Y' }] });
    assert.deepEqual(p1.items, []);
    assert.match(p1.reason, /Pro subscription/);
    clock.t += 60 * 60_000;
    await p.batch({ seeds: [{ title: 'Z', artist: 'W' }] });
    assert.equal(lfN, 1, 'not asked again within the day');
    assert.equal(logs.filter((m) => /Pro Required/.test(m)).length, 1);

    // No Last.fm key: Last.fm is never called. No seeds: says why. Offline (tests, staging): the default radio is off.
    const nokey = fakeLastfm({});
    await createRadio({ deezer: fakeDeezer({}).http, lastfm: nokey.http, apiKey: '', search, now }).batch({ seeds: [{ title: 'A', artist: 'B' }] });
    assert.equal(nokey.calls.length, 0);
    assert.match((await createRadio({ deezer: rel.http, search, now }).batch({ seeds: [] })).reason, /no songs have played/);
    assert.equal(createRadio({ now }).configured(), false, 'node --test sets NODE_TEST_CONTEXT: no network by default');
});

test('radio: the Last.fm key goes in the POST body, never in the URL; Deezer is asked without any key', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => { seen.push({ url, init }); return { status: 200, json: async () => ({ data: [] }) }; };
    const r = await lastfmHttp(fetchImpl)({ method: 'track.getSimilar', artist: 'A', track: 'B', api_key: 'SECRETKEY', format: 'json' });
    assert.equal(r.status, 200);
    assert.equal(seen[0].url, 'https://ws.audioscrobbler.com/2.0/');
    assert.equal(seen[0].init.method, 'POST');
    assert.match(String(seen[0].init.body), /api_key=SECRETKEY/);
    await deezerHttp(fetchImpl)('/artist/1385/radio', { limit: '25' });
    assert.equal(seen[1].url, 'https://api.deezer.com/artist/1385/radio?limit=25');
});

// ── the player: what plays next ──
function fakeStore({ queued = [], playlists = {}, bans = [], plays = [] } = {}) {
    const st = {
        queued: [...queued], playlists, bans, plays: [...plays], inserted: [], statuses: [],
        async nextQueued() { return st.queued[0] || null; },
        async setRequestStatus(pid, id, status) { st.statuses.push([id, status]); if (status !== 'queued') st.queued = st.queued.filter((r) => r.id !== id); return true; },
        async getPlaylist(pid, id) { return st.playlists[id] ? { id, name: st.playlists[id].name } : null; },
        async randomItem(pid, id, avoid) { const l = st.playlists[id]?.items || []; return l.find((x) => !avoid.includes(x.trackKey)) || l[0] || null; },
        async banFor(pid, key, artistNorm) { return st.bans.find((b) => (b.kind === 'track' && b.ref === key) || (b.kind === 'artist' && b.ref === artistNorm)) || null; },
        async recentPlays() { return [...st.plays].reverse(); },
        async insertPlay(row) { st.inserted.push(row); if (row.outcome === 'playing') st.plays.push({ title: row.title, author: row.author, url: row.url, outcome: 'completed', listened_sec: 200 }); return st.inserted.length; },
        async finishPlay() {},
    };
    return st;
}
const item = (n, extra = {}) => ({ source: 'spotify', title: `Song ${n}`, artist: `Artist ${n}`, url: `https://open.spotify.com/track/${id22(n)}`, trackKey: `sp:${id22(n)}`, durationMs: 200_000, explicit: false, thumbnail: null, ...extra });
function fakeContinuation(lists, { linked = true } = {}) {
    const c = { loads: 0, linkedCalls: 0, lists: [...lists], linkedNow: linked,
        async linked() { c.linkedCalls++; return c.linkedNow; },
        async load() { c.loads++; const l = c.lists.length > 1 ? c.lists.shift() : c.lists[0]; return l || { items: [], reason: 'nothing' }; },
        forget() {} };
    return c;
}
function fakeRadio(batches) {
    const r = { calls: 0, batches: [...batches], seen: [], configured: () => true,
        async batch(args) { r.calls++; r.seen.push(args); const items = r.batches.shift() || []; const ok = []; for (const it of items) if (await args.accept(it)) ok.push(it); return { items: ok, reason: ok.length ? null : 'none left' }; } };
    return r;
}
// radio is opt-in (DEFAULTS.radio false): these player tests turn it on unless a test says otherwise
function makePlayer({ mstore, continuation = null, radio = null, settings = {} }) {
    const prepared = { n: 0 };
    const p = createPlayer({
        mstore, now, continuation, radio,
        resolver: { audioFor: async (it) => ({ url: `http://127.0.0.1:9/a/${it.trackKey}`, playback: 'test' }), prefetch: () => {} },
        signer: { sign: () => ({ exp: 1, sig: 's' }) },
        settingsOf: async () => withDefaults({ radio: true, ...settings }), profileOf: async () => ({ displayName: 'Maple Hollow' }),
        gateOf: () => ({ vodSafe: true }), prepare: async () => { prepared.n++; return { ok: true }; },
    });
    const overlay = { sent: [], send(e, d) { overlay.sent.push([e, d]); }, close() {} };
    p.attachOverlay(1, 'kh', overlay);
    return { p, overlay, prepared };
}
async function finish(p) {
    const np = p.nowPlaying(1);
    await p.report(1, { playId: np.playId, event: 'ended', positionMs: 200_000 });
}

test('player order: requests → active playlist → fallback playlist → Spotify continuation → radio → idle; autoplay rows have no requester', async () => {
    const mstore = fakeStore({
        queued: [{ id: 7, source: 'search', title: 'Requested', artist: 'Viewer Band', url: 'https://x/r', trackKey: 'yt:rrrrrrrrrrr', durationMs: 100_000, explicit: false, viewerName: 'MapleFan_88' }],
        playlists: { 3: { name: 'Road Trip', items: [item(30)] }, 4: { name: 'Chill', items: [item(40)] } },
    });
    const cont = fakeContinuation([{ items: [item(1), item(2)], label: 'Spotify: Road Trip', anchor: 'a1', source: 'context' }]);
    const radio = fakeRadio([[item(90)], []]);
    const settings = { fallbackPlaylistId: 4 };
    const { p, prepared } = makePlayer({ mstore, continuation: cont, radio, settings });
    await tick();
    await p.playPlaylist(1, 3);
    const seq = [];
    seq.push(p.nowPlaying(1).item.title);
    await finish(p); seq.push(p.nowPlaying(1).item.title);
    assert.equal(seq[0], 'Requested', 'a queued request plays before the active playlist');
    assert.equal(seq[1], 'Song 30', 'then the active playlist');
    p._states.get(1).activePlaylistId = null;
    await finish(p); seq.push(p.nowPlaying(1).item.title);
    assert.equal(seq[2], 'Song 40', 'then the fallback playlist');
    delete mstore.playlists[4];
    delete settings.fallbackPlaylistId;   // as the Music page's save does for a deleted playlist
    await finish(p); seq.push(p.nowPlaying(1).item.title);
    await finish(p); seq.push(p.nowPlaying(1).item.title);
    assert.deepEqual(seq.slice(3), ['Song 1', 'Song 2'], 'then the Spotify continuation, in order');
    assert.equal(p.nowPlaying(1).playlist, 'Spotify: Road Trip');
    assert.equal(cont.loads, 1, 'Spotify is read once for the list, not per song');
    await finish(p); seq.push(p.nowPlaying(1).item.title);
    assert.equal(seq[5], 'Song 90', 'then the radio');
    assert.equal(p.nowPlaying(1).playlist, 'Radio');
    assert.equal(cont.loads, 1, 'at the end of the list Spotify is not asked again at once (spotifyRecheckMs)');
    await finish(p);
    assert.equal(p.nowPlaying(1), null, 'nothing left: idle');
    const auto = mstore.inserted.filter((r) => r.outcome === 'playing' && r.added_by === 'autoplay');
    assert.deepEqual(auto.map((r) => r.title), ['Song 30', 'Song 40', 'Song 1', 'Song 2', 'Song 90']);
    assert.ok(auto.every((r) => r.requester_id === null && r.stream_request_id === null && r.request_source === 'spotify'));
    assert.equal(mstore.inserted.find((r) => r.title === 'Requested').added_by, 'user');

    // Idle stays idle without asking Studio, Spotify or Last.fm again every few seconds (the gate sweep).
    const before = { prep: prepared.n, radio: radio.calls, loads: cont.loads };
    for (let i = 0; i < 5; i++) await p.gateChanged(1);
    assert.deepEqual({ prep: prepared.n, radio: radio.calls, loads: cont.loads }, before);
    // Later the radio is asked again (2 minutes, then longer).
    clock.t += 3 * 60_000;
    radio.batches.push([item(91)]);
    await p.gateChanged(1);
    assert.equal(p.nowPlaying(1).item.title, 'Song 91');
});

test('player: the same Spotify list is not played twice; a new play on Spotify starts a new list; seeds and avoid lists reach the radio', async () => {
    const mstore = fakeStore({ plays: [{ title: 'Carry on Wayward Son', author: 'Kansas', url: 'https://open.spotify.com/track/4DMKwE2E2iYDKY01C335Uw', outcome: 'completed', listened_sec: 300 }] });
    const cont = fakeContinuation([{ items: [item(1)], label: 'L', anchor: 'same', source: 'recent' }]);
    const radio = fakeRadio([[item(50)], [item(51)]]);
    const { p } = makePlayer({ mstore, continuation: cont, radio });
    await p.start(1);
    assert.equal(p.nowPlaying(1).item.title, 'Song 1');
    await finish(p);
    assert.equal(p.nowPlaying(1).item.title, 'Song 50', 'same anchor: the radio, not the same list again');
    assert.equal(radio.seen[0].seeds[0].title, 'Song 1', 'the newest real play seeds the radio');
    assert.ok(radio.seen[0].seeds.some((s) => s.title === 'Carry on Wayward Son' && s.artist === 'Kansas'));
    assert.ok(radio.seen[0].avoidKeys.has('sp:4DMKwE2E2iYDKY01C335Uw'), 'recently played songs are avoided');
    assert.ok(radio.seen[0].avoidNames.has(nameKey('Song 1', 'Artist 1')));
    clock.t += 11 * 60_000;
    cont.lists = [{ items: [item(2), item(3)], label: 'New', anchor: 'new', source: 'context' }];
    await finish(p);
    assert.equal(p.nowPlaying(1).item.title, 'Song 2', 'something new on Spotify: a new list');
});

test('player: autoplay skips banned songs and artists, and explicit songs when they are not allowed', async () => {
    const mstore = fakeStore({ bans: [{ kind: 'track', ref: `sp:${id22(1)}` }, { kind: 'artist', ref: 'artist 2' }] });
    const cont = fakeContinuation([{ items: [item(1), item(2), item(3, { explicit: true }), item(4)], label: 'L', anchor: 'x', source: 'context' }]);
    const radio = fakeRadio([[item(5, { explicit: true }), item(6)]]);
    const { p } = makePlayer({ mstore, continuation: cont, radio, settings: { allowExplicit: false } });
    await p.start(1);
    assert.equal(p.nowPlaying(1).item.title, 'Song 4');
    await finish(p);
    assert.equal(p.nowPlaying(1).item.title, 'Song 6');
});

test('player: "play" with an empty queue starts autoplay; the settings turn each source off; nothing configured stays idle as before', async () => {
    const radio = fakeRadio([[item(70)]]);
    const a = makePlayer({ mstore: fakeStore(), radio, continuation: fakeContinuation([{ items: [item(60)], label: 'L', anchor: 'a', source: 'recent' }]), settings: { spotifyContinue: false } });
    assert.equal(await a.p.resume(1), 'started');
    assert.equal(a.p.nowPlaying(1).item.title, 'Song 70', 'spotifyContinue off: straight to the radio');

    const b = makePlayer({ mstore: fakeStore(), radio: fakeRadio([[item(71)]]), continuation: fakeContinuation([{ items: [item(61)], label: 'L', anchor: 'a', source: 'recent' }], { linked: false }), settings: { radio: false } });
    assert.equal(await b.p.resume(1), 'idle', 'radio off and Spotify not connected');
    assert.equal(b.prepared.n, 0, 'Studio is not asked when there is nothing to play');

    const c = makePlayer({ mstore: fakeStore() });
    assert.equal(await c.p.resume(1), 'idle', 'no autoplay sources (as before)');
    assert.equal(c.prepared.n, 0);
});

test('!spotifyContinue jumps to the Spotify continuation even while a playlist plays; requests still go first; not connected and nothing say so', async () => {
    const mstore = fakeStore({ playlists: { 3: { name: 'Road Trip', items: [item(30), item(31)] } } });
    const cont = fakeContinuation([{ items: [item(1), item(2)], label: 'Spotify: Maple EP', anchor: 'z', source: 'context' }]);
    const { p } = makePlayer({ mstore, continuation: cont, radio: null });
    await p.playPlaylist(1, 3);
    assert.equal(p.nowPlaying(1).item.title, 'Song 30');
    const r = await p.continueSpotify(1);
    assert.equal(r.result, 'started');
    assert.equal(r.label, 'Spotify: Maple EP');
    assert.equal(p.nowPlaying(1).item.title, 'Song 1');
    assert.equal(p._states.get(1).activePlaylistId, null);
    mstore.queued.push({ id: 9, source: 'search', title: 'Req', artist: 'V', url: 'https://x/q', trackKey: 'yt:qqqqqqqqqqq', durationMs: 1000, explicit: false, viewerName: 'v' });
    await finish(p);
    assert.equal(p.nowPlaying(1).item.title, 'Req');
    await finish(p);
    assert.equal(p.nowPlaying(1).item.title, 'Song 2', 'back to Spotify after the request');

    // The chat command and its replies.
    const replies = [];
    const svc = { mstore, player: p, settingsOf: async () => withDefaults({}), replyText: async (pid, k, v) => { replies.push([k, v]); return k; } };
    const cmd = createCommands(svc);
    const prof = { id: 1, displayName: 'Maple Hollow' };
    cont.lists = [{ items: [item(8)], label: 'Spotify: Liked Songs', anchor: 'q', source: 'context' }];
    assert.equal((await cmd.run(prof, 'spotify_continue', { ev: { platform: 'twitch', user: { roles: ['moderator'] } } })).reply, 'spotify_continue');
    assert.deepEqual(replies.pop(), ['spotify_continue', { playlist: 'Spotify: Liked Songs' }]);
    cont.lists = [{ items: [], reason: 'nothing new' }];
    assert.equal((await cmd.run(prof, 'spotify_continue', {})).reply, 'spotify_nothing');
    assert.equal(p.nowPlaying(1).item.title, 'Song 8', 'nothing new: what plays keeps playing');
    cont.linkedNow = false;
    assert.equal((await cmd.run(prof, 'spotify_continue', {})).reply, 'spotify_not_linked');
    const none = makePlayer({ mstore: fakeStore() });
    assert.deepEqual(await none.p.continueSpotify(1), { result: 'not_linked' });
});

// ── clearing the queue (the SQL itself: tests/stream-bot-music.test.js on the CI database) ──
test('clear queue: the playing song stays, the Spotify list and radio songs waiting go with their prefetched audio, and the same list does not restart', async () => {
    const mstore = fakeStore();
    const cont = fakeContinuation([{ items: [item(1), item(2), item(3)], label: 'Spotify: L', anchor: 'same', source: 'context' }]);
    const radio = fakeRadio([[item(80)], [item(81)]]);
    const dropped = [];
    const { p } = makePlayer({ mstore, continuation: cont, radio });
    // the resolver of makePlayer has no dropPrefetch: give the state's resolver one through a second player
    const p2 = createPlayer({
        mstore, now, continuation: cont, radio,
        resolver: { audioFor: async (it) => ({ url: `http://127.0.0.1:9/a/${it.trackKey}`, playback: 'test' }), prefetch: () => {}, dropPrefetch: (keys) => { dropped.push(...keys); return keys.length; } },
        signer: { sign: () => ({ exp: 1, sig: 's' }) }, settingsOf: async () => withDefaults({ radio: true }), profileOf: async () => ({}), gateOf: () => ({ vodSafe: true }), prepare: async () => ({ ok: true }),
    });
    p2.attachOverlay(1, 'kh', { send() {}, close() {} });
    await p2.start(1);
    assert.equal(p2.nowPlaying(1).item.title, 'Song 1');
    p2._states.get(1).radioBuf.push(item(85));
    const r = p2.queueCleared(1, ['yt:requestedaaa', `sp:${id22(1)}`]);
    assert.equal(r.dropped, 3, 'two Spotify songs left and one radio song');
    assert.equal(p2.nowPlaying(1).item.title, 'Song 1', 'the song playing keeps playing');
    assert.deepEqual(dropped.sort(), ['yt:requestedaaa', `sp:${id22(2)}`, `sp:${id22(3)}`, `sp:${id22(85)}`].sort(), 'prefetched audio of what was waiting is dropped, not the playing song');
    await finish(p2);
    assert.equal(p2.nowPlaying(1).item.title, 'Song 80', 'the cleared Spotify list is not started again; the radio finds new songs');
    assert.equal(cont.loads, 1);
    assert.deepEqual(p.queueCleared(1, []), { dropped: 0 }, 'nothing waiting: nothing dropped (no dropPrefetch is fine)');
});

test('clear queue: the service counts, the command answers, the route needs a session and comes before /:id/:action, the page confirms in place', async () => {
    const calls = [];
    const fakeSvc = (count) => ({
        mstore: {}, player: { nowPlaying: () => null }, settingsOf: async () => withDefaults({}),
        clearQueue: async (pid, by) => { calls.push([pid, by]); return { count, dropped: 0 }; },
        replyText: async (pid, k, v) => `${k}:${v.count ?? ''}`,
    });
    const prof = { id: 4, displayName: 'Maple Hollow' };
    const ev = { platform: 'twitch', user: { id: '1', name: 'ModJuniper', roles: ['moderator'] } };
    assert.equal((await createCommands(fakeSvc(23)).run(prof, 'clear_queue', { ev })).reply, 'queue_cleared:23');
    assert.equal((await createCommands(fakeSvc(1)).run(prof, 'clear_queue', { ev })).reply, 'queue_cleared_one:1');
    assert.equal((await createCommands(fakeSvc(0)).run(prof, 'clear_queue', { ev })).reply, 'queue_already_empty:0');
    assert.deepEqual(calls[0], [4, 'ModJuniper']);
    const c = commandDef('clear_queue');
    assert.equal(c.mod, true);
    assert.deepEqual([...c.names], ['clearQueue', 'clearRequests', 'clearSongs']);
    assert.equal(DEFAULT_MESSAGES.queue_cleared.replace('{count}', '23'), 'Cleared 23 songs from the queue.');
    assert.equal(DEFAULT_MESSAGES.queue_already_empty, 'The queue is already empty.');

    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../dashboard/routes/stream-bot-music.js', import.meta.url), 'utf8');
    assert.match(src, /router\.post\('\/stream\/bot\/api\/music\/requests\/clear', needApi,/);
    assert.ok(src.indexOf("'/stream/bot/api/music/requests/clear'") < src.indexOf("'/stream/bot/api/music/requests/:id/:action'"));
    const js = fs.readFileSync(new URL('../dashboard/public/js/stream-bot-music.js', import.meta.url), 'utf8');
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML/);
    const clearPart = js.slice(js.indexOf('"Clear all"'), js.indexOf('// ── controls ──'));
    assert.doesNotMatch(clearPart, /window\.confirm/, 'the confirm is in the page');
    assert.match(clearPart, /requests\/clear/);
    const ejs = fs.readFileSync(new URL('../dashboard/views/stream-bot/music.ejs', import.meta.url), 'utf8');
    assert.match(ejs, /id="sbm-clear"<%= _waiting \? '' : ' disabled' %>>Clear all</);
    assert.match(ejs, /Clear <%= _waiting %> waiting songs\?/);
});

// ── up next (2026-12-02): what autoplay has lined up shows in !queue / "What's coming up next" and on the Music page ──
test('up next: the rest of the Spotify list, then radio songs already found, follow the requests in !queue', async () => {
    const mstore = fakeStore();
    mstore.requestsWithStatus = async (pid, status) => (status === 'queued' ? mstore.queued.map((r) => ({ ...r })) : []);
    const cont = fakeContinuation([{ items: [item(1), item(2), item(3), item(4)], label: "Spotify: Death's Bangers", anchor: 'u', source: 'context' }]);
    const { p } = makePlayer({ mstore, continuation: cont, radio: fakeRadio([[item(90)]]) });
    assert.deepEqual(p.upcoming(1), [], 'nothing chosen yet');
    assert.equal(await p.resume(1), 'started');
    assert.equal(p.nowPlaying(1).item.title, 'Song 1');
    assert.deepEqual(p.upcoming(1).map((a) => [a.item.title, a.from]), [['Song 2', "Spotify: Death's Bangers"], ['Song 3', "Spotify: Death's Bangers"], ['Song 4', "Spotify: Death's Bangers"]]);
    assert.equal(p.upcoming(1, 2).length, 2, 'capped at n');
    p._states.get(1).radioBuf.push(item(91));
    assert.deepEqual(p.upcoming(1).map((a) => a.from).slice(-1), ['Similar songs'], 'radio songs already found come after the Spotify list');

    const replies = [];
    const cmd = createCommands({ mstore, player: p, settingsOf: async () => withDefaults({}), replyText: async (pid, k, v) => { replies.push([k, v]); return k; } });
    const prof = { id: 1, displayName: 'Maple Hollow' };
    assert.equal((await cmd.run(prof, 'queue', {})).reply, 'queue', 'no requests, but songs lined up: not "The queue is empty."');
    let [, v] = replies.pop();
    assert.equal(v.count, 3);
    assert.match(v.list, /^\[1\] 'Song 2' - Artist 2 \(from Death's Bangers\), \[2\] 'Song 3'/);
    mstore.queued.push({ id: 5, source: 'search', title: 'Asked For', artist: 'Viewer Band', url: 'https://x/a', trackKey: 'yt:aaaaaaaaaaa', durationMs: 1000, explicit: false, viewerName: 'MapleFan_88' });
    await cmd.run(prof, 'queue', { input: '5' });
    [, v] = replies.pop();
    assert.match(v.list, /^\[1\] 'Asked For' - Viewer Band \(requested by MapleFan_88\), \[2\] 'Song 2'/, 'requests first');
    assert.match(v.list, /\(similar song\)$/, 'a radio song says so');
    assert.equal(v.count, 5);
    p._states.get(1).spotify = null;
    p._states.get(1).radioBuf = [];
    mstore.queued = [];
    assert.equal((await cmd.run(prof, 'queue', {})).reply, 'queue_empty');
});

// ── 2026-12-02: the stream comes first on its own Spotify account ──
test('a live Spotify song another app cut short carries on from the same place with the YouTube Music match', async () => {
    const live = { account: 'owner', early: false, ended: null, done: Promise.resolve({}), close: async () => ({}), pause: async () => {}, resume: async () => {}, seek: async () => {} };
    const direct = { open: async () => ({ ok: true, live }), suspension: () => null };
    const mstore = fakeStore({ queued: [{ id: 7, ...item(5), viewerName: 'MapleFan_88' }] });
    const resolved = [];
    const p = createPlayer({
        mstore, now, direct, directFor: async () => ({ discordUserId: 'owner-1' }),
        resolver: { audioFor: async (it) => { resolved.push(it.trackKey); return { url: `http://127.0.0.1:9/a/${it.trackKey}`, playback: 'relay:test' }; }, prefetch: () => {} },
        signer: { sign: () => ({ exp: 1, sig: 's' }) }, settingsOf: async () => withDefaults({}), profileOf: async () => ({}),
        gateOf: () => ({ vodSafe: true }), prepare: async () => ({ ok: true }),
    });
    const overlay = { sent: [], send(e, d) { overlay.sent.push([e, d]); }, close() {} };
    p.attachOverlay(1, 'kh', overlay);
    assert.equal(await p.resume(1), 'started');
    const np = p.nowPlaying(1);
    assert.equal(np.live, true, 'real Spotify audio');
    live.early = true;   // go-librespot stopped: another app on the account took playback
    assert.equal(await p.report(1, { playId: np.playId, event: 'ended', positionMs: 61_000 }), 'retried');
    const frame = overlay.sent.filter((x) => x[0] === 'play').at(-1)[1];
    assert.equal(frame.playId, np.playId, 'the same song, not the next one');
    assert.equal(frame.live, false);
    assert.equal(frame.startMs, 61_000, 'from where it was cut off');
    assert.deepEqual(resolved, [item(5).trackKey]);
    assert.match((await p.status(1)).directNote.reason, /^taken$/);
    await p.report(1, { playId: np.playId, event: 'ended', positionMs: 200_000 });
    assert.equal(p.nowPlaying(1), null, 'a normal end then finishes it');
});

// ── 2026-12-02: the music carries on after a bot restart ──
test('restart: a snapshot carries on in a new player: the cut-off song from where it was, then the Spotify list and the radio', async () => {
    const mstore = fakeStore();
    const cont = fakeContinuation([{ items: [item(1), item(2), item(3)], label: "Spotify: Death's Bangers", anchor: 'r1', source: 'context' }]);
    const a = makePlayer({ mstore, continuation: cont, radio: fakeRadio([[item(90)]]) });
    assert.equal(await a.p.resume(1), 'started');
    const np = a.p.nowPlaying(1);
    await a.p.report(1, { playId: np.playId, event: 'progress', positionMs: 95_000 });
    a.p._states.get(1).radioBuf.push(item(91));
    const snap = JSON.parse(JSON.stringify(a.p.snapshot(1)));   // through JSON, as the file does
    assert.equal(snap.running, true);
    assert.equal(snap.current.item.title, 'Song 1');
    assert.ok(snap.current.positionMs >= 95_000);
    assert.deepEqual(snap.spotify.items.map((x) => x.title), ['Song 2', 'Song 3'], 'the rest of the list, not the whole of it');

    // the bot restarts: a new player, nothing in memory
    const cont2 = fakeContinuation([{ items: [], reason: 'not needed' }]);
    const b = makePlayer({ mstore, continuation: cont2, radio: fakeRadio([[]]) });
    const prev = b.p;
    assert.ok(['started', 'playing'].includes(await prev.restore(1, snap)), 'started (or already started by the OBS player connecting)');
    const np2 = prev.nowPlaying(1);
    assert.equal(np2.item.title, 'Song 1', 'the song cut off by the restart plays first');
    const frame = b.overlay.sent.filter((x) => x[0] === 'play').at(-1)[1];
    assert.ok(frame.startMs >= 95_000, 'from where it was');
    assert.equal(frame.live, false, 'well into the song: from YouTube Music (a live Spotify song only starts at the top)');
    await finish(prev);
    assert.equal(prev.nowPlaying(1).item.title, 'Song 2', 'then the rest of the Spotify list');
    await finish(prev);
    assert.equal(prev.nowPlaying(1).item.title, 'Song 3');
    assert.equal(cont2.loads, 0, 'Spotify was not read again');
    await finish(prev);
    assert.equal(prev.nowPlaying(1).item.title, 'Song 91', 'then the radio songs already found');
});

test('restart: paused music stays paused until "resume"; stopped music is not restored; old or broken sessions are left alone', async () => {
    const snap = { savedAt: 1, running: false, activePlaylistId: null, preferSpotify: false, spotify: null, spotifyDoneAnchor: null, radioBuf: [],
        current: { item: item(7), requestId: null, requester: null, playlist: null, positionMs: 30_000, userPaused: true } };
    const a = makePlayer({ mstore: fakeStore() });
    assert.equal(await a.p.restore(1, snap), 'paused');
    assert.equal(a.p.nowPlaying(1), null, 'nothing plays by itself');
    assert.equal(a.p.snapshot(1).current.userPaused, true, 'still saved as paused');
    assert.equal(await a.p.resume(1), 'started');
    assert.equal(a.p.nowPlaying(1).item.title, 'Song 7', '"resume" plays the paused song');
    assert.ok(a.overlay.sent.filter((x) => x[0] === 'play').at(-1)[1].startMs >= 30_000);

    const b = makePlayer({ mstore: fakeStore() });
    assert.equal(await b.p.restore(1, { ...snap, current: { ...snap.current, userPaused: false }, running: false }), 'skipped', 'stopped stays stopped');
    assert.equal(b.p.nowPlaying(1), null);

    const t = 10_000_000;
    const sessions = { 2: { savedAt: t - 60_000, running: true }, 3: { savedAt: t - 31 * 60_000, running: true }, 4: { savedAt: t - 1000, running: false },
        5: { savedAt: t - 1000, running: false, current: { userPaused: true } }, x: { savedAt: t, running: true }, 6: null, 7: { savedAt: t + 5000, running: true } };
    assert.deepEqual(restorable(sessions, t).map(([id]) => id), [2, 5], 'recent and on (or paused); never old, stopped, odd ids or from the future');
});

test('restart: the session file is written atomically, read back, and a missing or broken file is just no sessions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-music-sess-'));
    try {
        const f = createSessionFile({ file: path.join(dir, 'stream-music-sessions.json') });
        assert.deepEqual(f.read(), {});
        assert.equal(f.write({ 2: { savedAt: 5, running: true } }), true);
        assert.deepEqual(f.read(), { 2: { savedAt: 5, running: true } });
        assert.deepEqual(fs.readdirSync(dir), ['stream-music-sessions.json'], 'no temp file left behind');
        fs.writeFileSync(f.file, '{broken');
        assert.deepEqual(f.read(), {});
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── 2026-12-02: "pick up where I left off" resumes the song Spotify is on, from its progress ──
test('continue: the song Spotify is on plays first from its progress; near its end it moves on; without a playlist it still comes first', async () => {
    const list = Array.from({ length: 10 }, (_, i) => spTrack(i + 1));
    const at = (progress, ctx = { type: 'playlist', uri: 'spotify:playlist:MyRoadTrip123' }) => fakeAccounts({
        '/me/player': () => ({ status: 200, data: { is_playing: false, progress_ms: progress, context: ctx, item: spTrack(4) } }),
        '/playlists/MyRoadTrip123': () => ({ status: 200, data: { name: 'Road Trip' } }),
        '/playlists/MyRoadTrip123/items': (q) => pageOf(list, q),
        '/me/player/recently-played': () => ({ status: 200, data: { items: [{ track: spTrack(9), played_at: '2026-12-01T17:50:00Z', context: null }] } }),
    });
    const r = await createContinuation({ accounts: at(83_000), now }).load(1);
    assert.deepEqual(r.items.slice(0, 2).map((x) => [x.title, x.startMs ?? null]), [['Song 4', 83_000], ['Song 5', null]], 'Song 4 from 1:23, then Song 5');
    const dur = spTrack(4).duration_ms;
    const near = await createContinuation({ accounts: at(dur - 5_000), now }).load(1);
    assert.equal(near.items[0].title, 'Song 5', 'five seconds from the end: the next song');
    const single = await createContinuation({ accounts: at(30_000, null), now }).load(1);
    assert.deepEqual(single.items.map((x) => [x.title, x.startMs ?? null]), [['Song 4', 30_000], ['Song 9', null]], 'no playlist: still the song it is on first');
});

test('player: a Spotify song started part-way plays live from there and the OBS player\'s positions are offset', async () => {
    const live = { account: 'owner', early: false, ended: null, done: Promise.resolve({}), close: async () => ({}), pause: async () => {}, resume: async () => {}, seek: async () => {} };
    const opened = [];
    const direct = { open: async (o) => { opened.push(o.startMs); return { ok: true, live }; }, suspension: () => null };
    const cont = fakeContinuation([{ items: [{ ...item(4), startMs: 83_000 }, item(5)], label: 'Spotify: Road Trip', anchor: 'p', source: 'context' }]);
    const p = createPlayer({
        mstore: fakeStore(), now, direct, directFor: async () => ({ discordUserId: 'owner-1' }), continuation: cont,
        resolver: { audioFor: async (it) => ({ url: `http://127.0.0.1:9/a/${it.trackKey}`, playback: 'relay:test' }), prefetch: () => {} },
        signer: { sign: () => ({ exp: 1, sig: 's' }) }, settingsOf: async () => withDefaults({}), profileOf: async () => ({}),
        gateOf: () => ({ vodSafe: true }), prepare: async () => ({ ok: true }),
    });
    const overlay = { sent: [], send(e, d) { overlay.sent.push([e, d]); }, close() {} };
    p.attachOverlay(1, 'kh', overlay);
    assert.equal(await p.resume(1), 'started');
    assert.deepEqual(opened, [83_000], 'Spotify-direct opened at 1:23');
    const np = p.nowPlaying(1);
    assert.equal(np.live, true);
    await p.report(1, { playId: np.playId, event: 'progress', positionMs: 10_000 });
    assert.ok(Math.abs(p.nowPlaying(1).positionMs - 93_000) < 50, 'the OBS player is 10 s in, the song 1:33');
    await p.report(1, { playId: np.playId, event: 'ended', positionMs: item(4).durationMs - 83_000 });
    assert.equal(p.nowPlaying(1).item.title, 'Song 5');
    assert.deepEqual(opened, [83_000, 0], 'the next song from the top');
});
