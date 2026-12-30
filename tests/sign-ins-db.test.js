/*
 * Sign-ins against real MariaDB: whose they are, that a signed-out session cannot be written back, and the browsers a
 * person has used (migration 567). Every row is removed afterwards. Run only against a throwaway database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { getSessionStore } from '../dashboard/config/session.js';
import { deviceId, listSignIns, rememberDevice, signOutOthers } from '../core/sign-ins.js';

const A = '1000000000000000001';   // one apart: compared as floating point numbers they are the same
const B = '1000000000000000002';
const [A1, A2, A3, B1] = ['a1', 'a2', 'a3', 'b1'].map((s) => `zzt-sign-in-${s}`);
const store = getSessionStore();
const run = (method, ...args) => new Promise((resolve, reject) => store[method](...args, (e, v) => (e ? reject(e) : resolve(v))));
const session = (id, extra = {}) => ({
    cookie: {}, passport: { user: { id, username: 'x', guilds: [{ id: '1', name: 'A "quoted" \\ name' }] } }, lastActivity: Date.now(),
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36', ...extra,
});
async function cleanup() {
    await pool.query('DELETE FROM tokes_web_sessions WHERE session_id IN (?)', [[A1, A2, A3, B1]]);
    await pool.query('DELETE FROM tokes_session_logs WHERE session_id IN (?)', [[A1, A2, A3, B1]]);
    await pool.query('DELETE FROM dashboard_devices WHERE user_id IN (?)', [[A, B]]);
}
test.before(cleanup);
test.after(async () => { await cleanup(); await pool.end().catch(() => {}); });

test('a person sees and ends only their own sign-ins, and an ended one cannot be written back', async () => {
    await run('set', A1, session(A));
    await run('set', A2, session(A, { userAgent: undefined }));                 // as sign-in used to store it: no browser yet
    await run('set', A3, session(A, { tokesUser: { id: 424242 } }));            // also signed in with Kick: filed under the Kick id
    await run('set', B1, session(B));

    const mine = await listSignIns(store, A, A1);
    assert.equal(mine.length, 3); assert.equal(mine[0].current, true); assert.equal(mine[0].name, 'Chrome on Windows');
    assert.equal((await listSignIns(store, B, B1)).length, 1);

    const running = await run('get', A2);                                       // a request that is under way ...
    await run('set', A2, { ...running, userAgent: session(A).userAgent });
    const [[filled]] = await pool.query('SELECT user_agent FROM tokes_web_sessions WHERE session_id = ?', [A2]);
    assert.match(filled.user_agent, /Chrome/, 'the browser is filled in on the next request');

    assert.deepEqual(await signOutOthers(store, A, A1), { ended: 2 });
    await run('set', A2, { ...running, page: 'late' });                         // ... and ends after the sign-out
    await run('touch', A2, { ...running, lastActivity: 0 });
    assert.equal(await run('get', A2), null);
    assert.deepEqual([...await store.stillSignedIn([A1, A2, A3, B1])].sort(), [A1, B1]);
    const [logs] = await pool.query("SELECT session_id FROM tokes_session_logs WHERE event_type = 'force_logout' AND user_id = ? AND session_id IN (?)", [A, [A1, A2, A3, B1]]);
    assert.deepEqual(logs.map((l) => l.session_id).sort(), [A2, A3]);
});

test('browsers are known per person', async () => {
    const [one, two] = [deviceId(null), deviceId(null)];
    const from = (userId, device) => rememberDevice({ userId, device, userAgent: session(A).userAgent });
    assert.equal((await from(A, one)).isNew, false, 'the first one is only recorded');
    assert.equal((await from(A, one)).isNew, false);
    assert.equal((await from(A, two)).isNew, true);
    assert.equal((await from(A, two)).isNew, false);
    assert.equal((await from(B, two)).isNew, false, "someone else's first, on the same computer");
    const [rows] = await pool.query('SELECT user_id, name, LENGTH(device_hash) AS n FROM dashboard_devices WHERE user_id IN (?)', [[A, B]]);
    assert.equal(rows.length, 3); assert.ok(rows.every((r) => r.n === 64 && r.name === 'Chrome on Windows'));
    const [[policy]] = await pool.query("SELECT retain_days FROM data_retention_policy WHERE table_name = 'dashboard_devices'");
    assert.equal(Number(policy.retain_days), 400);
});
