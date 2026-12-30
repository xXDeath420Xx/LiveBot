// A page or command of one server can never reach a row of another server by its number: role panels, polls, shop
// connections, ticket panels, bug reports. The database here holds one row per table and all of them belong to server B: a statement
// that names the server finds it only when it is asked for B, one that names no server finds it for anybody.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: ReactionRoleManager, deleteStoredPanel } = await import('../core/reaction-role-manager.js');
const { default: PollsManager } = await import('../core/polls-manager.js');
const { default: FourthwallManager } = await import('../core/fourthwall-manager.js');
const { default: reactionRoles } = await import('../dashboard/routes/api/features/reactionRoles.js');
const { default: fourthwall } = await import('../dashboard/routes/api/features/fourthwall.js');
const { default: ticketPanels } = await import('../dashboard/routes/features/ticket-panels.js');
const { default: utilities } = await import('../commands/admin/utilities.js');

const A = '100000000000000001', B = '100000000000000002';
const CHANNEL = '200000000000000002', MESSAGE = '300000000000000002', ROLE = '400000000000000002';
const rows = {
    reaction_role_panels: { id: 5, guild_id: B, channel_id: CHANNEL, message_id: MESSAGE, interaction_type: 'button', panel_mode: 'normal' },
    reaction_role_mappings: { id: 50, panel_id: 5, role_id: ROLE, used: 1 },
    polls: { id: 7, guild_id: B, channel_id: CHANNEL, message_id: MESSAGE, question: 'Tea?', options: '["yes","no"]', votes: null, status: 'active' },
    fourthwall_connections: { id: 3, guild_id: B, shop_handle: 'shop' },
    fourthwall_event_routing: { event_category: 'orders', channel_id: CHANNEL, enabled: 1 },
    tickets: { count: 4 },
    ticket_panels: { panel_id: 9, guild_id: B, panel_channel_id: CHANNEL, panel_message_id: null },
    bug_reports: { id: 4, guild_id: B, user_id: '500000000000000002', username: 'reporter', title: 'It broke', status: 'open', priority: 'high', count: 2, created_at: new Date(0), updated_at: new Date(0) },
};
let writes = [];
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    const table = text.match(/(?:from|update|into) (\w+)/i)?.[1];
    const found = !/guild_id = \?/.test(text) || params.flat().map(String).includes(B);
    if (/^select/i.test(text)) return [found && rows[table] ? [rows[table]] : table === 'tickets' ? [{ count: 0 }] : []];
    if (found) writes.push(text);
    return [{ affectedRows: found ? 1 : 0, insertId: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { writes = []; pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

const app = express().use(express.json());
app.use('/api/guilds/:guildId/reaction-roles', reactionRoles);
app.use('/api/guilds/:guildId/fourthwall', fourthwall);
app.use('/manage', ticketPanels);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const ask = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
};

test('deleting a role panel: only the server that owns it can', async () => {
    const deleted = [];
    const botClient = { guilds: { cache: new Map([[B, { channels: { fetch: async () => ({ messages: { delete: async (id) => deleted.push(id) } }) } }]]) } };
    assert.equal(await deleteStoredPanel({ guildId: A, panelId: 5, botClient }), false);
    assert.equal((await ask('DELETE', `/api/guilds/${A}/reaction-roles/panels/5`))[0], 404);
    assert.deepEqual([writes, deleted], [[], []], 'nothing of the other server was touched');
    assert.equal(await deleteStoredPanel({ guildId: B, panelId: 5, botClient }), true);
    assert.equal(writes.length, 2, 'its roles and the panel itself');
    assert.deepEqual(deleted, [MESSAGE]);
});

test('/manage roles: a message id of another server\'s panel is not found', async () => {
    const m = new ReactionRoleManager({ guilds: { cache: new Map() }, channels: { fetch: async () => null } });
    assert.equal(await m.getPanelWithRoles(A, MESSAGE), null);
    assert.deepEqual(await m.addRoleToPanel(A, MESSAGE, ROLE, null, 'x', null), { success: false, error: 'Panel not found' });
    assert.deepEqual(await m.removeRoleFromPanel(A, MESSAGE, ROLE), { success: false, error: 'Panel not found' });
    assert.equal(await m.deletePanel(A, MESSAGE), false);
    assert.deepEqual(writes, []);
    assert.equal((await m.getPanelWithRoles(B, MESSAGE)).id, 5);
    assert.equal(await m.deletePanel(B, MESSAGE), true);
});

test('ending a poll: only in its own server, by number and by message id', async () => {
    const m = new PollsManager({ guilds: { cache: new Map() } });
    assert.equal(await m.endPoll(7, A, 'by hand'), false);
    assert.equal(await m.getActivePoll(MESSAGE, A), null);
    assert.deepEqual(writes, []);
    assert.equal((await m.getActivePoll(MESSAGE, B)).id, 7);
    assert.equal(await m.endPoll(7, B, 'by hand'), true);
    assert.match(writes[0], /^UPDATE polls SET status = "ended"/);
});

test('a shop\'s channels: another server can neither read nor change them', async () => {
    const shops = async (guild) => (await ask('GET', `/api/guilds/${guild}/fourthwall/connections`))[1].connections;
    assert.deepEqual(await shops(A), []);
    assert.equal((await ask('PUT', `/api/guilds/${A}/fourthwall/connections/3/routing`, { orders: 'off' }))[0], 404);
    assert.equal((await ask('DELETE', `/api/guilds/${A}/fourthwall/connections/3`))[0], 404);
    assert.equal((await shops(B))[0].routing.orders, CHANNEL);
    const m = new FourthwallManager({});
    await assert.rejects(m.setRouting({ guildId: A, connectionId: 3, category: 'orders', channelId: CHANNEL, enabled: true }), /not connected/);
    assert.deepEqual(writes, []);
    await m.setRouting({ guildId: B, connectionId: 3, category: 'orders', channelId: CHANNEL, enabled: true });
    assert.deepEqual(await ask('PUT', `/api/guilds/${B}/fourthwall/connections/3/routing`, { orders: 'off' }), [200, { ok: true }], 'its own server saves it');
    assert.equal(writes.length, 2);
});

test('deleting a ticket panel does not tell how many tickets another server has open', async () => {
    const [status, body] = await ask('DELETE', `/manage/${A}/ticket-panels/9`);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(writes, []);
    assert.match((await ask('DELETE', `/manage/${B}/ticket-panels/9`))[1].error, /4 active/);
});

test('/utilities bugs: an administrator sees, changes and counts the reports of their own server only', async () => {
    const run = async (guildId, what) => {
        const replies = [];
        const options = { getInteger: (k) => (k === 'id' ? 4 : null), getString: (k) => ({ status: what === 'bugsList' ? null : 'fixed', priority: what === 'bugsList' ? null : 'low', note: 'seen' })[k] ?? null };
        await utilities[what]({ guildId, options, user: { tag: 'admin' }, reply: async (r) => { replies.push(r); } });
        const r = replies[0];
        return r.content ?? JSON.stringify(r.embeds[0].toJSON());
    };
    assert.match(await run(A, 'bugsList'), /No bug reports found/);
    for (const what of ['bugsView', 'bugsUpdateStatus', 'bugsUpdatePriority', 'bugsAddNote']) assert.match(await run(A, what), /no bug report with that number/, what);
    assert.match(await run(A, 'bugsStats'), /"Total Reports","value":"0"/);
    assert.deepEqual(writes, []);
    assert.match(await run(B, 'bugsList'), /It broke/);
    assert.match(await run(B, 'bugsView'), /reporter/);
    assert.match(await run(B, 'bugsUpdateStatus'), /from \*\*open\*\* to \*\*fixed\*\*/);
    assert.match(await run(B, 'bugsStats'), /"Total Reports","value":"2"[\s\S]*"Open Reports","value":"2"[\s\S]*"Fixed Reports","value":"0"/);
    assert.equal(writes.length, 1);
});

test('the big page file: a card\'s channel is checked against the server first (the import of pages: tests/card-pdf-import.test.js)', () => {
    const src = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    const route = (start) => { const i = src.indexOf(start); assert.ok(i > 0, start); return src.slice(i, src.indexOf('\n    app.', i + 10)); };
    const before = (text, first, then) => assert.ok(text.indexOf(first) > 0 && text.indexOf(first) < text.indexOf(then), `${first} comes before ${then}`);
    before(route("app.post('/card/:shareToken/connect-discord'"), 'foreignId([card_channel_id, announcement_channel_id', 'UPDATE birthday_cards SET');
});
