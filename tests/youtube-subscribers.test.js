import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { channelRef, lookUpChannel, refreshSubscribers } from '../core/youtube-subscribers.js';
import StatDisplayManager, { STAT_TYPES } from '../core/stat-display-manager.js';
import { pacificDay } from '../core/stream-bot/youtube/quota.js';
import { up } from '../migrations/717_stat_display_youtube_subscribers.js';
import api from '../dashboard/routes/api/features/core.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * YouTube subscribers in the counter channels: asked for once an hour for all servers together, counted against the
 * day's allowance, and a number that is not known never becomes a 0 in a channel's name.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001';
const uc = (n) => `UC${String(n).padStart(22, 'a')}`;
const channel = (id, title, subscriberCount, hiddenSubscriberCount = false) => ({ id, snippet: { title }, statistics: { ...(hiddenSubscriberCount ? {} : { subscriberCount: String(subscriberCount) }), hiddenSubscriberCount } });

let db, asked, items, status;
const fetchImpl = async (url) => {
    asked.push(new URL(url));
    const q = asked.at(-1).searchParams;
    const found = q.get('forHandle') ? items.filter((c) => `@${c.snippet.title}`.toLowerCase() === q.get('forHandle').toLowerCase()) : items.filter((c) => q.get('id').split(',').includes(c.id));
    return { ok: status === 200, status, json: async () => ({ items: found.slice(0, Number(q.get('maxResults') || 5)) }) };
};
const options = () => ({ key: 'made-up-key', fetchImpl });
const display = (id, youtube_channel_id, more = {}, guild_id = G) => ({ id, guild_id, channel_id: `2000000000000000${String(id).padStart(2, '0')}`, stat_type: 'youtube_subscribers', template: 'Subscribers: {value}', config: JSON.stringify({ youtube_channel_id, youtube_name: 'Old name', subscribers: 1000, ...more }) });
const config = (id) => JSON.parse(db.tables.stat_display_channels.find((r) => r.id === id).config);
const units = () => db.tables.stream_bot_youtube_quota.reduce((n, r) => n + Number(r.units), 0);

test.beforeEach(() => {
    db = miniDb({ stat_display_channels: [], stream_bot_youtube_quota: [] }, { ids: { stat_display_channels: 'id' }, keys: { stat_display_channels: ['guild_id', 'channel_id'], stream_bot_youtube_quota: ['day', 'profile_id'] } });
    pool.execute = db.execute; pool.query = db.query;
    [asked, items, status] = [[], [channel(uc(1), 'Maplevids', 12300), channel(uc(2), 'Shyone', 0, true)], 200];
});

test('a link, a handle or an id; anything else is no channel', () => {
    for (const s of [uc(1), `https://www.youtube.com/channel/${uc(1)}`, `youtube.com/channel/${uc(1)}/videos`]) assert.deepEqual(channelRef(s), { id: uc(1) }, s);
    for (const s of ['@Maplevids', 'Maplevids', 'https://youtube.com/@Maplevids', 'https://www.youtube.com/@Maplevids/streams?x=1', 'm.youtube.com/@Maplevids']) assert.deepEqual(channelRef(s), { handle: 'Maplevids' }, s);
    assert.deepEqual(channelRef('https://youtube.com/c/OldAddress'), { page: 'https://youtube.com/c/OldAddress' });
    for (const s of ['', 'https://youtube.com/watch?v=abcdefghijk', 'https://twitch.tv/maplevids', 'two words', '@a']) assert.equal(channelRef(s), null, s);
});

test('looked up once, counted as nobody\'s, and a hidden count is not a number', async () => {
    assert.deepEqual(await lookUpChannel('@maplevids', options()), { id: uc(1), title: 'Maplevids', subscribers: 12300 });
    assert.equal(asked[0].searchParams.get('forHandle'), '@maplevids');
    assert.deepEqual(db.tables.stream_bot_youtube_quota.map((r) => [r.day, Number(r.profile_id), Number(r.units), Number(r.calls)]), [[pacificDay(), 0, 1, 1]]);
    assert.equal((await lookUpChannel(uc(2), options())).subscribers, null);
    assert.equal(await lookUpChannel('@nobody_here', options()), null);
    assert.equal(units(), 3);
    status = 500;
    await assert.rejects(() => lookUpChannel('@maplevids', options()), (e) => /YouTube answered 500/.test(e.message) && !e.message.includes('made-up-key'));
});

test('every channel in use is read in one go, 50 per call, and only what changed is written', async () => {
    items = Array.from({ length: 60 }, (_, i) => channel(uc(i), `Channel ${i}`, 1000 + i * 10));
    for (let i = 0; i < 60; i++) db.tables.stat_display_channels.push(display(i + 1, uc(i)));
    db.tables.stat_display_channels.push(display(61, uc(5), {}, '100000000000000002'), { ...display(62, uc(1)), stat_type: 'members', config: null });
    assert.deepEqual(await refreshSubscribers(options()), { channels: 60, changed: 61 });
    assert.deepEqual(asked.map((u) => [u.searchParams.get('id').split(',').length, u.searchParams.get('maxResults')]), [[50, '50'], [10, '50']]);
    assert.deepEqual([config(60).subscribers, config(61).subscribers, config(61).youtube_name, units()], [1590, 1050, 'Channel 5', 2]);
    assert.deepEqual(await refreshSubscribers(options()), { channels: 60, changed: 0 });
});

test('the day\'s allowance is kept for the streamers\' chat, and a failed read leaves the numbers alone', async () => {
    db.tables.stat_display_channels.push(display(1, uc(1)));
    db.tables.stream_bot_youtube_quota.push({ day: pacificDay(), profile_id: 7, units: 8500, calls: 8500 });
    await assert.rejects(() => refreshSubscribers(options()), /allowance/);
    assert.deepEqual([asked.length, config(1).subscribers], [0, 1000]);
    db.tables.stream_bot_youtube_quota[0].units = 8000;
    status = 503;
    await assert.rejects(() => refreshSubscribers(options()), /503/);
    assert.equal(config(1).subscribers, 1000);
    status = 200;
    items = [];
    await refreshSubscribers(options());
    assert.deepEqual(config(1), { youtube_channel_id: uc(1), youtube_name: 'Old name', subscribers: null }, 'YouTube has no such channel any more: no number, and its name for the page');
    assert.deepEqual(await refreshSubscribers({ ...options(), db: miniDb({ stat_display_channels: [] }) }), { channels: 0, changed: 0 }, 'no displays: YouTube is not asked');
});

// ── the channel names ───────────────────────────────────────────────────────────────────────

function server(rows, id = G) {
    db.tables.stat_display_channels.push(...rows.map((r) => ({ ...r, guild_id: id })));
    const channels = new Map(rows.map((r) => [r.channel_id, { id: r.channel_id, name: 'before', renamed: 0, async setName(n) { this.name = n; this.renamed++; } }]));
    return { id, name: 'Maple Hollow', memberCount: 5, members: { cache: new Map() }, channels: { cache: channels, fetch: async () => null } };
}
const managerFor = (guild) => new StatDisplayManager({ guilds: { cache: new Map([[guild.id, guild]]) } });
const names = (guild) => [...guild.channels.cache.values()].map((c) => [c.name, c.renamed]);

test('the name shows the number; without one it stays as it is', async () => {
    const guild = server([display(1, uc(1), { subscribers: 12300 }), display(2, uc(2), { subscribers: null })], '100000000000000011');
    await managerFor(guild).updateGuild(guild);
    assert.deepEqual(names(guild), [['Subscribers: 12,300', 1], ['before', 0]]);
});

test('Twitch does not answer twice: the name stays, it does not become "Followers: 0"', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const guild = server([{ ...display(1, null), stat_type: 'twitch_followers', template: 'Followers: {value}', config: '{"twitch_username":"maplevids"}' }], '100000000000000012');
    const manager = managerFor(guild);
    let answers = 0;
    manager.getStatValue = async () => { answers++; return null; };
    await manager.updateGuild(guild);
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(answers, 2, 'asked again after a minute');
    assert.deepEqual(names(guild), [['before', 0]]);
});

test('only the main bot process asks YouTube; the custom-bot workers show what it read', () => {
    const src = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
    const worker = src.match(/async function startWorker\(\) \{[\s\S]*?\n\}/)[0];
    assert.match(worker, /startStatDisplayScheduler/);
    assert.doesNotMatch(worker, /startYouTubeCounts/);
    assert.equal(src.split('startYouTubeCounts();').length, 2, 'started once, elsewhere');
});

test('the migration puts the new kind in the column, next to every old one', async () => {
    const said = [];
    await up({ query: async (sql) => said.push(sql) });
    assert.deepEqual([...said[0].matchAll(/'(\w+)'/g)].map((m) => m[1]), [...STAT_TYPES]);
});

// ── adding one ──────────────────────────────────────────────────────────────────────────────

test('adding one: checked first, saved with its number, and nothing is left behind when it cannot be saved', async (t) => {
    const made = [];
    const guild = { channels: { create: async (o) => { const c = { id: `90000000000000000${made.length}`, name: o.name, gone: false, delete: async () => { c.gone = true; } }; made.push(c); return c; } } };
    const realFetch = globalThis.fetch;
    process.env.YOUTUBE_API_KEY = 'made-up-key';
    globalThis.fetch = (url, o) => (String(url).startsWith('https://www.googleapis.com/') ? fetchImpl(url) : realFetch(url, o));
    t.after(() => { globalThis.fetch = realFetch; delete process.env.YOUTUBE_API_KEY; });
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId/core', (req, _res, next) => { req.guildObject = guild; next(); }, api);
    const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => http.close());
    const add = async (youtube_channel) => { const r = await realFetch(`http://127.0.0.1:${http.address().port}/g/${G}/core/stat-displays`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel_id: 'create', stat_type: 'youtube_subscribers', template: 'Subs: {value}', youtube_channel }) }); return { status: r.status, ...await r.json() }; };

    assert.match((await add('two words')).error, /no channel like that/);
    assert.match((await add('@shyone')).error, /Shyone hides its subscriber count/);
    status = 500;
    assert.deepEqual([(await add('@maplevids')).status, made.length], [503, 0], 'no channel is made for something that was not looked up');
    status = 200;
    assert.equal((await add('https://youtube.com/@Maplevids')).success, true);
    assert.equal(made[0].name, 'Subs: 12,300');
    const [row] = db.tables.stat_display_channels;
    assert.deepEqual([row.channel_id, row.stat_type, JSON.parse(row.config)], [made[0].id, 'youtube_subscribers', { youtube_channel_id: uc(1), youtube_name: 'Maplevids', subscribers: 12300 }]);

    const { execute } = pool;
    pool.execute = async (sql, params) => { if (/INSERT INTO stat_display_channels/.test(sql)) throw Object.assign(new Error('Data truncated for column'), { code: 'WARN_DATA_TRUNCATED' }); return execute(sql, params); };
    assert.equal((await add('@maplevids')).status, 500);
    assert.deepEqual(made.map((c) => c.gone), [false, true], 'the channel made for it is taken away again');
});

test('the page: the YouTube field shows for YouTube only, its text is sent, and a missing number is explained', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/stat-displays'))}) %>`);
    const html = engine.renderFile(file, { guild: { id: G }, roles: [], voiceChannels: [{ id: '200000000000000001', name: 'Subs' }], statDisplayChannels: [display(1, uc(1), { youtube_name: 'Maplevids', subscribers: 12300 }), display(2, uc(2), { youtube_name: 'Shyone', subscribers: null })] });
    const { document, window } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    assert.doesNotMatch(html, /undefined/);
    assert.match(document.body.textContent, /YouTube subscribers of Maplevids[\s\S]*YouTube subscribers of Shyone[\s\S]*no number for this channel any more/);
    assert.equal(html.match(/no number for this channel/g).length, 1);
    for (const c of document.querySelectorAll('input, select')) assert.ok(document.querySelector(`label[for="${c.id}"]`), c.id);

    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', { configurable: true, get() { return this.v ?? this.querySelector('option')?.value ?? ''; }, set(v) { this.v = v; } });
    const sent = [];
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((s) => s.includes('/core/stat-displays'));
    vm.runInNewContext(script, { document, window: { location: { reload() {} } }, Event: window.Event, CFDialog: dialogStandIn(), fetch: async (url, o) => { sent.push([url, JSON.parse(o.body)]); return { ok: true, json: async () => ({}) }; } });
    const $ = (id) => document.getElementById(id);
    const choose = (value) => { $('sd-type').value = value; $('sd-type').dispatchEvent(new window.Event('change')); };
    assert.equal($('cfk-sd-youtube-row').hidden, true);
    choose('youtube_subscribers');
    assert.deepEqual([$('cfk-sd-youtube-row').hidden, $('sd-twitch-row').hidden, $('sd-template').value, $('sd-preview').textContent], [false, true, 'Subscribers: {value}', 'Subscribers: 12,300']);
    $('sd-channel').value = '200000000000000001';
    $('sd-add-btn').dispatchEvent(new window.Event('click'));
    assert.match($('sd-add-error').textContent, /Paste a link to the YouTube channel/);
    $('cfk-sd-youtube').value = ' https://youtube.com/@maplevids ';
    $('sd-add-btn').dispatchEvent(new window.Event('click'));
    assert.deepEqual(sent, [[`/api/guilds/${G}/core/stat-displays`, { channel_id: '200000000000000001', stat_type: 'youtube_subscribers', template: 'Subscribers: {value}', youtube_channel: 'https://youtube.com/@maplevids' }]]);
});
