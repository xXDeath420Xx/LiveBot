/*
 * The Fortnite feed is set up by the servers themselves (29 December 2026): it existed only as a row in the database, for one server. Now
 * the Content feeds page adds, changes and removes it (core/fortnite-feed.js), and the job reads each source once for all servers.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { FORTNITE_SOURCES, addFortniteFeed, changeFortniteSources, removeFortniteFeed } from '../core/fortnite-feed.js';
import { dialogStandIn } from './fixtures/dialog.js';

const G = '100000000000000001', G2 = '100000000000000002', NEWS = '100000000000000011', SHOP = '100000000000000012', ROLE = '100000000000000021';
const views = path.join(import.meta.dirname, '../dashboard/views');

function database(feeds = [], seen = []) {
    const db = miniDb({ fortnite_feeds: feeds.map((f, i) => ({ id: i + 1, guild_id: G, enabled: 1, ping_role_id: null, posted_from: null, last_checked: null, dedupe_threshold: 0.5, ...f, sources: JSON.stringify(f.sources) })),
        fortnite_feed_seen: seen.map(([guild_id, source, item_id]) => ({ guild_id, source, item_id })) },
    { ids: { fortnite_feeds: 'id' }, keys: { fortnite_feeds: ['guild_id', 'channel_id'], fortnite_feed_seen: ['guild_id', 'source', 'item_id'] } });
    pool.execute = db.execute; pool.query = db.query;
    return { feeds: db.tables.fortnite_feeds, seen: db.tables.fortnite_feed_seen, posts: (i) => JSON.parse(db.tables.fortnite_feeds[i].sources) };
}

test('a feed is added with what was chosen, and starts with what is new', async () => {
    const d = database([], [[G, 'shop', 'shop:2026-01-01'], [G2, 'shop', 'shop:2026-01-01']]);
    assert.deepEqual((await addFortniteFeed(G, { channelId: SHOP, sources: ['shop', 'cosmetics', 'rockets'], pingRoleId: ROLE })).sources, ['cosmetics', 'shop']);
    assert.deepEqual([d.feeds[0].channel_id, d.feeds[0].ping_role_id, d.posts(0), d.feeds[0].posted_from instanceof Date], [SHOP, ROLE, ['cosmetics', 'shop'], true]);
    assert.deepEqual(d.seen.map((s) => s.guild_id), [G2], 'what an earlier feed had posted is forgotten, so today\'s shop is not posted as news');
    await assert.rejects(addFortniteFeed(G, { channelId: NEWS, sources: [] }), /Choose at least one/);
});

test('one source goes to one channel of a server, because what was posted is remembered per server', async () => {
    const d = database([{ channel_id: SHOP, sources: ['shop'] }, { channel_id: NEWS, sources: ['vice'] }]);
    await assert.rejects(addFortniteFeed(G, { channelId: '100000000000000013', sources: ['shop', 'epic_status'] }), /Already posted in another channel of this server: Item shop\./);
    await assert.rejects(changeFortniteSources(G, 2, { shop: true }), /Item shop/);
    assert.equal(await changeFortniteSources(G, 1, { shop: true, epic_status: true }), true, 'its own is no other channel');
    assert.deepEqual([d.posts(0), d.posts(1)], [['epic_status', 'shop'], ['vice']]);
    assert.equal((await addFortniteFeed(G2, { channelId: SHOP, sources: ['shop'] })).sources.length, 1, 'other servers do not matter');
});

test('taking something out, putting it back and removing the feed', async () => {
    const d = database([{ channel_id: SHOP, sources: ['cosmetics', 'shop'] }], [[G, 'shop', 'a'], [G, 'cosmetics', 'b']]);
    assert.equal(await changeFortniteSources(G, 1, { shop: false }), true);
    assert.deepEqual([d.posts(0), d.seen.map((s) => s.source)], [['cosmetics'], ['cosmetics']]);
    await assert.rejects(changeFortniteSources(G, 1, { cosmetics: false }), /at least one/);
    assert.deepEqual([await changeFortniteSources(G2, 1, { vice: true }), await removeFortniteFeed(G2, 1)], [false, false], 'not from another server');
    assert.equal(await removeFortniteFeed(G, 1), true);
    assert.deepEqual([d.feeds, d.seen], [[], []]);
});

// ── the job ─────────────────────────────────────────────────────────────────────────────────────

test('every server posts the same shop, which is read once', async () => {
    const d = database([{ channel_id: SHOP, sources: ['shop'] }, { guild_id: G2, channel_id: NEWS, sources: ['shop'] }]);
    const { runFortniteFeedOnce } = await import('../jobs/fortnite-feed-checker.js');
    const sent = [], asked = [], real = globalThis.fetch;
    let day = '2026-12-28';
    globalThis.fetch = async (url) => { asked.push(url); return { ok: true, json: async () => ({ data: { date: `${day}T00:00:00Z`, entries: [{ brItems: [{ name: 'Peely' }] }] } }) }; };
    const channel = (id, guildId) => ({ id, guildId, guild: { id: guildId }, type: 0, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), messages: { fetch: async () => new Map() }, send: async (o) => { sent.push([id, o.embeds[0].title]); } });
    const guild = (id, c) => { const g = { id, channels: { cache: new Map([[c.id, c]]), fetch: async () => c }, roles: { cache: new Map() }, members: { me: {} } }; c.guild = g; return g; };
    const client = { guilds: { cache: new Map([[G, guild(G, channel(SHOP, G))], [G2, guild(G2, channel(NEWS, G2))]]) }, channels: { cache: new Map(), fetch: async (id) => [...client.guilds.cache.values()].map((g) => g.channels.cache.get(id)).find(Boolean) } };
    for (const g of client.guilds.cache.values()) g.client = client;
    try {
        await runFortniteFeedOnce(client);
        assert.deepEqual([sent, asked.length, d.seen.length], [[], 1, 2], 'the first look only remembers what is there');
        day = '2026-12-29';
        await runFortniteFeedOnce(client);
        assert.deepEqual([sent, asked.length], [[[SHOP, 'Item shop — 2026-12-29'], [NEWS, 'Item shop — 2026-12-29']], 2]);
        globalThis.fetch = async () => { throw new Error('away'); };
        await runFortniteFeedOnce(client);
        assert.equal(sent.length, 2);
    } finally { globalThis.fetch = real; }
});

// ── the page and its address ────────────────────────────────────────────────────────────────────

const server = { id: G, name: 'Maple Hollow', members: { me: { permissions: { has: () => true } } }, roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Fortnite', mentionable: true }]]) } };
function page(feeds, { calls = [], refuse = null } = {}) {
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/feeds.ejs'), { guild: server, guildId: G, redditFeeds: [], youtubeFeeds: [], twitterFeeds: [], blueskyFeeds: [], rssFeeds: [],
        fortniteFeeds: feeds, channels: [{ id: SHOP, name: 'shop', type: 0 }], roles: [{ id: ROLE, name: 'Fortnite', mentionable: true }] });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`);
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', { configurable: true, get() { return this.hasAttribute('checked'); }, set(v) { this.toggleAttribute('checked', !!v); } });
    Object.defineProperty(window.HTMLSelectElement.prototype, 'value', { configurable: true, get() { return this.dataset.v ?? ''; }, set(v) { this.dataset.v = v; } });
    window.location = { reload() {} };
    const context = vm.createContext({ window, document, CFDialog: dialogStandIn(), setTimeout: () => 0, Event: window.Event,
        fetch: async (url, o) => { calls.push([o.method, url, o.body ? JSON.parse(o.body) : null]); return { ok: !refuse, status: refuse ? 400 : 200, json: async () => (refuse ? { error: refuse } : { success: true }) }; } });
    for (const s of document.querySelectorAll('script:not([src])')) if (s.textContent.includes('data-fd-api')) vm.runInContext(s.textContent, context);
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    return { document, calls, click: async (n) => { n.dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); }, box: document.querySelector('.fd-fortnite-add') };
}

test('the page has the form also when there is no feed yet, and says what is missing', async () => {
    const p = page([]);
    assert.equal(p.document.getElementById('fd-fortnite-title').textContent.trim(), 'Fortnite 0');
    const boxes = [...p.box.querySelectorAll('[data-fn-source]')], say = () => p.box.querySelector('[data-fd-add-status]').textContent, add = p.box.querySelector('button');
    assert.deepEqual(boxes.map((b) => [b.dataset.fnSource, b.closest('label').textContent.trim()]), Object.entries(FORTNITE_SOURCES), 'the names of the page are those of the feed');
    await p.click(add);
    assert.equal(say(), 'Choose at least one thing to post.');
    boxes[4].checked = true;
    await p.click(add);
    assert.equal(say(), 'Choose a channel to post in.');
    p.box.querySelector('select').value = SHOP;
    await p.click(add);
    assert.deepEqual([p.calls, say()], [[['POST', `/api/guilds/${G}/feeds/fortnite`, { channel_id: SHOP, sources: ['shop'] }]], 'Added. What comes from now on is posted.']);

    const no = page([], { refuse: 'Already posted in another channel of this server: Item shop. Take it out there first.' });
    [...no.box.querySelectorAll('[data-fn-source]')][4].checked = true;
    no.box.querySelector('select').value = SHOP;
    await no.click(no.box.querySelector('button'));
    assert.match(no.box.querySelector('[data-fd-add-status]').textContent, /^Already posted in another channel/);
});

test('an existing feed can be changed and removed on the page', async () => {
    const p = page([{ id: 7, guild_id: G, channel_id: SHOP, sources: '["epic_news","shop"]', enabled: 1, ping_role_id: ROLE }]);
    const edit = p.document.querySelector('tr.fd-edit-row[data-feed-kind="fortnite"]');
    assert.deepEqual([...edit.querySelectorAll('[data-f^="source_"]')].filter((b) => b.checked).map((b) => b.dataset.f), ['source_epic_news', 'source_shop']);
    await p.click(p.document.querySelector('[data-fd-act="remove"][data-feed-kind="fortnite"]'));
    assert.deepEqual(p.calls, [['DELETE', `/api/guilds/${G}/feeds/fortnite/7`, null]]);
});

test('the address checks the channel and the role, and changes only this server\'s feeds', async () => {
    const d = database([{ channel_id: SHOP, sources: ['shop'] }, { guild_id: G2, channel_id: NEWS, sources: ['shop'] }]);
    const channel = { id: NEWS, guildId: G, type: 0, permissionsFor: () => ({ has: () => true }) };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, { ...server, channels: { cache: new Map([[NEWS, channel]]), fetch: async () => null } }]]) } }) };
    const app = express();
    const { default: router } = await import('../dashboard/routes/api/features/feeds.js');
    app.use(express.json());
    app.use('/api/guilds/:guildId/feeds', router);
    const web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const go = async (method, tail, body) => {
        const res = await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${G}/feeds/fortnite${tail}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return [res.status, (await res.json()).error || 'ok'];
    };
    try {
        assert.match((await go('POST', '', { channel_id: SHOP, sources: ['vice'] })).join(' '), /^400 Choose a text or announcement channel/);
        assert.match((await go('POST', '', { channel_id: NEWS, sources: ['vice'], ping_role_id: '100000000000000099' })).join(' '), /^400 That ping role is not a role/);
        assert.match((await go('POST', '', { channel_id: NEWS, sources: ['shop'] })).join(' '), /^400 Already posted/);
        assert.deepEqual(await go('POST', '', { channel_id: NEWS, sources: ['vice'], ping_role_id: ROLE }), [200, 'ok']);
        assert.deepEqual([d.feeds.length, d.feeds[2].ping_role_id], [3, ROLE]);
        assert.deepEqual(await go('PATCH', '/1', { source_shop: false, source_cosmetics: true }), [200, 'ok']);
        assert.deepEqual(d.posts(0), ['cosmetics']);
        assert.match((await go('PATCH', '/1', { source_cosmetics: false })).join(' '), /^400 Choose at least one/);
        assert.deepEqual([(await go('PATCH', '/2', { source_vice: true }))[0], (await go('DELETE', '/2'))[0], (await go('PATCH', '/1', {}))[0]], [404, 404, 400]);
        assert.deepEqual(await go('DELETE', '/1'), [200, 'ok']);
        assert.deepEqual(d.feeds.map((f) => f.guild_id), [G2, G]);
    } finally { web.close(); delete global.botManager; }
});
