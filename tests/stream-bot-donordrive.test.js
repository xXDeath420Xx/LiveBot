/*
 * DonorDrive (Extra Life) donations are asked for once a minute. One made while the bot restarts shows after it; what was there
 * before the streamer added the service, or while it was switched off, does not.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDonorDrivePoller } from '../core/stream-bot/extras/tips.js';
import { up, down } from '../migrations/590_tip_source_seen_until.js';

const at = (min) => new Date(Date.UTC(2026, 11, 29, 12, min)).toISOString();
const gift = (id, min) => ({ donationID: id, amount: 5, createdDateUTC: at(min) });

/** The tip service's row and DonorDrive's answer; poller() is a new process looking at both. */
function world({ migrated = true } = {}) {
    const w = { row: { id: 4, profileId: 1, source: 'donordrive', ref: 'www.extra-life.org/participants/12345', seenUntil: null }, on: true, list: [], down: false, shown: [], writes: 0 };
    const store = { pollTipSources: async () => (w.on ? [{ ...w.row }] : []), setTipSourceStatus: async () => {},
        setTipSourceSeen: async (id, t) => { w.writes++; if (!migrated) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); w.row.seenUntil = t; } };
    w.poller = () => createDonorDrivePoller({ store, ingest: { tipForSource: async (row, d) => { w.shown.push(d.donationID); } },
        fetchImpl: async () => { if (w.down) throw new Error('no answer'); return { ok: true, status: 200, json: async () => [...w.list] }; } });
    return w;
}

test('a donation made during a restart shows once; the ones before it do not come again', async () => {
    const w = world(); w.list = [gift('old', 1)];
    const first = w.poller();
    await first.pollOnce(); assert.deepEqual(w.shown, [], 'there before the service was added');
    w.list = [gift('b', 5), gift('old', 1)]; await first.pollOnce(); await first.pollOnce(); assert.deepEqual(w.shown.splice(0), ['b']);
    assert.equal(w.writes, 2, 'kept only when something new came');
    w.list = [gift('d', 8), gift('c', 7), gift('b', 5), gift('old', 1)];
    const second = w.poller();
    await second.pollOnce(); assert.deepEqual(w.shown.splice(0), ['c', 'd'], 'oldest first');
    await second.pollOnce(); assert.deepEqual(w.shown, []);
    await w.poller().pollOnce(); assert.deepEqual(w.shown, [], 'a third start: nothing new');
});

test('added just before a restart, with no donation yet: the first one still shows', async () => {
    const w = world(); await w.poller().pollOnce();
    w.list = [gift('first', 11)]; await w.poller().pollOnce();
    assert.deepEqual(w.shown, ['first']);
});

test('DonorDrive does not answer at the first look after a restart: the next look goes on from the same place', async () => {
    const w = world(); w.list = [gift('a', 1)]; await w.poller().pollOnce();
    w.list = [gift('b', 3), gift('a', 1)]; w.down = true;
    const p = w.poller(); await p.pollOnce(); assert.deepEqual(w.shown, []);
    w.down = false; await p.pollOnce(); assert.deepEqual(w.shown, ['b']);
});

test('switched off and on again: what came in between is not shown, now or after the next restart', async () => {
    const w = world(); w.list = [gift('a', 1)]; const p = w.poller(); await p.pollOnce();
    w.on = false; await p.pollOnce(); w.list = [gift('b', 4), gift('a', 1)]; w.on = true;
    await p.pollOnce(); await w.poller().pollOnce(); assert.deepEqual(w.shown, []);
});

test('before migration 590 it works as it did; the migration can run twice', async () => {
    const w = world({ migrated: false }); w.list = [gift('a', 1)]; const p = w.poller(); await p.pollOnce();
    w.list = [gift('b', 2), gift('a', 1)]; await p.pollOnce(); assert.deepEqual(w.shown.splice(0), ['b']);
    w.list = [gift('c', 3), ...w.list]; await w.poller().pollOnce(); assert.deepEqual(w.shown, []);
    const sql = []; const pool = { query: async (q) => { sql.push(q); return [{}]; } };
    await up(pool); await up(pool); await down(pool);
    assert.ok(sql[0] === sql[1] && /ADD COLUMN IF NOT EXISTS seen_until VARCHAR\(40\) NULL/.test(sql[0])); assert.match(sql[2], /DROP COLUMN IF EXISTS seen_until/);
});
