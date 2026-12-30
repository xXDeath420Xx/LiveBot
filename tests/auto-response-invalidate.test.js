import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';
import { attachForTest, receiveForTest, stopCacheBus } from '../core/cache-bus.js';
import AutoResponseManager from '../core/auto-response-manager.js';
import autoresponderRoutes from '../dashboard/routes/api/features/autoresponders.js';

/*
 * An auto-response saved on the dashboard answers at once. The dashboard is its own process, without a manager on its
 * clients, and used to look for one there and tell nobody, so the bot kept the old text for up to a minute.
 */
const G = '200000000000000001';
const published = [];
let rows = [{ id: 1, guild_id: G, trigger_text: 'hi', response_text: 'old', match_type: 'exact', enabled: 1 }];
const real = pool.execute;
pool.execute = async (sql) => (/^\s*SELECT \* FROM autoresponders/.test(sql) ? [rows.map(r => ({ ...r }))] : [{ affectedRows: 1 }]);
let server;
test.before(async () => {
    await attachForTest({ pub: { publish: async (channel, message) => { published.push(JSON.parse(message)); } } });
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/autoresponders', autoresponderRoutes);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
});
test.after(async () => { server?.close(); await stopCacheBus(); delete global.botManager; pool.execute = real; await pool.end().catch(() => {}); });

const call = (method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: `/api/guilds/${G}/autoresponders${path}`, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
});

test('every change on the dashboard tells the bots, whatever the dashboard process holds itself', async () => {
    global.botManager = { clients: new Map([['main', {}]]) };   // the dashboard's clients carry no auto-response manager
    const changes = [['POST', '/', { trigger_text: 'yo', response_text: 'hello' }], ['PUT', '/1', { response_text: 'new' }], ['PUT', '/1/toggle'], ['DELETE', '/1']];
    for (const [method, path, body] of changes) {
        published.length = 0;
        assert.equal(await call(method, path, body), 200, `${method} ${path}`);
        assert.deepEqual(published.map(m => [m.n, m.a]), [['core/auto-response-manager.js#invalidateCache', [G]]], `${method} ${path}`);
    }
});

test('the bot process drops its copy when that message arrives', async () => {
    const manager = new AutoResponseManager({});
    global.botManager = { clients: new Map([['main', { autoResponseManager: manager }]]) };
    assert.equal((await manager.loadResponses(G))[0].response_text, 'old');
    rows = [{ ...rows[0], response_text: 'new' }];
    assert.equal((await manager.loadResponses(G))[0].response_text, 'old', 'cached');
    assert.equal(receiveForTest(JSON.stringify({ ...published.at(-1), o: 'dashboard' })), 'applied');
    assert.equal((await manager.loadResponses(G))[0].response_text, 'new');
});
