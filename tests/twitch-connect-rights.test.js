import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { dashboardRoutes } from './fixtures/dashboard-routes.js';
import { twoServers, HERE, STAFF, MEMBER } from './fixtures/two-servers.js';

/*
 * Connecting a Twitch channel to a server (/auth/twitch/broadcaster/<server id>): the address only names a server, so the person has to
 * manage it. Role sync gives that server's roles to the moderators and VIPs of the connected channel. No database, Discord or Twitch.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { default: router } = await import('../dashboard/routes/auth-twitch-broadcaster.js');
const real = { execute: pool.execute, query: pool.query, post: axios.post, get: axios.get, fetch: globalThis.fetch };

const w = twoServers().install();
const outsider = '300000000000000009', HELPER = '300000000000000021', MOD = '300000000000000022';
// Opens the dashboard; opens it and may ban and give roles.
const rights = { [HELPER]: new PermissionsBitField([P.ManageGuild]), [MOD]: new PermissionsBitField([P.ManageGuild, P.ManageRoles, P.BanMembers]) };
const MODS = '500000000000000012', VIPS = '500000000000000013';
const role = (id, name, position, ...bits) => w.guild.roles.cache.set(id, { id, name, position, managed: false, editable: true, permissions: new PermissionsBitField(bits), guild: w.guild });
role(MODS, 'Moderator', 6, P.BanMembers);
role(VIPS, 'VIP', 5);
w.guild.members.fetch = async (who) => {
    const id = typeof who === 'object' ? who.user : who;
    if (id === outsider) throw Object.assign(new Error('Unknown Member'), { code: 10007 });
    if (rights[id]) return { id, permissions: rights[id], user: { tag: 'x' }, roles: { cache: new Map(), highest: { position: 20 } } };
    return { id, user: { tag: 'x' }, permissions: { has: () => id === STAFF, bitfield: id === STAFF ? 8n : 0n }, roles: { cache: new Map(), highest: { position: 1 } } };
};
let connected = null, wrote = [], twitch = '901', roles = {}, paused = 0, linked = 0;
pool.execute = pool.query = async (sql, p = []) => {
    if (/SELECT broadcaster_twitch_id FROM twitch_role_sync_config WHERE guild_id/.test(sql)) return [connected ? [{ broadcaster_twitch_id: connected }] : []];
    if (/^SELECT \* FROM twitch_role_sync_config/.test(sql)) return [connected ? [{ broadcaster_twitch_id: connected, ...roles }] : []];
    if (/^UPDATE twitch_role_sync_config SET sync_roles = 0/.test(sql)) { assert.equal(wrote.length, 0, 'before the new channel is saved'); paused++; return [{ affectedRows: 1 }]; }
    if (/INTO community_twitch_links/.test(sql)) { linked++; return [{ affectedRows: 1 }]; }
    if (/INTO twitch_role_sync_config/.test(sql)) { wrote.push(p.slice(0, 2)); return [{ affectedRows: 1 }]; }
    return [[]];
};
axios.post = async (url) => { if (!/oauth2\/token/.test(url)) throw new Error('no network in tests'); return { data: { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: [] } }; };
axios.get = async (url) => { if (!/helix\/users/.test(url)) throw new Error('no network in tests'); return { data: { data: [{ id: twitch, login: 'ada' }] } }; };

const app = express();
const sessions = new Map();
app.use((req, res, next) => {
    const id = req.headers['x-user'];
    if (id) { req.user = { id, username: 'kestrel', guilds: [] }; }
    if (!sessions.has(id)) sessions.set(id, {});
    req.session = sessions.get(id);
    res.render = (view, data) => res.send(`${view}: ${data.error}`);
    next();
});
app.use(router);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const visit = async (user, path) => { const r = await real.fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { 'x-user': user }, redirect: 'manual' }); return { status: r.status, to: r.headers.get('location'), text: await r.text() }; };
test.after(async () => { server.close(); Object.assign(pool, { execute: real.execute, query: real.query }); Object.assign(axios, { post: real.post, get: real.get }); delete globalThis.botManager; await pool.end().catch(() => {}); });
test.beforeEach(() => { wrote = []; connected = null; twitch = '901'; roles = {}; paused = 0; linked = 0; sessions.clear(); });

const start = `/auth/twitch/broadcaster/${HERE}`;
/** Both steps: the button, then the way back from Twitch. */
async function connect(user) {
    const first = await visit(user, start);
    if (!first.to) return first;
    const state = new URL(first.to).searchParams.get('state');
    return visit(user, `/auth/twitch/broadcaster/callback?code=c&state=${state}`);
}

test('somebody who manages the server connects a channel', async () => {
    const r = await connect(STAFF);
    assert.equal(r.to, `/manage/${HERE}?page=streamers&success=twitch_connected&tab=analytics`);
    assert.deepEqual(wrote, [[HERE, '901']]);
});

test('nobody else can: not a member of the server, and not somebody from outside', async () => {
    for (const user of [MEMBER, outsider]) {
        const r = await connect(user);
        assert.deepEqual([r.status, r.to], [403, null]);
        assert.match(r.text, /Only somebody who manages this server/);
    }
    assert.equal((await visit(STAFF, '/auth/twitch/broadcaster/not-a-server')).status, 403);
    assert.deepEqual(wrote, []);
});

test('a connected channel is not replaced by an outsider\'s own, also when the server\'s id is put into the session another way', async () => {
    connected = '777';
    assert.equal((await connect(outsider)).status, 403);
    sessions.set(outsider, { twitchBroadcasterState: 's', twitchBroadcasterGuildId: HERE });
    connected = null;
    assert.equal((await visit(outsider, '/auth/twitch/broadcaster/callback?code=c&state=s')).status, 403);
    assert.deepEqual(wrote, []);
});

test('the streamer whose channel is connected renews it without managing the server', async () => {
    connected = '901';
    assert.match((await connect(MEMBER)).to, /success=twitch_connected/);
    assert.deepEqual(wrote, [[HERE, '901']]);
});

test('another channel brings other moderators: with a staff role set, only somebody who could give it lets them have it', async () => {
    connected = '777';
    roles = { mod_role_id: MODS, vip_role_id: VIPS };
    const r = await connect(HELPER);
    assert.match(decodeURIComponent(r.to), /ada is connected\. Its moderators and VIPs get no roles here yet\. You need the Manage Roles permission/);
    assert.deepEqual([wrote, paused], [[[HERE, '901']], 1], 'the channel is connected, the sync waits');
    for (const by of [MOD, STAFF]) {
        wrote = []; paused = 0;
        assert.match((await connect(by)).to, /success=twitch_connected/);
        assert.deepEqual([wrote.length, paused], [1, 0]);
    }
    // Nothing to ask: no staff permissions, no roles, the same channel, or the first one.
    for (const [was, set] of [['777', { vip_role_id: VIPS }], ['777', {}], ['901', { mod_role_id: MODS }], [null, {}]]) {
        connected = was; roles = set; wrote = []; paused = 0;
        assert.match((await connect(HELPER)).to, /success=twitch_connected/, JSON.stringify([was, set]));
        assert.equal(paused, 0);
    }
});

test('saying which member a Twitch account is gives them the role, so it takes somebody who could give it', async () => {
    connected = '777';
    roles = { mod_role_id: MODS, vip_role_id: VIPS };
    const go = dashboardRoutes({ from: "app.post('/manage/:guildId/twitch-role-sync/link'", to: '// Twitch Role Sync — Unlink', known: { pool, logger: { info() {}, error() {} } } });
    const link = (by) => go('post /manage/:guildId/twitch-role-sync/link', { params: { guildId: HERE }, body: { twitch_user_id: '5', twitch_username: 'bob', discord_user_id: MEMBER }, user: { id: by }, guild: w.guild });
    const no = await link(HELPER);
    assert.equal(no.status, 403);
    assert.match(no.json.error, /You need the Manage Roles permission.*gets that role while the Twitch account is a moderator or VIP/);
    assert.equal(linked, 0);
    for (const by of [MOD, STAFF]) assert.equal((await link(by)).json.success, true);
    roles = { vip_role_id: VIPS };
    assert.equal((await link(HELPER)).json.success, true, 'a role without staff permissions');
    assert.equal(linked, 3);
});
