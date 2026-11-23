// Kick go-live fast lane fix (2026-11-21): legacy channel ids in streamers.platform_user_id made the deprecated
// /livestreams batch answer 500 on every pass. Ids are now checked against slugs, the batch uses /channels,
// and failures back off.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    planIdRepairs, repairKickIds, fastLaneTick, runFastLane, backoffMs, ensureLiveSubscriptions,
    onKickLiveStatus, _resetFastLane, staleLiveSubs,
} from '../core/feeds/kick-live-push.js';
import { reportFail, reportOk, evaluate, snapshot, restoreDown, tick, _reset as resetHealth } from '../core/feeds/feed-health.js';

function fakeDeps({ streamers, bySlug, live = new Map(), failBatch = false, protectedIds = [] }) {
    const calls = { batches: [], slugs: [], announced: [], updates: [] };
    const pool = {
        async execute(sql, args = []) {
            if (/^UPDATE streamers SET platform_user_id/.test(sql.trim())) {
                const [to, id, from] = args;
                const row = streamers.find(s => s.streamer_id === id && String(s.platform_user_id) === String(from));
                if (row) { row.platform_user_id = to; calls.updates.push({ id, from, to }); }
                return [{ affectedRows: row ? 1 : 0 }];
            }
            if (/JOIN subscriptions/.test(sql)) return [streamers.filter(s => /^[0-9]+$/.test(String(s.platform_user_id))).map(s => ({ ...s }))];
            if (/platform_user_id = \?/.test(sql)) return [streamers.filter(s => String(s.platform_user_id) === String(args[0])).slice(0, 1)];
            if (/FROM streamers WHERE platform = 'kick'/.test(sql)) return [streamers.map(s => ({ ...s }))];
            if (/FROM (stream_platform_accounts|tokes_channels)/.test(sql)) return [protectedIds.map(id => ({ id }))];
            throw new Error(`unexpected SQL: ${sql}`);
        },
    };
    const kick = {
        async broadcasterIdsBySlug(slugs) {
            calls.slugs.push(slugs);
            return new Map(slugs.map(s => [s.toLowerCase(), bySlug[s.toLowerCase()]]).filter(([, v]) => v != null));
        },
        async batchCheckLiveStreamers(ids, opts) {
            assert.equal(opts?.throwOnError, true);
            assert.ok(ids.length <= 50, 'documented limit: 50 ids per call');
            calls.batches.push(ids);
            if (failBatch) throw new Error('Request failed with status code 500');
            return new Map(ids.filter(i => live.has(i)).map(i => [i, live.get(i)]));
        },
        async getAccessToken() { return 'token'; },
    };
    return {
        calls,
        d: {
            pool, kick,
            checkStreamerNow: async (id, o) => { calls.announced.push([id, o]); },
            getLiveAnnouncements: () => new Map(),
        },
    };
}

test('planIdRepairs: wrong ids are fixed from the slug; unknown slugs and taken ids stay unresolved', () => {
    const rows = [
        { streamer_id: 1, username: 'Good', platform_user_id: '10' },
        { streamer_id: 2, username: 'legacy', platform_user_id: '7685516' },
        { streamer_id: 3, username: 'gone', platform_user_id: '27580712' },
        { streamer_id: 4, username: 'dupe', platform_user_id: '555' },
    ];
    const bySlug = new Map([['good', 10], ['legacy', 8436915], ['dupe', 10]]);
    const { fixes, unresolved } = planIdRepairs(rows, bySlug);
    assert.deepEqual(fixes, [{ streamer_id: 2, username: 'legacy', from: '7685516', to: '8436915' }]);
    assert.deepEqual(unresolved.map(u => [u.streamer_id, u.reason]), [[3, 'slug unknown to Kick'], [4, 'id 10 is on streamer 1']]);
});

test('backoff: 0 when healthy, doubles per failure, capped at 10 minutes', () => {
    assert.equal(backoffMs(0, 20_000), 0);
    assert.equal(backoffMs(1, 20_000), 40_000);
    assert.equal(backoffMs(2, 20_000), 80_000);
    assert.equal(backoffMs(30, 20_000), 10 * 60_000);
});

test('fast lane: ids are repaired first, an unconfirmed id is never batched, the corrected channel is announced', async () => {
    _resetFastLane();
    const now = new Date().toISOString();
    const streamers = [
        { streamer_id: 6615, username: 'brooklynx5tar', platform_user_id: '7685516' }, // legacy channel id
        { streamer_id: 6646, username: 'LoneWolf2003', platform_user_id: '27580712' },  // slug gone; id is someone else
        { streamer_id: 7000, username: 'fine', platform_user_id: '42' },
    ];
    const { d, calls } = fakeDeps({ streamers, bySlug: { brooklynx5tar: 8436915, fine: 42 }, live: new Map([[8436915, { started_at: now }], [27580712, { started_at: now }]]) });
    const due = await fastLaneTick(d);
    assert.deepEqual(calls.updates, [{ id: 6615, from: '7685516', to: '8436915' }]);
    assert.deepEqual(calls.batches, [[8436915, 42]], 'the unconfirmed id 27580712 is left out');
    assert.deepEqual(due.map(s => s.username), ['brooklynx5tar']);
    assert.deepEqual(calls.announced, [[6615, { forceLive: true }]]);
    // a webhook for the unconfirmed id (another broadcaster) is ignored
    assert.equal(await onKickLiveStatus({ broadcaster: { user_id: 27580712 }, is_live: true }, d), 'unverified');
    // the id check is not repeated every pass
    await fastLaneTick(d);
    assert.equal(calls.slugs.length, 1);
});

test('fast lane: failures back off and stay out of the down alert for an hour; success resets', async () => {
    _resetFastLane();
    resetHealth();
    const t0 = 1_000_000;
    const boom = async () => { throw new Error('Request failed with status code 500'); };
    assert.equal(await runFastLane(t0, boom), 'failed');
    assert.equal(await runFastLane(t0 + 20_000, boom), 'waiting', 'inside the 40 s backoff');
    assert.equal(await runFastLane(t0 + 41_000, boom), 'failed');
    assert.equal(await runFastLane(t0 + 41_000 + 79_000, boom), 'waiting');
    assert.equal(await runFastLane(t0 + 41_000 + 81_000, boom), 'failed');
    const src = snapshot().find(s => s.key === 'kick:api');
    assert.equal(src.fails, 3);
    assert.equal(src.downAfterMs, 60 * 60_000);
    assert.deepEqual(evaluate([src], src.firstFail + 30 * 60_000), [], 'not down at 30 min (Kick default would be 15)');
    assert.equal(evaluate([src], src.firstFail + 61 * 60_000)[0]?.type, 'down');
    assert.equal(await runFastLane(t0 + 10 * 3600_000, async () => {}), 'ok');
    assert.equal(await runFastLane(t0 + 10 * 3600_000 + 1, async () => {}), 'ok', 'no backoff after a good pass');
    resetHealth();
});

test('feed health: a source without an override keeps the per-platform limit', () => {
    resetHealth();
    const s = reportFail('kick:x', 'e', { platform: 'kick' }, 0);
    reportFail('kick:x', 'e', {}, 1); reportFail('kick:x', 'e', {}, 2);
    assert.equal(evaluate([s], 16 * 60_000)[0]?.type, 'down');
    resetHealth();
});

test('planIdRepairs: a signed-in / chat-bot id whose slug Kick no longer knows is a rename, not a bad id', () => {
    const rows = [{ streamer_id: 6630, username: 'iamthedabsrandy', platform_user_id: '31564961' }];
    assert.equal(planIdRepairs(rows, new Map()).unresolved.length, 1);
    assert.deepEqual(planIdRepairs(rows, new Map(), new Set(['31564961'])), { fixes: [], unresolved: [] });
});

test('staleLiveSubs: only lone live-status subs on ids no streamer holds, never chat-bot or signed-in channels', () => {
    const subs = [
        { id: 'a', event: 'livestream.status.updated', broadcaster_user_id: 7685516 },   // legacy id, nobody holds it
        { id: 'b', event: 'livestream.status.updated', broadcaster_user_id: 8436915 },   // a streamer's current id
        { id: 'c', event: 'livestream.status.updated', broadcaster_user_id: 555 },       // full event set (chat bot)
        { id: 'd', event: 'chat.message.sent', broadcaster_user_id: 555 },
        { id: 'e', event: 'livestream.status.updated', broadcaster_user_id: 31564961 },  // signed-in channel
    ];
    assert.deepEqual(staleLiveSubs(subs, new Set(['8436915']), new Set(['31564961'])), ['a']);
});

test('subscriptions: stale ids are found from the database after a restart; chat-bot channels are left alone', async () => {
    _resetFastLane(); // a fresh process: nothing in memory about which ids were replaced
    const streamers = [
        { streamer_id: 6615, username: 'brooklynx5tar', platform_user_id: '8436915' },
        { streamer_id: 6630, username: 'iamthedabsrandy', platform_user_id: '31564961' },
    ];
    const { d } = fakeDeps({ streamers, bySlug: { brooklynx5tar: 8436915 }, protectedIds: ['31564961', '2031209'] });
    const reqs = [];
    const fetchImpl = async (url, opts = {}) => {
        const method = opts.method || 'GET';
        reqs.push([method, url, opts.body ? JSON.parse(opts.body) : null]);
        if (method === 'GET') {
            return { ok: true, status: 200, json: async () => ({ data: [
                { id: 'old-1', event: 'livestream.status.updated', broadcaster_user_id: 7685516 },
                { id: 'old-2', event: 'livestream.status.updated', broadcaster_user_id: 37997181 },
                { id: 'good', event: 'livestream.status.updated', broadcaster_user_id: 8436915 },
                { id: 'bot-chat', event: 'chat.message.sent', broadcaster_user_id: 2031209 },
                { id: 'bot-live', event: 'livestream.status.updated', broadcaster_user_id: 2031209 },
                { id: 'renamed-chat', event: 'chat.message.sent', broadcaster_user_id: 31564961 },
            ] }) };
        }
        if (method === 'DELETE') return { ok: true, status: 204, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ data: [{ subscription_id: 'new' }] }) };
    };
    await repairKickIds(d);
    const out = await ensureLiveSubscriptions({ d, fetchImpl });
    const del = reqs.filter(r => r[0] === 'DELETE');
    assert.equal(del.length, 1);
    assert.deepEqual(new URL(del[0][1]).searchParams.getAll('id'), ['old-1', 'old-2']);
    assert.equal(out.removed, 2);
    assert.deepEqual(reqs.filter(r => r[0] === 'POST').map(p => p[2].broadcaster_user_id), [31564961],
        'the renamed signed-in channel stays tracked and gets its live-status subscription back');
    assert.equal(out.already, 1);
});

test('feed health: a source down before a restart logs "recovered" on its first good check, and does not re-alert while still failing', async () => {
    resetHealth();
    const now = Date.now();
    const row = { source_key: 'kick:api', platform: 'kick', label: 'Kick API (fast lane)', last_ok_ms: null, last_fail_ms: now - 30_000,
        consecutive_failures: 47, last_error: '500', down_since_ms: now - 600_000 };
    const db = { async execute(sql) { return /SELECT/.test(sql) ? [[row, { ...row, source_key: 'old:gone', last_fail_ms: now - 7 * 3600_000 }]] : [{}]; } };
    assert.equal(await restoreDown(db, now), 1, 'rows not seen for 6 h are dropped');
    const s = snapshot().find(x => x.key === 'kick:api');
    assert.equal(s.down, true);
    const st = reportFail('kick:api', '500', {}, now); // still failing after the restart (returns the live state)
    assert.deepEqual(evaluate([st], now), [], 'still failing: no second "down"');
    reportOk('kick:api', {}, now + 1000);
    const t = evaluate([st], now + 2000);
    assert.equal(t[0]?.type, 'recovered');
    assert.ok(t[0].downFor >= 600_000);
    resetHealth();
});

test('feed health: tick() writes the recovered line through the logger', async () => {
    resetHealth();
    const now = Date.now();
    const db = { async execute(sql) { return /SELECT/.test(sql) ? [[{ source_key: 'x:y', platform: 'kick', label: 'X', last_ok_ms: null, last_fail_ms: now, consecutive_failures: 5, last_error: 'e', down_since_ms: now - 60_000 }]] : [{}]; } };
    await restoreDown(db, now);
    reportOk('x:y', {}, now);
    const { default: logger } = await import('../utils/logger.js');
    const seen = [];
    const orig = logger.warn;
    logger.warn = (msg, ...rest) => { seen.push(String(msg)); return orig.call(logger, msg, ...rest); };
    try { await tick(db, now + 1000); } finally { logger.warn = orig; }
    assert.ok(seen.some(m => m.includes('[FeedHealth] Source recovered: X')), seen.join('\n'));
    resetHealth();
});
