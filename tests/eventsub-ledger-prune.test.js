// Stale EventSub ledger rows (core/eventsub-ledger-prune.js): which rows go, the guards, the cap, and that
// reconcile() calls it after the remote loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { staleLedgerRows, pruneStaleLedger, PRUNE_CAP, ledgerSyncPlan, syncKeptLedger, SYNC_CAP } from '../core/eventsub-ledger-prune.js';

const ROWS = [
    { id: 1, twitch_sub_id: 'sub-a', broadcaster_id: '100' },   // tracked: kept
    { id: 2, twitch_sub_id: 'sub-b', broadcaster_id: '200' },   // untracked, still at Twitch: kept (reconcile's remote loop owns it)
    { id: 3, twitch_sub_id: 'sub-c', broadcaster_id: '300' },   // untracked, gone at Twitch: stale
    { id: 4, twitch_sub_id: '', broadcaster_id: '400' },        // untracked, no sub id: stale
    { id: 5, twitch_sub_id: 'sub-e', broadcaster_id: 100 },     // tracked (numeric id): kept
];
const TRACKED = new Map([['100', 'tracked_one']]);
const REMOTE = [{ id: 'sub-a' }, { id: 'sub-b' }, { id: 'sub-other-type' }];

function fakeDb(rows) {
    const calls = { select: [], delete: [] };
    let left = rows.slice();
    return {
        calls,
        async execute(sql, params) {
            assert.match(sql, /^SELECT id, twitch_sub_id, broadcaster_id FROM twitch_eventsub_subscriptions WHERE updated_at < \?/);
            calls.select.push(params);
            return [left.slice()];
        },
        async query(sql, [ids]) {
            assert.match(sql, /^DELETE FROM twitch_eventsub_subscriptions WHERE id IN \(\?\)/);
            calls.delete.push(ids);
            const before = left.length;
            left = left.filter(r => !ids.includes(r.id));
            return [{ affectedRows: before - left.length }];
        },
    };
}

test('stale = broadcaster not tracked and subscription id not in the remote list', () => {
    const remoteIds = new Set(REMOTE.map(s => s.id));
    assert.deepEqual(staleLedgerRows(ROWS, TRACKED, remoteIds), { ids: [3, 4], total: 2 });
});

test('cap limits the deletes per run but total counts all', () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: i + 1, twitch_sub_id: `gone-${i}`, broadcaster_id: `9${i}` }));
    const r = staleLedgerRows(many, TRACKED, new Set(), PRUNE_CAP);
    assert.equal(PRUNE_CAP, 500);
    assert.equal(r.ids.length, 500);
    assert.equal(r.total, 1200);
});

test('prune deletes the stale rows in chunks and logs the count', async () => {
    const db = fakeDb(ROWS);
    const logs = [];
    const before = new Date('2026-11-23T00:00:00Z');
    const r = await pruneStaleLedger(db, { remote: REMOTE, trackedById: TRACKED, before, logger: { info: m => logs.push(m) } });
    assert.deepEqual(r, { deleted: 2, total: 2 });
    assert.deepEqual(db.calls.select, [[before]]);
    assert.deepEqual(db.calls.delete, [[3, 4]]);
    assert.match(logs[0], /removed 2 stale ledger row/);
});

test('guards: no remote list, empty tracked list, dry run', async () => {
    const db = fakeDb(ROWS);
    assert.deepEqual(await pruneStaleLedger(db, { remote: null, trackedById: TRACKED }), { deleted: 0, total: 0, skipped: 'remote_list_missing' });
    assert.deepEqual(await pruneStaleLedger(db, { remote: REMOTE, trackedById: new Map() }), { deleted: 0, total: 0, skipped: 'tracked_list_empty' });
    assert.deepEqual(await pruneStaleLedger(db, { remote: REMOTE, trackedById: TRACKED, dryRun: true }), { deleted: 0, total: 2 });
    assert.equal(db.calls.delete.length, 0);
});

test('cap across chunks: 250 stale rows with cap 150 delete 150 in two chunks', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, twitch_sub_id: `g${i}`, broadcaster_id: `5${i}` }));
    const db = fakeDb(rows);
    const r = await pruneStaleLedger(db, { remote: [], trackedById: TRACKED, cap: 150 });
    assert.deepEqual(r, { deleted: 150, total: 250 });
    assert.deepEqual(db.calls.delete.map(c => c.length), [100, 50]);
});

test('reconcile() prunes after the remote loop, with the start time as the cutoff', () => {
    const src = readFileSync(new URL('../core/twitch-eventsub-manager.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export async function reconcile()'), src.indexOf('export const ensureConduit'));
    assert.ok(body.indexOf('for (const [key, remoteSub] of remoteByKey)') < body.indexOf('pruneStaleLedger('), 'prune runs after the remote loop');
    assert.match(body, /if \(!remote\) return \{ error: 'list_failed' \}/, 'a failed remote list stops reconcile before the prune');
    assert.match(body, /pruneStaleLedger\(pool, \{ remote, trackedById, before: startedAt, logger \}\)/);
});

// ── Kept-subscription ledger sync ──
const OLD = new Date('2026-10-01T00:00:00Z');
const BEFORE = new Date('2026-11-23T03:55:00Z');
const LEDGER = [
    { broadcaster_id: '100', sub_type: 'stream.online', twitch_sub_id: 'live-1', status: 'enabled', updated_at: OLD },        // matches: no write
    { broadcaster_id: '100', sub_type: 'stream.offline', twitch_sub_id: 'dead-2', status: 'enabled', updated_at: OLD },       // stale id
    { broadcaster_id: '200', sub_type: 'stream.online', twitch_sub_id: 'live-3', status: 'webhook_callback_verification_pending', updated_at: OLD }, // status
    { broadcaster_id: '300', sub_type: 'stream.online', twitch_sub_id: 'dead-4', status: 'enabled', updated_at: new Date('2026-11-23T03:58:00Z') }, // touched recently
];
const KEPT = new Map([
    ['100:stream.online', { id: 'live-1', status: 'enabled', login: 'a' }],
    ['100:stream.offline', { id: 'live-2', status: 'enabled', login: 'a' }],
    ['200:stream.online', { id: 'live-3', status: 'enabled', login: 'b' }],
    ['300:stream.online', { id: 'live-4', status: 'enabled', login: 'c' }],
    ['400:channel.update', { id: 'live-5', status: 'enabled', login: 'd' }],                                                  // no row: insert
]);

test('sync plan: stale id, status change, missing row; matching and recently touched rows are left alone', () => {
    const { writes, counts, total } = ledgerSyncPlan(LEDGER, KEPT, BEFORE);
    assert.deepEqual(writes.map(w => [w.broadcaster_id, w.sub_type, w.twitch_sub_id, w.kind]), [
        ['100', 'stream.offline', 'live-2', 'id'],
        ['200', 'stream.online', 'live-3', 'status'],
        ['400', 'channel.update', 'live-5', 'insert'],
    ]);
    assert.deepEqual(counts, { inserted: 1, id: 1, status: 1, skippedRecent: 1 });
    assert.equal(total, 3);
    assert.equal(writes[2].login, 'd');
});

test('sync plan is capped; total counts every needed write', () => {
    const kept = new Map(Array.from({ length: 2600 }, (_, i) => [`${i}:stream.online`, { id: `new-${i}`, status: 'enabled' }]));
    const rows = Array.from({ length: 2600 }, (_, i) => ({ broadcaster_id: String(i), sub_type: 'stream.online', twitch_sub_id: `old-${i}`, status: 'enabled', updated_at: OLD }));
    const r = ledgerSyncPlan(rows, kept, BEFORE);
    assert.equal(SYNC_CAP, 1000);
    assert.equal(r.writes.length, 1000);
    assert.equal(r.total, 2600);
});

test('syncKeptLedger upserts in chunks of 200, logs counts, and reports what is left', async () => {
    const kept = new Map(Array.from({ length: 450 }, (_, i) => [`${i}:stream.online`, { id: `new-${i}`, status: 'enabled', login: `l${i}` }]));
    const rows = Array.from({ length: 450 }, (_, i) => ({ broadcaster_id: String(i), sub_type: 'stream.online', twitch_sub_id: `old-${i}`, status: 'enabled', updated_at: OLD }));
    const upserts = [];
    const logs = [];
    const db = {
        async execute(sql) { assert.match(sql, /^SELECT broadcaster_id, sub_type, twitch_sub_id, status, updated_at FROM twitch_eventsub_subscriptions/); return [rows]; },
        async query(sql, [values]) {
            assert.match(sql, /INSERT INTO twitch_eventsub_subscriptions \(twitch_sub_id, broadcaster_id, broadcaster_login, sub_type, status\) VALUES \?/);
            assert.match(sql, /ON DUPLICATE KEY UPDATE twitch_sub_id = VALUES\(twitch_sub_id\), status = VALUES\(status\)/);
            assert.match(sql, /updated_at = CURRENT_TIMESTAMP/);
            upserts.push(values);
            return [{ affectedRows: values.length * 2 }];
        },
    };
    const r = await syncKeptLedger(db, { kept, before: BEFORE, cap: 300, logger: { info: m => logs.push(m) } });
    assert.deepEqual(upserts.map(v => v.length), [200, 100]);
    assert.deepEqual(upserts[0][0], ['new-0', '0', 'l0', 'stream.online', 'enabled']);
    assert.deepEqual(r, { written: 300, inserted: 0, id: 300, status: 0, skippedRecent: 0, pending: 150 });
    assert.match(logs[0], /ledger synced 300 .*300 id fixed .*150 left for the next run \(cap 300\)/);
});

test('syncKeptLedger: nothing kept or dry run writes nothing', async () => {
    const db = { execute: async () => [LEDGER], query: async () => { throw new Error('no writes expected'); } };
    assert.equal((await syncKeptLedger(db, { kept: new Map() })).written, 0);
    const dry = await syncKeptLedger(db, { kept: KEPT, before: BEFORE, dryRun: true });
    assert.equal(dry.written, 0);
    assert.equal(dry.planned, 3);
});

test('reconcile() collects kept subscriptions and syncs them after the remote loop, before the prune', () => {
    const src = readFileSync(new URL('../core/twitch-eventsub-manager.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('export async function reconcile()'), src.indexOf('export const ensureConduit'));
    assert.match(body, /if \(remoteByKey\.has\(key\)\) \{ kept\+\+; keptByKey\.set\(key, \{ \.\.\.remoteByKey\.get\(key\), login \}\); continue; \}/);
    assert.match(body, /syncKeptLedger\(pool, \{ kept: keptByKey, before: startedAt, logger \}\)/);
    assert.ok(body.indexOf('syncKeptLedger(') < body.indexOf('pruneStaleLedger('));
    assert.match(body, /synced \$\{synced\}/);
});
