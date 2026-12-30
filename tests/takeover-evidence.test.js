import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';

/*
 * "Replace other bots": opening a bot shows what it did (GET .../takeover/bots/:botId/templates). Every request with evidence used
 * to fail, because the route named the server without ever looking it up. Real HTTP, a stand-in database and server.
 */
const G = '100000000000000001';
const BOT = '100000000000000050';
const real = { execute: pool.execute, query: pool.query };
const db = { templates: [] };
pool.execute = pool.query = async (sql) => {
    if (/FROM guild_scans/.test(sql)) return [[{ id: 7, guild_id: G }], []];
    if (/FROM guild_scan_bots/.test(sql)) return [[{ scan_id: 7, bot_id: BOT, name: 'Some Bot', messages: 3 }], []];
    if (/FROM guild_scan_templates/.test(sql)) return [db.templates, []];
    return [[], []];
};
const { default: router } = await import('../dashboard/routes/api/features/takeover.js');
const app = express();
app.use('/:guildId', (req, _res, next) => {
    req.user = { id: '100000000000000021' };
    if (!req.get('x-offline')) {
        const guild = { id: G, name: 'Test', channels: { cache: new Map([['100000000000000400', { name: 'server-logs' }]]) } };
        req.botClient = { user: { id: '100000000000000002' }, guilds: { cache: new Map([[G, guild]]) } };
    }
    next();
}, router);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); Object.assign(pool, real); await pool.end().catch(() => {}); });
const url = `http://127.0.0.1:${server.address().port}/${G}/bots/${BOT}/templates`;

test('the evidence of a bot loads, with the channels by name', async () => {
    db.templates = [{ id: 1, scan_id: 7, bot_id: BOT, sample: 'Someone left the server', occurrences: 12, attributed: 0, triggers: '[]', channels: '["100000000000000400","100000000000000401"]' }];
    const res = await fetch(url);
    const body = await res.json();
    assert.equal(res.status, 200, body.error);
    assert.equal(body.templates.length, 1);
    assert.deepEqual(body.templates[0].channelNames, ['server-logs']);
    assert.equal(body.templates[0].sample, 'Someone left the server');
});

test('a bot that is not connected right now is said so, not a failure', async () => {
    const res = await fetch(url, { headers: { 'x-offline': '1' } });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /not connected to this server right now/);
});
