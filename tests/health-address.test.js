/* GET /api/health: everything to this server itself, up or down and the time to everybody else (WEB-23). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { healthRouter } from '../dashboard/routes/health.js';
import { fromThisMachine, isOwnAddress } from '../utils/local-request.js';

/** The address behind a small site; `db` answers or throws. */
async function site(db = async () => [[{ approxRows: 5, dataBytes: 6, indexBytes: 7 }]]) {
    const app = express();
    app.use(healthRouter({ pool: { execute: db }, client: () => ({ ws: { status: 0, ping: 31 }, guilds: { cache: new Map([['1', {}]]) } }) }));
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { server, ask: async (headers = {}) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/health`, { headers }); return [r.status, await r.json()]; } };
}
// What nginx adds for a visitor (each alone must do), and what a visitor could try to send along.
const OUTSIDE = [{ 'x-real-ip': '203.0.113.9' }, { 'x-forwarded-for': '203.0.113.9' }, { 'cf-connecting-ip': '203.0.113.9' }, { 'x-real-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' }];

test('on this machine: the numbers the metrics collector, the deploy and the boot test read', async (t) => {
    const before = global.botManager;
    global.botManager = { clients: new Map([['7', { user: { username: 'One of our bots' }, ws: { status: 3 } }]]) };
    const { server, ask } = await site(); t.after(() => { global.botManager = before; server.close(); });
    const [code, h] = await ask();
    assert.equal(code, 200);
    assert.equal(h.status, 'degraded', 'one bot is offline');
    assert.equal(h.database.ok, true);
    assert.deepEqual([h.gateway.main.status, h.gateway.customBots, h.gateway.disconnected], ['connected', 1, ['One of our bots']]);
    assert.deepEqual(h.storage.messageLogs, { approxRows: 5, dataBytes: 6, indexBytes: 7 });
    assert.ok(h.memory.rss > 0 && Date.parse(h.timestamp));
});

test('from outside: up or down and the time, nothing else', async (t) => {
    const before = global.botManager;
    global.botManager = { clients: new Map([['7', { user: { username: 'One of our bots' }, ws: { status: 3 } }]]) };
    let queries = 0;
    const { server, ask } = await site(async () => { queries++; return [[]]; }); t.after(() => { global.botManager = before; server.close(); });
    for (const headers of OUTSIDE) {
        const [code, h] = await ask(headers);
        assert.equal(code, 200);
        assert.deepEqual(Object.keys(h), ['status', 'timestamp'], JSON.stringify(headers));
        assert.equal(h.status, 'healthy', 'the word the check from server2 looks for');
    }
    assert.equal(queries, OUTSIDE.length, 'and only the one question to the database');
});

test('with the database down both say so, and no error text goes out', async (t) => {
    const { server, ask } = await site(async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:3306'); }); t.after(() => server.close());
    assert.deepEqual([(await ask())[1].status, (await ask())[1].database.ok], ['unhealthy', false]);
    const [, out] = await ask(OUTSIDE[0]);
    assert.equal(out.status, 'unhealthy');
    assert.ok(!JSON.stringify(out).includes('ECONNREFUSED'));
});

test('a request counts as local by its connection, not by what it says', () => {
    const from = (remoteAddress, headers = {}) => fromThisMachine({ socket: { remoteAddress }, headers });
    assert.deepEqual(['127.0.0.1', '::1', '::ffff:127.0.0.1'].map((a) => from(a)), [true, true, true]);
    assert.deepEqual(['203.0.113.9', '172.17.0.2', '', undefined].map((a) => from(a, { host: '127.0.0.1' })), [false, false, false, false]);
    assert.equal(fromThisMachine(undefined), false);
});

test('an address of this machine is known from its network cards, not from a list in the code', () => {
    const cards = { lo: [{ address: '127.0.0.1' }], eth0: [{ address: '203.0.113.9' }, { address: '2001:db8::9' }] };
    assert.ok(isOwnAddress('203.0.113.9', cards) && isOwnAddress('2001:db8::9', cards));
    assert.ok(!isOwnAddress('203.0.113.10', cards) && !isOwnAddress('', cards) && !isOwnAddress(undefined, cards));
    assert.equal(isOwnAddress('127.0.0.1'), true, 'every machine has this one');
});
