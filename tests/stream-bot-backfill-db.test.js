/*
 * The history backfill (core/stream-bot/backfill.js) against the real event-log table: the unique (profile_id, dedupe_key)
 * makes a second run add nothing, created_at is the event's own time, the event list and the labels order by time (a
 * backfilled row has a newer id than the live rows), and a backfilled sub with no stored name is never shown as a person.
 * Throwaway stream bot tables (tests/fixtures/stream-bot-tables.js) and throwaway copies of the source tables.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pool from '../utils/db.js';
import { makeTables, makeProfile } from './fixtures/stream-bot-tables.js';
import { createBackfill } from '../core/stream-bot/backfill.js';
import { createOverlayStore } from '../core/stream-bot/overlays/store.js';

const SRC = `sbsrc${crypto.randomBytes(3).toString('hex')}_`;
const BID = '900000001';   // makeProfile's Twitch channel
const LINKED = new Date('2026-11-19T12:46:07Z');
let T;
let profile;
const tables = {
    sessions: `${SRC}sessions`, follows: `${SRC}follows`, bits: `${SRC}bits`, raids: `${SRC}raids`,
    redemptions: `${SRC}redemptions`, resubs: `${SRC}resubs`, snapshots: `${SRC}snapshots`, kick: `${SRC}kick`,
};

test.before(async () => {
    T = await makeTables(pool, 'bf');
    profile = await makeProfile(T.store);
    await pool.query(`UPDATE \`${T.prefix}channels\` SET linked_at = ? WHERE profile_id = ?`, [LINKED, profile.id]);
    const ddl = {
        sessions: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), started_at DATETIME, ended_at DATETIME NULL, duration_minutes INT, peak_viewers INT, avg_viewers DECIMAL(10,2), primary_category_name VARCHAR(255), title_at_start VARCHAR(255)',
        follows: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), user_id VARCHAR(64), user_login VARCHAR(100), user_name VARCHAR(100), change_type VARCHAR(8), observed_at DATETIME, followed_at DATETIME NULL',
        bits: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), user_id VARCHAR(64), user_login VARCHAR(64), bits INT, usage_type VARCHAR(16), power_up_type VARCHAR(48), message_text VARCHAR(500), occurred_at DATETIME',
        raids: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), direction VARCHAR(4), other_user_id VARCHAR(64), other_user_login VARCHAR(64), viewers INT, occurred_at DATETIME',
        redemptions: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), reward_id VARCHAR(64), reward_title VARCHAR(255), reward_cost INT, redeemer_user_login VARCHAR(100), redeemer_user_id VARCHAR(64) NULL, redeemer_user_name VARCHAR(100) NULL, user_input TEXT, status VARCHAR(32), redeemed_at DATETIME, redemption_id VARCHAR(64), reward_kind VARCHAR(16)',
        resubs: 'id BIGINT PRIMARY KEY, broadcaster_id VARCHAR(64), user_login VARCHAR(100), user_id VARCHAR(64), tier VARCHAR(16), cumulative_months INT, streak_months INT, duration_months INT, message TEXT, occurred_at DATETIME',
        snapshots: 'broadcaster_id VARCHAR(64), recorded_at DATETIME, follow_count INT, sub_count INT, gift_sub_count INT, bit_count INT, raid_in_count INT',
        kick: 'id BIGINT PRIMARY KEY, channel_id VARCHAR(64), event_type VARCHAR(64), actor_username VARCHAR(100), payload LONGTEXT, created_at TIMESTAMP NULL',
    };
    for (const [k, cols] of Object.entries(ddl)) await pool.query(`CREATE TABLE \`${tables[k]}\` (${cols})`);
    const ins = (k, row) => pool.query(`INSERT INTO \`${tables[k]}\` SET ?`, [row]);
    await ins('sessions', { id: 1, broadcaster_id: BID, started_at: new Date('2026-11-05T22:56:59Z'), ended_at: new Date('2026-11-06T01:45:00Z'), duration_minutes: 168, peak_viewers: 2, avg_viewers: 1.07, title_at_start: 'OOT' });
    await ins('follows', { id: 1, broadcaster_id: BID, user_id: '888914772', user_login: 'reuben712', user_name: 'Reuben712', change_type: 'add', observed_at: new Date('2026-11-17T01:03:44Z'), followed_at: new Date('2026-11-17T00:56:49Z') });
    await ins('bits', { id: 1, broadcaster_id: BID, user_id: '400713709', user_login: 'mamabear_xal', bits: 30, usage_type: 'power_up', power_up_type: 'gigantify_an_emote', message_text: 'x', occurred_at: new Date('2026-11-06T01:34:55Z') });
    await ins('raids', { id: 1, broadcaster_id: BID, direction: 'in', other_user_id: '412729734', other_user_login: 'forsakenpnay', viewers: 21, occurred_at: new Date('2026-11-05T23:11:30Z') });
    await ins('redemptions', { id: 1, broadcaster_id: BID, reward_id: 'r1', reward_title: 'Lizard', reward_cost: 500, redeemer_user_login: 'therealgingersquatch', redeemer_user_id: '555', redeemer_user_name: 'Ginger', status: 'unfulfilled', redeemed_at: new Date('2026-11-06T01:43:57Z'), redemption_id: 'red-1', reward_kind: 'custom' });
    await ins('snapshots', { broadcaster_id: BID, recorded_at: new Date('2026-11-06T01:38:00Z'), follow_count: 0, sub_count: 1, gift_sub_count: 0, bit_count: 0, raid_in_count: 0 });
    await ins('snapshots', { broadcaster_id: BID, recorded_at: new Date('2026-11-06T01:35:00Z'), follow_count: 0, sub_count: 0, gift_sub_count: 0, bit_count: 30, raid_in_count: 0 });
    // after the link: the live path has these, so they are not copied
    await ins('follows', { id: 2, broadcaster_id: BID, user_id: '1', user_login: 'late', user_name: 'Late', change_type: 'add', observed_at: new Date('2026-11-21T00:00:00Z'), followed_at: new Date('2026-11-20T00:00:00Z') });
});

test.after(async () => {
    for (const t of Object.values(tables)) await pool.query(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
    await T?.drop();
    await pool.end().catch(() => {});
});

test('Backfill writes once (the unique dedupe key), with created_at = when it happened', async () => {
    // A live event from after the link, written first: lower id, newer time.
    await T.store.insertEvent(profile.id, { platform: 'youtube', type: 'stream.offline', channelId: 'UCx', metadata: {}, occurredAt: new Date('2026-11-22T14:52:00Z') });
    const bf = createBackfill({ db: pool, store: T.store, prefix: T.prefix, tables });
    const first = await bf.forChannel(profile.id, 'twitch', BID);
    assert.deepEqual(first.added, { raid: 1, 'stream.online': 1, 'bits.used': 1, sub: 1, redemption: 1, 'stream.offline': 1, follow: 1 });
    const second = await bf.forChannel(profile.id, 'twitch', BID);
    assert.deepEqual(second.added, {});
    assert.equal(second.existing, first.total);
    const [rows] = await pool.query(`SELECT type, dedupe_key, occurred_at, created_at, actor_login, metadata FROM \`${T.prefix}events\` WHERE profile_id = ? AND dedupe_key LIKE 'bf:%'`, [profile.id]);
    assert.equal(rows.length, 7);
    for (const r of rows) {
        assert.equal(+new Date(r.created_at), +new Date(r.occurred_at));
        assert.equal(JSON.parse(r.metadata).backfilled, true);
    }
    assert.equal(rows.find((r) => r.type === 'follow').actor_login, 'reuben712');
});

test('Newest by time, not by id: the event list, the live state and the labels', async () => {
    const [off] = await T.store.listEvents(profile.id, { type: 'stream.offline', limit: 1, includeTest: false });
    assert.equal(off.platform, 'youtube', 'the live YouTube offline (older id) is newer than the backfilled Twitch one');
    const page1 = await T.store.listEvents(profile.id, { limit: 3 });
    const page2 = await T.store.listEvents(profile.id, { limit: 50, before: page1.at(-1).id });
    const all = [...page1, ...page2];
    assert.equal(new Set(all.map((e) => e.id)).size, all.length, 'paging by id cursor skips and repeats nothing');
    for (let i = 1; i < all.length; i++) assert.ok(new Date(all[i - 1].occurredAt) >= new Date(all[i].occurredAt));

    const ostore = createOverlayStore({ db: pool, prefix: T.prefix });
    assert.equal(await ostore.latestEvent(profile.id, ['sub', 'resub', 'gift_sub', 'membership']), null, 'the nameless backfilled sub is not "Anonymous"');
    assert.equal((await ostore.latestEvent(profile.id, ['follow'])).name, 'Reuben712');
    assert.equal((await ostore.latestEvent(profile.id, ['raid'])).name, 'forsakenpnay');
    const early = await ostore.earliestByPlatform(profile.id, ['stream.online', 'stream.offline', 'raid']);
    assert.equal(+early.twitch, +new Date('2026-11-05T22:56:59Z'));
    const since = await ostore.eventsSince(profile.id, new Date('2026-11-01T00:00:00Z'), ['sub', 'follow', 'bits.used', 'raid', 'redemption']);
    assert.equal(since.length, 5, 'Stats counts the nameless sub');
});

test('remove() takes out every backfilled row and only those', async () => {
    const bf = createBackfill({ db: pool, store: T.store, prefix: T.prefix, tables });
    assert.equal(await bf.remove(profile.id), 7);
    const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${T.prefix}events\` WHERE profile_id = ?`, [profile.id]);
    assert.equal(Number(n), 1, 'the live row stays');
});
