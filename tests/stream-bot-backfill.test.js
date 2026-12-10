/*
 * The stream bot history backfill (core/stream-bot/backfill.js): field mapping per event type, idempotency, and that it
 * never runs automations, alerts, overlays, the live feed or chat. No database (fake db and store); the real event-log
 * table is covered by tests/stream-bot-backfill-db.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { twitchHistoryEvents, kickHistoryEvents, createBackfill, BACKFILL_PREFIX, helixFollowerEvents, createHelixFollowers, FOLLOWER_WINDOW_DAYS } from '../core/stream-bot/backfill.js';
import { createIngest } from '../core/stream-bot/ingest.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { createStore } from '../core/stream-bot/store.js';
import { summarise, streamsFrom } from '../core/stream-bot/session.js';
import { countedSince } from '../dashboard/routes/studio-web-tools.js';

const BID = '96189264';
const LINKED = new Date('2026-11-19T12:46:07Z');
const D = (s) => new Date(s);

// The owner's real pre-link history (stream-events-investigation.md, section 3), as the analytics tables hold it.
const OWNER = {
    sessions: [
        { id: 20122, started_at: D('2026-11-05T07:15:11Z'), ended_at: D('2026-11-05T14:10:00Z'), duration_minutes: 415, peak_viewers: 20, avg_viewers: '7.89', primary_category_name: null, title_at_start: 'OOT FINALLY GOT A REMAKE!!!' },
        { id: 20972, started_at: D('2026-11-05T22:56:59Z'), ended_at: D('2026-11-06T01:45:00Z'), duration_minutes: 168, peak_viewers: 2, avg_viewers: '1.07', primary_category_name: null, title_at_start: 'OOT FINALLY GOT A REMAKE!!!' },
    ],
    follows: [{ id: 114, user_id: '888914772', user_login: 'reuben712', user_name: 'Reuben712', change_type: 'add', followed_at: D('2026-11-17T00:56:49Z') }],
    bits: [{ id: 8, user_id: '400713709', user_login: 'mamabear_xal', bits: 30, usage_type: 'power_up', power_up_type: 'gigantify_an_emote', message_text: 'mamabe62Lurk', occurred_at: D('2026-11-06T01:34:55Z') }],
    raids: [
        { id: 2057, direction: 'in', other_user_id: '412729734', other_user_login: 'forsakenpnay', viewers: 21, occurred_at: D('2026-11-05T09:11:30Z') },
        { id: 3259, direction: 'out', other_user_id: '412729734', other_user_login: 'forsakenpnay', viewers: 3, occurred_at: D('2026-11-09T01:50:49Z') },
    ],
    redemptions: [
        { id: 115, reward_id: '69aaa8ef', reward_title: 'Lizard', reward_cost: 500, redeemer_user_login: 'therealgingersquatch', redeemer_user_id: '555', redeemer_user_name: 'Ginger', user_input: null, status: 'unfulfilled', redeemed_at: D('2026-11-06T01:43:57Z'), redemption_id: 'd72aaeaf-5d38', reward_kind: 'custom' },
        { id: 999, reward_id: null, reward_title: 'Highlight my message', reward_cost: 100, redeemer_user_login: 'someone', user_input: 'hi', status: 'fulfilled', redeemed_at: D('2026-11-06T01:44:00Z'), redemption_id: 'auto-1', reward_kind: 'automatic' },
    ],
    resubs: [],
    snapshots: [
        { recorded_at: D('2026-11-05T09:12:00Z'), follow_count: 0, sub_count: 0, gift_sub_count: 0, bit_count: 0, raid_in_count: 1 },
        { recorded_at: D('2026-11-06T01:35:00Z'), follow_count: 0, sub_count: 0, gift_sub_count: 0, bit_count: 30, raid_in_count: 0 },
        { recorded_at: D('2026-11-06T01:38:00Z'), follow_count: 0, sub_count: 1, gift_sub_count: 0, bit_count: 0, raid_in_count: 0 },
        { recorded_at: D('2026-11-17T00:57:00Z'), follow_count: 1, sub_count: 0, gift_sub_count: 0, bit_count: 0, raid_in_count: 0 },
    ],
};

const byType = (evs) => evs.reduce((m, e) => ((m[e.type] = (m[e.type] || 0) + 1), m), {});

test('Twitch history: one row per thing that happened, each type mapped like the live path', () => {
    const evs = twitchHistoryEvents(OWNER, { channelId: BID, until: LINKED });
    assert.deepEqual(byType(evs), { 'stream.online': 2, 'stream.offline': 2, follow: 1, 'bits.used': 1, raid: 1, redemption: 1, sub: 1 });
    for (const e of evs) {
        assert.ok(e.dedupeKey.startsWith(BACKFILL_PREFIX), 'every row is marked by its dedupe key');
        assert.equal(e.metadata.backfilled, true);
        assert.ok(e.metadata.backfillSource);
        assert.equal(e.platform, 'twitch');
        assert.equal(e.channelId, BID);
        assert.equal(+e.createdAt, +e.occurredAt, 'created_at = when it happened, so retention ages it like a live row');
        assert.ok(e.dedupeKey.length <= 120);
    }
    const one = (t) => evs.find((e) => e.type === t);
    const on = one('stream.online');
    assert.equal(+on.occurredAt, +D('2026-11-05T07:15:11Z'));
    assert.equal(on.metadata.title, 'OOT FINALLY GOT A REMAKE!!!');
    assert.equal(on.metadata.backfillRow, 20122);
    const off = one('stream.offline');
    assert.equal(+off.occurredAt, +D('2026-11-05T14:10:00Z'));
    assert.equal(off.metadata.minutes, 415);

    const f = one('follow');
    assert.deepEqual(f.user, { id: '888914772', login: 'reuben712', name: 'Reuben712', roles: [] });
    assert.equal(+f.occurredAt, +D('2026-11-17T00:56:49Z'), 'the time Twitch reports for the follow');

    const b = one('bits.used');
    assert.deepEqual([b.amount, b.currency, b.user.login, b.user.name, b.metadata.kind, b.metadata.powerUp, b.message], [30, 'bits', 'mamabear_xal', 'mamabear_xal', 'power_up', 'gigantify_an_emote', 'mamabe62Lurk']);
    assert.equal(evs.filter((e) => e.type === 'cheer').length, 0, 'a power-up is not a cheer; the 30 Bits counter minute is explained by it');

    const r = one('raid');
    assert.deepEqual([r.user.id, r.user.login, r.amount, r.currency, r.metadata.viewers], ['412729734', 'forsakenpnay', 21, 'viewers', 21]);

    const red = one('redemption');
    assert.deepEqual([red.user.login, red.user.id, red.amount, red.currency, red.metadata.reward, red.metadata.redemptionId, red.metadata.status, red.dedupeKey],
        ['therealgingersquatch', '555', 500, 'points', 'Lizard', 'd72aaeaf-5d38', 'unfulfilled', 'bf:tw:redeem:d72aaeaf-5d38']);

    const s = one('sub');
    assert.equal(s.user, null, 'the sub\'s name was never stored: none is made up');
    assert.equal(s.metadata.tier, null);
    assert.equal(s.metadata.unnamed, true);
    assert.equal(s.metadata.timePrecision, 'minute');
    assert.equal(+s.occurredAt, +D('2026-11-06T01:38:00Z'), 'the minute the sub counter was written');

    const sum = summarise(evs.map((e) => ({ type: e.type, name: e.user?.name, amount: e.amount, metadata: e.metadata, at: e.occurredAt })));
    assert.deepEqual([sum.counts.followers, sum.counts.subs, sum.counts.bits, sum.counts.raids, sum.counts.raiders, sum.counts.redemptions], [1, 1, 30, 1, 21, 1]);
    const marks = evs.filter((e) => e.type.startsWith('stream.')).map((e) => ({ type: e.type, at: e.occurredAt }));
    assert.equal(streamsFrom(marks, []).length, 2, 'the Stats page sees both streams');
});

test('Only what happened before the link is copied; later rows came through the live path already', () => {
    const until = D('2026-11-06T00:00:00Z');
    const evs = twitchHistoryEvents(OWNER, { channelId: BID, until });
    assert.ok(evs.every((e) => e.occurredAt < until));
    assert.deepEqual(byType(evs), { 'stream.online': 2, 'stream.offline': 1, raid: 1 }, 'a stream live at the link time keeps its online, not an offline after it');
});

test('Counters the named tables do not explain become rows with no viewer; named ones are not counted twice', () => {
    const src = {
        bits: [{ id: 1, user_id: '5', user_login: 'cheery', bits: 100, usage_type: 'cheer', power_up_type: null, message_text: 'Cheer100 gg', occurred_at: D('2026-10-01T10:00:20Z') }],
        resubs: [{ id: 2, user_id: '6', user_login: 'loyal', tier: '2000', cumulative_months: 7, streak_months: 3, duration_months: 1, message: 'seven!', occurred_at: D('2026-10-01T10:00:40Z') }],
        snapshots: [
            { recorded_at: D('2026-10-01T10:01:00Z'), follow_count: 2, sub_count: 5, gift_sub_count: 3, bit_count: 150, raid_in_count: 1 },
        ],
    };
    const evs = twitchHistoryEvents(src, { channelId: '1' });
    const cheers = evs.filter((e) => e.type === 'cheer');
    assert.equal(cheers.length, 2);
    const named = cheers.find((e) => e.user);
    assert.deepEqual([named.amount, named.user.login, named.message, named.metadata.anonymous], [100, 'cheery', 'Cheer100 gg', false], 'a cheer gives a cheer as well as bits.used, like the live path');
    assert.equal(evs.filter((e) => e.type === 'bits.used').length, 1);
    assert.equal(cheers.find((e) => !e.user).amount, 50, '150 Bits counted, 100 of them named');
    const resub = evs.find((e) => e.type === 'resub');
    assert.deepEqual([resub.user.login, resub.amount, resub.currency, resub.metadata.tier, resub.metadata.months, resub.metadata.streak, resub.message], ['loyal', 7, 'months', '2000', 7, 3, 'seven!']);
    assert.equal(evs.filter((e) => e.type === 'sub').length, 1, '5 sub notices - 3 gift recipients - 1 named resub');
    const gift = evs.find((e) => e.type === 'gift_sub');
    assert.deepEqual([gift.user, gift.amount, gift.metadata.count, gift.metadata.tier], [null, 3, 3, null]);
    assert.equal(evs.filter((e) => e.type === 'follow').length, 2);
    assert.equal(evs.filter((e) => e.type === 'raid').length, 1);
    assert.equal(new Set(evs.map((e) => e.dedupeKey)).size, evs.length, 'every row has its own key');
    const sum = summarise(evs.map((e) => ({ type: e.type, name: e.user?.name, amount: e.amount, metadata: e.metadata, at: e.occurredAt })));
    assert.deepEqual([sum.counts.bits, sum.counts.subs, sum.counts.gifted], [150, 5, 3], 'the totals match the counters exactly');
});

test('Kick history: the stored webhook payloads through the live converter, at their own time', () => {
    const rows = [
        { id: 1, event_type: 'channel.followed', created_at: D('2026-11-01T10:00:00Z'), payload: JSON.stringify({ broadcaster: { user_id: 77 }, follower: { user_id: 5, username: 'Fan', channel_slug: 'fan' } }) },
        { id: 2, event_type: 'channel.subscription.new', created_at: D('2026-11-01T11:00:05Z'), payload: { broadcaster: { user_id: 77 }, subscriber: { user_id: 6, username: 'Sub' }, duration: 1, created_at: '2026-11-01T11:00:00Z' } },
        { id: 3, event_type: 'livestream.status.updated', created_at: D('2026-11-01T09:00:01Z'), payload: { broadcaster: { user_id: 77 }, is_live: true, title: 'hi', started_at: '2026-11-01T09:00:00Z' } },
        { id: 4, event_type: 'livestream.status.updated', created_at: D('2026-11-01T09:30:01Z'), payload: { broadcaster: { user_id: 77 }, is_live: true, title: 'new title', started_at: '2026-11-01T09:00:00Z' } },
        { id: 5, event_type: 'livestream.status.updated', created_at: D('2026-11-01T12:00:01Z'), payload: { broadcaster: { user_id: 77 }, is_live: false, ended_at: '2026-11-01T12:00:00Z' } },
        { id: 6, event_type: 'channel.followed', created_at: D('2026-11-01T10:00:00Z'), payload: '{"broadcaster":{"user_id":77},"follower":{"user_id":' },
        { id: 7, event_type: 'channel.followed', created_at: D('2026-11-01T10:00:00Z'), payload: { broadcaster: { user_id: 78 }, follower: { user_id: 9, username: 'Other' } } },
        { id: 8, event_type: 'channel.followed', created_at: D('2026-11-30T10:00:00Z'), payload: { broadcaster: { user_id: 77 }, follower: { user_id: 10, username: 'Late' } } },
    ];
    const evs = kickHistoryEvents(rows, { channelId: '77', until: D('2026-11-20T00:00:00Z') });
    assert.deepEqual(evs.map((e) => [e.type, e.occurredAt.toISOString()]), [
        ['stream.online', '2026-11-01T09:00:00.000Z'], ['stream.online', '2026-11-01T09:00:00.000Z'],
        ['follow', '2026-11-01T10:00:00.000Z'], ['sub', '2026-11-01T11:00:00.000Z'], ['stream.offline', '2026-11-01T12:00:00.000Z']]);
    assert.equal(evs[0].dedupeKey, evs[1].dedupeKey, 'a title update repeats the online notice: one key, so one row');
    assert.equal(evs.find((e) => e.type === 'follow').user.login, 'fan');
    assert.ok(evs.every((e) => e.platform === 'kick' && e.metadata.backfilled && e.dedupeKey.startsWith('bf:kk:')));
});

// ── a fake store with the event log's unique (profile_id, dedupe_key) ──
function fakeStore({ linkedAt = LINKED, liveRows = [] } = {}) {
    const rows = [...liveRows];
    const calls = [];
    const store = {
        rows, calls,
        async listChannels(pid) { calls.push('listChannels'); return [{ id: 2, platform: 'twitch', platform_user_id: BID, login: 'xxdeath420xx', linked_at: linkedAt }, { id: 3, platform: 'youtube', platform_user_id: 'UCx', linked_at: linkedAt }]; },
        async insertEvent(pid, ev) {
            calls.push('insertEvent');
            if (ev.dedupeKey && rows.some((r) => r.profileId === pid && r.dedupeKey === ev.dedupeKey)) return null;
            rows.push({ ...ev, profileId: pid, id: rows.length + 1 });
            return rows.length;
        },
        async seenDedupe(pid, key) { calls.push('seenDedupe'); return rows.some((r) => r.profileId === pid && r.dedupeKey === key); },
    };
    return store;
}
// A fake pool that answers the backfill's reads from OWNER (and the "first live row" check from the store's rows).
function fakeDb(store, src = OWNER) {
    const sql = [];
    return {
        sql,
        async query(text, params = []) {
            sql.push(text);
            if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(text)) throw new Error('the backfill writes only through the store');
            if (/MIN\(occurred_at\)/.test(text)) {
                const live = store.rows.filter((r) => r.platform === params[1] && String(r.channelId) === String(params[2]) && !String(r.dedupeKey || '').startsWith('bf:'));
                return [[{ at: live.length ? new Date(Math.min(...live.map((r) => +new Date(r.occurredAt)))) : null }]];
            }
            const until = params[1];
            const cut = (list, col) => (list || []).filter((r) => r[col] < until);
            if (/twitch_stream_sessions/.test(text)) return [cut(src.sessions, 'started_at')];
            if (/twitch_follower_changes/.test(text)) return [cut(src.follows, 'followed_at')];
            if (/twitch_bits_usage/.test(text)) return [cut(src.bits, 'occurred_at')];
            if (/twitch_raid_events/.test(text)) return [cut(src.raids, 'occurred_at').filter((r) => r.direction === 'in')];
            if (/twitch_redemption_events/.test(text)) return [cut(src.redemptions, 'redeemed_at').filter((r) => r.reward_kind === 'custom')];
            if (/twitch_resub_messages/.test(text)) return [cut(src.resubs, 'occurred_at')];
            if (/twitch_stream_snapshots/.test(text)) return [cut(src.snapshots, 'recorded_at')];
            return [[]];
        },
    };
}

test('Idempotent: a second run (or a second link of the channel) adds nothing', async () => {
    const store = fakeStore();
    const bf = createBackfill({ db: fakeDb(store), store });
    const first = await bf.forChannel(2, 'twitch', BID);
    assert.deepEqual(first.added, { 'stream.online': 2, 'stream.offline': 2, raid: 1, 'bits.used': 1, redemption: 1, sub: 1, follow: 1 });
    assert.equal(first.existing, 0);
    assert.equal(first.until, LINKED.toISOString());
    const n = store.rows.length;
    const again = await bf.forChannel(2, 'twitch', BID);
    assert.deepEqual(again.added, {});
    assert.equal(again.existing, first.total);
    assert.equal(store.rows.length, n);
    const dry = await bf.forChannel(2, 'twitch', BID, { dryRun: true });
    assert.deepEqual(dry.added, {}, 'a dry run after it reports nothing new');
    const all = await bf.forProfile(2);
    assert.equal(all.find((r) => r.platform === 'youtube').skipped, 'no stored history for this platform');
    assert.equal((await bf.forChannel(2, 'kick', '123')).skipped, 'not linked to this profile');
});

test('A channel linked again: only history from before its first live row is copied, never a second copy of live rows', async () => {
    const live = { platform: 'twitch', type: 'stream.online', channelId: BID, dedupeKey: 'tw:online:1', occurredAt: D('2026-11-06T00:00:00Z'), profileId: 2 };
    const store = fakeStore({ linkedAt: D('2026-11-20T00:00:00Z'), liveRows: [live] });
    const r = await createBackfill({ db: fakeDb(store), store }).forChannel(2, 'twitch', BID);
    assert.equal(r.until, '2026-11-06T00:00:00.000Z');
    assert.ok(store.rows.filter((x) => x.dedupeKey.startsWith('bf:')).every((x) => x.occurredAt < D('2026-11-06T00:00:00Z')));
});

test('No automations, alerts, overlays, feed or chat: the backfill only reads and calls store.insertEvent', async () => {
    // Statically: the module gets no engine, ingest, feed, hub, overlays or chat sender, and imports none.
    const src = fs.readFileSync(new URL('../core/stream-bot/backfill.js', import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imports.sort(), ['./events.js', './session.js']);
    assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, ''), /\b(ingest|engine|feed|hub|publish|handleEvent|sendChat|dispatch)\b/);

    // At run time, beside a real ingest whose engine, feed and hub are spies: nothing reaches them.
    const store = fakeStore();
    const touched = [];
    const engine = { handleEvent: async () => { touched.push('engine'); return []; } };
    const feed = createFeed();
    const realPublish = feed.publish.bind(feed);
    feed.publish = (...a) => { touched.push('feed'); return realPublish(...a); };
    const hub = { publishEvent: () => touched.push('hub'), dispatch: () => touched.push('hub.dispatch') };
    createIngest({ store, engine, feed, hub });
    const db = fakeDb(store);
    await createBackfill({ db, store }).forProfile(2);
    assert.ok(store.rows.length > 0);
    assert.deepEqual(touched, []);
    assert.deepEqual([...new Set(store.calls)].sort(), ['insertEvent', 'listChannels']);
    assert.ok(db.sql.every((s) => /^\s*SELECT/i.test(s)), 'only reads go to the pool directly');

    // The link hook: core/stream-bot/index.js wraps store.linkChannel and starts the backfill for that channel only.
    const index = fs.readFileSync(new URL('../core/stream-bot/index.js', import.meta.url), 'utf8');
    assert.match(index, /store\.linkChannel = async \(profileId, c\) => \{[\s\S]*?backfill\.soon\(profileId, c\.platform, c\.platformUserId\)/);
    assert.match(index, /createBackfill\(\{ db: pool, store, logger, followers \}\)/, 'built with the store and the follower reader only: no engine, ingest or hub');
});

test('store.insertEvent writes created_at when given; the event list is ordered by time, its cursor still an id', async () => {
    const seen = [];
    const db = { query: async (sql, params) => { seen.push([sql, params]); if (/^\s*INSERT/.test(sql)) return [{ insertId: 9 }]; if (/SELECT occurred_at FROM/.test(sql)) return [[{ occurred_at: D('2026-11-05T00:00:00Z') }]]; return [[]]; } };
    const store = createStore({ db, prefix: 'sbtx_' });
    const at = D('2026-11-05T07:15:11Z');
    assert.equal(await store.insertEvent(2, { platform: 'twitch', type: 'stream.online', channelId: BID, metadata: { backfilled: true }, occurredAt: at, createdAt: at, dedupeKey: 'bf:x' }), 9);
    const [ins, p] = seen.find(([s]) => /^\s*INSERT INTO `sbtx_events`/.test(s));
    assert.match(ins, /occurred_at, created_at\)/);
    assert.match(ins, /COALESCE\(\?, CURRENT_TIMESTAMP\(3\)\)/);
    assert.equal(+p.at(-1), +at);
    await store.insertEvent(2, { platform: 'twitch', type: 'follow', channelId: BID, metadata: {} });
    assert.equal(seen.filter(([s]) => /^\s*INSERT INTO `sbtx_events`/.test(s)).at(-1)[1].at(-1), null, 'live events: the database\'s own time');
    seen.length = 0;
    await store.listEvents(2, { type: 'stream.offline', limit: 1 });
    assert.match(seen.at(-1)[0], /ORDER BY occurred_at DESC, id DESC LIMIT 1/);
    await store.listEvents(2, { before: 40 });
    assert.match(seen.at(-1)[0], /\(occurred_at < \? OR \(occurred_at = \? AND id < \?\)\)/);
});

test('Stats: "Counted since" for each platform whose data starts after the range', () => {
    const channels = [
        { platform: 'twitch', linked_at: D('2026-11-19T12:46:07Z') },
        { platform: 'kick', linked_at: D('2026-11-19T12:46:00Z') },
        { platform: 'youtube', linked_at: D('2026-11-21T07:48:11Z') },
    ];
    const earliest = { twitch: D('2026-10-25T11:06:38Z'), youtube: D('2026-11-20T08:54:00Z'), studio: D('2026-11-19T13:12:00Z') };
    assert.deepEqual(countedSince(D('2026-08-24T00:00:00Z'), channels, earliest), [
        { platform: 'twitch', since: '2026-10-25T11:06:38.000Z' }, { platform: 'kick', since: '2026-11-19T12:46:00.000Z' }, { platform: 'youtube', since: '2026-11-20T08:54:00.000Z' }]);
    assert.deepEqual(countedSince(D('2026-11-15T23:00:00Z'), channels, earliest).map((x) => x.platform), ['kick', 'youtube'], 'Twitch data covers this range');
    assert.deepEqual(countedSince(D('2026-11-22T14:46:00Z'), channels, earliest), [], 'this stream: nothing to say');
    assert.deepEqual(countedSince(D('2026-01-01T00:00:00Z'), [], earliest), [], 'only linked platforms');
});

// ── Helix follower list (2026-11-23): follow dates for the last 90 days ──

const helixRow = (id, login, at) => ({ user_id: id, user_login: login, user_name: login.toUpperCase(), followed_at: at });

test('Helix followers: a follow per follower inside the window and before the link, keyed like the stored follows', () => {
    const since = D('2026-08-25T00:00:00Z');
    const list = [
        helixRow('1', 'after_link', '2026-11-20T10:00:00Z'),
        helixRow('888914772', 'reuben712', '2026-11-17T00:56:49Z'),
        helixRow('2', 'october', '2026-10-12T08:00:00Z'),
        helixRow('2', 'october', '2026-10-12T08:00:00Z'),
        helixRow('3', 'too_old', '2026-08-01T00:00:00Z'),
        { user_id: null, followed_at: '2026-10-01T00:00:00Z' },
    ];
    const evs = helixFollowerEvents(list, { channelId: BID, since, until: LINKED });
    assert.deepEqual(evs.map((e) => e.user.login), ['october', 'reuben712']);
    const f = evs[0];
    assert.deepEqual([f.type, f.platform, f.channelId, f.user.id, f.user.name, +f.occurredAt, +f.createdAt], ['follow', 'twitch', BID, '2', 'OCTOBER', +D('2026-10-12T08:00:00Z'), +D('2026-10-12T08:00:00Z')]);
    assert.equal(f.dedupeKey, `bf:tw:follow:${BID}:2:2026-10-12T08:00:00Z`);
    assert.deepEqual([f.metadata.backfilled, f.metadata.backfillSource], [true, 'helix_channels_followers']);
    const stored = twitchHistoryEvents(OWNER, { channelId: BID, until: LINKED }).find((e) => e.type === 'follow');
    assert.equal(evs[1].dedupeKey, stored.dedupeKey, 'reuben712 from Helix and from twitch_follower_changes is one row');
    assert.equal(FOLLOWER_WINDOW_DAYS, 90);
});

// A fake Helix: pages of followers, newest first, with rate-limit headers.
function fakeHelix(all, { perPage = 100, remaining = () => 799, first429 = false } = {}) {
    const calls = [];
    let n = 0;
    let limited = first429;
    const fetchImpl = async (url, opts) => {
        n++;
        calls.push({ url, auth: opts.headers.Authorization });
        const u = new URL(url);
        assert.equal(u.origin + u.pathname, 'https://api.twitch.tv/helix/channels/followers');
        const headers = new Map([['ratelimit-reset', String(Math.floor(Date.parse('2026-11-23T04:00:30Z') / 1000))], ['ratelimit-remaining', String(remaining(n))]]);
        const h = { get: (k) => headers.get(k) };
        if (limited) { limited = false; return { ok: false, status: 429, headers: h, json: async () => ({}) }; }
        const start = Number(u.searchParams.get('after') || 0);
        const rows = all.slice(start, start + perPage);
        const next = start + perPage < all.length ? String(start + perPage) : null;
        return { ok: true, status: 200, headers: h, json: async () => ({ total: all.length, data: rows, pagination: next ? { cursor: next } : {} }) };
    };
    return { fetchImpl, calls };
}
const owner1283 = () => {
    const out = [];
    const t0 = Date.parse('2026-11-17T00:56:49Z');
    for (let i = 0; i < 1283; i++) out.push(helixRow(String(10_000 + i), `f${i}`, new Date(t0 - i * 3 * 86_400_000 / 7).toISOString()));
    return out;   // newest first, about one every 10 hours
};

test('Helix paging: 100 a page, newest first, stops at the first follower older than the window', async () => {
    const all = owner1283();
    const { fetchImpl, calls } = fakeHelix(all);
    const tokens = [];
    const auth = { token: async (pid, o) => { tokens.push([pid, o]); return { token: 'tok', userId: BID }; } };
    const read = createHelixFollowers({ auth, fetchImpl, clientId: 'cid', sleep: async () => {} });
    const since = new Date(Date.parse('2026-11-17T00:56:49Z') - 30 * 86_400_000);
    const got = await read(2, BID, { since });
    assert.ok(got.length > 60 && got.length < 80, `about 70 followers in 30 days, got ${got.length}`);
    assert.ok(got.every((f) => Date.parse(f.followed_at) >= +since));
    assert.equal(calls.length, 1, 'one page was enough: the rest is older');
    assert.match(calls[0].url, /broadcaster_id=96189264&first=100/);
    assert.deepEqual(tokens[0], [2, { need: ['moderator:read:followers'] }]);
    const everything = await createHelixFollowers({ auth, fetchImpl: fakeHelix(all).fetchImpl, sleep: async () => {} })(2, BID, {});
    assert.equal(everything.length, 1283, 'no window: every page (13) is read');
});

test('Helix rate limits: a 429 waits for Ratelimit-Reset; a low Ratelimit-Remaining waits before the next page; a 401 refreshes once', async () => {
    const all = owner1283();
    const waits = [];
    const now = () => Date.parse('2026-11-23T04:00:00Z');
    const { fetchImpl, calls } = fakeHelix(all, { first429: true, remaining: (n) => (n === 3 ? 2 : 700) });
    const read = createHelixFollowers({ auth: { token: async () => ({ token: 'tok' }) }, fetchImpl, sleep: async (t) => { waits.push(t); }, now });
    const got = await read(2, BID, { since: D('2026-08-01T00:00:00Z') });
    assert.ok(got.length > 200 && got.length < 300);
    assert.equal(waits[0], 30_250, '429: until the reset (30 s) plus a margin');
    assert.ok(waits.includes(30_250) && waits.length === 2, 'remaining 2 after a page: one wait before the next');
    assert.equal(calls.length, 4, 'the refused call, then three pages');

    let force = 0;
    let first = true;
    const f401 = async () => { if (first) { first = false; return { ok: false, status: 401, headers: { get: () => null }, json: async () => ({}) }; } return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: [helixRow('1', 'a', '2026-11-01T00:00:00Z')], pagination: {} }) }; };
    const r2 = await createHelixFollowers({ auth: { token: async (p, o) => { if (o.force) force++; return { token: 't' }; } }, fetchImpl: f401, sleep: async () => {} })(2, BID, {});
    assert.deepEqual([r2.length, force], [1, 1]);
    const f403 = async () => ({ ok: false, status: 403, headers: { get: () => null }, json: async () => ({}) });
    await assert.rejects(createHelixFollowers({ auth: { token: async () => ({ token: 't' }) }, fetchImpl: f403, sleep: async () => {} })(2, BID, {}), /HTTP 403/);
});

test('Backfill with the Helix follower list: idempotent, one row per follower, no automation; a refused list skips only that source', async () => {
    const store = fakeStore();
    const list = [helixRow('888914772', 'reuben712', '2026-11-17T00:56:49Z'), helixRow('2', 'october', '2026-10-12T08:00:00Z'), helixRow('3', 'old', '2026-01-01T00:00:00Z')];
    let asked = null;
    const followers = async (pid, bid, o) => { asked = [pid, bid, o.since.toISOString()]; return list; };
    const now = () => Date.parse('2026-11-23T04:00:00Z');
    const bf = createBackfill({ db: fakeDb(store), store, followers, now });
    const r = await bf.forChannel(2, 'twitch', BID);
    assert.deepEqual(asked, [2, BID, '2026-08-25T04:00:00.000Z'], '90 days back');
    assert.equal(r.added.follow, 2, 'reuben712 once (stored + Helix), october from Helix; the January one is outside 90 days');
    assert.deepEqual(r.helixFollowers, { listed: 3, inWindow: 2, since: '2026-08-25T04:00:00.000Z' });
    assert.deepEqual((await bf.forChannel(2, 'twitch', BID)).added, {}, 'a second run adds nothing');
    assert.equal(store.rows.filter((x) => x.type === 'follow').length, 2);
    assert.deepEqual([...new Set(store.calls)].sort(), ['insertEvent', 'listChannels'], 'still only the store: no ingest, engine, feed or chat');

    const store2 = fakeStore();
    const r2 = await createBackfill({ db: fakeDb(store2), store: store2, followers: async () => { throw new Error('Twitch answered HTTP 403 for the follower list'); }, now }).forChannel(2, 'twitch', BID);
    assert.match(r2.helixFollowers.skipped, /403/);
    assert.equal(r2.added['stream.online'], 2, 'the stored history still goes in');
});
