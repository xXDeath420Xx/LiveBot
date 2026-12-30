// An admin's own auto-response pattern cannot freeze the bot: it runs with a time limit, and one that takes too long is switched
// off with the reason (core/auto-response-manager.js, core/automod-patterns.js). Shapes known to run away are not saved.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { Collection } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: AutoResponseManager } = await import('../core/auto-response-manager.js');
const { default: routes } = await import('../dashboard/routes/api/features/autoresponders.js');

const GUILD = '100000000000000001';
const row = (id, match_type, trigger_text, extra = {}) => ({ id, guild_id: GUILD, match_type, trigger_text, response_type: 'text', response_text: `answer ${id}`, created_by: null, enabled: 1, ...extra });
let rows = [], writes = [], migrated = true;
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (/^select/i.test(text)) return [text.includes('FROM autoresponders') ? rows.filter((r) => r.enabled || !text.includes('enabled = 1')) : []];
    if (!migrated && text.includes('disabled_reason')) throw Object.assign(new Error("Unknown column 'disabled_reason'"), { code: 'ER_BAD_FIELD_ERROR' });
    writes.push([text, params]);
    const off = /SET enabled = 0/.test(text) && rows.find((r) => params.includes(r.id));
    if (off) off.enabled = 0;
    return [{ affectedRows: 1, insertId: 9 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { rows = []; writes = []; migrated = true; pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

const app = express().use(express.json());
app.use('/api/guilds/:guildId/autoresponders', routes);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
after(() => server.close());
const ask = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${GUILD}/autoresponders${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return [r.status, await r.json()];
};

function said(content) {
    const sent = [];
    const channel = { id: '200000000000000001', send: async (m) => sent.push(m.content) };
    const guild = { id: GUILD, name: 'Test', memberCount: 3, channels: { cache: new Map() }, roles: { cache: new Collection() }, members: { fetch: async () => null } };
    return { sent, message: { content, guild, channel, author: { id: '300000000000000001', username: 'someone' }, member: { displayName: 'someone', roles: { cache: new Collection() } }, reply: async (m) => sent.push(m.content) } };
}

for (const [name, slow, text] of [
    ['a pattern that never finishes', row(1, 'regex', '^(\\w+\\s?)*$'), `${'a'.repeat(60)}!`],
    ['a wildcard with too many stars', row(1, 'wildcard', `${'*a'.repeat(12)}*b`), 'a'.repeat(2000)],
]) {
    test(`${name} is stopped and switched off, and the next auto-response still answers`, async () => {
        rows = [slow, row(2, 'contains', 'a')];
        const { sent, message } = said(text);
        const auto = new AutoResponseManager({});
        const started = Date.now();
        assert.equal(await auto.checkMessage(message), true);
        assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
        assert.deepEqual(sent, ['answer 2']);
        const off = writes.find(([sql]) => sql.includes('enabled = 0'));
        assert.deepEqual(off[1], ['Its pattern took too long to check a message', 1, GUILD]);
        writes = [];
        await auto.checkMessage(message);
        assert.equal(writes.some(([sql]) => sql.includes('enabled = 0')), false, 'it is not tried again');
    });
}

test('before the reason has its column, the response goes off all the same and can be switched on again', async () => {
    migrated = false;
    rows = [row(1, 'regex', '^(\\w+\\s?)*$')];
    const { message } = said(`${'a'.repeat(60)}!`);
    assert.equal(await new AutoResponseManager({}).checkMessage(message), false);
    assert.deepEqual(writes[0], ['UPDATE autoresponders SET enabled = 0 WHERE id = ? AND guild_id = ?', [1, GUILD]]);
    assert.deepEqual(await ask('PUT', '/1/toggle'), [200, { success: true }]);
    migrated = true;
    await ask('PUT', '/1/toggle');
    assert.match(writes.at(-1)[0], /SET enabled = NOT enabled, disabled_reason = NULL/);
});

test('ordinary patterns and wildcards match as before', () => {
    const auto = new AutoResponseManager({});
    const matches = async (type, trigger, content, extra) => {
        rows = [row(1, type, trigger, extra)];
        auto.invalidateCacheInProcess(GUILD);
        return auto.matchesTrigger((await auto.loadResponses(GUILD))[0], content);
    };
    return Promise.all([['regex', '^\\s*hey\\b', 'Hey you', true], ['regex', '^hey$', 'hey you', false], ['regex', '[', 'x', false],
        ['wildcard', 'where*rules?', 'where are the rules?', true], ['wildcard', '**bye**', 'ok bye now', true], ['wildcard', 'a?c', 'abbc', false],
    ].map(([type, trigger, content, expected]) => matches(type, trigger, content).then((r) => assert.equal(r, expected, `${type} ${trigger}`))));
});

test('the page refuses a pattern that can freeze the bot, in every way it can be saved', async () => {
    const bad = '^(\\w+\\s?)*$';
    const text = { response_type: 'text', response_text: 'hi' };
    const refused = async (call) => { const [status, body] = await call; assert.equal(status, 400); assert.match(body.error, /can freeze the bot/); };
    await refused(ask('POST', '', { ...text, match_type: 'regex', trigger_text: bad }));
    rows = [row(1, 'regex', 'hello')];
    await refused(ask('PUT', '/1', { trigger_text: bad }));
    rows = [row(1, 'contains', bad)];
    await refused(ask('PUT', '/1', { match_type: 'regex' }));
    assert.deepEqual(writes, []);
    assert.equal((await ask('PUT', '/1', { trigger_text: bad }))[0], 200, 'the same text is fine when it is not a pattern');
    assert.equal((await ask('POST', '', { ...text, match_type: 'regex', trigger_text: '.*' }))[0], 200, 'answering every message is a choice');
});
