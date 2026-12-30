/*
 * "Links staff post themselves" on the Self-promo page (29 December 2026): what core/staff-live-forward.js does could only be switched on in
 * the database, and ran for one server.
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
import { handleStaffLiveForward, saveStaffLinkSettings, staffLinkSettings } from '../core/staff-live-forward.js';

const G = '100000000000000001', PROMO = '100000000000000011', CHAT = '100000000000000012', MOD = '100000000000000021', HOST = '100000000000000022', ANN = '100000000000000031';

function database({ config = [], roles = [] } = {}) {
    const db = miniDb({ staff_live_forward: config, staff_live_forward_roles: roles }, { keys: { staff_live_forward: ['guild_id'] } });
    db.on(/^SHOW COLUMNS/, () => []).on(/FROM subscriptions s JOIN streamers st/, () => [{ platform: 'twitch', username: 'ann_live', platform_user_id: '5', announcement_channel_id: PROMO }]);
    pool.execute = db.execute; pool.query = db.query;
    return db.tables;
}
/** Somebody posts a link; what became of it. */
async function post(link, { roles = [MOD], channel = PROMO } = {}) {
    const did = [];
    const handled = await handleStaffLiveForward({ guild: { id: G }, author: { id: ANN, bot: false }, content: link, member: { roles: { cache: new Map(roles.map((r) => [r, {}])) } },
        channel: { id: channel, send: async (o) => { did.push(o.content.replace(/<@\d+> /, '')); return { delete: async () => {} }; } }, delete: async () => { did.push('removed'); } });
    return [handled, ...did];
}

test('switched on, it looks after the chosen channels and roles at once; switched off, it keeps what was chosen', async () => {
    const t = database();
    assert.deepEqual(await staffLinkSettings(G), { on: false, channels: [], roles: [] });
    assert.deepEqual(await post('https://twitch.tv/ann_live'), [false]);
    await saveStaffLinkSettings(G, { on: true, channels: [PROMO], roles: [MOD] });
    const [handled, removed, note] = await post('https://twitch.tv/ann_live');
    assert.deepEqual([handled, removed], [true, 'removed']);
    assert.match(note, /^you're tracked/);
    assert.deepEqual(await post('https://twitch.tv/somebody_else'), [true], 'left where it is, and nobody is signed up for it');
    assert.deepEqual([await post('https://twitch.tv/ann_live', { roles: [HOST] }), await post('https://twitch.tv/ann_live', { channel: CHAT })], [[false], [false]]);

    await saveStaffLinkSettings(G, { on: true, channels: [PROMO, CHAT], roles: [HOST] });
    assert.deepEqual([(await post('https://twitch.tv/ann_live'))[0], (await post('https://twitch.tv/ann_live', { roles: [HOST], channel: CHAT }))[0]], [false, true]);
    assert.deepEqual(t.staff_live_forward_roles.map((r) => r.role_id), [HOST]);

    await saveStaffLinkSettings(G, { on: false, channels: [PROMO, CHAT], roles: [HOST] });
    assert.deepEqual(await post('https://twitch.tv/ann_live', { roles: [HOST] }), [false]);
    assert.deepEqual(await staffLinkSettings(G), { on: false, channels: [PROMO, CHAT], roles: [HOST] });
});

test('the row that was in the database before shows on the page as it is', async () => {
    database({ config: [{ guild_id: G, enabled: 1, watch_channel_ids: JSON.stringify([PROMO]) }], roles: [{ guild_id: G, role_id: MOD, live_channel_id: CHAT, ping_role_id: HOST, priority: 5 }] });
    assert.deepEqual(await staffLinkSettings(G), { on: true, channels: [PROMO], roles: [MOD] });
});

test('the address keeps only channels and roles of the server, and asks for one of each before it switches on', async () => {
    const t = database();
    const guild = { id: G, channels: { cache: new Map([[PROMO, {}]]) }, roles: { cache: new Map([[G, {}], [MOD, {}]]) } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    const app = express();
    const { default: router } = await import('../dashboard/routes/api/features/staff-links.js');
    app.use(express.json());
    app.use('/api/guilds/:guildId/staff-links', router);
    const web = http.createServer(app);
    await new Promise((r) => web.listen(0, '127.0.0.1', r));
    const go = async (method, body) => {
        const res = await fetch(`http://127.0.0.1:${web.address().port}/api/guilds/${G}/staff-links`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return [res.status, await res.json()];
    };
    try {
        assert.deepEqual(await go('PUT', { on: true, channels: ['5'], roles: [MOD] }), [400, { error: 'Choose at least one channel.' }]);
        assert.deepEqual(await go('PUT', { on: true, channels: [PROMO], roles: [G, '9'] }), [400, { error: 'Choose at least one staff role.' }], '@everyone is no staff role');
        assert.equal(t.staff_live_forward.length, 0);
        assert.deepEqual(await go('PUT', { on: true, channels: [PROMO, '5'], roles: [MOD, MOD] }), [200, { success: true, on: true, channels: [PROMO], roles: [MOD] }]);
        assert.deepEqual((await go('GET'))[1], { on: true, channels: [PROMO], roles: [MOD] });
        assert.equal((await go('PUT', { on: false }))[0], 200, 'off is always possible');
        delete global.botManager;
        assert.equal((await go('PUT', { on: false }))[0], 503);
    } finally { web.close(); delete global.botManager; }
});

test('the page shows what is set and sends what was chosen', async () => {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/self-promo.ejs'), { guild: { id: G }, selfPromoConfig: {},
        channels: [{ id: PROMO, name: 'promo' }, { id: CHAT, name: 'chat' }], roles: [{ id: MOD, name: 'Mod', hexColor: '#123456' }, { id: HOST, name: 'Host', hexColor: '#000000' }] });
    const { window, document } = parseHTML(`<html><body>${html}</body></html>`), calls = [];
    Object.defineProperty(window.HTMLOptionElement.prototype, 'selected', { configurable: true, get() { return this.hasAttribute('selected'); }, set(v) { this.toggleAttribute('selected', !!v); } });
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', { configurable: true, get() { return this.hasAttribute('checked'); }, set(v) { this.toggleAttribute('checked', !!v); } });
    let refuse = null;
    const context = vm.createContext({ window, document, Event: window.Event, fetch: async (url, o) => {
        if (o.method === 'PUT') calls.push(JSON.parse(o.body));
        return refuse ? { ok: false, status: 400, json: async () => ({ error: refuse }) } : { ok: true, status: 200, json: async () => (o.method === 'PUT' ? JSON.parse(o.body) : { on: true, channels: [PROMO], roles: [HOST] }) };
    } });
    for (const s of document.querySelectorAll('script')) if (s.textContent.includes('cfk-staff-links')) vm.runInContext(s.textContent, context);
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    const $ = (id) => document.getElementById(`cfk-staff-links-${id}`), chosen = (id) => [...$(id).querySelectorAll('option')].filter((o) => o.selected).map((o) => o.textContent);
    assert.deepEqual([$('on').checked, chosen('channels'), chosen('roles'), $('save').disabled], [true, ['#promo'], ['Host'], false]);
    for (const id of ['on', 'channels', 'roles']) assert.ok(document.querySelector(`label[for="cfk-staff-links-${id}"]`), id);
    $('channels').querySelectorAll('option')[1].selected = true;
    const submit = async () => { $('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle(); };
    await submit();
    assert.deepEqual([calls, $('status').textContent], [[{ on: true, channels: [PROMO, CHAT], roles: [HOST] }], 'Saved']);
    refuse = 'Choose at least one staff role.';
    await submit();
    assert.deepEqual([$('status').textContent, $('save').disabled], ['Choose at least one staff role.', false]);
});
