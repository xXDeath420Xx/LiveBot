/*
 * Pages that list people ask Discord once for all of them (core/user-resolve.js): Protection settings and the ticket list, over HTTP,
 * with a server that writes down what it is asked. Nothing here reaches Discord or the database.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';

const G = '100000000000000001';
const [ROLE, STAFF, OWNER] = ['200000000000000001', '400000000000000098', '400000000000000099'];
const ID = (n) => String(400000000000000000n + BigInt(n));
const listed = { user: [1, 2], bot: [3], globalban: [4], held: [5] };
const tickets = [[11, 1, 2, null], [12, 6, null, 5]].map(([id, user, claimed, closed]) => ({ id, ticket_number: id - 10, user_id: ID(user), claimed_by_id: claimed && ID(claimed), closed_by_id: closed && ID(closed), subject: 'Help', status: 'open', created_at: new Date() }));

const real = { execute: pool.execute, query: pool.query };
pool.execute = pool.query = async (sql, p = []) => {
    const row = (kind) => (n) => ({ kind, target_id: ID(n), via_role_id: ROLE, added_by: OWNER, note: null, added_at: new Date() });
    if (/FROM protection_allowlist WHERE guild_id = \? AND kind IN/.test(sql)) return [[...listed.user.map(row('user')), ...listed.bot.map(row('bot')), { kind: 'role', target_id: ROLE, added_by: OWNER }]];
    if (/FROM protection_allowlist WHERE guild_id = \? AND kind = \?/.test(sql)) return [(listed[p[1]] || []).map(row(p[1]))];
    if (/FROM tickets WHERE/.test(sql)) return [tickets];
    return [[]];
};
const asked = [];
const member = (n, roles = []) => ({ id: ID(n), displayName: `Nick ${n}`, displayAvatarURL: () => `${n}.png`, user: { id: ID(n), username: `user${n}` }, roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => true } });
const there = new Map([member(1, [ROLE]), member(2), member(3), member(5, [ROLE]), member(98)].map((m) => [m.id, m]));
const guild = {
    id: G, ownerId: OWNER, roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Trusted', hexColor: '#000000', position: 3, members: new Map() }]]) }, channels: { cache: new Map() },
    client: { users: { cache: new Map(), fetch: async (id) => { asked.push(id); return { id, username: 'left', displayAvatarURL: () => 'left.png' }; } }, guilds: { cache: { has: () => true, get: () => guild } } },
    members: { cache: new Map(), me: null, fetch: async (what) => { asked.push(what.user ?? what); return typeof what === 'string' ? there.get(what) : new Map(what.user.filter((id) => there.has(id)).map((id) => [id, there.get(id)])); } },
};
const app = express();
app.use((req, _res, next) => { Object.assign(req, { guildObject: guild, botClient: guild.client, user: { id: STAFF }, isSuperAdmin: true }); next(); });
app.use('/api/guilds/:guildId/protection-settings', (await import('../dashboard/routes/api/features/protection-settings.js')).default);
app.use('/api/guilds/:guildId/tickets', (await import('../dashboard/routes/api/features/tickets.js')).default);
const server = http.createServer(app).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
const get = async (path) => { asked.length = 0; const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}/${path}`); assert.equal(r.status, 200); return r.json(); };

test('Protection settings: every list in one request, with the roles that keep somebody on it', async () => {
    const page = await get('protection-settings');
    assert.deepEqual(asked, [[1, 2, 3, 4, 5].map(ID), ID(4)], 'one request for all, one lookup for who left');
    assert.deepEqual(page.users.map((u) => [u.id, u.username, u.displayName, u.inServer, u.lockedByRole?.name ?? null]), [[ID(1), 'user1', 'Nick 1', true, 'Trusted'], [ID(2), 'user2', 'Nick 2', true, null]]);
    assert.deepEqual([page.bots[0].username, page.bots[0].inServer], ['user3', true]);
    assert.deepEqual([page.globalBan[0].username, page.globalBan[0].inServer], ['left', false]);
    assert.deepEqual([page.held[0].stillHolds, page.held[0].via.name], [true, 'Trusted']);
    for (const u of [...page.users, ...page.held]) assert.ok(!('roleIds' in u) && u.addedAt !== null);
});

test('the ticket list: opener, assignee and who closed it, for all tickets in one request', async () => {
    const { tickets: rows } = await get('tickets?status=open');
    assert.deepEqual(asked, [[1, 2, 6, 5].map(ID), ID(6)]);
    assert.deepEqual(rows.map((t) => [t.number, t.opener.name, t.opener.in_server, t.assignee?.name ?? null, t.closed_by?.username ?? null]), [[1, 'Nick 1', true, 'Nick 2', null], [2, 'left', false, null, 'user5']]);
});
