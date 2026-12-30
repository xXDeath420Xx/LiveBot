/* What the session store writes, and when (dashboard/config/session.js, live-connections.js). Database calls are recorded. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

process.env.NODE_ENV = 'test';
const db = (await import('../utils/db.js')).default;
const calls = [];
let answer = () => [[]];
db.execute = async (sql, params) => { calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return answer(sql, params); };
const { getSessionStore, sessionActivityMiddleware } = await import('../dashboard/config/session.js');
const { trackResponse, addLiveSource, endOrphans } = await import('../dashboard/config/live-connections.js');

const store = getSessionStore();
const run = (method, ...args) => new Promise((resolve, reject) => store[method](...args, (e, v) => (e ? reject(e) : resolve(v))));
const person = { id: '100000000000000001', username: 'someone' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';

test('a new session is inserted; one that was loaded is only updated, so a signed-out one cannot come back', async () => {
    calls.length = 0;
    await run('set', 'sid-1', { cookie: {}, passport: { user: person }, userAgent: UA });
    assert.match(calls[0].sql, /^INSERT INTO tokes_web_sessions/);
    assert.match(calls[0].sql, /user_agent = COALESCE\(VALUES\(user_agent\), user_agent\)/, 'the browser is filled in after sign-in');

    answer = () => [[{ data: calls[0].params[2] }]];
    const loaded = await run('get', 'sid-1');
    answer = () => [{ affectedRows: 0 }];       // the row was deleted while the request ran
    calls.length = 0;
    await run('set', 'sid-1', { ...loaded, page: 'x' });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /^UPDATE tokes_web_sessions SET data = \?/);
    assert.ok(!calls[0].params[0].includes('stored'), 'the marker is not stored');
    assert.ok(calls[0].params[0].includes('"page":"x"'));
    answer = () => [[]];
});

test('"last used" is written once a minute, not on every request', async () => {
    const T0 = Date.now();
    const req = { headers: { 'user-agent': UA, cookie: 'x' }, ip: '192.0.2.1', session: { cookie: {}, passport: { user: person } }, sessionID: 's1' };
    const visit = () => new Promise((resolve) => { sessionActivityMiddleware(req, {}, resolve); });
    const realNow = Date.now;
    try {
        Date.now = () => T0; await visit(); assert.equal(req.session.lastActivity, T0);
        calls.length = 0;
        Date.now = () => T0 + 30_000; await visit(); assert.equal(req.session.lastActivity, T0, 'unchanged, so nothing to save');
        await run('touch', 's1', req.session); assert.equal(calls.length, 0, 'and the row is not touched either');
        Date.now = () => T0 + 61_000; await visit(); assert.equal(req.session.lastActivity, T0 + 61_000);
        req.session.lastActivity = T0; await run('touch', 's1', req.session); assert.match(calls[0].sql, /^UPDATE tokes_web_sessions SET expires_at/);
    } finally { Date.now = realNow; }
});

test('sign-ins are looked up by exact number, and by the Discord sign-in inside a session that is also signed in with Kick', async () => {
    calls.length = 0;
    await store.signInsOf(person.id);
    assert.match(calls[0].sql, /user_id = CAST\(\? AS UNSIGNED\) OR JSON_VALUE\(data, '\$\.passport\.user\.id'\) = \?/);
    assert.deepEqual(calls[0].params, [person.id, person.id]);
});

const response = (type) => Object.assign(new EventEmitter(), { ended: false, getHeader: () => type, end() { this.ended = true; this.emit('close'); } });
test('live streams and sockets end when their session is gone; ordinary answers are left to finish', async () => {
    const stream = response('text/event-stream; charset=utf-8'); const other = response('text/event-stream'); const page = response('text/html');
    trackResponse('gone', stream); trackResponse('gone', page); trackResponse('here', other);
    let socketEnded = false;
    const off = addLiveSource(() => [{ sessionId: 'gone', end: () => { socketEnded = true; } }]);
    const asked = [];
    const signedIn = async (ids) => { asked.push([...ids].sort()); return new Set(['here']); };
    assert.equal(await endOrphans(signedIn), 2);
    assert.deepEqual([stream.ended, page.ended, other.ended, socketEnded], [true, false, false, true]);
    assert.deepEqual(asked, [['gone', 'here']], 'one question for all of them');
    off(); other.end(); page.end();
    assert.equal(await endOrphans(() => { throw new Error('not asked when nothing is open'); }), 0);
});

test('when the database cannot answer, nobody is cut off', async () => {
    const stream = response('text/event-stream'); trackResponse('x', stream);
    await assert.rejects(endOrphans(async () => { throw new Error('down'); }));
    assert.equal(stream.ended, false);
    stream.end();
});
