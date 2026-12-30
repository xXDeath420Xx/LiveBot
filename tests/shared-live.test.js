/*
 * "One live channel for several servers" on the Live alert style page (29 December 2026): it existed only as a row in the database, and that
 * row shows every server with the bot. A server's staff can now have one of their own, with servers they run themselves and nobody else's.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import express from 'express';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { forgetGuildAccess } from '../dashboard/services/guild-access.js';
import { leaveSharedLive, rowsFor, saveSharedLive, sharedLiveOf, shownElsewhere, stopSharedLive } from '../core/shared-live.js';
import { runCrossNetworkSync } from '../jobs/cross-network-scheduler.js';
import { dialogStandIn } from './fixtures/dialog.js';

const A = '100000000000000001', B = '100000000000000002', C = '100000000000000003', LIVE = '100000000000000011', OTHER = '100000000000000012';

function database({ rows = [], live = [] } = {}) {
    const db = miniDb({
        cross_network_notifications: rows.map((r, i) => ({ id: i + 1, target_guild_id: A, target_channel_id: LIVE, include_guild_ids: null, exclude_guild_ids: null, exclude_streamer_usernames: '[]', enabled: 1, delete_on_end: 1, ...r })),
        cross_network_messages: [], guilds: [[A, 'Alpha'], [B, 'Beta'], [C, 'Gamma']].map(([guild_id, guild_name]) => ({ guild_id, guild_name })),
        streamers: live.map((l, i) => ({ streamer_id: i + 1, profile_image_url: null, platform_user_id: null })),
        live_announcements: live.map(([guild_id, username], i) => ({ guild_id, username, platform: 'tiktok', streamer_id: i + 1, discord_user_id: null, offline_check_count: 0 })),
    }, { ids: { cross_network_notifications: 'id', cross_network_messages: 'id' }, keys: { cross_network_notifications: ['target_guild_id', 'target_channel_id'], cross_network_messages: ['config_id', 'person_key'] } });
    const t = db.tables;
    db.on(/^SELECT \* FROM cross_network_notifications WHERE enabled = 1 OR id IN/, () => t.cross_network_notifications.filter((r) => r.enabled || t.cross_network_messages.some((m) => m.config_id === r.id)))
        .on(/blocklist|protection_allowlist|protection_allowlist_settings/, () => []);
    pool.execute = db.execute; pool.query = db.query;
    return t;
}
const runs = (...ids) => (id) => ids.includes(id);

test('a shared channel shows the streamers of its own servers only; the old row still shows all', () => {
    const rows = [{ guild_id: A }, { guild_id: B }, { guild_id: C }];
    assert.deepEqual(rowsFor({ include_guild_ids: JSON.stringify([A, C]) }, rows).map((r) => r.guild_id), [A, C]);
    assert.equal(rowsFor({ include_guild_ids: null }, rows).length, 3);
    assert.equal(rowsFor({}, rows).length, 3, 'before the migration there is only the old row');
    assert.equal(rowsFor({ include_guild_ids: 'broken' }, rows).length, 0, 'a list nobody can read shows nobody');
});

test('only servers this person runs can be added; what others chose may stay or go', async () => {
    const t = database();
    await assert.rejects(saveSharedLive(A, { channelId: LIVE, servers: [A, B], runs: runs(A) }), /only choose servers you run yourself/);
    await assert.rejects(saveSharedLive(A, { channelId: LIVE, servers: [], runs: runs(A) }), /at least one server/);
    await assert.rejects(saveSharedLive(A, { channelId: LIVE, runs: runs(A, B, C) }), /at least one server/, 'nobody gets every server by leaving the list out');
    assert.equal(t.cross_network_notifications.length, 0);
    await saveSharedLive(A, { channelId: LIVE, servers: [A, B], without: ['@Zoe', ' zoe', ''], runs: runs(A, B) });
    assert.deepEqual(await sharedLiveOf(A), { channelId: LIVE, everyServer: false, exceptServers: null, servers: [{ id: A, name: 'Alpha' }, { id: B, name: 'Beta' }], without: ['zoe'] });
    await saveSharedLive(A, { channelId: LIVE, servers: [A, B], runs: runs(A) });
    assert.deepEqual((await sharedLiveOf(A)).servers.map((s) => s.id), [A, B], 'chosen by somebody else before');
    await saveSharedLive(A, { channelId: LIVE, servers: [A], runs: runs(A) });
    await assert.rejects(saveSharedLive(A, { channelId: LIVE, servers: [A, B], runs: runs(A) }), /run yourself/, 'once out, only who runs it can add it again');
});

test('the owner\'s channel for every server stays that way when its other settings are saved', async () => {
    const except = JSON.stringify([C]), t = database({ rows: [{ exclude_guild_ids: except }] });
    for (const channelId of [LIVE, OTHER]) {
        await saveSharedLive(A, { channelId, without: ['max'], runs: runs() });
        assert.deepEqual(await sharedLiveOf(A), { channelId, everyServer: true, exceptServers: except, servers: [], without: ['max'] }, 'also in another channel');
    }
    assert.deepEqual(t.cross_network_notifications.map((r) => r.enabled), [0, 1]);
    assert.deepEqual(await shownElsewhere(B), [], 'and is not among the ones a server can leave');
});

test('the staff of a server see where its streamers are shown and take them out', async () => {
    const t = database({ rows: [{ include_guild_ids: JSON.stringify([A, B]) }, { target_guild_id: C, include_guild_ids: JSON.stringify([C]) }] });
    assert.deepEqual(await shownElsewhere(B), [{ id: A, name: 'Alpha' }]);
    assert.deepEqual(await shownElsewhere(A), [], 'its own is no other server');
    assert.deepEqual([await leaveSharedLive(B, A), await leaveSharedLive(B, A), await leaveSharedLive(B, C)], [true, false, false]);
    assert.equal(t.cross_network_notifications[0].include_guild_ids, JSON.stringify([A]));
});

// ── the job ─────────────────────────────────────────────────────────────────────────────────────

function discord() {
    const cards = new Map([[LIVE, new Map()], [OTHER, new Map()]]), gone = new Set();
    let n = 0;
    const channel = (id) => ({ id, guildId: A, guild: { id: A }, isTextBased: () => true, send: async (o) => { const m = { id: String(++n) }; cards.get(id).set(m.id, o.embeds[0].toJSON().author.name.split(' ')[0]); return m; },
        messages: { delete: async (m) => { cards.get(id).delete(m); }, edit: async () => {} } });
    const client = { channels: { fetch: async (id) => { if (gone.has(id)) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return channel(id); } } };
    return { client, gone, names: (id) => [...cards.get(id).values()].sort() };
}

test('the job: the cards of the chosen servers, moved with the channel, taken down when it is stopped', async () => {
    const t = database({ live: [[A, 'anna'], [B, 'ben'], [C, 'cara']] }), d = discord();
    await saveSharedLive(A, { channelId: LIVE, servers: [A, B], without: [], runs: runs(A, B) });
    await runCrossNetworkSync(d.client);
    assert.deepEqual(d.names(LIVE), ['anna', 'ben']);
    await leaveSharedLive(B, A);
    await runCrossNetworkSync(d.client);
    assert.deepEqual(d.names(LIVE), ['anna']);
    await saveSharedLive(A, { channelId: OTHER, servers: [A], without: [], runs: runs(A) });
    await runCrossNetworkSync(d.client);
    assert.deepEqual([d.names(LIVE), d.names(OTHER), t.cross_network_notifications.map((r) => [r.target_channel_id, r.enabled])], [[], ['anna'], [[LIVE, 0], [OTHER, 1]]]);
    assert.equal(await stopSharedLive(A), true);
    await runCrossNetworkSync(d.client);
    assert.deepEqual([d.names(OTHER), t.cross_network_messages, await sharedLiveOf(A), await stopSharedLive(A)], [[], [], null, false]);
});

test('stopped after its channel was deleted: nothing is left that is tried for ever', async () => {
    const t = database({ live: [[A, 'anna']] }), d = discord();
    await saveSharedLive(A, { channelId: LIVE, servers: [A], runs: runs(A) });
    await runCrossNetworkSync(d.client);
    d.gone.add(LIVE);
    await runCrossNetworkSync(d.client);
    assert.equal(t.cross_network_messages.length, 1, 'on: the channel may only be closed to the bot for now');
    await stopSharedLive(A);
    await runCrossNetworkSync(d.client);
    assert.equal(t.cross_network_messages.length, 0);
});

// ── the address and the page ────────────────────────────────────────────────────────────────────

/** The address of Alpha. The person signed in with Manage Server in Beta, as a plain member in Gamma; `rights` is what Discord says now. */
async function address(rights, run) {
    const t = database();
    const guild = (id, name) => ({ id, name, ownerId: '9', channels: { cache: new Map([[LIVE, { id: LIVE, type: 0 }], [OTHER, { id: OTHER, type: 2 }]]) }, members: { fetch: async (who) => {
        if (rights[id] === 'silent') throw new Error('Discord is away');
        if (rights[id] === 'left') throw Object.assign(new Error('Unknown Member'), { code: 10007 });
        return { id: who, guild: { id }, permissions: new PermissionsBitField(rights[id] ?? 0n), roles: { cache: new Map() } };
    } } });
    const guilds = new Map([[A, guild(A, 'Alpha')], [B, guild(B, 'Beta')], [C, guild(C, 'Gamma')]]);
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: guilds } }) };
    const app = express();
    const { default: router } = await import('../dashboard/routes/api/features/shared-live.js');
    // ... and owner of a server without the bot
    app.use(express.json(), (req, res, next) => { req.user = { id: '1', guilds: [{ id: B, permissions: '32' }, { id: C, permissions: '1024' }, { id: '100000000000000009', owner: true, permissions: '0' }] }; next(); });
    app.use('/api/guilds/:guildId/shared-live', router);
    const web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const go = async (method, tail = '', body) => {
        forgetGuildAccess();   // nobody waits for the five minutes an answer counts
        const res = await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${A}/shared-live${tail}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return [res.status, await res.json()];
    };
    try { await run(go, t); } finally { web.close(); delete global.botManager; }
}

test('the address offers the servers this person runs and the bot is in, and refuses the others', () => address({ [B]: P.ManageGuild }, async (go, t) => {
    assert.deepEqual((await go('GET'))[1], { shared: null, choices: [{ id: A, name: 'Alpha' }, { id: B, name: 'Beta' }], elsewhere: [] });
    for (const channelId of [OTHER, '5', null]) assert.equal((await go('PUT', '', { channelId, servers: [A] }))[0], 400);
    for (const id of [C, '100000000000000009']) assert.match((await go('PUT', '', { channelId: LIVE, servers: [A, id] }))[1].error, /servers you run yourself/);
    assert.equal((await go('PUT', '', { channelId: LIVE, servers: [A, B], without: ['zoe'] }))[0], 200);
    assert.equal(t.cross_network_notifications[0].include_guild_ids, JSON.stringify([A, B]));
    assert.ok(!('exceptServers' in (await go('GET'))[1].shared));
    assert.deepEqual([(await go('DELETE'))[0], (await go('DELETE'))[0], (await go('DELETE', `/in/${B}`))[0]], [200, 404, 404]);
    pool.execute = async () => { throw Object.assign(new Error('no column'), { code: 'ER_BAD_FIELD_ERROR' }); };
    assert.equal((await go('PUT', '', { channelId: LIVE, servers: [A] }))[0], 503);
}));

test('a server is added on what its Discord server says now, not on what somebody signed in with; not knowing is no yes', () => {
    const rights = {};
    return address(rights, async (go, t) => {
        const add = () => go('PUT', '', { channelId: LIVE, servers: [A, B] });
        for (const [now, status, words] of [[0n, 400, /servers you run yourself/], ['left', 400, /servers you run yourself/], ['silent', 503, /could not be checked\. Try again/]]) {
            rights[B] = now;
            const [is, { error }] = await add();
            assert.equal(is, status, String(now));
            assert.match(error, words);
            assert.deepEqual([t.cross_network_notifications, (await go('GET'))[1].choices.length], [[], 2], 'nothing is saved; the list is still the one from signing in');
        }
        rights[B] = P.ManageGuild;
        assert.equal((await add())[0], 200);
        rights[B] = 'silent';
        assert.equal((await add())[0], 200, 'one that is in already may stay, and nobody is asked again');
    });
});

async function page(answer) {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/live-shared.ejs'), { guild: { id: A }, channels: [{ id: LIVE, name: 'who-is-live' }] });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`), calls = [];
    Object.defineProperty(window.HTMLSelectElement.prototype, 'value', { configurable: true, get() { return this.dataset.v ?? ''; }, set(v) { this.dataset.v = v; } });
    Object.defineProperty(window.HTMLInputElement.prototype, 'value', { configurable: true, get() { return this.getAttribute('value') ?? ''; }, set(v) { this.setAttribute('value', v); } });
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', { configurable: true, get() { return this.hasAttribute('checked'); }, set(v) { this.toggleAttribute('checked', !!v); } });
    window.HTMLElement.prototype.focus = () => {};
    const context = vm.createContext({ window, document, CFDialog: dialogStandIn(), fetch: async (url, o) => {
        if (o.method !== 'GET') calls.push([o.method, url.split('/shared-live')[1], o.body ? JSON.parse(o.body) : null]);
        return { ok: true, status: 200, json: async () => structuredClone(answer) };
    } });
    for (const s of document.querySelectorAll('script')) vm.runInContext(s.textContent, context);
    const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    const $ = (id) => document.getElementById(`cfk-shared-live-${id}`);
    return { $, calls, fire: async (n, type) => { n.dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true })); await settle(); },
        servers: () => [...$('servers').querySelectorAll('label')].map((l) => [l.textContent, l.querySelector('input').checked]) };
}

test('the page: first this server only, then what was saved, with the ones chosen by somebody else', async () => {
    const choices = [{ id: A, name: 'Alpha' }, { id: B, name: 'Beta' }];
    const first = await page({ shared: null, choices, elsewhere: [] });
    assert.deepEqual([first.servers(), first.$('save').textContent, first.$('stop').hidden], [[['Alpha (this server)', true], ['Beta', false]], 'Start', true]);
    await first.fire(first.$('form'), 'submit');
    assert.deepEqual([first.$('status').textContent, first.calls], ['Choose a channel.', []]);

    const p = await page({ shared: { channelId: LIVE, everyServer: false, servers: [{ id: A, name: 'Alpha' }, { id: C, name: 'Gamma' }], without: ['zoe'] }, choices, elsewhere: [{ id: C, name: 'Gamma' }] });
    assert.deepEqual([p.servers(), p.$('save').textContent, p.$('stop').hidden, p.$('without').value], [[['Alpha (this server)', true], ['Beta', false], ['Gamma', true]], 'Save', false, 'zoe']);
    await p.fire(p.$('form'), 'submit');
    assert.deepEqual(p.calls, [['PUT', '', { channelId: LIVE, without: ['zoe'], servers: [A, C] }]]);
    const leave = p.$('elsewhere').querySelector('button');
    assert.equal(leave.getAttribute('aria-label'), 'Stop showing the streamers of this server in Gamma');
    await p.fire(leave, 'click');
    await p.fire(p.$('stop'), 'click');
    assert.deepEqual(p.calls.slice(1), [['DELETE', `/in/${C}`, null], ['DELETE', '', null]]);
});

test('the page of the channel for every server has no list and does not send one', async () => {
    const p = await page({ shared: { channelId: LIVE, everyServer: true, servers: [], without: [] }, choices: [{ id: A, name: 'Alpha' }], elsewhere: [] });
    assert.deepEqual([p.servers(), p.$('every').hidden, p.$('servers-desc').hidden], [[], false, true]);
    await p.fire(p.$('form'), 'submit');
    assert.deepEqual(p.calls, [['PUT', '', { channelId: LIVE, without: [''] }]]);
});
