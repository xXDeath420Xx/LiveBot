import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';
import { handleCreate, handleEdit, handleDelete, handleListCommands } from '../commands/community/manage-commands-handler.js';
import { findCustomCommand } from '../core/custom-command-handler.js';
import * as cc from '../core/custom-commands.js';
import customCommandRoutes from '../dashboard/routes/api/features/custom-commands.js';

/*
 * /manage commands create and edit save through the same rules and the same write as the dashboard's Custom commands
 * page (core/custom-commands.js save()). Creating always failed (a required column was left out) and editing a reply
 * wrote a column nothing reads. A small in-memory custom_commands table stands in for the database.
 */
const GUILD = '200000000000000001';
const ROLE = '300000000000000001';
const HIGH = '300000000000000002';
const CHANNEL = '400000000000000001';
const rows = [];
let nextId = 1;
const COLUMNS = ['command_name', 'response', 'action_type', 'action_content', 'required_roles', 'allowed_channels'];

const real = { execute: pool.execute, query: pool.query };
pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO custom_commands \(/.test(s)) {
        const cols = /\(([^)]+)\) VALUES/.exec(s)[1].split(',').map(c => c.trim());
        const row = { id: nextId++, use_count: 0, last_used_at: null };
        cols.forEach((c, i) => { row[c] = p[i]; });
        // The live table: response is NOT NULL and has no default, in strict mode.
        if (row.response == null) throw Object.assign(new Error("Field 'response' doesn't have a default value"), { code: 'ER_NO_DEFAULT_FOR_FIELD' });
        rows.push(row);
        return [{ insertId: row.id, affectedRows: 1 }];
    }
    if (/^UPDATE custom_commands SET command_name/.test(s)) {
        const row = rows.find(r => r.id === p[6] && r.guild_id === p[7]);
        COLUMNS.forEach((c, i) => { row[c] = p[i]; });
        return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM custom_commands/.test(s)) {
        const at = rows.findIndex(r => r.guild_id === p[0] && r.command_name === p[1]);
        if (at >= 0) rows.splice(at, 1);
        return [{ affectedRows: at >= 0 ? 1 : 0 }];
    }
    if (/FROM custom_commands WHERE guild_id = \? AND command_name = \?/.test(s)) return [rows.filter(r => r.guild_id === p[0] && r.command_name === p[1]).map(r => ({ ...r }))];
    if (/FROM custom_commands WHERE id = \? AND guild_id = \?/.test(s)) return [rows.filter(r => r.id === Number(p[0]) && r.guild_id === p[1]).map(r => ({ ...r }))];
    if (/FROM custom_commands WHERE guild_id = \?/.test(s)) return [rows.filter(r => r.guild_id === p[0]).map(r => ({ ...r }))];
    if (/protection_allowlist|FROM guilds/.test(s)) return [[]];
    throw new Error(`unexpected SQL: ${s.slice(0, 100)}`);
};
test.after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });
test.beforeEach(async () => { for (const r of rows.splice(0)) await cc.remove(r.guild_id, r.command_name); });

const guild = {
    id: GUILD, name: 'Test server',
    roles: { cache: new Map([
        [ROLE, { id: ROLE, name: 'Member', managed: false, editable: true }],
        [HIGH, { id: HIGH, name: 'Owner', managed: false, editable: false }],
    ]) },
    channels: { cache: new Map([[CHANNEL, { id: CHANNEL }]]) },
    members: { fetch: async (id) => ({ id, permissions: { has: () => true }, roles: { cache: new Map() } }) },
};
async function run(handler, options) {
    const said = [];
    await handler({
        guild, guildId: GUILD, user: { id: '500000000000000001' },
        options: { getString: (k) => options[k] ?? null },
        deferReply: async () => {}, editReply: async (m) => { said.push(m); },
    });
    assert.equal(said.length, 1);
    return typeof said[0] === 'string' ? said[0] : (said[0].content ?? said[0].embeds[0].toJSON().description);
}
const reply = (name, text, extra = {}) => ({ name, 'action-type': 'reply', 'response-or-role-id': text, ...extra });

test('create makes a command the bot answers with; edit changes that answer', async () => {
    assert.match(await run(handleCreate, reply('MyRules', 'Be kind.')), /^Created `myrules`\./);
    assert.equal((await findCustomCommand(GUILD, 'myrules')).response, 'Be kind.');
    assert.match(await run(handleEdit, reply('myrules', 'Be very kind.')), /^Updated `myrules`\./);
    const now = await findCustomCommand(GUILD, 'myrules');
    assert.equal(now.response, 'Be very kind.', 'the bot answers with `response`');
    assert.equal(now.action_type, 'reply');
    assert.equal(rows.length, 1);
    assert.match(await run(handleListCommands, {}), /`myrules` - \*reply\*/);
    assert.match(await run(handleDelete, { name: 'myrules' }), /^Deleted `myrules`\.$/);
    assert.equal(await findCustomCommand(GUILD, 'myrules'), null);
});

test('the same rules as the dashboard: names, roles the bot cannot give, one of each name', async () => {
    assert.match(await run(handleCreate, reply('two words', 'x')), /letters, numbers/);
    assert.match(await run(handleCreate, reply('empty', '   ')), /needs a response/);
    assert.match(await run(handleCreate, { name: 'boss', 'action-type': 'add_role', 'response-or-role-id': HIGH }), /cannot give or take @Owner/);
    assert.match(await run(handleCreate, { name: 'member', 'action-type': 'add_role', 'response-or-role-id': 'Member' }), /Pick a role/);
    assert.equal(rows.length, 0);
    assert.match(await run(handleCreate, { name: 'member', 'action-type': 'add_role', 'response-or-role-id': `<@&${ROLE}>` }), /^Created/);
    assert.equal(rows[0].action_content, ROLE, 'a mention works as well as an id');
    assert.match(await run(handleCreate, reply('member', 'x')), /already exists/);
    assert.match(await run(handleEdit, reply('nothere', 'x')), /no custom command named/);
});

test('limits: unknown ids are refused instead of opening the command to everyone; an edit that leaves them out keeps them', async () => {
    assert.match(await run(handleCreate, reply('staff', 'x', { 'required-roles': 'Moderators' })), /^Nothing was saved: `required-roles`/);
    assert.match(await run(handleCreate, reply('staff', 'x', { 'allowed-channels': '499999999999999999' })), /^Nothing was saved: `allowed-channels`/);
    assert.equal(rows.length, 0);
    await run(handleCreate, reply('staff', 'x', { 'required-roles': ROLE, 'allowed-channels': `<#${CHANNEL}>` }));
    await run(handleEdit, reply('staff', 'y'));
    assert.deepEqual([rows[0].response, rows[0].required_roles, rows[0].allowed_channels], ['y', JSON.stringify([ROLE]), JSON.stringify([CHANNEL])]);
});

test('the dashboard writes the same row, and still answers as its page expects', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: '500000000000000001' }; req.guildObject = guild; next(); });
    app.use('/api/guilds/:guildId/custom-commands', customCommandRoutes);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = (method, path, body) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/api/guilds/${GUILD}/custom-commands${path}`, headers: { 'content-type': 'application/json' } }, (res) => {
            let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t) }));
        });
        req.on('error', reject);
        req.end(body ? JSON.stringify(body) : undefined);
    });
    try {
        const form = { command_name: 'page', action_type: 'reply', response: 'From the page', required_roles: [ROLE, '399999999999999999'], allowed_channels: [] };
        const made = await call('POST', '/', form);
        assert.deepEqual([made.status, made.body], [200, { success: true, command_name: 'page', required_roles: [ROLE], allowed_channels: [], warnings: [] }]);
        await run(handleCreate, reply('typed', 'From the page', { 'required-roles': ROLE }));
        const [a, b] = rows.map(({ id, command_name, ...rest }) => rest);
        assert.deepEqual(a, b, 'both ways store the same columns');

        assert.equal((await call('POST', '/', form)).status, 409);
        assert.equal((await call('POST', '/', { ...form, command_name: 'no spaces' })).status, 400);
        const id = rows[0].id;
        const cleared = await call('PUT', `/${id}`, { command_name: 'renamed', action_type: 'reply', response: 'New' });
        assert.deepEqual([cleared.status, cleared.body.command_name, rows[0].required_roles], [200, 'renamed', null], 'the page sends its whole form');
        assert.equal((await call('PUT', `/${id}`, { ...form, command_name: 'typed' })).status, 409);
        assert.equal((await call('DELETE', `/${id}`)).status, 200);
        assert.equal((await call('DELETE', `/${id}`)).status, 404);
    } finally { server.close(); }
});
