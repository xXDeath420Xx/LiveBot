/*
 * "Send some videos to another channel" on the TikTok page (29 December 2026): the rules existed only in the database, for one server.
 * core/caption-routes.js holds the rule itself, which the video job, the address and the page share.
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
import { captionRoutes, channelForCaption, parseWords, removeCaptionRoute, saveCaptionRoute, wordIn } from '../core/caption-routes.js';
import { dialogStandIn } from './fixtures/dialog.js';

const G = '100000000000000001', G2 = '100000000000000002', MAIN = '100000000000000011', DOGS = '100000000000000012', GONE = '100000000000000013';

function database(routes = []) {
    const db = miniDb({
        subscriptions: [{ subscription_id: 1, guild_id: G, streamer_id: 5 }, { subscription_id: 2, guild_id: G, streamer_id: 6 }, { subscription_id: 3, guild_id: G2, streamer_id: 5 }],
        streamers: [{ streamer_id: 5, username: 'zoe', platform: 'tiktok' }, { streamer_id: 6, username: 'max', platform: 'twitch' }],
        feed_caption_routes: routes.map((r, i) => ({ id: i + 1, subscription_id: 1, guild_id: G, channel_id: DOGS, enabled: 1, ...r, match_terms: JSON.stringify(r.words) })),
    }, { ids: { feed_caption_routes: 'id' } });
    pool.execute = db.execute; pool.query = db.query;
    return { db, rows: db.tables.feed_caption_routes };
}

test('words: separated by commas or lines, each once; whole words and hashtags', () => {
    assert.deepEqual(parseWords(' Ellie, #DogMom ,, ellie\nfur  baby, #'), ['ellie', '#dogmom', 'fur baby']);
    const words = ['ellie', '#dogmom', 'fur baby', 'c++'];
    assert.equal(wordIn(words, 'Meet ELLIE!'), 'ellie');
    for (const other of ['education', 'bobcat', 'a catwalk', 'cats']) assert.equal(wordIn(['cat'], other), null, other);
    assert.equal(wordIn(['#dog'], 'my #dogsoftiktok'), '#dog', 'a tag also finds the longer ones it begins');
    assert.equal(wordIn(words, 'my fur baby'), 'fur baby');
    assert.equal(wordIn(words, 'fyp #DogMom'), '#dogmom');
    assert.equal(wordIn(words, 'learning c++ today'), 'c++', 'signs with a meaning of their own do no harm');
    assert.equal(wordIn(['', ' '], 'anything'), null);
    assert.equal(wordIn(words, null), null);
});

test('the first rule that fits decides, only for its creator, and a fault never swallows the video', async () => {
    database([{ words: ['off'], enabled: 0 }, { words: ['puppy'], channel_id: DOGS }, { words: ['puppy', 'cat'], channel_id: MAIN }]);
    assert.deepEqual(await channelForCaption(1, 'A puppy and a cat'), { channelId: DOGS, word: 'puppy' });
    assert.deepEqual(await channelForCaption(1, 'cat only'), { channelId: MAIN, word: 'cat' });
    assert.deepEqual([await channelForCaption(1, 'off'), await channelForCaption(2, 'puppy'), await channelForCaption(1, '')], [null, null, null]);
    pool.execute = async () => { throw new Error('away'); };
    assert.equal(await channelForCaption(1, 'puppy'), null);
});

test('rules are made, changed and removed by their own server, for its TikTok creators', async () => {
    const { rows } = database();
    const id = await saveCaptionRoute(G, { creatorId: '1', words: 'Puppy, #dogmom', channelId: DOGS });
    assert.deepEqual([rows.length, JSON.parse(rows[0].match_terms), rows[0].channel_id], [1, ['puppy', '#dogmom'], DOGS]);
    await assert.rejects(saveCaptionRoute(G, { creatorId: 1, words: ' , ', channelId: DOGS }), /at least one word/);
    await assert.rejects(saveCaptionRoute(G, { creatorId: 1, words: 'x'.repeat(4001), channelId: DOGS }), /too many words/);
    for (const creatorId of [2, 3, 99, 'x']) await assert.rejects(saveCaptionRoute(G, { creatorId, words: 'puppy', channelId: DOGS }), /TikTok creators of this server/, String(creatorId));
    await assert.rejects(saveCaptionRoute(G2, { id, creatorId: 3, words: 'puppy', channelId: DOGS }), /not there any more/);
    assert.equal(await saveCaptionRoute(G, { id, creatorId: 1, words: 'cat', channelId: MAIN }), id);
    assert.deepEqual((await captionRoutes(G)).map((r) => [r.creator, r.words, r.channelId]), [['zoe', ['cat'], MAIN]]);
    assert.deepEqual([await removeCaptionRoute(G2, id), await removeCaptionRoute(G, id), rows.length], [false, true, 0]);
});

test('a rule of a creator who is not followed any more is still shown, so it can be removed', async () => {
    database([{ words: ['puppy'], subscription_id: 77 }]);
    assert.deepEqual((await captionRoutes(G)).map((r) => r.creator), [null]);
});

test('the video goes to the channel of the rule, and to the creator\'s own when that channel is gone', async () => {
    const { announceVideo } = await import('../jobs/tiktok-video-checker.js');
    const run = async (description, rule) => {
        const { db } = database([{ words: ['puppy'], channel_id: rule }]);
        db.on(/feed_latency_ledger/, () => ({ affectedRows: 1 }));
        const sent = [], channel = (id) => [id, { id, send: async () => { sent.push(id); return { id: '1' }; } }];
        const guild = { id: G, channels: { cache: new Map([channel(MAIN), channel(DOGS)]) } };
        await announceVideo({ guilds: { cache: new Map([[G, guild]]) } }, { subscription_id: 1, guild_id: G, video_announcement_channel_id: MAIN, tiktok_embed_video: 0 },
            { video_id: 'v1', url: 'https://www.tiktok.com/@zoe/video/1', description, thumbnail: 'https://img.example/1.png' }, 'zoe', null);
        return sent;
    };
    assert.deepEqual([await run('my puppy', DOGS), await run('my game', DOGS), await run('my puppy', GONE)], [[DOGS], [MAIN], [MAIN]]);
});

// ── the page ────────────────────────────────────────────────────────────────────────────────────

const views = path.join(import.meta.dirname, '../dashboard/views');
async function page(routes, { subs = [{ subscription_id: 1, username: 'zoe' }], refuse = null } = {}) {
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/tiktok-captions.ejs'), { guild: { id: G }, tiktokSubs: subs, channels: [{ id: MAIN, name: 'videos' }, { id: DOGS, name: 'dogs' }] });
    assert.doesNotMatch(html.split('<script>')[0], /undefined/);
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`), calls = [];
    for (const tag of ['HTMLSelectElement', 'HTMLTextAreaElement']) Object.defineProperty(window[tag].prototype, 'value', { configurable: true, get() { return this.dataset.v ?? this.querySelector?.('option')?.getAttribute('value') ?? ''; }, set(v) { this.dataset.v = v; } });
    window.HTMLElement.prototype.focus = () => {};
    const context = vm.createContext({ window, document, CFDialog: dialogStandIn(), fetch: async (url, o) => {
        if (o.method !== 'GET') calls.push([o.method, url.split('/tiktok-captions')[1], o.body ? JSON.parse(o.body) : null]);
        const bad = refuse && o.method !== 'GET';
        return { ok: !bad, status: bad ? 400 : 200, json: async () => (bad ? { error: refuse } : { routes: structuredClone(routes) }) };
    } });
    for (const s of document.querySelectorAll('script')) vm.runInContext(s.textContent, context);
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    const $ = (id) => document.getElementById(`cfk-captions-${id}`);
    return { document, calls, $, fire: async (n, type) => { n.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true })); await settle(); } };
}
const RULE = { id: 4, creatorId: 1, creator: 'zoe', words: ['puppy', '#dogmom'], channelId: DOGS };

test('the page lists the rules; Edit fills the form and Save changes that rule', async () => {
    const p = await page([RULE, { id: 5, creatorId: 9, creator: null, words: ['old'], channelId: GONE }]);
    const items = [...p.$('list').querySelectorAll('.cf-list-item')];
    assert.deepEqual(items.map((i) => i.querySelector('.cf-list-title').textContent), ['@zoe to #dogs', 'A creator you no longer follow to a deleted channel']);
    assert.deepEqual(items.map((i) => [...i.querySelectorAll('button')].map((b) => b.textContent)), [['Edit', 'Remove'], ['Remove']]);
    assert.equal(items[0].querySelector('button').getAttribute('aria-label'), 'Edit the rule for @zoe: puppy, #dogmom');
    await p.fire(items[0].querySelector('[data-act="edit"]'), 'click');
    assert.deepEqual([p.$('head').textContent, p.$('words').value, p.$('channel').value, p.$('save').textContent, p.$('cancel').hidden], ['Change the rule for @zoe', 'puppy, #dogmom', DOGS, 'Save', false]);
    p.$('words').value = 'puppy';
    await p.fire(p.$('form'), 'submit');
    assert.deepEqual(p.calls, [['PATCH', '/4', { creatorId: '1', words: 'puppy', channelId: DOGS }]]);
    assert.deepEqual([p.$('head').textContent, p.$('status').textContent], ['Add a rule', 'Saved. It counts from the next video on.']);
    await p.fire(p.$('list').querySelector('[data-act="remove"]'), 'click');
    assert.deepEqual(p.calls.at(-1), ['DELETE', '/4', null]);
});

test('a new rule: what is missing is said, a refusal is shown, no creators means no form', async () => {
    const p = await page([]);
    assert.match(p.$('list').textContent, /No rules yet/);
    await p.fire(p.$('form'), 'submit');
    assert.equal(p.$('status').textContent, 'Write at least one word or #hashtag.');
    p.$('words').value = 'puppy';
    p.$('channel').value = '';
    await p.fire(p.$('form'), 'submit');
    assert.equal(p.$('status').textContent, 'Choose a channel.');
    p.$('channel').value = DOGS;
    await p.fire(p.$('form'), 'submit');
    assert.deepEqual(p.calls, [['POST', '', { creatorId: '1', words: 'puppy', channelId: DOGS }]]);
    const no = await page([], { refuse: 'Choose one of the TikTok creators of this server.' });
    no.$('words').value = 'puppy'; no.$('channel').value = DOGS;
    await no.fire(no.$('form'), 'submit');
    assert.deepEqual([no.$('status').textContent, no.$('words').value], ['Choose one of the TikTok creators of this server.', 'puppy']);
    assert.ok(!(await page([], { subs: [] })).$('form'));
});

test('the address takes only channels of this server', async () => {
    const { rows } = database([{ words: ['puppy'] }]);
    const cache = new Map([[DOGS, { id: DOGS, type: 0 }], [MAIN, { id: MAIN, type: 2 }]]);
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, { id: G, channels: { cache } }]]) } }) };
    const app = express();
    const { default: router } = await import('../dashboard/routes/api/features/tiktok-captions.js');
    app.use(express.json());
    app.use('/api/guilds/:guildId/tiktok-captions', router);
    const web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const go = async (method, tail, body) => {
        const res = await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${G}/tiktok-captions${tail}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return [res.status, await res.json()];
    };
    try {
        assert.equal((await go('GET', '/'))[1].routes.length, 1);
        for (const channelId of [GONE, MAIN, '', null]) assert.equal((await go('POST', '/', { creatorId: 1, words: 'cat', channelId }))[0], 400, `channel ${channelId}`);
        assert.equal((await go('POST', '/', { creatorId: 1, words: 'cat', channelId: DOGS }))[0], 200);
        assert.equal((await go('PATCH', '/1', { creatorId: 1, words: 'cat', channelId: DOGS }))[0], 200);
        assert.equal((await go('PATCH', '/99', { creatorId: 1, words: 'cat', channelId: DOGS }))[0], 400);
        assert.deepEqual([(await go('DELETE', '/1'))[0], (await go('DELETE', '/1'))[0], rows.length], [200, 404, 1]);
    } finally { web.close(); delete global.botManager; }
});
