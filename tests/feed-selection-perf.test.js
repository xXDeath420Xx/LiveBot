/*
 * What counts as new (X, Bluesky, a pushed YouTube upload), the FxTwitter retry, the Kick fast lane helpers, the
 * interaction first-answer timer and the cached custom-bot guild check.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectNewTweets } from '../core/twitter-feed.js';
import { selectNewPosts } from '../core/bluesky-feed.js';
import { withPushedUpload } from '../core/youtube-feed.js';
import { fetchFxTimelineDetailed } from '../utils/platforms/twitter-api.js';
import { liveWithoutPost, shouldTrigger, onKickLiveStatus } from '../core/feeds/kick-live-push.js';
import { streamsUrls, twitchFastLaneTick } from '../core/feeds/twitch-fast-lane.js';
import { groupTikTokSources, TIKTOK_INTERVALS } from '../jobs/tiktok-video-checker.js';
import { instrumentInteraction, recordAck, takeMinute, _resetPerf } from '../core/perf/perf-metrics.js';
import { shouldIgnoreGuild, invalidateGuildMappingCache } from '../utils/custom-bot-check.js';

const tw = (id, extra = {}) => ({ id: String(id), text: `t${id}`, ...extra });

test('X: new tweets are the ones above the cursor, oldest first', () => {
    const list = [tw(105), tw(104), tw(103), tw(102)];
    assert.deepEqual(selectNewTweets(list, '103').map(t => t.id), ['104', '105']);
    assert.deepEqual(selectNewTweets(list, '105'), []);
});

test('X: a deleted cursor tweet does not re-post the page (snowflake order, reposts held back)', () => {
    const list = [tw('2124090884949970995'), tw('2123000000000000000', { is_retweet: true }), tw('2124090884949970980'), tw('2124090884949970900')];
    const out = selectNewTweets(list, '2124090884949970990');
    assert.deepEqual(out.map(t => t.id), ['2124090884949970995']);
});

test('X: a new feed posts only the newest tweet; ids the ledger has are skipped', () => {
    const list = [tw(5), tw(4), tw(3)];
    assert.deepEqual(selectNewTweets(list, null).map(t => t.id), ['5']);
    assert.deepEqual(selectNewTweets(list, '3', new Set(['4'])).map(t => t.id), ['5']);
});

const bp = (rkey, extra = {}) => ({ post: { uri: `at://did:plc:a/app.bsky.feed.post/${rkey}`, record: { createdAt: '2026-11-21T10:00:00Z' } }, ...extra });

test('Bluesky: above the cursor, oldest first; reposts filtered when asked', () => {
    const items = [bp('3n2svrlpr4k2m'), bp('3n2svrlpr4k2l', { reason: { $type: 'app.bsky.feed.defs#reasonRepost' } }), bp('3n2svrlpr4k2k'), bp('3n2svrlpr4k2h')];
    const cursor = 'at://did:plc:a/app.bsky.feed.post/3n2svrlpr4k2h';
    assert.deepEqual(selectNewPosts(items, cursor, { filterReposts: true }).map(i => i.post.uri.slice(-13)), ['3n2svrlpr4k2k', '3n2svrlpr4k2m']);
    assert.deepEqual(selectNewPosts(items, cursor, { filterReposts: false }).map(i => i.post.uri.slice(-13)), ['3n2svrlpr4k2k', '3n2svrlpr4k2l', '3n2svrlpr4k2m']);
});

test('Bluesky: cursor post deleted -> only posts newer than it by record-key time; new feed -> newest only', () => {
    // record keys are times: ...lqr... > ...lpz... (the deleted cursor) > ...lpr...; the last two characters are the clock id
    const items = [bp('3n2svrlqr4k2h'), bp('3n2svrlpr4k2h'), bp('3mykshzkeic2j')];
    const gone = 'at://did:plc:a/app.bsky.feed.post/3n2svrlpz4k2h';
    assert.deepEqual(selectNewPosts(items, gone).map(i => i.post.uri.slice(-13)), ['3n2svrlqr4k2h']);
    assert.deepEqual(selectNewPosts(items, null).map(i => i.post.uri.slice(-13)), ['3n2svrlqr4k2h']);
    assert.deepEqual(selectNewPosts(items, gone, { known: new Set([items[0].post.uri]) }), []);
});

test('YouTube push: a fresh pushed video the API does not list yet goes in front; an old edited one does not', () => {
    const now = Date.parse('2026-11-21T10:05:00Z');
    const uploads = [{ id: 'BBBBBBBBBBB' }];
    const out = withPushedUpload(uploads, { videoId: 'AAAAAAAAAAA', title: 'New', published: '2026-11-21T10:00:00+00:00', url: 'https://www.youtube.com/shorts/AAAAAAAAAAA' }, now);
    assert.deepEqual(out.map(u => u.id), ['AAAAAAAAAAA', 'BBBBBBBBBBB']);
    assert.equal(out[0].short, true);
    assert.equal(out[0].thumbnail, 'https://i.ytimg.com/vi/AAAAAAAAAAA/hqdefault.jpg');
    assert.equal(withPushedUpload(uploads, { videoId: 'CCCCCCCCCCC', published: '2025-01-01T00:00:00Z' }, now), uploads);
    assert.equal(withPushedUpload(uploads, { videoId: 'BBBBBBBBBBB', published: '2026-11-21T10:00:00Z' }, now), uploads);
    assert.equal(withPushedUpload(uploads, null, now), uploads);
});

test('FxTwitter: random 404s are retried; a real failure still fails after the attempts', async () => {
    let n = 0;
    const flaky = async () => { n++; if (n < 3) { const e = new Error('404'); e.response = { status: 404 }; throw e; } return { data: { results: [{ id: '1', text: 'hi', author: { screen_name: 'a' } }] } }; };
    const r = await fetchFxTimelineDetailed('a', 10, { get: flaky, wait: async () => {} });
    assert.equal(r.ok, true);
    assert.equal(r.attempts, 3);
    assert.equal(r.tweets.length, 1);
    let m = 0;
    const dead = async () => { m++; const e = new Error('404'); e.response = { status: 404 }; throw e; };
    const waits = [];
    const d = await fetchFxTimelineDetailed('a', 10, { get: dead, wait: async (ms) => { waits.push(ms); }, attempts: 4 });
    assert.equal(d.ok, false);
    assert.equal(d.status, 404);
    assert.equal(m, 5, '4 quick tries, then one late try because every answer was a 404');
    assert.equal(waits[3], 20_000, 'the late try waits FX_LATE_RETRY_MS');
    let x = 0;
    const five = async () => { x++; const e = new Error('503'); e.response = { status: 503 }; throw e; };
    await fetchFxTimelineDetailed('a', 10, { get: five, wait: async () => {}, attempts: 4 });
    assert.equal(x, 4, 'no late try when the failures were not all 404s');
    let y = 0;
    const lateOk = async () => { y++; if (y < 5) { const e = new Error('404'); e.response = { status: 404 }; throw e; } return { data: { results: [] } }; };
    assert.equal((await fetchFxTimelineDetailed('a', 10, { get: lateOk, wait: async () => {}, attempts: 4 })).ok, true, 'the late try can still succeed');
    let k = 0;
    const forbidden = async () => { k++; const e = new Error('403'); e.response = { status: 403 }; throw e; };
    assert.equal((await fetchFxTimelineDetailed('a', 10, { get: forbidden, wait: async () => {} })).ok, false);
    assert.equal(k, 1, 'not retryable');
});

test('Kick fast lane: live channels with no post up, each broadcast triggered at most once per 10 minutes', () => {
    const tracked = [{ streamer_id: 1, username: 'alpha', platform_user_id: '100' }, { streamer_id: 2, username: 'beta', platform_user_id: '200' }, { streamer_id: 3, username: 'gamma', platform_user_id: '300' }];
    const live = new Map([[100, { started_at: '2026-11-21T10:00:00Z' }], [200, { started_at: '2026-11-21T10:01:00Z' }]]);
    const keys = ['g1-kick-beta-c1', 'g1-twitch-alpha-c1'];
    const now = Date.parse('2026-11-21T10:05:00Z');
    assert.deepEqual(liveWithoutPost(tracked, live, keys, { now }).map(s => s.username), ['alpha']);
    assert.deepEqual(liveWithoutPost(tracked, live, keys, { now, platform: 'twitch' }).map(s => s.username), ['beta']);
    assert.deepEqual(liveWithoutPost(tracked, live, keys, { now: Date.parse('2026-11-21T11:00:00Z') }), [], 'older streams are left to the cycle');
    const seen = new Map();
    assert.equal(shouldTrigger(1, 'x', 1_000_000, seen), true);
    assert.equal(shouldTrigger(1, 'x', 1_000_000 + 60_000, seen), false);
    assert.equal(shouldTrigger(1, 'y', 1_000_000 + 60_000, seen), true, 'a new broadcast');
    assert.equal(shouldTrigger(1, 'x', 1_000_000 + 11 * 60_000, seen), true);
});

test('TikTok sources: one per account with all its subscriptions', () => {
    const src = groupTikTokSources([{ streamer_id: 7, username: 'k', guild_id: 'a' }, { streamer_id: 7, username: 'k', guild_id: 'b' }, { streamer_id: 8, username: 'm', guild_id: 'a' }]);
    assert.equal(src.length, 2);
    assert.equal(src[0].key, 'tiktok:7');
    assert.equal(src[0].subscriptions.length, 2);
    assert.ok(TIKTOK_INTERVALS.min < TIKTOK_INTERVALS.base);
});

test('interaction timer: the first answer records created -> ack; later answers and the call itself are unchanged', async () => {
    _resetPerf();
    takeMinute();
    let t = 10_000;
    const calls = [];
    const i = {
        createdTimestamp: 9_000,
        isChatInputCommand: () => true,
        deferReply(opts) { calls.push(['defer', opts]); return Promise.resolve('d'); },
        reply(opts) { calls.push(['reply', opts]); return 'r'; },
    };
    instrumentInteraction(i, () => t);
    instrumentInteraction(i, () => t); // idempotent
    assert.equal(await i.deferReply({ ephemeral: true }), 'd');
    t = 20_000;
    assert.equal(i.reply('x'), 'r');
    assert.deepEqual(calls, [['defer', { ephemeral: true }], ['reply', 'x']]);
    recordAck(2600, 'slash');
    const m = takeMinute();
    assert.equal(m.cmd_n, 2);
    assert.equal(m.ack_p50_ms, 1000);
    assert.equal(m.slow_acks, 1);
    assert.equal(takeMinute().cmd_n, 0, 'counters reset each minute');
});

test('custom-bot guild check: cached for 30 s, misses on error, invalidated on demand', async () => {
    invalidateGuildMappingCache();
    let q = 0;
    const db = { execute: async () => { q++; return [[{ bot_id: '1' }]]; } };
    assert.equal(await shouldIgnoreGuild('g', { db, now: 0 }), true);
    assert.equal(await shouldIgnoreGuild('g', { db, now: 10_000 }), true);
    assert.equal(q, 1);
    assert.equal(await shouldIgnoreGuild('g', { db, now: 31_000 }), true);
    assert.equal(q, 2);
    invalidateGuildMappingCache('g');
    const db2 = { execute: async () => [[]] };
    assert.equal(await shouldIgnoreGuild('g', { db: db2, now: 31_500 }), false);
    const broken = { execute: async () => { throw new Error('down'); } };
    invalidateGuildMappingCache();
    assert.equal(await shouldIgnoreGuild('h', { db: broken, now: 0 }), false);
    assert.equal(await shouldIgnoreGuild('h', { db, now: 1 }), true, 'an error is not cached');
    assert.equal(await shouldIgnoreGuild(null), false);
    invalidateGuildMappingCache();
});

test('Twitch safety net: batches of 100 ids; a fresh stream with no post is announced once', async () => {
    const urls = streamsUrls(Array.from({ length: 250 }, (_, i) => i + 1));
    assert.equal(urls.length, 3);
    assert.equal(new URL(urls[0]).searchParams.getAll('user_id').length, 100);
    assert.equal(new URL(urls[2]).searchParams.getAll('user_id').length, 50);
    const started = new Date(Date.now() - 60_000).toISOString();
    const announced = [];
    const d = {
        pool: { execute: async () => [[{ streamer_id: 41, username: 'fresh', platform_user_id: '9001' }, { streamer_id: 42, username: 'posted', platform_user_id: '9002' }]] },
        checkStreamerNow: async (id, o) => { announced.push([id, o.forceLive]); },
        getLiveAnnouncements: () => new Map([['g-twitch-posted-c', {}]]),
        getAccessToken: async () => 't',
    };
    const fetchImpl = async () => ({ ok: true, json: async () => ({ data: [{ user_id: '9001', type: 'live', started_at: started }, { user_id: '9002', type: 'live', started_at: started }] }) });
    await twitchFastLaneTick(d, fetchImpl);
    await twitchFastLaneTick(d, fetchImpl); // the next pass a minute later does not ask again
    assert.deepEqual(announced, [[41, true]]);
});

test('Kick webhook: a tracked channel going live is announced at once; untracked and repeats are not', async () => {
    const calls = [];
    const d = {
        pool: { execute: async (sql, a) => [a[0] === '100' ? [{ streamer_id: 5, username: 'alpha' }] : []] },
        checkStreamerNow: async (id, o) => { calls.push([id, !!o?.forceLive]); },
    };
    const ev = { broadcaster: { user_id: 100 }, is_live: true, started_at: '2026-11-21T10:00:00Z' };
    assert.equal(await onKickLiveStatus(ev, d), 'announced');
    assert.equal(await onKickLiveStatus(ev, d), 'repeat');
    assert.equal(await onKickLiveStatus({ broadcaster: { user_id: 999 }, is_live: true }, d), 'untracked');
    assert.equal(await onKickLiveStatus({ broadcaster: { user_id: 100 }, is_live: false }, d), 'offline_checked');
    assert.deepEqual(calls, [[5, true], [5, false]]);
});
