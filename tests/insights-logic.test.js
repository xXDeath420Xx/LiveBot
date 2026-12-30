/*
 * Server insights, moderation accuracy, go-live speed and write volume: the pure logic (core/insights/insights-logic.js)
 * and the small pure helpers around it (rollup day planning, the YouTube start-time parser, the storage-watch detail,
 * the go-live alarm with a fake pool). DB-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    resolveZone, zoneParts, activityHeatmap, channelHealth, memberFlow, weeklyFlow, weekStartMs, modAccuracy,
    goLiveSpeed, GO_LIVE_P95_THRESHOLD_MS, topWriters, percentile, fmtBytes, DAY_MS,
} from '../core/insights/insights-logic.js';
import { daysToRun } from '../core/insights/rollups.js';
import { parseLiveStartTime } from '../utils/platforms/youtube.js';
import { describeTopWriters } from '../jobs/storage-watch.js';
import { checkGoLiveSpeed, fmtDur } from '../jobs/go-live-speed-watch.js';

const T = (s) => Date.parse(s);

test('zones: IANA, legacy offsets, unknown and unset', () => {
    assert.deepEqual(resolveZone('America/New_York'), { kind: 'iana', tz: 'America/New_York', offsetMs: 0, label: 'America/New_York', configured: true });
    assert.equal(resolveZone('UTC+5:30').offsetMs, 5.5 * 3600_000);
    assert.equal(resolveZone('UTC-7').offsetMs, -7 * 3600_000);
    assert.equal(resolveZone('Mars/Olympus').kind, 'utc');
    assert.equal(resolveZone(null).configured, false);
    assert.equal(resolveZone('UTC').configured, true);
    // 2026-11-23 is a Monday.
    assert.deepEqual(zoneParts(T('2026-11-23T03:00:00Z'), resolveZone('America/New_York')), { weekday: 6, hour: 22, minute: 0 });   // Sun 22:00
    assert.deepEqual(zoneParts(T('2026-11-23T03:00:00Z'), resolveZone('UTC+5:30')), { weekday: 0, hour: 8, minute: 30 });
});

test('heatmap: UTC hours land on the local weekday and hour, DST included', () => {
    const rows = [
        { hour_utc: '2026-11-23 03:00:00', messages: 5 },          // New York: Sun 22:00 (EST, UTC-5)
        { hour_utc: new Date('2026-07-06T03:00:00Z'), messages: 2 }, // New York: Sun 23:00 (EDT, UTC-4)
        { hour_utc: '2026-11-23T15:00:00Z', messages: 1 },         // Mon 10:00
        { hour_utc: '2026-11-23 16:00:00', messages: 0 },
    ];
    const h = activityHeatmap(rows, 'America/New_York');
    assert.equal(h.grid[6][22], 5);
    assert.equal(h.grid[6][23], 2);
    assert.equal(h.grid[0][10], 1);
    assert.equal(h.total, 8);
    assert.equal(h.max, 5);
    assert.equal(h.halfHour, false);
    assert.equal(h.zone, 'America/New_York');
    const u = activityHeatmap(rows, '');
    assert.equal(u.grid[0][3], 7);   // two Mondays 03:00 UTC
    assert.equal(u.configured, false);
    assert.equal(activityHeatmap(rows, 'Australia/Adelaide').halfHour, true);
});

test('channels: threads fold into parents; busiest, quietest and dead', () => {
    const now = T('2026-11-22T12:00:00Z');
    const old = now - 100 * DAY_MS;
    const channels = [
        { id: '1', name: 'general', type: 0, viewable: true, createdAt: old },
        { id: '2', name: 'memes', type: 0, viewable: true, createdAt: old },
        { id: '3', name: 'forum', type: 15, viewable: true, createdAt: old },
        { id: '31', name: 'a thread', type: 11, parentId: '3', viewable: true, createdAt: old },
        { id: '4', name: 'archive', type: 0, viewable: true, createdAt: old },
        { id: '5', name: 'staff', type: 0, viewable: false, createdAt: old },
        { id: '6', name: 'brand-new', type: 0, viewable: true, createdAt: now - DAY_MS },
        { id: '7', name: 'Voice', type: 2, viewable: true, createdAt: old },
        { id: '8', name: 'news', type: 5, viewable: true, createdAt: old },
    ];
    const counts = [{ channel_id: '1', messages: 90 }, { channel_id: '2', messages: '3' }, { channel_id: '31', messages: 7 }, { channel_id: '999', messages: 4 }];
    const c = channelHealth(counts, channels, { now, trackedSinceMs: old });
    assert.deepEqual(c.busiest.map(r => [r.name, r.messages]), [['general', 90], ['forum', 7], ['memes', 3]]);
    assert.deepEqual(c.quietest.map(r => r.name), ['memes', 'forum', 'general']);
    assert.deepEqual(c.dead.map(r => r.name), ['archive', 'news']);
    assert.equal(c.other, 4);
    assert.equal(c.total, 104);
    assert.equal(c.hidden, 1);
    assert.equal(c.newSilent, 1);
    assert.equal(c.activeChannels, 3);
    assert.equal(c.postableChannels, 7);
    assert.equal(c.partial, false);
    assert.equal(channelHealth([], channels, { now, trackedSinceMs: now - 3 * DAY_MS }).partial, true);
    assert.ok(Math.abs(c.busiest[0].share - 90 / 104) < 1e-9);
});

test('member flow: duplicate join sources, leaves, cohorts that are not old enough yet', () => {
    const now = T('2026-11-22T12:00:00Z');   // a Sunday
    const g = '100';
    const joins = [
        { guild_id: g, user_id: 'a', at: '2026-10-05T10:00:00Z' },   // Mon 5 Oct: stays
        { guild_id: g, user_id: 'a', at: '2026-10-05T10:03:00Z' },   // same join from the audit log
        { guild_id: g, user_id: 'b', at: '2026-10-06T10:00:00Z' },   // leaves after 2 days
        { guild_id: g, user_id: 'c', at: '2026-10-07T10:00:00Z' },   // leaves after 10 days
        { guild_id: g, user_id: 'd', at: '2026-11-18T10:00:00Z' },   // joined 4 days ago: not old enough for 7d
        { guild_id: '200', user_id: 'a', at: '2026-10-05T11:00:00Z' },
    ];
    const leaves = [
        { guild_id: g, user_id: 'b', at: '2026-10-08T10:00:00Z' },
        { guild_id: g, user_id: 'b', at: '2026-10-08T10:00:01Z' },   // ban + leave rows
        { guild_id: g, user_id: 'c', at: '2026-10-17T10:00:00Z' },
        { guild_id: g, user_id: 'a', at: '2026-10-01T10:00:00Z' },   // before the join: not a leave of this join
    ];
    const { daily, weekly } = memberFlow(joins, leaves, { now });
    assert.deepEqual(daily.get(g).get('2026-10-05'), { joins: 1, leaves: 0 });
    assert.deepEqual(daily.get(g).get('2026-10-08'), { joins: 0, leaves: 1 });
    assert.deepEqual(weekly.get(g).get('2026-10-05'), { joined: 3, stayed_7d: 2, known_7d: 3, stayed_30d: 1, known_30d: 3 });
    assert.deepEqual(weekly.get(g).get('2026-11-16'), { joined: 1, stayed_7d: 0, known_7d: 0, stayed_30d: 0, known_30d: 0 });
    assert.equal(weekly.get('200').get('2026-10-05').joined, 1);
    assert.equal(new Date(weekStartMs(now)).toISOString(), '2026-11-16T00:00:00.000Z');

    const weeks = weeklyFlow([{ day: '2026-11-17', joins: 2, leaves: 1 }, { day: new Date('2026-11-18T00:00:00Z'), joins: 1, leaves: 0 }, { day: '2025-01-01', joins: 9, leaves: 9 }], { weeks: 3, now });
    assert.deepEqual(weeks, [
        { week: '2026-11-02', joins: 0, leaves: 0 }, { week: '2026-11-09', joins: 0, leaves: 0 }, { week: '2026-11-16', joins: 3, leaves: 1 },
    ]);
});

test('moderation accuracy: detectors, actions, reversals, precision, first-post signatures, trend', () => {
    const now = T('2026-11-22T12:00:00Z');
    const detections = [
        { id: 1, source: 'ai_moderation', action_taken: 'review', created_at: '2026-11-20T10:00:00Z', signals: ['lure_2_groups'], key: 'k1' },
        { id: 2, source: 'ai_moderation', action_taken: 'review', created_at: '2026-11-20T11:00:00Z', signals: ['signature_exact'], key: 'k2' },   // first copy here
        { id: 3, source: 'ai_moderation', action_taken: 'review', created_at: '2026-11-21T11:00:00Z', signals: ['signature_exact'], key: 'k2' },   // repeat
        { id: 4, source: 'auto-list', action_taken: 'delete', created_at: '2026-11-21T12:00:00Z' },
        { id: 5, source: 'image-genre', action_taken: 'mute', created_at: '2026-11-21T13:00:00Z' },
        { id: 6, source: 'ai_moderation', action_taken: 'banned', created_at: '2026-11-21T14:00:00Z', auto: { trigger: 'known', undone_by: '9' }, band: 'known', key: 'k3' },
        { id: 7, source: 'manual', action_taken: 'ban', created_at: '2026-11-21T15:00:00Z' },
        { id: 8, source: 'ai_moderation', action_taken: 'review', created_at: '2026-01-01T00:00:00Z', key: 'k4' },   // outside the window
        { id: 9, source: 'ai_moderation', action_taken: 'review', created_at: '2026-01-01T00:00:00Z', signals: ['signature_similar'], key: 'k5' },
        { id: 10, source: 'ai_moderation', action_taken: 'review', created_at: '2026-11-21T16:00:00Z', signals: ['signature_similar'], key: 'k5' },   // seen in January
    ];
    const labels = [
        { detection_id: 1, detector: 'ai_moderation', label: 'confirmed', created_at: '2026-11-20T12:00:00Z' },
        { detection_id: 2, detector: 'ai_moderation', label: 'confirmed', created_at: '2026-11-20T12:00:00Z' },
        { detection_id: 3, detector: 'ai_moderation', label: 'fine', created_at: '2026-11-21T12:00:00Z' },
        { detection_id: 5, detector: 'image-genre', label: 'fine', created_at: '2026-11-21T14:00:00Z' },   // staff marked an automatic mute wrong
        { detection_id: null, detector: 'ai_moderation', label: 'missed', created_at: '2026-11-21T14:00:00Z' },
    ];
    const reviews = [
        { kind: 'name', status: 'pending', found_at: '2026-11-21T00:00:00Z' },
        { kind: 'message', status: 'overturned', found_at: '2026-11-21T00:00:00Z' },
        { kind: 'avatar', status: 'banned', found_at: '2026-11-21T00:00:00Z' },
        { kind: 'name', status: 'safe', found_at: '2025-01-01T00:00:00Z' },
    ];
    const waves = [{ created_at: '2026-11-21T00:00:00Z', undone_by: null }, { created_at: '2026-11-21T01:00:00Z', undone_by: '9' }];
    const r = modAccuracy({ detections, labels, reviews, waves, sharedKeys: new Set(['k2']), days: 30, now });
    const by = Object.fromEntries(r.byDetector.map(d => [d.detector, d]));
    assert.equal(r.totals.detections, 8);
    assert.equal(by.ai_moderation.detections, 4);
    assert.equal(by.ai_moderation.missed, 1);
    assert.equal(by.ai_moderation.precision, 2 / 3);
    assert.equal(by.auto_escalation.auto, 1);
    assert.equal(by.auto_escalation.undone, 1);
    assert.equal(by['image-genre'].undone, 1);
    assert.equal(by['image-genre'].name, 'Scam image scan');
    assert.equal(by.manual.auto, 0);   // a staff ban is not an automatic action
    assert.equal(r.totals.auto, 3);
    assert.equal(r.totals.undone, 2);
    assert.equal(r.totals.reversalRate, 2 / 3);
    assert.deepEqual(r.actions, [{ action: 'Banned', n: 1 }, { action: 'Deleted', n: 1 }, { action: 'Timed out', n: 1 }]);
    assert.deepEqual(r.signatureFirstPost, { total: 2, shared: 1 });   // #2 (shared) and #6 (known, own); not #3 or #10
    assert.deepEqual({ ...r.reviewQueue, byKind: undefined }, { pending: 1, actioned: 1, overturned: 1, cleared: 0, other: 0, byKind: undefined });
    assert.deepEqual(r.raidWaves, { total: 2, undone: 1 });
    const last = r.trend[r.trend.length - 1];
    assert.equal(last.week, '2026-11-16');
    assert.equal(last.detections, 8);
    assert.equal(r.trend.length, 5);
    assert.ok(r.trend.slice(0, -1).every(w => w.detections === 0));
    const empty = modAccuracy({ now });
    assert.equal(empty.totals.precision, null);
    assert.equal(empty.totals.reversalRate, null);
});

test('go-live speed: p50/p95 per platform, backlog left out, minimum sample before an alert', () => {
    const rows = [
        ...[10, 12, 14, 15, 16, 18, 20, 200].map(s => ({ platform: 'twitch', total_ms: s * 1000 })),
        { platform: 'twitch', total_ms: 8 * 3600_000 },        // backlog
        { platform: 'twitch', total_ms: null },
        { platform: 'kick', total_ms: 400_000 }, { platform: 'kick', total_ms: 500_000 },   // slow but only 2 posts
        ...[1, 2, 3].map(m => ({ platform: 'youtube', total_ms: m * 400_000 })),          // p95 20 min > 15 min
    ];
    const r = Object.fromEntries(goLiveSpeed(rows).map(x => [x.platform, x]));
    assert.equal(r.twitch.n, 8);
    assert.equal(r.twitch.p50, 15_000);
    assert.equal(r.twitch.p95, 200_000);
    assert.equal(r.twitch.over, true);           // 200 s > 120 s
    assert.equal(r.kick.over, false);            // under the minimum sample
    assert.equal(r.youtube.over, true);
    assert.equal(r.youtube.threshold, GO_LIVE_P95_THRESHOLD_MS.youtube);
    assert.equal(goLiveSpeed([{ platform: 'trovo', total_ms: 1 }])[0].threshold, GO_LIVE_P95_THRESHOLD_MS.default);
    assert.equal(percentile([], 50), null);
    assert.equal(fmtDur(125_000), '2m 5s');
});

test('go-live alarm logs one line per platform over the limit', async () => {
    const now = T('2026-11-22T12:00:00Z');
    const seen = [];
    const db = { query: async (sql, params) => { seen.push(params); return [[...[30, 40, 300].map(s => ({ platform: 'twitch', total_ms: s * 1000 })), { platform: 'kick', total_ms: 5000 }]]; } };
    const lines = [];
    const log = { warn: (msg, meta) => lines.push([msg, meta]) };
    const res = await checkGoLiveSpeed(db, { now, log });
    assert.deepEqual(seen[0].slice(0, 2), [now - 30 * 60_000, now]);
    assert.equal(res.length, 2);
    assert.equal(lines.length, 1);
    assert.match(lines[0][0], /^\[GoLiveSpeed\] p95 over threshold: twitch 5m 0s \(limit 2m 0s, 3 posts in 30 min\)$/);
    assert.equal(lines[0][1].platform, 'twitch');
    const missing = await checkGoLiveSpeed({ query: async () => { const e = new Error('x'); e.code = 'ER_NO_SUCH_TABLE'; throw e; } }, { now, log });
    assert.equal(missing, null);
    assert.equal(lines.length, 1);
});

test('write volume: top writers by bytes, shares, names; storage-watch detail', () => {
    const rows = [
        { guild_id: '1', log_rows: 10, log_bytes: 1000, revision_rows: 2, revision_bytes: 500 },
        { guild_id: '2', log_rows: 100, log_bytes: 3000, revision_rows: 0, revision_bytes: 0 },
        { guild_id: '1', log_rows: 5, log_bytes: 500, revision_rows: 0, revision_bytes: 0 },
        { guild_id: '3', log_rows: 1, log_bytes: 10 },
    ];
    const t = topWriters(rows, { n: 2, names: new Map([['2', 'Big server']]) });
    assert.equal(t.servers, 3);
    assert.equal(t.totalBytes, 5010);
    assert.deepEqual(t.top.map(x => [x.guild_id, x.bytes, x.rows, x.name]), [['2', 3000, 100, 'Big server'], ['1', 2000, 17, null]]);
    assert.ok(Math.abs(t.top[0].share - 3000 / 5010) < 1e-9);
    assert.equal(describeTopWriters(t.top), 'Big server (2) 2.9 KB/100rows; (1) 2.0 KB/17rows');
    assert.equal(fmtBytes(5 * 1024 ** 3), '5.00 GB');
});

test('rollup days: first run backfills 90 days, then only what is missing up to yesterday', () => {
    const now = T('2026-11-22T12:00:00Z');
    const first = daysToRun(null, { now });
    assert.equal(first.length, 90);
    assert.equal(first[0], '2026-08-24');
    assert.equal(first.at(-1), '2026-11-21');
    assert.deepEqual(daysToRun('2026-11-19', { now }), ['2026-11-20', '2026-11-21']);
    assert.deepEqual(daysToRun('2026-11-21', { now }), []);
});

test('YouTube start time from the watch page', () => {
    const now = T('2026-11-22T18:00:00Z');
    const html = '..."liveBroadcastDetails":{"isLiveNow":true,"startTimestamp":"2026-11-22T17:00:05+00:00"}...';
    assert.equal(parseLiveStartTime(html, now), '2026-11-22T17:00:05.000Z');
    assert.equal(parseLiveStartTime('"startTimestamp":"2026-11-22T16:59:00Z"', now), '2026-11-22T16:59:00.000Z');
    assert.equal(parseLiveStartTime('"liveBroadcastDetails":{"startTimestamp":"2026-11-23T20:00:00+00:00"}', now), null);   // scheduled
    assert.equal(parseLiveStartTime('<html>no live</html>', now), null);
    assert.equal(parseLiveStartTime(null, now), null);
});

test('while a streamer is live: compared with the same time of day, not with the quiet hours', async () => {
    const { streamEffect } = await import('../core/insights/insights-logic.js');
    const from = Date.parse('2026-12-01T00:00:00Z'); const DAY = 86_400_000; const H = 3_600_000;
    const to = from + 28 * DAY; const at = (d, h) => from + d * DAY + h * H;
    // Every evening (20:00 to 22:00) is busy with 60 messages an hour; on stream evenings it is 90. Nights are silent.
    const live = [2, 5, 9, 12, 16];
    const hours = []; for (let d = 0; d < 28; d++) for (const h of [20, 21]) hours.push({ hour_utc: new Date(at(d, h)), messages: live.includes(d) ? 90 : 60 });
    const flow = Array.from({ length: 28 }, (_, d) => ({ day: new Date(at(d, 0)).toISOString().slice(0, 10), joins: live.includes(d) ? 4 : 1 }));
    const streams = live.flatMap((d) => [{ username: 'Rowan', platform: 'twitch', start: at(d, 20), end: at(d, 22) }, { username: 'rowan', platform: 'kick', start: at(d, 20) + 120_000, end: at(d, 22) }]);
    const { rows, waiting } = streamEffect(streams, hours, flow, { from, to });
    assert.deepEqual(rows, [{ name: 'Rowan', platforms: ['kick', 'twitch'], streams: 5, hours: 10, live: 90, usual: 60, joinsLive: 4, joinsUsual: 1 }]);
    assert.equal(waiting, 0);
});

test('while a streamer is live: too little to compare, always live, and a server that was added late', async () => {
    const { streamEffect } = await import('../core/insights/insights-logic.js');
    const from = Date.parse('2026-12-01T00:00:00Z'); const DAY = 86_400_000; const H = 3_600_000; const to = from + 28 * DAY;
    const s = (username, d, h, len, platform = 'twitch') => ({ username, platform, start: from + d * DAY + h * H, end: from + d * DAY + (h + len) * H });
    const r = streamEffect([
        s('twice', 1, 10, 2), s('twice', 3, 10, 2),                       // two days only
        { username: 'around the clock', platform: 'kick', start: from - DAY, end: to + DAY },
        s('blip', 1, 5, 0.1), s('blip', 2, 5, 0.1), s('blip', 3, 5, 0.1),  // minutes at a time: not streams
        s('', 1, 5, 3), s('outside', 40, 5, 3),
        s('ok', 20, 10, 1), s('ok', 21, 10, 1), s('ok', 22, 10, 1),
    ], [], [], { from, to, sinceMs: from + 18 * DAY });
    assert.deepEqual(r.rows.map((x) => [x.name, x.streams, x.live, x.usual]), [['ok', 3, 0, 0]]);
    assert.deepEqual([r.rows[0].joinsLive, r.rows[0].joinsUsual], [0, 0]);
    assert.equal(r.waiting, 1, 'the one that never stops; the two early streams were before the bot was here');
    assert.deepEqual(streamEffect(null, null, null, { from, to }), { rows: [], waiting: 0 });
});
