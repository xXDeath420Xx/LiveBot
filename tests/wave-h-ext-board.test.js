import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import jwt from 'jsonwebtoken';
import { createExtBoardRouter } from '../dashboard/routes/studio-web-ext-board.js';
import { createExtVerifier } from '../core/stream-bot/tts/ext.js';
import { boardOf, cleanBoard, periodSince, createBoardReader, BOARD_DEFAULTS } from '../core/stream-bot/ext-board/index.js';
import { buildPanel, checkPanel } from '../frontend/greenhouse/build.mjs';

/*
 * Wave H gap #60: the leaderboard and viewer card in the CertiFried Twitch panel (dashboard/routes/studio-web-ext-board.js,
 * core/stream-bot/ext-board) against a fake stream bot and a fake database that answers the reader's SQL from an array of viewer
 * records. Real HS256 extension tokens signed with a test secret. No Twitch, no chat, no database.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const SECRET = Buffer.from('test-extension-secret-0123456789');
const CHANNEL = '900000001';
const ORIGIN = 'https://7k7fn5nym3jx13sdl4d56yxlu0cytp.ext-twitch.tv';
const NOW = Date.UTC(2026, 10, 23, 12);
const DAY = 86_400_000;
const token = (claims) => `Bearer ${jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60, opaque_user_id: 'U123', channel_id: CHANNEL, role: 'viewer', ...claims }, SECRET, { algorithm: 'HS256' })}`;

const V = (id, platform, uid, login, { points = 0, watch = 0, seenDaysAgo = 1, personId = null, rank = null } = {}) => ({
    id, profile_id: 7, platform, platform_user_id: uid, login, display_name: login[0].toUpperCase() + login.slice(1), points, watch_minutes: watch,
    person_id: personId, rank_name: rank, last_seen_at: new Date(NOW - seenDaysAgo * DAY), first_seen_at: new Date(NOW - 400 * DAY),
});
function viewers() {
    return [
        V(1, 'twitch', '900000002', 'juniper', { points: 500, watch: 600, rank: 'Regular' }),
        V(2, 'twitch', '900000003', 'rowan', { points: 900, watch: 100, seenDaysAgo: 20 }),
        V(3, 'kick', 'k-4', 'alder', { points: 300, watch: 900 }),
        V(4, 'youtube', 'UCaaaaaaaaaaaaaaaaaaaaaa', 'yt_viewer', { points: 0, watch: 5000 }),
        V(5, 'twitch', '900000005', 'nightbot', { points: 99999, watch: 99999 }),
        V(6, 'kick', 'k-6', 'juniper_kick', { points: 0, watch: 300, personId: 1 }),
        V(7, 'twitch', '900000007', 'fern', { points: 50, watch: 20, seenDaysAgo: 100 }),
    ];
}

/** A fake pool that answers the reader's statements (core/stream-bot/ext-board/index.js) from the rows above. */
function fakeDb(rows, events = []) {
    const calls = [];
    const take = (params, sql) => {
        const p = [...params];
        const pid = p.shift();
        const since = /last_seen_at >= \?/.test(sql) ? p.shift() : null;
        return { pid, since, rest: p };
    };
    async function query(sql, params = []) {
        calls.push(sql);
        const s = sql.replace(/\s+/g, ' ');
        const notEx = (r, ex) => !ex.length || r.login == null || !ex.includes(r.login);
        if (/SUM\(watch_minutes\) AS value/.test(s)) {
            const { pid, since, rest } = take(params, s);
            const by = new Map();
            for (const r of rows.filter((x) => x.profile_id === pid && x.platform !== 'youtube' && (!since || x.last_seen_at >= since) && notEx(x, rest))) {
                const k = r.person_id || r.id;
                by.set(k, (by.get(k) || 0) + r.watch_minutes);
            }
            const n = Number(s.match(/LIMIT (\d+)/)[1]);
            return [[...by].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, n).map(([pidv, value]) => ({ pid: pidv, value }))];
        }
        if (/SELECT id, platform, login, display_name FROM/.test(s)) {
            const [pid, ...ids] = params;
            return [rows.filter((r) => r.profile_id === pid && ids.map(Number).includes(r.id))];
        }
        if (/person_id IS NULL AND platform <> 'youtube' AND points > 0/.test(s)) {
            const { pid, since, rest } = take(params, s);
            const n = Number(s.match(/LIMIT (\d+)/)[1]);
            return [rows.filter((r) => r.profile_id === pid && r.person_id == null && r.platform !== 'youtube' && r.points > 0 && (!since || r.last_seen_at >= since) && notEx(r, rest))
                .sort((a, b) => b.points - a.points || a.id - b.id).slice(0, n)];
        }
        if (/platform = 'twitch' AND platform_user_id = \?/.test(s)) return [rows.filter((r) => r.profile_id === params[0] && r.platform === 'twitch' && r.platform_user_id === params[1])];
        if (/\(id = \? OR person_id = \?\)/.test(s)) return [rows.filter((r) => r.profile_id === params[0] && (r.id === params[1] || r.person_id === params[2]))];
        if (/SUM\(watch_minutes\) AS w/.test(s)) {
            const [pid, ...rest] = params;
            const w = rest.pop();
            const by = new Map();
            for (const r of rows.filter((x) => x.profile_id === pid && x.platform !== 'youtube' && notEx(x, rest))) by.set(r.person_id || r.id, (by.get(r.person_id || r.id) || 0) + r.watch_minutes);
            return [[{ n: [...by.values()].filter((v) => v > w).length }]];
        }
        if (/COUNT\(\*\) AS n FROM .* person_id IS NULL AND platform <> 'youtube' AND points > \?/.test(s)) {
            const [pid, pts, ...rest] = params;
            return [[{ n: rows.filter((r) => r.profile_id === pid && r.person_id == null && r.platform !== 'youtube' && r.points > pts && notEx(r, rest)).length }]];
        }
        if (/type = 'mod.warning'/.test(s)) return [[{ n: events.filter((e) => e.type === 'mod.warning' && e.actor_id === params[1]).length }]];
        throw new Error(`unexpected SQL: ${s.slice(0, 120)}`);
    }
    return { query, calls };
}

function fakeSb({ extBoard = undefined, enabled = true, tiers = null } = {}) {
    const settings = extBoard === undefined ? {} : { extBoard };
    const profile = { id: 7, enabled, settings, ownerDiscordId: OWNER };
    const saved = [];
    return {
        saved,
        profile,
        sb: {
            store: {
                prefix: 'stream_bot_',
                ensureProfile: async () => profile,
                getProfile: async () => profile,
                listChannels: async () => [{ platform: 'twitch', platform_user_id: CHANNEL, login: 'maplehollow' }],
                profilesForChannel: async (platform, id) => (platform === 'twitch' && id === CHANNEL ? [{ profileId: 7 }] : []),
                setSettingsKey: async (pid, key, value) => { saved.push([key, value]); profile.settings = { ...profile.settings, [key]: value }; },
            },
            viewers: { service: { settingsFor: async () => ({ currency: 'acorns', ignore: ['nightbot'] }) } },
            economy: tiers ? { loyalty: { tierOf: async (pid, row) => (row.id === 1 ? { name: tiers } : null) } } : null,
            io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: CHANNEL }], streamInfo: async () => ({ live: true, startedAt: new Date(NOW - 2 * 3600_000).toISOString() }) },
        },
    };
}

function app({ user = { id: OWNER, username: 'maple' }, theme = 'dark', db = fakeDb(viewers()), ...o } = {}) {
    const f = fakeSb(o);
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createExtBoardRouter({ getSb: async () => f.sb, db, verifyExt: createExtVerifier({ secret: SECRET }), now: () => NOW, limits: { ext: 1000 } }));
    return { a, f, db };
}
function req(a, method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}
const ON = { enabled: true, periods: ['stream', 'week', 'all'], kinds: ['points', 'watch'], size: 10, showWarnings: false };

test('settings: off by default, warnings hidden by default, clamps and refusals', () => {
    assert.deepEqual(boardOf({}), { ...BOARD_DEFAULTS, periods: [...BOARD_DEFAULTS.periods], kinds: [...BOARD_DEFAULTS.kinds] });
    assert.equal(boardOf({ settings: {} }).enabled, false);
    assert.equal(boardOf({ settings: {} }).showWarnings, false);
    assert.equal(boardOf({ size: 999 }).size, 25);
    assert.equal(boardOf({ size: 1 }).size, 5);
    assert.deepEqual(boardOf({ periods: ['all', 'bogus', 'week'] }).periods, ['week', 'all'], 'kept in the fixed order, unknown dropped');
    assert.equal(cleanBoard({ periods: ['nope'] }).ok, false);
    assert.equal(cleanBoard({ kinds: [] }).ok, true, 'an empty list falls back to the default');
    assert.equal(cleanBoard({ kinds: ['bits'] }).ok, false, 'no Bits list');
    assert.equal(periodSince('all'), null);
    assert.equal(periodSince('week', { now: NOW }).getTime(), NOW - 7 * DAY);
    assert.equal(periodSince('stream', { now: NOW, startedAt: new Date(NOW - 3600_000).toISOString() }).getTime(), NOW - 3600_000);
    assert.equal(periodSince('stream', { now: NOW }).getTime(), NOW - 12 * 3600_000, 'offline: the last 12 hours');
});

test('reader: YouTube never listed, bots left out, a linked person counts once, the period filters by last seen', async () => {
    const r = createBoardReader({ db: fakeDb(viewers()), now: () => NOW });
    const all = await r.leaders(7, { kind: 'points', exclude: ['nightbot'] });
    assert.deepEqual(all.map((x) => [x.name, x.platform, x.value]), [['Rowan', 'twitch', 900], ['Juniper', 'twitch', 500], ['Alder', 'kick', 300], ['Fern', 'twitch', 50]]);
    assert.ok(all.every((x) => Object.keys(x).sort().join() === 'name,place,platform,value'), 'names only, no ids');
    const week = await r.leaders(7, { kind: 'points', since: periodSince('week', { now: NOW }), exclude: ['nightbot'] });
    assert.deepEqual(week.map((x) => x.name), ['Juniper', 'Alder']);
    const watch = await r.leaders(7, { kind: 'watch', exclude: ['nightbot'] });
    assert.deepEqual(watch.map((x) => [x.name, x.value]), [['Juniper', 900], ['Alder', 900], ['Rowan', 100], ['Fern', 20]], 'Juniper\'s Kick watch time adds up; the YouTube record is not listed');
    assert.ok(!watch.some((x) => /yt_/i.test(x.name)));
    const withBot = await r.leaders(7, { kind: 'points' });
    assert.equal(withBot[0].name, 'Nightbot', 'the exclusion list is what keeps bots out');
});

test('routes: the streamer page and API need a session; saves are cleaned; Dark, Light and Sand render with no inline script or style', async () => {
    const out = app({ user: null });
    assert.equal((await req(out.a, 'GET', '/stream/bot/api/ext-board')).status, 401);
    assert.equal((await req(out.a, 'PUT', '/stream/bot/api/ext-board', {})).status, 401);
    const p = await req(out.a, 'GET', '/studio/web/ext-board');
    assert.equal(p.status, 302);
    assert.equal(p.headers.location, `/auth/discord?returnTo=${encodeURIComponent('/studio/web/ext-board')}`);
    for (const theme of ['dark', 'light', 'sand']) {
        const r = await req(app({ theme }).a, 'GET', '/studio/web/ext-board');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/ext-board.js"'));
    }
    const viewSrc = read('dashboard/views/studio-web-ext-board.ejs');
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(viewSrc), 'no inline script in the page');
    assert.ok(!/\sstyle="/.test(viewSrc), 'no inline style in the page');
    assert.doesNotMatch(viewSrc.replace(/<%[\s\S]*?%>/g, ' '), /\b(purchase|premium|upgrade)\b/i, 'nothing is sold');
    assert.doesNotMatch(read('dashboard/public/js/studio-web/ext-board.js'), /innerHTML|insertAdjacentHTML|document\.write/);
    const { a, f } = app();
    const g = await req(a, 'GET', '/stream/bot/api/ext-board');
    assert.equal(g.status, 200, g.text);
    assert.equal(g.body.settings.enabled, false);
    assert.deepEqual(g.body.preview.map((x) => x.name), ['Rowan', 'Juniper', 'Alder', 'Fern'], 'the preview leaves bots and YouTube out');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/ext-board', { periods: ['nope'] })).status, 400);
    const s = await req(a, 'PUT', '/stream/bot/api/ext-board', { enabled: true, periods: ['week'], kinds: ['watch'], size: 7, showWarnings: 'on' });
    assert.equal(s.status, 200, s.text);
    assert.deepEqual(f.saved.at(-1), ['extBoard', { enabled: true, periods: ['week'], kinds: ['watch'], size: 7, showWarnings: true }]);
});

test('extension: CORS only for the extension origin; forged, expired and logged-out tokens refused; channel from the token; off by default', async () => {
    const { a } = app({ user: null, extBoard: ON });
    const pre = await req(a, 'OPTIONS', '/stream/bot/api/ext/board/leaders', undefined, { Origin: ORIGIN });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], ORIGIN);
    assert.equal((await req(a, 'OPTIONS', '/stream/bot/api/ext/board/leaders', undefined, { Origin: 'https://evil.example' })).status, 403);
    const evil = await req(a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: token({}), Origin: 'https://evil.example' });
    assert.equal(evil.headers['access-control-allow-origin'], undefined, 'no CORS header for another origin');
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/board/config')).status, 401);
    const forged = `Bearer ${jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60, opaque_user_id: 'U1', channel_id: CHANNEL, role: 'viewer' }, 'wrong-secret-wrong-secret-123456', { algorithm: 'HS256' })}`;
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: forged })).status, 401);
    const expired = `Bearer ${jwt.sign({ exp: Math.floor(Date.now() / 1000) - 600, opaque_user_id: 'U1', channel_id: CHANNEL, role: 'viewer' }, SECRET, { algorithm: 'HS256' })}`;
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: expired })).status, 401);
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: token({ opaque_user_id: 'A123' }) })).status, 401, 'logged-out viewer');
    const cfg = await req(a, 'GET', '/stream/bot/api/ext/board/config?channel_id=123', undefined, { Authorization: token({}), Origin: ORIGIN });
    assert.equal(cfg.status, 200, cfg.text);
    assert.equal(cfg.body.enabled, true);
    assert.deepEqual(cfg.body.periods, ['stream', 'week', 'all']);
    assert.equal(cfg.body.needsIdentity, true);
    assert.equal(cfg.headers['access-control-allow-origin'], ORIGIN);
    assert.doesNotMatch(JSON.stringify(cfg.body), /bits/i);
    const other = await req(a, 'GET', `/stream/bot/api/ext/board/leaders?channel_id=${CHANNEL}`, undefined, { Authorization: token({ channel_id: '123' }) });
    assert.equal(other.status, 404, 'the query never picks the channel');
    const off = app({ user: null });
    assert.deepEqual((await req(off.a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: token({}) })).body, { ok: true, enabled: false });
    assert.deepEqual((await req(off.a, 'GET', '/stream/bot/api/ext/board/leaders', undefined, { Authorization: token({}) })).body, { ok: true, enabled: false });
    const disabled = app({ user: null, extBoard: ON, enabled: false });
    assert.equal((await req(disabled.a, 'GET', '/stream/bot/api/ext/board/config', undefined, { Authorization: token({}) })).status, 404);
});

test('extension: leaders by period and kind (only offered ones); YouTube never listed for points', async () => {
    const { a } = app({ user: null, extBoard: ON });
    const pts = await req(a, 'GET', '/stream/bot/api/ext/board/leaders?period=all&kind=points', undefined, { Authorization: token({}) });
    assert.equal(pts.status, 200, pts.text);
    assert.deepEqual(pts.body.list.map((x) => x.name), ['Rowan', 'Juniper', 'Alder', 'Fern']);
    assert.ok(pts.body.list.every((x) => !('id' in x)));
    const stream = await req(a, 'GET', '/stream/bot/api/ext/board/leaders?period=stream&kind=points', undefined, { Authorization: token({}) });
    assert.deepEqual(stream.body.list.map((x) => x.name), [], 'nobody seen in the last two hours of the live stream');
    const month = await req(a, 'GET', '/stream/bot/api/ext/board/leaders?period=month&kind=points', undefined, { Authorization: token({}) });
    assert.equal(month.body.period, 'stream', 'a period the streamer did not offer falls back to the first offered');
    const watch = await req(a, 'GET', '/stream/bot/api/ext/board/leaders?period=week&kind=watch', undefined, { Authorization: token({}) });
    assert.deepEqual(watch.body.list.map((x) => [x.name, x.value]), [['Juniper', 900], ['Alder', 900]]);
});

test('extension: My card needs identity; warnings only when the streamer switched them on; tier from Wave G loyalty', async () => {
    const events = [{ type: 'mod.warning', actor_id: '900000002' }, { type: 'mod.warning', actor_id: '900000002' }];
    const { a } = app({ user: null, extBoard: ON, db: fakeDb(viewers(), events), tiers: 'Gold' });
    const anon = await req(a, 'GET', '/stream/bot/api/ext/board/me', undefined, { Authorization: token({}) });
    assert.equal(anon.status, 403);
    assert.equal(anon.body.error, 'needs_identity');
    const unknown = await req(a, 'GET', '/stream/bot/api/ext/board/me', undefined, { Authorization: token({ user_id: '999' }) });
    assert.equal(unknown.body.known, false);
    const me = await req(a, 'GET', '/stream/bot/api/ext/board/me', undefined, { Authorization: token({ user_id: '900000002' }) });
    assert.equal(me.status, 200, me.text);
    assert.equal(me.body.card.name, 'Juniper');
    assert.equal(me.body.card.points, 500);
    assert.equal(me.body.card.watchMinutes, 900, 'the linked Kick record\'s watch time counts');
    assert.equal(me.body.card.place, 2, 'behind Rowan; Nightbot is excluded');
    assert.equal(me.body.card.rank, 'Regular');
    assert.equal(me.body.card.tier, 'Gold');
    assert.equal('warnings' in me.body.card, false, 'warnings hidden by default');
    assert.equal('viewerRow' in me.body.card, false);
    assert.doesNotMatch(me.text, /platform_user_id|person_id|900000002/);
    const w = app({ user: null, extBoard: { ...ON, showWarnings: true }, db: fakeDb(viewers(), events) });
    const mw = await req(w.a, 'GET', '/stream/bot/api/ext/board/me', undefined, { Authorization: token({ user_id: '900000002' }) });
    assert.equal(mw.body.card.warnings, 2);
    const bc = await req(w.a, 'GET', '/stream/bot/api/ext/board/me', undefined, { Authorization: token({ role: 'broadcaster', channel_id: CHANNEL }) });
    assert.equal(bc.status, 200, 'the broadcaster on their own channel needs no identity prompt');
});

test('the board is built only with --with-board; the default panel is unchanged; every variant passes the package checks', async () => {
    const b = read('frontend/greenhouse/build.mjs');
    assert.match(b, /withBoard: args\.has\('--with-board'\)/);
    assert.match(read('frontend/greenhouse/src/panel-board-entry.js'), /import '\.\/board-panel\.js';\s*import '\.\/main\.js';/);
    assert.doesNotMatch(read('frontend/greenhouse/src/main.js'), /board-panel/, 'main.js (the reviewed panel) does not import it');
    const panel = read('frontend/greenhouse/src/board-panel.js').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(panel, /\.bits\b|useBits|getProducts|transaction/i, 'no Bits');
    if (process.env.CF_SKIP_PANEL_BUILD === '1') return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-board-panel-'));
    try {
        const plain = await buildPanel({ outDir: path.join(tmp, 'plain'), zipPath: path.join(tmp, 'plain.zip') });
        const board = await buildPanel({ outDir: path.join(tmp, 'board'), zipPath: path.join(tmp, 'board.zip'), withBoard: true });
        const both = await buildPanel({ outDir: path.join(tmp, 'both'), zipPath: path.join(tmp, 'both.zip'), withTts: true, withBoard: true });
        for (const d of ['plain', 'board', 'both']) assert.deepEqual(checkPanel(path.join(tmp, d)), [], d);
        const js = (d) => fs.readFileSync(path.join(tmp, d, 'panel.js'), 'utf8');
        assert.doesNotMatch(js('plain'), /ext\/board/, 'the default panel has no board');
        assert.match(js('board'), /\/stream\/bot\/api\/ext\/board/);
        assert.match(js('both'), /\/stream\/bot\/api\/ext\/tts/);
        assert.ok(plain.sizes['panel.js'] < board.sizes['panel.js'] && board.sizes['panel.js'] < both.sizes['panel.js']);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
