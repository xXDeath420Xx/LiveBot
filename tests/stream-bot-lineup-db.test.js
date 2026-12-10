import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { makeTables, makeProfile } from './fixtures/stream-bot-tables.js';
import { createStore } from '../core/stream-bot/store.js';

/*
 * store.updateSettingsKey: the read-modify-write of one profile settings key under SELECT … FOR UPDATE
 * (the line-up serialises every change per profile through it), and the line-up panel table (migration 530) with its
 * store. Throwaway tables, no production data.
 */
let T, store, P;
let panelTable = null; // `${prefix}lineup_panels` once the migration 530 test made it (dropped before the profiles)

test.before(async () => {
    T = await makeTables(pool, 'l');
    store = T.store;
    P = await makeProfile(store);
});
test.after(async () => {
    if (panelTable) await pool.query(`DROP TABLE IF EXISTS \`${panelTable}\``).catch(() => {});
    await T.drop();
    await pool.end().catch(() => {});
});

test('updateSettingsKey: 20 changes at once through two stores (two processes) lose none', async () => {
    const a = createStore({ db: pool, prefix: T.prefix }), b = createStore({ db: pool, prefix: T.prefix });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).updateSettingsKey(P.id, 'viewerQueue', (cur) => ({ value: { n: (cur?.n || 0) + 1 }, result: null }))));
    assert.deepEqual(await a.getSettingsKey(P.id, 'viewerQueue'), { n: 20 });
});

test('updateSettingsKey: a throw rolls back, undefined writes nothing, other keys are untouched, the result comes back', async () => {
    await store.setSettingsKey(P.id, 'games', { x: 1 });
    await assert.rejects(store.updateSettingsKey(P.id, 'viewerQueue', () => { throw new Error('boom'); }), /boom/);
    assert.equal(await store.updateSettingsKey(P.id, 'viewerQueue', () => ({ result: 'kept' })), 'kept');
    assert.deepEqual(await store.getSettingsKey(P.id, 'games'), { x: 1 });
    assert.deepEqual(await store.getSettingsKey(P.id, 'viewerQueue'), { n: 20 }, 'the earlier value survives a throw and an undefined value');
});

test('updateSettingsKey: fn sees the current value (null when missing), null removes the key, a missing fn result is fine', async () => {
    let seen = 'unset';
    assert.equal(await store.updateSettingsKey(P.id, 'fresh', (cur) => { seen = cur; return { value: [1, 2], result: 7 }; }), 7);
    assert.equal(seen, null);
    assert.deepEqual(await store.getSettingsKey(P.id, 'fresh'), [1, 2]);
    await store.updateSettingsKey(P.id, 'fresh', (cur) => { seen = cur; return { value: null, result: null }; });
    assert.deepEqual(seen, [1, 2]);
    assert.equal(await store.getSettingsKey(P.id, 'fresh'), null);
    assert.equal(await store.updateSettingsKey(P.id, 'fresh', () => undefined), undefined, 'fn returning nothing writes nothing');
    assert.equal(await store.getSettingsKey(P.id, 'fresh'), null);
});

test('updateSettingsKey: a bad key throws before taking a connection; failures never leak connections', async () => {
    await assert.rejects(store.updateSettingsKey(P.id, 'Bad Key', () => ({})), /bad settings key/);
    await assert.rejects(store.updateSettingsKey(P.id, '$.x', () => ({})), /bad settings key/);
    // 60 throwing calls in a row would exhaust the pool (limit 30) if any connection were not released
    for (let i = 0; i < 60; i++) await assert.rejects(store.updateSettingsKey(P.id, 'viewerQueue', () => { throw new Error('x'); }), /x/);
    await assert.rejects(store.updateSettingsKey(P.id, 'viewerQueue', async () => { throw new Error('async boom'); }), /async boom/);
    assert.equal(await store.updateSettingsKey(P.id, 'viewerQueue', (c) => ({ result: c.n })), 20);
});

test('updateSettingsKey: a settings column that is not valid JSON is left alone (throw, roll back), never wiped by JSON_SET', async () => {
    const Q = await makeProfile(store);
    const corrupt = '{"games": {"x": 1}, "broken';
    const conn = await pool.getConnection();
    try {
        // the column has CHECK (json_valid); turn the check off for this one session to plant a damaged row
        await conn.query('SET SESSION check_constraint_checks = 0');
        await conn.query(`UPDATE \`${T.prefix}profiles\` SET settings = ? WHERE id = ?`, [corrupt, Q.id]);
    } finally {
        await conn.query('SET SESSION check_constraint_checks = 1').catch(() => {});
        conn.release();
    }
    let called = false;
    await assert.rejects(store.updateSettingsKey(Q.id, 'viewerQueue', () => { called = true; return { value: { n: 1 }, result: 1 }; }), /not valid JSON/);
    assert.equal(called, false, 'fn is not run on a damaged row');
    const [[row]] = await pool.query(`SELECT settings FROM \`${T.prefix}profiles\` WHERE id = ?`, [Q.id]);
    assert.equal(row.settings, corrupt, 'the other keys are still there to be repaired');
    // a profile that does not exist: fn runs on null, nothing is written, fn's result comes back
    let seen = 'unset';
    assert.equal(await store.updateSettingsKey(987654321, 'viewerQueue', (cur) => { seen = cur; return { value: { n: 1 }, result: 'none' }; }), 'none');
    assert.equal(seen, null);
    assert.equal(await store.getProfile(987654321), undefined);
    // { withRow: true } tells the caller whether the row was there and whether anything was written
    assert.deepEqual(await store.updateSettingsKey(987654321, 'viewerQueue', () => ({ value: { n: 1 }, result: 'r' }), { withRow: true }), { result: 'r', found: false, written: false });
    const S = await makeProfile(store);
    assert.deepEqual(await store.updateSettingsKey(S.id, 'viewerQueue', () => ({ value: { n: 1 }, result: 'r' }), { withRow: true }), { result: 'r', found: true, written: true });
    assert.deepEqual(await store.updateSettingsKey(S.id, 'viewerQueue', () => ({ result: 'r' }), { withRow: true }), { result: 'r', found: true, written: false });
});

test('games on a deleted profile (real store): nothing claimed, no onLineupChange', async () => {
    const { createGames } = await import('../core/stream-bot/community/games.js');
    const changes = [];
    const g = createGames({ store, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(p) });
    const gone = { id: 987654321 };
    await assert.rejects(g.lineup.setOpen(gone, true), (err) => err.code === 'NO_PROFILE');
    assert.equal((await g.lineup.apply(gone, { action: 'add', name: 'Pip' })).status, 404);
    const ev = { platform: 'twitch', type: 'chat', channelId: '1', user: { id: 'v1', login: 'v1', name: 'V1', roles: [] }, message: '!join', metadata: {} };
    assert.equal((await g.run(gone, 'join', { ev, input: '' })).reply, null);
    assert.equal(changes.length, 0);
    g.close();
});

test('two games instances (two processes): 10 + 10 concurrent !join → 20, no duplicates', async () => {
    const { createGames } = await import('../core/stream-bot/community/games.js');
    const R = await makeProfile(store);
    const a = createStore({ db: pool, prefix: T.prefix }), b = createStore({ db: pool, prefix: T.prefix });
    const changes = [];
    const ga = createGames({ store: a, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(`a${p}`) });
    const gb = createGames({ store: b, viewersRef: { current: null }, timers: false, onLineupChange: (p) => changes.push(`b${p}`) });
    await ga.lineup.setOpen({ id: R.id }, true);
    const ev = (i) => ({ platform: 'twitch', type: 'chat', channelId: '900000001', user: { id: `v${i}`, login: `viewer${i}`, name: `Viewer${i}`, roles: [] }, message: '!join', metadata: {} });
    // viewers 0-9 through one instance, 10-19 through the other, all at once; every viewer's !join is also sent a second
    // time through the other instance in the same burst, so a lost update or a duplicate entry would show
    const first = Array.from({ length: 20 }, (_, i) => (i < 10 ? ga : gb).run({ id: R.id }, 'join', { ev: ev(i), input: `IGN${i}` }));
    const again = Array.from({ length: 20 }, (_, i) => (i < 10 ? gb : ga).run({ id: R.id }, 'join', { ev: ev(i), input: `IGN${i}` }));
    await Promise.all([...first, ...again]);
    const q = await a.getSettingsKey(R.id, 'viewerQueue');
    assert.equal(q.v, 2);
    assert.equal(q.list.length, 20);
    assert.equal(new Set(q.list.map((e) => e.key)).size, 20);
    assert.equal(changes.length, 21, 'one change per viewer plus the open; the second !join of each is a no-op');
    ga.close(); gb.close();
});

test('migration 530: the panel table exists under the test prefix and goes with its profile', async () => {
    const m = await import('../migrations/530_stream_bot_lineup_panels.js');
    const { createPanelStore } = await import('../core/stream-bot/community/lineup-panel.js');
    assert.deepEqual([...m.LINEUP_PANEL_TABLES], ['lineup_panels']);
    assert.equal(typeof m.up, 'function');
    assert.equal(typeof m.down, 'function');
    panelTable = `${T.prefix}lineup_panels`;
    for (let i = 0; i < 2; i++) for (const sql of m.lineupPanelDdl(T.prefix)) await pool.query(sql); // idempotent
    const [cols] = await pool.query(
        `SELECT COLUMN_NAME AS c, IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [panelTable]);
    assert.deepEqual(cols.map((c) => c.c), ['profile_id', 'guild_id', 'channel_id', 'message_id', 'bot_user_id', 'status', 'error', 'edited_at', 'created_at', 'updated_at']);
    assert.equal(cols.find((c) => c.c === 'status').d.replace(/'/g, ''), 'ok');
    assert.equal(cols.find((c) => c.c === 'message_id').n, 'YES');
    assert.equal(cols.find((c) => c.c === 'guild_id').n, 'NO');

    const panels = createPanelStore({ db: pool, prefix: T.prefix });
    assert.equal(await panels.available(), true);
    assert.equal(await createPanelStore({ db: pool, prefix: 'sbtnope_' }).available(), false);
    const Q = await makeProfile(store);
    assert.equal(await panels.get(Q.id), null);
    await panels.upsert(Q.id, { guildId: '111111111111111111', channelId: '222222222222222222', messageId: '333333333333333333', botUserId: '444444444444444444', status: 'ok' });
    let row = await panels.get(Q.id);
    assert.equal(row.profileId, Q.id);
    assert.equal(row.guildId, '111111111111111111');
    assert.equal(row.channelId, '222222222222222222');
    assert.equal(row.messageId, '333333333333333333');
    assert.equal(row.botUserId, '444444444444444444');
    assert.equal(row.status, 'ok');
    assert.equal(row.error, null);
    assert.ok(row.editedAt instanceof Date, 'a post counts as an edit');
    // a second post replaces the row (one panel per profile)
    await panels.upsert(Q.id, { guildId: '111111111111111111', channelId: '555555555555555555', messageId: '666666666666666666', botUserId: '444444444444444444', status: 'ok' });
    row = await panels.get(Q.id);
    assert.equal(row.channelId, '555555555555555555');
    assert.equal(row.messageId, '666666666666666666');
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${panelTable}\` WHERE profile_id = ?`, [Q.id]);
    assert.equal(n, 1);
    await assert.rejects(panels.upsert(Q.id, { guildId: 'nope', channelId: '1', messageId: '1', botUserId: '1', status: 'ok' }), /guild/);

    await panels.setStatus(Q.id, 'no_access', 'CertiFried cannot see or post in that channel.');
    row = await panels.get(Q.id);
    assert.equal(row.status, 'no_access');
    assert.equal(row.error, 'CertiFried cannot see or post in that channel.');
    await panels.setStatus(Q.id, 'error', 'x'.repeat(400));
    assert.equal((await panels.get(Q.id)).error.length, 255);
    await assert.rejects(panels.setStatus(Q.id, 'weird', null), /status/);
    assert.deepEqual((await panels.listActive()).map((r) => r.profileId), [Q.id]);
    await panels.setStatus(Q.id, 'gone', 'The panel message was deleted in Discord.');
    assert.deepEqual(await panels.listActive(), [], 'a gone panel is never refreshed');
    await panels.setStatus(Q.id, 'ok', null);
    assert.equal((await panels.get(Q.id)).error, null);

    // goes with its profile
    await pool.query(`DELETE FROM \`${T.prefix}profiles\` WHERE id = ?`, [Q.id]);
    assert.equal(await panels.get(Q.id), null);
    // remove()
    const R = await makeProfile(store);
    await panels.upsert(R.id, { guildId: '111111111111111111', channelId: '222222222222222222', messageId: null, botUserId: null, status: 'ok' });
    await panels.remove(R.id);
    assert.equal(await panels.get(R.id), null);
});
