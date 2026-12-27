import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as optouts from '../core/viewer-optouts.js';
import { createIngest } from '../core/stream-bot/ingest.js';

/*
 * Viewer opt-outs (core/viewer-optouts.js, migration 548): a viewer stops future collection on /privacy/viewer.
 * Covered: the module (levels, account cleaning, the anonymous user, login lookups, the page's read and write against a
 * fake database), the stream bot intake (an opted-out viewer's chat is published but never stored; an 'all' viewer's chat
 * reaches only the moderation check; their follow alerts as Anonymous; someone else's event that names them is stored
 * with the name removed), and the wiring into every other place that keeps viewer data (relay, developer API, viewer
 * records, moderation history, Twitch analytics, Tokes, boot, the page).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test.afterEach(() => optouts.resetViewerOptOutsForTests());

test('levels: unknown viewers are kept; chat and all as chosen; never started means nobody is opted out', async () => {
    assert.equal(optouts.levelOf('twitch', '555001'), null, 'not loaded: fail open');
    await optouts.ready();
    optouts.setViewerOptOutsForTests({ 'twitch:1001': 'chat', 'kick:2002': 'all' }, undefined, { 'kick:sorrel': 'all' });
    assert.equal(optouts.levelOf('twitch', '1001'), 'chat');
    assert.equal(optouts.levelOf('twitch', 1001), 'chat', 'numbers and strings alike');
    assert.equal(optouts.levelOf('kick', '1001'), null, 'per platform');
    assert.equal(optouts.levelOf('kick', '2002'), 'all');
    assert.equal(optouts.levelOf('twitch', null), null);
    assert.equal(optouts.keepsChat('twitch', '1001'), false);
    assert.equal(optouts.tracks('twitch', '1001'), true, "'chat' still has a viewer record");
    assert.equal(optouts.tracks('kick', '2002'), false);
    assert.equal(optouts.levelOfLogin('kick', '@Sorrel'), 'all', 'login lookups ignore case and a leading @');
    assert.equal(optouts.levelOfLogin('twitch', 'sorrel'), null);
});

test('cleanAccounts: only Twitch, Kick and YouTube with well-formed ids, once each, login lower case', () => {
    const out = optouts.cleanAccounts([
        { platform: 'Twitch', id: '555001', login: 'MapleFan_88' },
        { platform: 'twitch', id: '555001' },
        { platform: 'kick', id: 'abc' },
        { platform: 'youtube', id: 'UC' + 'a'.repeat(22), login: null },
        { platform: 'youtube', id: 'not-a-channel' },
        { platform: 'discord', id: '123456789012345678' },
        { platform: 'kick', id: '777001', login: 'bad login!' },
    ]);
    assert.deepEqual(out, [
        { platform: 'twitch', id: '555001', login: 'maplefan_88' },
        { platform: 'youtube', id: 'UC' + 'a'.repeat(22), login: null },
        { platform: 'kick', id: '777001', login: null },
    ]);
});

test('anonymous keeps roles only', () => {
    assert.deepEqual(optouts.anonymous({ id: '5', login: 'rowan', name: 'Rowan', roles: ['subscriber'] }), { id: null, login: null, name: 'Anonymous', roles: ['subscriber'] });
    assert.deepEqual(optouts.anonymous(null).roles, []);
});

test('getFor / setFor against a fake database; the in-memory list follows at once', async () => {
    const rows = new Map();
    const queries = [];
    const fakeDb = {
        async query(sql, params = []) {
            queries.push(sql);
            if (sql.startsWith('INSERT')) { rows.set(`${params[0]}:${params[1]}`, { platform: params[0], platform_user_id: params[1], login: params[2], level: params[3] }); return [{}]; }
            if (sql.startsWith('DELETE')) { rows.delete(`${params[0]}:${params[1]}`); return [{}]; }
            if (sql.startsWith('SELECT')) return [[...rows.values()]];
            throw new Error('unexpected ' + sql);
        },
    };
    optouts.setViewerOptOutsForTests({}, fakeDb);
    const me = [{ platform: 'twitch', id: '555001', login: 'MapleFan_88' }, { platform: 'kick', id: '777001', login: 'maplefan_88' }];
    assert.equal(await optouts.setFor(me, 'chat'), 2);
    assert.deepEqual(await optouts.getFor(me), { 'twitch:555001': 'chat', 'kick:777001': 'chat' });
    assert.equal(optouts.levelOf('kick', '777001'), 'chat');
    await optouts.setFor(me, 'all');
    assert.equal(optouts.levelOf('twitch', '555001'), 'all');
    assert.equal(optouts.levelOfLogin('twitch', 'maplefan_88'), 'all');
    await optouts.setFor(me, null);
    assert.deepEqual(await optouts.getFor(me), {});
    assert.equal(optouts.levelOf('twitch', '555001'), null);
    assert.equal(optouts.levelOfLogin('kick', 'maplefan_88'), null);
    await assert.rejects(optouts.setFor(me, 'everything'), /unknown opt-out level/);
    assert.equal(await optouts.setFor([{ platform: 'discord', id: '1' }], 'all'), 0, 'nothing to save for other platforms');
    assert.ok(queries.every((q) => !/\$\{|'\s*\+/.test(q)), 'parameterised');
});

test('a missing table (migration 548 not run) loads as an empty list', async () => {
    optouts.resetViewerOptOutsForTests();
    optouts.setViewerOptOutsForTests({ 'twitch:1': 'all' }, { query: async () => { const e = new Error('no table'); e.code = 'ER_NO_SUCH_TABLE'; throw e; } });
    assert.equal(await optouts.reloadViewerOptOutsLocal(), 0);
    assert.equal(optouts.levelOf('twitch', '1'), null);
});

// ── The stream bot intake ────────────────────────────────────────────────────────────────────────────────────────────
function harness({ storeChat = true } = {}) {
    const stored = [];
    const published = [];
    const handled = [];
    const privateChecks = [];
    const store = {
        profilesForChannel: async () => [{ profileId: 7 }],
        getProfile: async () => ({ id: 7, enabled: true, storeChat }),
        insertEvent: async (pid, ev) => { stored.push(ev); return stored.length; },
    };
    const feed = { publish: (pid, ev) => published.push(ev) };
    const engine = { handleEvent: async (p, ev) => { handled.push(ev); } };
    const ingest = createIngest({ store, engine, feed, optouts });
    ingest.setPrivateChat(async (pid, ev) => { privateChecks.push(ev); });
    return { ingest, stored, published, handled, privateChecks };
}
const chat = (userId, login, text, extra = {}) => ({ broadcaster_user_id: '900', chatter_user_id: userId, chatter_user_login: login, chatter_user_name: login, message_id: `m${Math.random()}`, message: { text, fragments: [{ type: 'text', text }] }, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 20));

test("intake: 'chat' viewer's lines are published (commands, points) but never stored; others still are", async () => {
    optouts.setViewerOptOutsForTests({ 'twitch:1001': 'chat' });
    const h = harness();
    await h.ingest.twitch('channel.chat.message', chat('1001', 'maple', 'hello'), 'channel.chat.message');
    await h.ingest.twitch('channel.chat.message', chat('1002', 'rowan', 'hi'), 'channel.chat.message');
    await settle();
    assert.equal(h.stored.length, 1);
    assert.equal(h.stored[0].user.id, '1002');
    assert.equal(h.published.length, 2, 'both on the live feed');
    assert.equal(h.published.find((e) => e.user?.id === '1001')?.metadata?.privacy, 'chat', 'marked so relay and history skip it');
    assert.equal(h.handled.length, 2, 'commands still run for both');
});

test("intake: 'all' viewer's chat reaches only the moderation check", async () => {
    optouts.setViewerOptOutsForTests({ 'twitch:2002': 'all' });
    const h = harness();
    await h.ingest.twitch('channel.chat.message', chat('2002', 'juniper', 'buy followers at spam.example'), 'channel.chat.message');
    await settle();
    assert.equal(h.stored.length, 0);
    assert.equal(h.published.length, 0);
    assert.equal(h.handled.length, 0, 'no commands, no points');
    assert.equal(h.privateChecks.length, 1, 'filters and mod commands still see it');
    assert.equal(h.privateChecks[0].message, 'buy followers at spam.example');
});

test("intake: 'all' viewer's follow alerts as Anonymous and keeps no account", async () => {
    optouts.setViewerOptOutsForTests({ 'twitch:2002': 'all' });
    const h = harness();
    await h.ingest.twitch('channel.follow', { broadcaster_user_id: '900', user_id: '2002', user_login: 'juniper', user_name: 'Juniper', followed_at: '2026-12-20T12:00:00Z' }, 'channel.follow');
    await settle();
    assert.equal(h.stored.length, 1);
    const ev = h.stored[0];
    assert.equal(ev.user.id, null);
    assert.equal(ev.user.login, null);
    assert.equal(ev.user.name, 'Anonymous');
    assert.equal(ev.raw, null, 'no raw payload with their id');
    assert.ok(!JSON.stringify(ev).includes('2002') && !JSON.stringify(ev).toLowerCase().includes('juniper'), 'their id and login appear nowhere');
    assert.equal(h.published[0].user.name, 'Anonymous');
});

test("intake: 'chat' viewer's resub message text is not stored; the sub is", async () => {
    optouts.setViewerOptOutsForTests({ 'twitch:1001': 'chat' });
    const h = harness();
    await h.ingest.twitch('channel.subscription.message', { broadcaster_user_id: '900', user_id: '1001', user_login: 'maple', user_name: 'Maple', tier: '1000', cumulative_months: 3, message: { text: 'my private words' } }, 'channel.subscription.message');
    await settle();
    assert.equal(h.stored.length, 1);
    assert.equal(h.stored[0].message, null);
    assert.equal(h.stored[0].raw, null);
    assert.equal(h.stored[0].user.id, '1001', 'the sub itself is still theirs');
});

// ── Wiring ──────────────────────────────────────────────────────────────────────────────────────────────────────────
test('wiring: every place that keeps viewer data checks the opt-out', () => {
    const has = (file, ...needles) => { const s = read(file); for (const n of needles) assert.ok(s.includes(n), `${file}: ${n}`); };
    has('core/stream-bot/index.js', "import * as viewerOptOuts from '../viewer-optouts.js'", 'optouts: viewerOptOuts', 'ingest.setPrivateChat');
    has('core/stream-bot/moderation/index.js', '!pub.metadata?.privacy) mstore.addChat', 'service.checkPrivateChat');
    has('core/stream-bot/relay/index.js', 'if (pub.metadata?.privacy) return 0;');
    has('core/stream-bot/devapi/index.js', "ev?.metadata?.privacy && ev.type === 'chat'");
    has('core/stream-bot/viewers/service.js', 'viewerTracked(ch.platform, u.id)');
    has('core/stream-xp/service.js', "(twitchId ? optOutLevel('twitch', twitchId) : null) || (login ? optOutLevelLogin('twitch', login) : null)", "if (level === 'all' || (level === 'chat' && kind === 'chat')) return 0;");
    has('jobs/stream-xp-scheduler.js', 'optOutLevel: optouts.levelOf', 'optOutLevelLogin: optouts.levelOfLogin', 'optouts.startViewerOptOuts()');
    has('core/twitch-analytics-ingest.js', "viewerOptOut('twitch', data.user_id)");
    has('core/twitch-extra-capture.js', "viewerOptOut('twitch', userId) === 'all'", "viewerOptOut('twitch', event?.user_id)");
    has('core/twitch-eventsub-manager.js', "viewerOptOut('twitch', event?.chatter_user_id)", "viewerOptOut('twitch', event.chatter_user_id)) return;");
    has('core/twitch-analytics-cron.js', 'followerTotal', "viewerOptOut('twitch', id) === 'all'");
    has('jobs/twitch-analytics-aggregator.js', 'skippedOptOuts');
    has('core/twitch-integrity-report.js', "viewerOptOut('twitch', found.get(l).id) === 'all'");
    has('services/certifried-bot/command-handler.js', "if (viewerOptOut(platform, userId) === 'all') return;");
    has('index.js', "import('./core/viewer-optouts.js').then((m) => m.startViewerOptOuts())");
    has('services/dashboard/run.js', 'startViewerOptOuts()');
    has('dashboard/routes/privacy-viewer.js', "router.post('/privacy/viewer/opt-out'", 'optouts.setFor(withLogin(accounts)');
    has('dashboard/views/privacy-viewer.ejs', 'action="/privacy/viewer/opt-out"', 'name="level" value="all"', 'Moderation still applies');
    has('dashboard/views/privacy-tailwind.ejs', 'id="viewer-opt-out"');
    has('core/privacy-map.js', "viewer_privacy_optouts: M('platform'");
    has('core/platform-account-privacy.js', "table: 'viewer_privacy_optouts'", "kind: 'keep'");
    // The Tokes gate comes after the moderation checks (Defender and Kick automod), so they still run on everyone.
    const tokes = read('services/certifried-bot/command-handler.js');
    assert.ok(tokes.indexOf("viewerOptOut(platform, userId) === 'all'") > tokes.indexOf('runKickAutomod('), 'after Kick automod');
});

// ── The page ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('route: POST /privacy/viewer/opt-out saves the choice for the signed-in accounts only', async () => {
    const http = (await import('node:http')).default;
    const express = (await import('express')).default;
    const { createPrivacyViewerRouter } = await import('../dashboard/routes/privacy-viewer.js');
    const saved = [];
    const fakeOptouts = {
        getFor: async (acc) => Object.fromEntries(acc.map((a) => [`${a.platform}:${a.id}`, saved.at(-1)?.level]).filter(([, l]) => l)),
        setFor: async (acc, level) => { saved.push({ acc, level }); return acc.length; },
    };
    const privacy = { exportForAccounts: async () => ({ tables: {}, note: '' }), deleteForAccounts: async () => ({ deleted: {} }) };
    const session = {};
    const a = express();
    a.use(express.urlencoded({ extended: false }));
    a.use((req, res, next) => { req.session = session; next(); });
    a.engine('ejs', (file, locals, cb) => cb(null, JSON.stringify({ optOut: locals.optOut, message: locals.message, counts: locals.counts })));
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use(createPrivacyViewerRouter({ signIn: { configured: () => true }, privacy, optouts: fakeOptouts, limits: false }));
    const server = http.createServer(a);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (body) => fetch(base + '/privacy/viewer/opt-out', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    try {
        let r = await post('level=all');
        assert.equal(r.headers.get('location'), '/privacy/viewer');
        assert.equal(saved.length, 0, 'signed out: nothing saved');
        session.privacyViewer = { accounts: [{ platform: 'twitch', id: '555001', login: 'maplefan_88', at: Date.now() }] };
        r = await post('level=everything');
        assert.equal(saved.length, 0, 'unknown level refused');
        r = await post('level=chat');
        assert.deepEqual(saved.at(-1), { acc: [{ platform: 'twitch', id: '555001', login: 'maplefan_88' }], level: 'chat' });
        let page = await (await fetch(base + '/privacy/viewer')).json();
        assert.equal(page.optOut, 'chat');
        assert.match(page.message, /does not keep your chat/);
        r = await post('level=none');
        assert.equal(saved.at(-1).level, null, "'Keep as normal' removes the row");
        page = await (await fetch(base + '/privacy/viewer')).json();
        assert.equal(page.optOut, 'none');
    } finally {
        await new Promise((r) => server.close(r));
    }
});

test('page: the opt-out form shows the current choice, carries CSRF, and says moderation still applies', async () => {
    const ejs = (await import('ejs')).default;
    const file = path.join(root, 'dashboard/views/privacy-viewer.ejs');
    const html = ejs.render(read('dashboard/views/privacy-viewer.ejs'), { user: null, providers: { twitch: true, kick: true }, counts: [], message: null, error: null, deleted: null, csrfToken: 'tok123', accounts: [{ platform: 'twitch', login: 'maplefan_88' }], optOut: 'all' }, { filename: file });
    assert.ok(html.includes('action="/privacy/viewer/opt-out"'));
    assert.match(html, /value="all" checked/);
    assert.ok(!/value="chat" checked/.test(html) && !/value="none" checked/.test(html));
    assert.equal((html.match(/name="_csrf" value="tok123"/g) || []).length, 3, 'sign-out, opt-out and delete carry the CSRF token');
    assert.ok(html.includes('Moderation still applies'));
    const off = ejs.render(read('dashboard/views/privacy-viewer.ejs'), { user: null, providers: {}, counts: [], message: null, error: null, deleted: null, csrfToken: 't', accounts: [{ platform: 'twitch', login: 'x' }], optOut: null }, { filename: file });
    assert.ok(!off.includes('/privacy/viewer/opt-out'), 'hidden when the opt-out store is not available');
});
