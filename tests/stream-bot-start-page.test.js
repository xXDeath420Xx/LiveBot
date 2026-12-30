/*
 * The stream bot's start page (SBOT-16): a profile is only made when somebody opens a stream bot page, and the parts most streamers
 * begin with come first, with every other page behind "More". No database, no Twitch.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { parseHTML } from 'linkedom';

process.env.NODE_ENV = 'test';
const { createPermissionsRouter } = await import('../dashboard/routes/stream-bot-permissions.js');
const { createHomeRouter } = await import('../dashboard/routes/home.js');
const { CHANNEL_MENU } = await import('../core/site-places.js');
const { startParts, FIRST } = await import('../core/stream-bot/start-parts.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUILD = '100000000000000050';
const USER = { id: '100000000000000001', username: 'juniper', guilds: [{ id: GUILD, name: 'Maple Hollow', permissions: '32', owner: false }] };

/** A store that counts the profiles it was asked to make; profile: the one this person has, or null. */
function fakeStore(profile = null, grant = null) {
    const made = [];
    return { made, store: {
        getProfileByOwner: async (id) => { assert.equal(id, USER.id); return profile; },
        ensureProfile: async (id) => { made.push(id); return { id: 99 }; },
        getTwitchGrant: async (pid) => { assert.equal(pid, 7, 'only with a profile'); return grant; },
        listChannels: async (pid) => { assert.equal(pid, 7, 'only with a profile'); return []; }, listDevices: async () => [],
    } };
}
async function banner(store, rows = [], query = '') {
    const app = express();
    app.use((req, res, next) => { req.isAuthenticated = () => true; req.user = USER; next(); });
    app.use('/', createPermissionsRouter({ deps: async () => ({ store, db: { query: async () => [rows] } }) }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try { return await (await fetch(`http://127.0.0.1:${server.address().port}/stream/bot/api/permissions${query}`)).json(); } finally { server.close(); }
}

test('the banner on the server pages looks a profile up and never makes one', async () => {
    const f = fakeStore();
    const r = await banner(f.store);
    assert.deepEqual([r.ok, r.banner.show, f.made], [true, false, []]);
});

test('somebody without a profile still hears about the Twitch sign-in of a server they manage', async () => {
    const f = fakeStore();
    const old = [{ broadcaster_twitch_username: 'maplehollow', token_scopes: 'user:read:email', tier_b_scopes: '', has_tier_b: 0, broadcaster_token_status: 'ok', tier_b_token_status: null }];
    const with_ = await banner(f.store, old, `?guild=${GUILD}`);
    const without = await banner(f.store, old, '?guild=100000000000000051');
    assert.equal(without.banner.show, false, 'a server they do not manage is ignored');
    assert.equal(with_.banner.show, true);
    assert.deepEqual(f.made, []);
});

test('somebody who has a profile gets the banner as before', async () => {
    const f = fakeStore({ id: 7 }, { status: 'active', scopes: ['bits:read'] });
    const r = await banner(f.store);
    assert.equal(r.banner.show, true);
    assert.equal(r.banner.items[0].platform, 'twitch');
    assert.deepEqual(f.made, []);
});

/** What /home gives its page for USER. */
async function home(store) {
    const app = express();
    let got = null;
    app.use((req, res, next) => { req.isAuthenticated = () => true; req.user = USER; req.session = {}; res.locals.newLayout = true; res.render = (_view, locals) => { got = locals; res.end(); }; next(); });
    app.use(createHomeRouter({ guildsFor: async () => [], streamBot: async () => ({ store }), editors: { editableBy: async () => [] }, playersOfPerson: async () => [], drift: { countDrift: async () => new Map(), getDriftState: async () => null } }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try { await fetch(`http://127.0.0.1:${server.address().port}/home`); return got; } finally { server.close(); }
}

test('Home shows no channels for somebody who never opened the stream bot, and makes no profile for them', async () => {
    const f = fakeStore();
    const { channels } = await home(f.store);
    assert.deepEqual([channels.list, channels.studio, !!channels.failed], [[], null, false]);
    assert.deepEqual(f.made, []);
});

test('the start page has every page of the menu exactly once: a few with a sentence, the rest behind More', () => {
    const { first, more } = startParts();
    assert.equal(first.length, FIRST.length, 'each of the first ones is a page of the menu');
    assert.ok(first.length >= 6 && first.length <= 12, 'few enough to read');
    const rest = more.flatMap((s) => s.pages.map((p) => p.href));
    const all = CHANNEL_MENU.flatMap((s) => s.pages.map((p) => p.href)).filter((h) => h !== '/stream/bot');
    assert.deepEqual([...first.map((p) => p.href), ...rest].sort(), all.sort());
    assert.ok(more.every((s) => s.pages.length), 'no empty group');
});

test('a page that is new in the menu appears under More by itself; one that is gone from it disappears', () => {
    const menu = [{ label: 'Chat bot', about: 'x', pages: [{ href: '/studio/web/commands', label: 'Commands' }, { href: '/studio/web/brand-new', label: 'Brand new' }] }];
    const { first, more } = startParts(menu);
    assert.deepEqual(first.map((p) => p.href), ['/studio/web/commands']);
    assert.deepEqual(more, [{ label: 'Chat bot', about: 'x', pages: [{ href: '/studio/web/brand-new', label: 'Brand new' }] }]);
});

const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const page = (channelsOf) => parseHTML(engine.renderFile(path.join(views, 'stream-bot/overview.ejs'), { user: USER, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', settings: {}, _locals: {},
    ready: { setup: true, ready: false, items: [] }, channels: channelsOf, devicesOnline: [], counts: [], events: [], automationCount: 0, enabledCount: 0, grant: null, parts: startParts() })).document;

test('without a channel the parts come right after the first steps, with one at the end of the page; "More" is closed', () => {
    const order = (doc) => [...doc.querySelectorAll('.cf-section h2')].map((h) => h.textContent.trim());
    const empty = page([]);
    assert.deepEqual(order(empty).slice(0, 3), ['What you can set up', 'More', 'Channels']);
    const busy = page([{ id: 1, platform: 'twitch', platformLabel: 'Twitch', login: 'maplehollow', displayName: 'Maple Hollow', live: null, liveSince: null, ok: true }]);
    assert.deepEqual(order(busy).slice(-2), ['What you can set up', 'More']);
    for (const doc of [empty, busy]) {
        const more = doc.getElementById('sb-parts-more');
        assert.equal(more.hasAttribute('open'), false);
        assert.equal(more.querySelectorAll('a[href="/studio/web/giveaways"]').length, 1);
        assert.equal(doc.querySelectorAll('#sb-parts-more').length, 1);
    }
});
