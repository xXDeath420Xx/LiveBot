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
import { addShoutouts, listShoutouts } from '../core/shoutout-list.js';
import streaming from '../dashboard/routes/api/features/streaming.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/* Streamers could only be added to the 30-day shoutout list with a command; the Auto Shoutouts page had just a switch. */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', NO_CHANNEL = '100000000000000002', CH = '200000000000000001', DAY = 86_400_000;
const twitch = { rowan: { id: '1', login: 'rowan' }, juniper: { id: '2', login: 'juniper' }, spammer: { id: '3', login: 'spammer' }, followed: { id: '4', login: 'followed' } };
const lookup = async (name) => twitch[name] || null;

let db;
test.beforeEach(() => {
    db = miniDb({
        community_support_config: [{ guild_id: G, shoutout_channel_id: CH }, { guild_id: NO_CHANNEL, shoutout_channel_id: null }],
        streamers: [{ streamer_id: 2, platform: 'twitch', platform_user_id: '2', username: 'juniper' }, { streamer_id: 4, platform: 'twitch', platform_user_id: '4', username: 'followed' }],
        subscriptions: [
            { subscription_id: 20, guild_id: G, streamer_id: 2, announcement_channel_id: '5', permanent: 0, paused: 1, departed_at: new Date(), departed_reason: 'manual', tracking_origin: 'external', shoutout_until: null, custom_message: 'old' },
            { subscription_id: 21, guild_id: G, streamer_id: 4, announcement_channel_id: '5', permanent: 0, paused: 0, departed_at: null, departed_reason: null, tracking_origin: 'member', shoutout_until: null, custom_message: 'theirs' },
        ],
        live_announcements: [],
        guild_streamer_blocklist: [{ id: 1, guild_id: G, platform: 'twitch', platform_user_id: '3', username: 'spammer' }], global_streamer_blocklist: [],
    }, { ids: { streamers: 'streamer_id', subscriptions: 'subscription_id' } });
    pool.execute = db.execute;
    pool.query = db.query;
});

test('names go on the list for 30 days; blocked, unknown and followed ones are told apart', async () => {
    const r = await addShoutouts(G, CH, '@Rowan, juniper\nspammer, nobody ,followed', 'Go {username}', { lookup, pauseMs: 0 });
    assert.deepEqual([r.added, r.existing], [['rowan', 'juniper'], ['followed']]);
    assert.deepEqual(r.failed.map((f) => f.username), ['spammer', 'nobody']);
    const list = await listShoutouts(G, CH);
    assert.deepEqual(list.map((s) => [s.username, s.custom_message, Math.round((s.shoutout_until - Date.now()) / DAY)]), [['juniper', 'Go {username}', 30], ['rowan', 'Go {username}', 30]]);
    const followed = db.tables.subscriptions.find((s) => s.subscription_id === 21);
    assert.deepEqual([followed.announcement_channel_id, followed.custom_message, followed.shoutout_until], ['5', 'theirs', null], 'already followed: left as it is');
    assert.match((await addShoutouts(G, CH, 'rowan', '{nope}', { lookup })).error, /nope/);
    assert.match((await addShoutouts(G, CH, ' , ', null, { lookup })).error, /at least one Twitch name/);
});

test('the page\'s API lists, takes off, and needs a shoutout channel', async (t) => {
    await addShoutouts(G, CH, 'rowan', null, { lookup, pauseMs: 0 });
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId', streaming);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => server.close());
    const call = async (method, url, body) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${url}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
    const seen = await call('GET', `${G}/shoutouts`);
    assert.deepEqual([seen.channel_id, seen.list.map((s) => [s.username, s.permanent, !!s.until])], [CH, [['rowan', false, true]]]);
    assert.match((await call('DELETE', `${G}/shoutouts/21`)).error, /not on the list/, 'a streamer followed elsewhere is not a shoutout');
    assert.equal((await call('DELETE', `${G}/shoutouts/${seen.list[0].id}`)).success, true);
    assert.deepEqual((await call('GET', `${G}/shoutouts`)).list, []);
    assert.equal(db.tables.subscriptions.find((s) => s.subscription_id === seen.list[0].id).departed_reason, 'manual', '"Recently removed" can bring them back');
    assert.equal((await call('GET', `${NO_CHANNEL}/shoutouts`)).channel_id, null);
    assert.match((await call('POST', `${NO_CHANNEL}/shoutouts`, { usernames: 'rowan' })).error, /shoutout channel/);
});

test('the page adds names, keeps the ones that failed in the box, and points to the missing channel', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/_shoutouts'))}) %>`);
    const { document, window } = parseHTML(`<!doctype html><html><body>${engine.renderFile(file, { guild: { id: G } })}</body></html>`);
    let state = { channel_id: null, list: [] };
    const sent = [];
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((x) => x.includes('/streaming/shoutouts'));
    const load = () => vm.runInNewContext(script, { document, window, fetch: async (url, o) => {
        if (o.method === 'POST') { sent.push(JSON.parse(o.body)); state = { channel_id: CH, list: [{ id: 9, username: 'rowan', until: new Date(Date.now() + 30 * DAY).toISOString(), permanent: false }] }; }
        return { ok: true, json: async () => (o.method === 'POST' ? { added: ['rowan'], existing: [], failed: [{ username: 'nobody', reason: 'not found on Twitch' }] } : state) };
    } });
    const wait = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    const $ = (id) => document.getElementById(id);
    load();
    await wait();
    assert.ok($('cfk-so-form').hidden && !$('cfk-so-none').hidden);
    assert.match($('cfk-so-none').querySelector('a').getAttribute('href'), /page=community-support$/);
    state = { channel_id: CH, list: [] };
    load();
    await wait();
    assert.ok(!$('cfk-so-form').hidden && $('cfk-so-none').hidden);
    $('cfk-so-names').value = 'rowan, nobody';
    $('cfk-so-add').dispatchEvent(new window.Event('click'));
    await wait();
    assert.equal(sent[0].usernames, 'rowan, nobody');
    assert.match($('cfk-so-list').textContent, /rowanUntil/);
    assert.equal($('cfk-so-names').value, 'nobody');
    assert.match($('cfk-so-status').textContent, /Added rowan\. Not added: nobody \(not found on Twitch\)/);
});
