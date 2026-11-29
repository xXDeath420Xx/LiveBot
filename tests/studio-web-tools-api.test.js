import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createStudioToolsRouter, STATS_RANGES } from '../dashboard/routes/studio-web-tools.js';
// Wave G giveaway modes (services/certifried-bot/giveaway.js): the new rule fields at their defaults.
const WG = Object.freeze({ mode: 'keyword', activeMinutes: 10, dropInactive: false, numberMax: 100, claimSeconds: 0, vipLuck: 1, regularLuck: 1, regularHours: 10 });


/*
 * Studio Web part 2 (2026-11-22): the routes behind Chat filters, Giveaways, Stats, Stream labels and Tip links
 * (dashboard/routes/studio-web-tools.js) against a fake stream bot and a fake tokes_channels table (no database, no chat),
 * and the five hub pages (dashboard/routes/studio-web.js) in Dark, Light and Sand.
 *   - every API route needs a session; a Twitch channel that is not the user's own is a 404
 *   - chat filters: read, save (only automod and emote_filter change, values cleaned), try a message with unsaved settings
 *   - giveaways: open (checked), close, draw with the reasons when nobody can win
 *   - stats: ranges, the time zone, per day only for multi-day ranges
 *   - labels: values, the labels overlays with their addresses, goals
 *   - tip links: save (https on the service's own host), the public page only while switched on, never the key in it
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000777';

function fakeDb(rows) {
    const writes = [];
    return {
        writes,
        execute: async (sql, params = []) => {
            if (/FROM tokes_channels WHERE platform = 'twitch' AND channel_id = \?/.test(sql)) return [rows.filter((r) => r.channel_id === String(params[0]))];
            if (/SELECT channel_name, features_enabled FROM tokes_channels WHERE id = \?/.test(sql)) return [rows.filter((r) => r.id === Number(params[0]))];
            if (/^UPDATE tokes_channels SET features_enabled = JSON_SET/.test(sql)) {
                writes.push(params);
                const r = rows.find((x) => x.id === Number(params[2]));
                const f = JSON.parse(r.features_enabled || '{}');
                f.automod = JSON.parse(params[0]); f.emote_filter = JSON.parse(params[1]);
                r.features_enabled = JSON.stringify(f);
                return [{ affectedRows: 1 }];
            }
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
}
function fakeSb({ settings = {}, events = [] } = {}) {
    const calls = [];
    const profile = { id: 7, ownerDiscordId: OWNER, displayName: 'Maple Hollow', settings: { ...settings } };
    const store = {
        ensureProfile: async () => profile,
        getProfileByOwner: async (o) => (o === OWNER ? profile : null),
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'twitch', platform_user_id: '900000002', login: 'second' }],
        listEvents: async () => [],
        setSettingsKey: async (pid, k, v) => { calls.push(['set', pid, k]); profile.settings[k] = JSON.parse(JSON.stringify(v)); },
        getProfileByTipKey: async (key) => (profile.settings.tipLinks?.public && profile.settings.tipLinks.key === key ? profile : null),
    };
    const ostore = {
        lastStreamStart: async () => new Date(Date.now() - 3600_000),
        eventsSince: async (pid, since, types) => { calls.push(['since', types.length, since]); return types.includes('stream.online') ? [] : events; },
        list: async () => [{ id: 4, type: 'labels', name: 'Labels', config: { items: ['latest_follower'] } }, { id: 5, type: 'goal', name: 'Sub goal', config: {} }],
        keyOf: async (pid, id) => (id === 4 ? 'sbo_' + 'k'.repeat(40) : null),
    };
    const service = { status: () => ({ 4: { online: 1 } }), labelsSnapshot: async () => ({ values: { latest_follower: { name: 'Wren', detail: '' } }, titles: { latest_follower: 'Latest follower' } }) };
    return { sb: { store, overlays: { ostore, service }, helix: null, kick: null, streamInfo: null, io: { sendChat: async () => ({ ok: true }) } }, calls, profile };
}
function fakeGw() {
    const calls = [];
    let cur = null;
    return {
        calls,
        current: async () => cur, history: async () => [], detail: async (c, id) => ({ id, status: 'active', entries: 0 }),
        get: async (c, id) => ({ id, title: 'Prize' }),
        open: async (c, v) => { calls.push(['open', c, v]); cur = { id: 1 }; return { ok: true, id: 1 }; },
        close: async (c, id) => ({ ok: id === 1 }),
        draw: async (c, id) => (id === 1 ? { ok: true, winner: { name: 'Wren', userId: '5', tickets: 1 }, entries: 3 } : { ok: false, error: id === 2 ? 'no_entries' : 'not_found' }),
    };
}
function app({ user = { id: OWNER, username: 'juniper' }, fake = fakeSb(), db = fakeDb([{ id: 31, channel_id: '900000001', channel_name: 'maplehollow_tv', features_enabled: JSON.stringify({ commands: true, automod: { caps: true } }) }]), gw = fakeGw(), limits = {} } = {}) {
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; res.locals.uiTheme = 'dark'; next(); });
    a.use('/', createStudioToolsRouter({ getSb: async () => fake.sb, db, gw, limits, clearFilterCache: () => {} }));
    return { a, fake, db, gw };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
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

test('every API route needs a session', async () => {
    const { a } = app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/chat-filters'], ['PUT', '/stream/bot/api/chat-filters/900000001'], ['POST', '/stream/bot/api/chat-filters/900000001/try'],
        ['GET', '/stream/bot/api/giveaways'], ['POST', '/stream/bot/api/giveaways/900000001/open'], ['POST', '/stream/bot/api/giveaways/900000001/1/close'], ['POST', '/stream/bot/api/giveaways/900000001/1/draw'],
        ['GET', '/stream/bot/api/stats'], ['GET', '/stream/bot/api/labels'], ['GET', '/stream/bot/api/tip-links'], ['PUT', '/stream/bot/api/tip-links']]) {
        assert.equal((await req(a, m, u, m === 'GET' ? undefined : {})).status, 401, `${m} ${u}`);
    }
});

test('chat filters: read, save (only automod and emote_filter change), not yours is a 404', async () => {
    const { a, db } = app();
    const g = await req(a, 'GET', '/stream/bot/api/chat-filters');
    assert.equal(g.status, 200);
    assert.equal(g.body.channels.length, 1, 'only channels with a channel bot row');
    assert.equal(g.body.channels[0].automod.caps, true);
    assert.equal(g.body.channels[0].emoteFilter, true);
    const s = await req(a, 'PUT', '/stream/bot/api/chat-filters/900000001', { automod: { repeats: true, words: 'scam*', exempt: { sub: true } }, emoteFilter: false });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.automod.repeats, true);
    assert.equal(s.body.automod.caps, false, 'the whole filter set is what was sent');
    const saved = JSON.parse(db.writes[0][0]);
    assert.equal(saved.words, 'scam*');
    assert.equal(db.writes[0][1], 'false');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/chat-filters/900000002', { automod: {} })).status, 404, 'linked but no channel bot row');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/chat-filters/123', { automod: {} })).status, 404, 'not linked');
    assert.equal((await req(a, 'PUT', '/stream/bot/api/chat-filters/abc', { automod: {} })).status, 404);
    const bad = await req(a, 'PUT', '/stream/bot/api/chat-filters/900000001', { automod: { words: 'a' } });
    assert.equal(bad.status, 400);
    assert.equal(db.writes.length, 1, 'nothing written on a bad save');
    // the SQL only touches automod and emote_filter
    assert.ok(/JSON_SET\(COALESCE\(features_enabled, '\{\}'\), '\$\.automod', JSON_EXTRACT\(\?, '\$'\), '\$\.emote_filter'/.test(read('dashboard/routes/studio-web-tools.js')));
});

test('chat filters: try a message with the unsaved settings and a role', async () => {
    const { a } = app();
    const t = (body) => req(a, 'POST', '/stream/bot/api/chat-filters/900000001/try', body).then((r) => r.body);
    assert.equal((await t({ text: 'HELLO EVERYONE HOW ARE YOU' })).result, 'removed', 'the saved caps filter');
    assert.equal((await t({ text: 'HELLO EVERYONE HOW ARE YOU', role: 'vip' })).result, 'exempt');
    assert.equal((await t({ text: 'aaaaaaaaaaaaaa', automod: { repeats: true } })).result, 'removed');
    assert.equal((await t({ text: 'aaaaaaaaaaaaaa', automod: { repeats: true }, role: 'sub' })).result, 'removed');
    assert.equal((await t({ text: 'aaaaaaaaaaaaaa', automod: { repeats: true, exempt: { sub: true } }, role: 'sub' })).result, 'exempt');
    assert.equal((await t({ text: '  ' })).result, 'empty');
    assert.equal((await t({ text: 'hello there' })).result, 'allowed');
});

test('giveaways: open is checked, close and draw, and the reasons when nobody can win', async () => {
    const { a, gw } = app();
    const g = await req(a, 'GET', '/stream/bot/api/giveaways');
    assert.equal(g.status, 200);
    assert.equal(g.body.channel, '900000001');
    assert.equal(g.body.commandsOn, true);
    assert.equal((await req(a, 'POST', '/stream/bot/api/giveaways/900000001/open', { title: '', keyword: 'join' })).status, 400);
    const o = await req(a, 'POST', '/stream/bot/api/giveaways/900000001/open', { title: 'Prize', keyword: '!Join', rules: { subLuck: 4 } });
    assert.equal(o.status, 200, JSON.stringify(o.body));
    assert.deepEqual(gw.calls[0], ['open', 31, { title: 'Prize', keyword: 'join', rules: { eligible: 'everyone', subLuck: 4, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0, ...WG } }], 'the tokes_channels row, never an id from the request');
    assert.equal((await req(a, 'POST', '/stream/bot/api/giveaways/900000001/1/close')).status, 200);
    assert.equal((await req(a, 'POST', '/stream/bot/api/giveaways/900000001/9/close')).status, 404);
    const d = await req(a, 'POST', '/stream/bot/api/giveaways/900000001/1/draw', {});
    assert.equal(d.body.winner.name, 'Wren');
    assert.equal(d.body.announced, null, 'not posted unless asked');
    const none = await req(a, 'POST', '/stream/bot/api/giveaways/900000001/2/draw', {});
    assert.equal(none.status, 409);
    assert.match(none.body.message, /Nobody has entered/);
    assert.equal((await req(a, 'POST', '/stream/bot/api/giveaways/123/1/draw', {})).status, 404, 'not your channel');
});

test('stats: ranges and the time zone; per day only for several days', async () => {
    const events = [{ type: 'follow', name: 'Wren', at: new Date().toISOString() }, { type: 'tip', name: 'Hazel', amount: 5, currency: 'USD', at: new Date().toISOString() }];
    const { a, fake } = app({ fake: fakeSb({ events }) });
    const s = await req(a, 'GET', '/stream/bot/api/stats');
    assert.equal(s.body.range, 'stream');
    assert.equal(s.body.counts.followers, 1);
    assert.deepEqual(s.body.days, []);
    assert.equal(s.body.leaders.tippers[0].name, 'Hazel');
    const w = await req(a, 'GET', '/stream/bot/api/stats?range=7d&tz=America%2FChicago');
    assert.equal(w.body.timeZone, 'America/Chicago');
    assert.ok(w.body.days.length >= 7 && w.body.days.length <= 8);
    assert.equal(w.body.dayCurrency, 'USD');
    const odd = await req(a, 'GET', '/stream/bot/api/stats?range=forever&tz=Not%2FAZone');
    assert.equal(odd.body.range, 'stream');
    assert.equal(odd.body.timeZone, 'UTC');
    assert.deepEqual(Object.keys(STATS_RANGES), ['stream', '7d', '30d', '90d']);
    assert.ok(fake.calls.some((c) => c[0] === 'since' && c[1] === 2), 'stream marks read for the streams list');
});

test('labels: values, the labels overlays with their addresses, and goals', async () => {
    const { a } = app();
    const r = await req(a, 'GET', '/stream/bot/api/labels');
    assert.equal(r.status, 200);
    assert.equal(r.body.values.latest_follower.name, 'Wren');
    assert.equal(r.body.overlays.length, 1);
    assert.match(r.body.overlays[0].url, /\/stream\/bot\/overlay\/labels\/sbo_k{40}$/);
    assert.equal(r.body.overlays[0].online, 1);
    assert.deepEqual(r.body.goals, [{ id: 5, name: 'Sub goal' }]);
});

test('tip links: save and the public page, which only exists while switched on and never shows its key elsewhere', async () => {
    const { a, fake } = app();
    const g = await req(a, 'GET', '/stream/bot/api/tip-links');
    assert.equal(g.body.links.length, 0);
    assert.ok(g.body.services.some((s) => s.value === 'kofi'));
    const bad = await req(a, 'PUT', '/stream/bot/api/tip-links', { links: [{ service: 'kofi', url: 'https://evil.example/x' }] });
    assert.equal(bad.status, 400);
    const s = await req(a, 'PUT', '/stream/bot/api/tip-links', { links: [{ service: 'kofi', url: 'ko-fi.com/maple' }, { service: 'throne', url: 'https://throne.com/maple', label: 'Wishlist' }], note: 'Thank you <3', public: true });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.chatLine, 'Ko-fi: https://ko-fi.com/maple · Wishlist: https://throne.com/maple');
    const key = fake.profile.settings.tipLinks.key;
    assert.ok(s.body.publicUrl.endsWith(`/stream/bot/tips/${key}`));
    const page = await req(a, 'GET', `/stream/bot/tips/${key}`);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('Support Maple Hollow') && page.text.includes('href="https://ko-fi.com/maple"') && page.text.includes('Thank you &lt;3'));
    assert.ok(page.text.includes('rel="noopener noreferrer nofollow ugc"'));
    assert.ok(!page.text.includes(key), 'the key is not in the page');
    assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal((await req(a, 'GET', '/stream/bot/tips/' + 'x'.repeat(16))).status, 404);
    await req(a, 'PUT', '/stream/bot/api/tip-links', { links: [], public: false });
    assert.equal((await req(a, 'GET', `/stream/bot/tips/${key}`)).status, 404, 'switched off: gone');
});

// ── the pages ──

const { default: hubRouter } = await import('../dashboard/routes/studio-web.js');
function pageApp(user, theme) {
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req2, res, next) => { req2.isAuthenticated = () => !!user; req2.user = user; res.locals.csrfToken = 'test-csrf'; res.locals.uiTheme = theme; next(); });
    a.use('/', hubRouter);
    return a;
}
function wellFormed(html, label) {
    assert.equal((html.match(/<h1\b/g) || []).length, 1, `${label}: one h1`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), [], `${label}: unique ids`);
    for (const m of html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/g)) assert.ok(ids.includes(m[1]), `${label}: label for="${m[1]}" has a control`);
    assert.ok(!/localhost/i.test(html), `${label}: no localhost`);
}

test('the five pages: signed out go to sign-in; signed in render in Dark, Light and Sand with the menu and their script', async () => {
    const pages = { filters: ['Chat filters', 'filters.js'], giveaways: ['Giveaways (!join)', 'giveaways.js'], stats: ['Stream stats', 'stats.js'], labels: ['Stream labels', 'labels.js'], tips: ['Tip links', 'tips.js'] };
    for (const p of Object.keys(pages)) {
        const r = await req(pageApp(null, 'dark'), 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
    for (const theme of ['dark', 'light', 'sand']) {
        for (const [p, [menu, script]] of Object.entries(pages)) {
            const r = await req(pageApp({ id: OWNER }, theme), 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p}: ${r.text.slice(0, 300)}`);
            assert.ok(r.text.includes(`<html data-theme="${theme}"`));
            wellFormed(r.text, `${p}/${theme}`);
            assert.ok(r.text.includes(`aria-current="page">${menu}</a>`), `${p}: current in the menu`);
            assert.ok(r.text.includes(`/js/studio-web/${script}`) && r.text.includes('/js/studio-web/common.js') && r.text.includes('/js/csrf.js'));
        }
    }
    const tips = await req(pageApp({ id: OWNER }, 'dark'), 'GET', '/studio/web/tips');
    assert.ok(tips.text.includes('CertiFried never takes, holds or forwards money'), 'track-only, said plainly');
});

test('the page scripts read only their own API, and build no markup from strings', () => {
    const apis = (f) => [...new Set([...read(f).matchAll(/'(\/stream\/bot\/api\/[^'?]+)/g)].map((m) => m[1]))].sort();
    assert.deepEqual(apis('dashboard/public/js/studio-web/filters.js'), ['/stream/bot/api/chat-filters', '/stream/bot/api/chat-filters/']);
    assert.deepEqual(apis('dashboard/public/js/studio-web/giveaways.js'), ['/stream/bot/api/giveaways', '/stream/bot/api/giveaways/']);
    assert.deepEqual(apis('dashboard/public/js/studio-web/stats.js'), ['/stream/bot/api/stats']);
    assert.deepEqual(apis('dashboard/public/js/studio-web/labels.js'), ['/stream/bot/api/labels', '/stream/bot/api/overlays']);
    assert.deepEqual(apis('dashboard/public/js/studio-web/tips.js'), ['/stream/bot/api/tip-links']);
    for (const f of ['common.js', 'filters.js', 'giveaways.js', 'stats.js', 'labels.js', 'tips.js']) {
        assert.ok(!/innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(read(`dashboard/public/js/studio-web/${f}`)), f);
    }
    // the routes file: every /api route is behind needApi; the only other route is the public tip page
    const src = read('dashboard/routes/studio-web-tools.js');
    const routes = [...src.matchAll(/router\.(get|put|post|delete)\('([^']+)',\s*([A-Za-z]+)/g)].map((m) => [m[1], m[2], m[3]]);
    assert.ok(routes.length >= 12);
    for (const [, p, first] of routes) assert.equal(first, p.startsWith('/stream/bot/api/') ? 'needApi' : 'pageLimiter', p);
    assert.ok(!/router\.use\(/.test(src));
});
