/*
 * Feed latency ledger and post dedupe (core/feeds/latency-ledger.js): time decoding, percentiles, and the claim ->
 * markSent / releaseClaim flow against an in-memory stand-in for feed_latency_ledger.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    twitterIdToMs, discordIdToMs, tidToMs, toMs, contentHash, percentile, summarize, latencies,
    claimPost, markSent, releaseClaim, knownIds, recordGoLive, noteLiveDetected, liveDetection, STALE_CLAIM_MS,
} from '../core/feeds/latency-ledger.js';

test('decodes tweet, Discord and AT Protocol ids to times', () => {
    // 2123588637648662648 is a real tweet id (wolfzgangz, 2026-11-19)
    const t = twitterIdToMs('2123588637648662648');
    assert.ok(t > Date.parse('2026-11-01') && t < Date.parse('2026-11-22'), new Date(t).toISOString());
    assert.equal(twitterIdToMs('12'), null);
    assert.equal(twitterIdToMs('not a number'), null);
    // the example in Discord's API reference: 175928847299117063 = 2016-04-30T11:18:25.796Z
    assert.equal(new Date(discordIdToMs('175928847299117063')).toISOString(), '2016-04-30T11:18:25.796Z');
    // a Bluesky post rkey from the same week
    const b = tidToMs('3n2svrlpr4k2h');
    assert.ok(b > Date.parse('2026-11-01') && b < Date.parse('2026-11-22'), new Date(b).toISOString());
    assert.equal(tidToMs('self'), null);
    assert.equal(toMs('2026-11-21T10:00:00Z'), Date.parse('2026-11-21T10:00:00Z'));
    assert.equal(toMs(null), null);
    assert.equal(toMs('garbage'), null);
});

test('content hash ignores case, spacing and links; short texts have none', () => {
    assert.equal(contentHash('Going LIVE now   https://twitch.tv/a'), contentHash('going live now https://twitch.tv/b'));
    assert.notEqual(contentHash('going live now'), contentHash('going live later'));
    assert.equal(contentHash('gm'), null);
});

test('percentiles and latencies', () => {
    assert.equal(percentile([5, 1, 3, 2, 4], 50), 3);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
    assert.equal(percentile([], 50), null);
    assert.deepEqual(summarize([10, 20, 30]), { n: 3, p50: 20, p95: 30, max: 30 });
    assert.deepEqual(latencies({ publishedMs: 1000, detectedMs: 4000, sentMs: 4500 }), { detect_ms: 3000, send_ms: 500, total_ms: 3500 });
    assert.deepEqual(latencies({ publishedMs: null, detectedMs: 4000, sentMs: 4500 }), { detect_ms: null, send_ms: 500, total_ms: null });
});

/** A tiny feed_latency_ledger: enough SQL shapes for claim / sent / release / known. */
function fakeDb() {
    const rows = new Map(); // key -> row
    const key = (p, s, c) => `${p}|${s}|${c}`;
    return {
        rows,
        async execute(sql, a) {
            if (sql.includes('AND content_hash = ? AND source_id <> ?')) {
                const [p, c, h, s, since] = a;
                return [[...rows.values()].filter(r => r.platform === p && r.channel_id === c && r.content_hash === h && r.source_id !== s && r.status === 'sent' && r.sent_ms > since)];
            }
            if (sql.includes('INSERT IGNORE INTO feed_latency_ledger')) {
                const live = sql.includes("'live'");
                const [p, k, s, c] = live ? [a[0], 'live', a[1], a[2]] : a;
                const kk = key(p, s, c);
                if (rows.has(kk)) return [{ affectedRows: 0 }];
                rows.set(kk, live
                    ? { platform: p, kind: 'live', source_id: s, channel_id: c, status: 'claimed', published_ms: a[5], detected_ms: a[6], claimed_ms: a[7] }
                    : { platform: p, kind: k, source_id: s, channel_id: c, content_hash: a[6], status: 'claimed', published_ms: a[8], detected_ms: a[9], claimed_ms: a[10] });
                return [{ affectedRows: 1 }];
            }
            if (sql.startsWith('UPDATE feed_latency_ledger SET claimed_ms')) {
                const [now, , , p, s, c, before] = a;
                const r = rows.get(key(p, s, c));
                if (r && r.status === 'claimed' && r.claimed_ms < before) { r.claimed_ms = now; return [{ affectedRows: 1 }]; }
                return [{ affectedRows: 0 }];
            }
            if (sql.startsWith("UPDATE feed_latency_ledger SET status = 'sent'")) {
                const [sent, msg, total, det, snd, p, s, c] = a;
                Object.assign(rows.get(key(p, s, c)) || {}, { status: 'sent', sent_ms: sent, message_id: msg, total_ms: total, detect_ms: det, send_ms: snd });
                return [{ affectedRows: 1 }];
            }
            if (sql.startsWith('DELETE FROM feed_latency_ledger')) {
                const [p, s, c] = a;
                const r = rows.get(key(p, s, c));
                if (r?.status === 'claimed') rows.delete(key(p, s, c));
                return [{ affectedRows: 1 }];
            }
            if (sql.includes('AND source_id IN (')) {
                const [p, c, ...ids] = a;
                return [[...rows.values()].filter(r => r.platform === p && r.channel_id === c && ids.includes(r.source_id))];
            }
            throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
        },
    };
}

test('a post is claimed once per channel; a second claim (another check, a restart) is refused', async () => {
    const db = fakeDb();
    const T = Date.parse('2026-11-21T10:00:00Z');
    const base = { platform: 'twitter', sourceId: '2123588637648662648', channelId: '111', guildId: '9', publishedAt: T, detectedAt: T + 4000 };
    const a = await claimPost(base, { db, now: T + 5000 });
    assert.equal(a.ok, true);
    const b = await claimPost(base, { db, now: T + 5100 });
    assert.equal(b.ok, false);
    assert.equal(b.reason, 'already posted');
    // the same post in another channel is its own row
    assert.equal((await claimPost({ ...base, channelId: '222' }, { db, now: T + 5200 })).ok, true);
    const lat = await markSent(a.ref, { db, sentAt: T + 6000 });
    assert.deepEqual(lat, { detect_ms: 4000, send_ms: 2000, total_ms: 6000 });
    assert.equal(db.rows.get('twitter|2123588637648662648|111').status, 'sent');
    assert.deepEqual([...await knownIds('twitter', '111', ['2123588637648662648', '1'], { db })], ['2123588637648662648']);
});

test('a failed send releases the claim so the next check retries it (no miss)', async () => {
    const db = fakeDb();
    const p = { platform: 'bluesky', sourceId: 'at://did:plc:x/app.bsky.feed.post/3n2svrlpr4k2h', channelId: '5' };
    const a = await claimPost(p, { db });
    await releaseClaim(a.ref, { db });
    assert.equal((await claimPost(p, { db })).ok, true);
});

test('a claim left by a process that died mid-send is taken over after the stale window', async () => {
    const db = fakeDb();
    const p = { platform: 'youtube', sourceId: 'AAAAAAAAAAA', channelId: '5' };
    await claimPost(p, { db, now: 1_000_000 });
    assert.equal((await claimPost(p, { db, now: 1_000_000 + 60_000 })).ok, false);
    assert.equal((await claimPost(p, { db, now: 1_000_000 + STALE_CLAIM_MS + 1 })).ok, true);
});

test('the same text under another id in the same channel within 10 minutes is a duplicate', async () => {
    const db = fakeDb();
    const now = Date.now();
    const h = contentHash('Live now playing Fortnite with the crew!');
    const a = await claimPost({ platform: 'twitter', sourceId: '1', channelId: '5', contentHash: h }, { db, now });
    await markSent(a.ref, { db, sentAt: now });
    const b = await claimPost({ platform: 'twitter', sourceId: '2', channelId: '5', contentHash: h }, { db, now: now + 1000 });
    assert.equal(b.ok, false);
    assert.match(b.reason, /same text as 1/);
});

test('fails open: a database error never blocks a post', async () => {
    const broken = { execute: async () => { const e = new Error('no table'); e.code = 'ER_NO_SUCH_TABLE'; throw e; } };
    const r = await claimPost({ platform: 'twitter', sourceId: '1', channelId: '5' }, { db: broken });
    assert.equal(r.ok, true);
    assert.equal(r.ref, null);
    assert.equal(await markSent(r.ref, { db: broken }), null);
    assert.deepEqual([...await knownIds('twitter', '5', ['1'], { db: broken })], []);
});

test('go-live rows: one per broadcast and channel; a stale sighting from an earlier broadcast is ignored', async () => {
    const db = fakeDb();
    const started = Date.parse('2026-11-21T05:32:57Z');
    const lat = await recordGoLive({ platform: 'twitch', streamerId: 6457, startedAt: new Date(started).toISOString(), channelId: '7', guildId: '8',
        messageId: null, detectedAt: started + 17_000, path: 'push' }, { db });
    assert.equal(lat.detect_ms, 17_000);
    assert.ok(db.rows.has(`twitch|6457:${Math.floor(started / 1000)}|7`));
    noteLiveDetected('kick', 'Someone', 'poll', 1000);
    noteLiveDetected('kick', 'someone', 'poll', 2000); // first sighting kept
    assert.equal(liveDetection('kick', 'SOMEONE', 3000).at, 1000);
    noteLiveDetected('kick', 'someone', 'push', 2500, { override: true });
    assert.equal(liveDetection('kick', 'someone', 3000).path, 'push');
});
