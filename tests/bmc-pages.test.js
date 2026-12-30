import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import mine from '../dashboard/routes/api/me/buymeacoffee.js';
import settings from '../dashboard/routes/api/features/feature-config.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * Buy Me a Coffee could only be set up with commands. A creator now chooses server and channel on /buymeacoffee, and
 * whoever manages a server sees who announces there, moves the posts or switches them off.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', OFF = '100000000000000002', ELSEWHERE = '100000000000000003';
const ANN = '300000000000000001', BEA = '300000000000000002', STRANGER = '300000000000000003';
const OPEN = '200000000000000001', STAFF = '200000000000000002', VOICE = '200000000000000003', READONLY = '200000000000000004';

const start = () => miniDb({
    bmc_user_links: [{ user_id: ANN, account_id: '77', key_rejected_at: null }, { user_id: BEA, account_id: '78', key_rejected_at: null }],
    bmc_announce: [{ user_id: BEA, guild_id: G, channel_id: OPEN, enabled: 1, show_names: 1, show_amounts: 1, embed_color: '#FFDD00', added_by: BEA }],
    guild_feature_config: [{ guild_id: OFF, feature_key: 'buymeacoffee', config: '{"enabled":0}' }],
    guild_bot_mapping: [], custom_bots: [],
}, { keys: { bmc_announce: ['user_id', 'guild_id'] } });
let db;
const row = (userId, guildId = G) => db.tables.bmc_announce.find((r) => r.user_id === userId && r.guild_id === guildId);

// A server as discord.js shows it: Ann can write in #open, only read #rules, and does not see #staff.
const ME = { bot: true };
const channel = (id, name, type, member) => ({ id, name, type, isTextBased: () => true, permissionsFor: (who) => ({ has: (list) => (who === ME ? true : list.every((p) => member.includes(p))) }) });
class Collection extends Map { filter(fn) { return new Collection([...this].filter(([, v]) => fn(v))); } }
const guild = (id) => ({
    id, name: `Server ${id.slice(-1)}`,
    channels: { cache: new Collection([channel(OPEN, 'open', 0, ['ViewChannel', 'SendMessages']), channel(STAFF, 'staff', 0, []), channel(VOICE, 'voice', 2, ['ViewChannel', 'SendMessages']), channel(READONLY, 'rules', 0, ['ViewChannel'])].map((c) => [c.id, c])) },
    members: { me: ME, fetch: async (id2) => { if (id2 === STRANGER) throw new Error('Unknown Member'); return { id: id2 }; } },
});
const guilds = new Map([G, OFF].map((id) => [id, guild(id)]));
globalThis.botManager = { getClientForGuild: (id) => ({ guilds: { cache: guilds.has(id) ? guilds : new Map() } }) };

let server, base, user;
const realFetch = globalThis.fetch;
test.before(async () => {
    process.env.DISCORD_CLIENT_ID = '900000000000000001';
    process.env.DISCORD_TOKEN = 'x';
    globalThis.fetch = async (url, opts) => {
        if (!String(url).startsWith('https://discord.com/')) return realFetch(url, opts);
        const c = guilds.get(G).channels.cache.get(String(url).split('/').pop());
        return new Response(JSON.stringify(c ? { id: c.id, type: c.type, guild_id: G } : {}), { status: c ? 200 : 404, headers: { 'Content-Type': 'application/json' } });
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: user, guilds: [{ id: G, name: 'Server 1' }, { id: ELSEWHERE, name: 'No bot here' }] }; next(); });
    app.use('/me', mine);
    app.use('/g/:guildId', settings);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); globalThis.fetch = realFetch; delete globalThis.botManager; });
test.beforeEach(() => { db = start(); pool.execute = db.execute; pool.query = db.query; user = ANN; });
const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, ...(await res.json()) };
};

test('a creator announces in a channel they can write in, and nowhere else', async () => {
    const page = await call('GET', '/me');
    assert.deepEqual(page.servers, [{ id: G, name: 'Server 1' }], 'only servers the bot is in');
    assert.deepEqual((await call('GET', `/me/servers/${G}/channels`)).channels, [{ id: OPEN, name: 'open' }]);
    for (const id of [STAFF, READONLY, VOICE, '999999999999999999', '']) {
        const r = await call('PUT', `/me/servers/${G}`, { channel_id: id });
        assert.deepEqual([r.status, r.error], [400, 'Choose a channel you can write in yourself.'], id);
    }
    assert.equal(row(ANN), undefined);
    assert.equal((await call('PUT', `/me/servers/${G}`, { channel_id: OPEN, show_names: false, show_amounts: true })).ok, true);
    assert.deepEqual({ ...row(ANN) }, { user_id: ANN, guild_id: G, channel_id: OPEN, enabled: 1, added_by: ANN, show_names: 0, show_amounts: 1 });
    const [mineNow] = (await call('GET', '/me')).targets;
    assert.deepEqual([mineNow.guild_name, mineNow.channel_name, mineNow.enabled, mineNow.show_names], ['Server 1', 'open', true, false]);
    assert.equal(row(BEA).show_names, 1, 'another creator is untouched');

    assert.equal((await call('PUT', `/me/servers/${G}`, { enabled: false })).ok, true);
    assert.equal(row(ANN).enabled, 0);
});

test('not in the server, the server has it off, no account linked: a sentence, and nothing saved', async () => {
    assert.match((await call('GET', `/me/servers/${ELSEWHERE}/channels`)).error, /bot is not in that server/);
    assert.match((await call('PUT', `/me/servers/${OFF}`, { channel_id: OPEN })).error, /switched off/);
    user = STRANGER;
    assert.equal((await call('PUT', `/me/servers/${G}`, { channel_id: OPEN })).status, 403);
    user = ANN;
    db.tables.bmc_user_links.length = 0;
    assert.equal((await call('PUT', `/me/servers/${G}`, { channel_id: OPEN })).error, 'Link your account first.');
    assert.equal(db.tables.bmc_announce.length, 1);
});

test('whoever manages the server moves the posts and switches them off; only the creator switches them on again', async () => {
    const at = `/g/${G}/buymeacoffee`;
    const page = await call('GET', at);
    assert.deepEqual(page.rows.map((r) => r.user_id), [BEA]);
    assert.deepEqual(page.spec.listEdit.map((f) => f.key), ['enabled', 'channel_id', 'show_names', 'show_amounts', 'embed_color']);
    assert.equal(page.spec.noteLink.href, '/buymeacoffee');

    assert.equal((await call('PUT', `${at}/rows/${BEA}`, { enabled: true, channel_id: STAFF, show_names: false, show_amounts: true, embed_color: '#112233' })).success, true);
    assert.deepEqual([row(BEA).channel_id, row(BEA).show_names, row(BEA).embed_color, row(BEA).enabled], [STAFF, 0, '#112233', 1]);
    assert.equal((await call('PUT', `${at}/rows/${BEA}`, { channel_id: VOICE })).error, 'Pick a text or announcement channel.');
    assert.equal((await call('PUT', `${at}/rows/${BEA}`, { channel_id: '' })).error, 'Choose a channel.');

    assert.equal((await call('PUT', `${at}/rows/${BEA}`, { enabled: false })).success, true);
    assert.equal(row(BEA).enabled, 0);
    const again = await call('PUT', `${at}/rows/${BEA}`, { enabled: true });
    assert.equal(again.status, 400);
    assert.match(again.error, /Only the creator/);
    assert.equal(row(BEA).enabled, 0);
    user = BEA;
    assert.equal((await call('PUT', `${at}/rows/${BEA}`, { enabled: true })).success, true, 'her own');
});

test('Add on that page is for the signed-in person\'s own supporters', async () => {
    const at = `/g/${G}/buymeacoffee/rows`;
    assert.equal((await call('POST', at, { id: OPEN })).success, true);
    assert.deepEqual([row(ANN).channel_id, row(ANN).enabled], [OPEN, 1]);
    user = STRANGER;   // no account linked
    const no = await call('POST', at, { id: OPEN });
    assert.match(no.error, /Link your own account first/);
    assert.equal(db.tables.bmc_announce.length, 2);
});

test('the creator page: choosing a server lists its channels, and Save sends what is on the form', async () => {
    const { parseHTML } = await import('linkedom');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const html = engine.renderFile(path.join(views, 'buymeacoffee-tailwind.ejs'), { user: { id: ANN, username: 'ann' }, clientId: '1' });
    const { document, window } = parseHTML(html);
    // As a browser does: a select has a value, a box is ticked or not.
    const proto = Object.getPrototypeOf(document.createElement('select'));
    Object.defineProperty(proto, 'value', { configurable: true, get() { return this._v ?? ''; }, set(v) { this._v = String(v); } });
    Object.defineProperty(proto, 'options', { configurable: true, get() { return [...this.querySelectorAll('option')]; } });
    for (const c of document.querySelectorAll('input[type=checkbox]')) { let on = c.hasAttribute('checked'); Object.defineProperty(c, 'checked', { get: () => on, set: (v) => { on = v; } }); }
    const sent = [];
    const answers = {
        '/api/me/buymeacoffee': { linked: true, accountId: '77', servers: [{ id: G, name: 'Server 1' }], targets: [{ guild_id: G, guild_name: 'Server 1', channel_id: OPEN, channel_name: 'open', enabled: true, show_names: false, show_amounts: true }] },
        [`/api/me/buymeacoffee/servers/${G}/channels`]: { channels: [{ id: OPEN, name: 'open' }, { id: STAFF, name: 'chat' }] },
    };
    const script = [...document.querySelectorAll('script')].map((s) => s.textContent).find((t) => t.includes('/api/me/buymeacoffee'));
    vm.runInNewContext(script, { document, window, CFDialog: dialogStandIn(), fetch: async (url, o = {}) => { if (o.method) sent.push([o.method, url, JSON.parse(o.body)]); return { ok: true, json: async () => answers[url] || { ok: true } }; } });
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    const text = document.getElementById('bmc-targets-wrap').textContent;
    assert.match(text, /Server 1#openOn/);
    assert.doesNotMatch(text, /\d{15}/, 'names, not ids');
    assert.equal(document.getElementById('bmc-announce').hidden, false);

    document.querySelector('#bmc-targets-wrap button').dispatchEvent(new window.Event('click'));
    await settle();
    const $ = (id) => document.getElementById(id);
    assert.deepEqual([...$('bmc-channel').querySelectorAll('option')].map((o) => o.textContent), ['Choose a channel', '#open', '#chat']);
    assert.deepEqual([$('bmc-channel').value, $('bmc-names').checked, $('bmc-stop').hidden], [OPEN, false, false]);
    $('bmc-channel').value = STAFF;
    $('bmc-announce').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual(sent, [['PUT', `/api/me/buymeacoffee/servers/${G}`, { channel_id: STAFF, show_names: false, show_amounts: true }]]);
});

test('the list shows people by name, and no text names a command that does not exist', () => {
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/feature-config.ejs'), 'utf8');
    assert.match(page, /kind === 'u'\) node = el\('span', \{ 'data-user-id': id/, 'cf-user.js puts the name there');
    const spec = JSON.stringify(FEATURE_SPECS.buymeacoffee);
    const modal = fs.readFileSync(path.join(root, 'interactions/modals/bmc_link_submit.js'), 'utf8');
    for (const t of [spec, modal.replace(/^\/\*\*[\s\S]*?\*\//, '')]) assert.doesNotMatch(t, /(?<!creator )(?<!\/)\bbuymeacoffee announce/);
});
