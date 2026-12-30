/* A restream destination that drops: the message to the streamer (core/restream-alerts.js) and the relay's way in (dashboard/routes/stream-internal.js). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.RELAY_INTERNAL_SECRET = 'test-secret';
const { tellStreamer, problemText, cleanDestinations, howLong, reason } = await import('../core/restream-alerts.js');
const { createStreamInternalRouter } = await import('../dashboard/routes/stream-internal.js');
const T = Date.parse('2026-12-29T20:00:00Z');

test('the message names what is down, says what happened, and turns into good news', () => {
    const list = cleanDestinations([{ name: 'YouTube', error: 'Connection refused', downAt: T }, { name: 'My *Kick*', downAt: T }, { name: 'Trovo', downAt: T, backAt: T + 80_000 }]);
    const text = problemText(list);
    assert.match(text, /^\*\*Your stream is not reaching YouTube and My Kick\*\*\n/);
    assert.match(text, /- YouTube: not connected since <t:1798574400:t>\. It refused the connection\.\n- My Kick: not connected since <t:1798574400:t>\.\n/);
    assert.match(reason('Error opening output files: Input/output error'), /wrong or expired stream key/); assert.equal(reason('Something else'), 'Last error: `Something else`');
    assert.match(text, /- Trovo: connected again after 1 min 20 s/); assert.match(text, /keeps trying/);
    const back = problemText(cleanDestinations([{ name: 'YouTube', error: 'x', downAt: T, backAt: T + 3_700_000 }]));
    assert.match(back, /^\*\*Your stream reaches every destination again\*\*\n- YouTube: connected again after 1 h 1 min\n/); assert.doesNotMatch(back, /keeps trying/);
    assert.deepEqual([howLong(400), howLong(59_000), howLong(120_000), howLong(601_000)], ['1 s', '59 s', '2 min', '10 min']);
});

test('nothing the relay sends can add formatting, mentions or links to other people', () => {
    const [d] = cleanDestinations([{ name: '@everyone `x`\n<@1>', error: '`\n@here **a** rtmp://host/…', downAt: T }]);
    assert.doesNotMatch(d.name + d.error, /[@`<>*\n]/);
    assert.deepEqual(cleanDestinations([{ name: 'no time' }, null, 'x']), []); assert.deepEqual(cleanDestinations('x'), []);
    assert.equal(cleanDestinations(Array.from({ length: 30 }, () => ({ name: 'a', downAt: T }))).length, 8);
});

test('one message for an outage, updated in place; none when it is turned off; closed DMs are not an error', async () => {
    const log = []; const pushes = [];
    const user = { send: async (p) => { log.push(['send', p]); return { id: 'm1' }; }, createDM: async () => ({ messages: { edit: async (id, p) => log.push(['edit', id, p]) } }) };
    const o = { userId: '1', client: { users: { fetch: async () => user } }, push: () => ({ notifyUser: async (...a) => pushes.push(a) }), prefs: async () => ({ restreamMessages: true }) };
    const down = [{ name: 'Kick', downAt: T }];
    assert.deepEqual(await tellStreamer({ ...o, destinations: down }), { ref: 'm1' });
    assert.deepEqual(await tellStreamer({ ...o, ref: 'm1', destinations: [{ ...down[0], backAt: T + 5000 }] }), { ref: 'm1' });
    assert.deepEqual(log.map((l) => l.slice(0, l[0] === 'edit' ? 2 : 1)), [['send'], ['edit', 'm1']]);
    assert.deepEqual(log[0][1].allowedMentions, { parse: [] });
    assert.equal(pushes.length, 1); assert.equal(pushes[0][2].body, 'Not reaching Kick');
    assert.deepEqual(await tellStreamer({ ...o, destinations: down, prefs: async () => ({ restreamMessages: false }) }), { ref: null });
    assert.equal(log.length, 2); assert.equal(pushes.length, 1);
    user.send = async () => { throw new Error('Cannot send messages to this user'); };
    assert.deepEqual(await tellStreamer({ ...o, destinations: down }), { ref: null });
});

test('only the relay can ask, and only for the owner of the stream key', async () => {
    const told = [];
    const app = express(); app.use(express.json());
    app.use(createStreamInternalRouter({ ownerOf: async (k) => ({ mine: '100000000000000001' })[k] ?? null, tell: async (m) => { told.push(m); return { ref: 'm9' }; } }));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const post = async (body, headers = {}) => { const r = await fetch(`http://127.0.0.1:${s.address().port}/internal/stream-problem`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-relay-secret': 'test-secret', ...headers }, body: JSON.stringify(body) }); return [r.status, await r.json().catch(() => null)]; };
    const body = { streamKey: 'mine', ref: null, destinations: [{ name: 'Kick', downAt: T }] };
    assert.equal((await post(body, { 'x-relay-secret': 'wrong' }))[0], 403);
    assert.equal((await post(body, { 'x-forwarded-for': '203.0.113.9' }))[0], 404, 'not from outside');
    assert.deepEqual(await post(body), [200, { ref: 'm9' }]);
    assert.deepEqual(told, [{ userId: '100000000000000001', destinations: body.destinations, ref: null }]);
    assert.deepEqual(await post({ ...body, streamKey: 'a guest' }), [200, { ref: null }], 'a guest has no Discord account to tell');
    assert.equal((await post({}))[0], 400); assert.equal(told.length, 1);
    s.close();
});
