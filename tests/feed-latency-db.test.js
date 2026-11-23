import './fixtures/test-log-dir.js';
/*
 * The feed ledger's SQL against real MariaDB (migration 487): claim, second claim refused, send, duplicate text,
 * release and retry, a go-live row, feed health persistence and the push-state store. Rows use platform 'test'
 * and are removed afterwards.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { claimPost, markSent, releaseClaim, knownIds, recordGoLive, contentHash } from '../core/feeds/latency-ledger.js';
import { reportFail, reportOk, tick, _reset } from '../core/feeds/feed-health.js';
import { dbState } from '../core/feeds/bluesky-jetstream.js';

const P = 'test';
const cleanup = async () => {
    await pool.query("DELETE FROM feed_latency_ledger WHERE platform IN ('test', 'testlive')");
    await pool.query("DELETE FROM feed_source_health WHERE source_key LIKE 'test:%'");
    await pool.query("DELETE FROM feed_push_state WHERE k LIKE 'test:%'");
};

test.before(cleanup);
test.after(async () => { await cleanup(); _reset(); await pool.end(); });

test('claim, refuse the second, send, duplicate text, release and retry', async () => {
    const now = Date.now();
    const text = 'Going live in five minutes, come hang out';
    const a = await claimPost({ platform: P, sourceId: '1001', channelId: '42', guildId: '7', feedId: 3, publishedAt: now - 60_000, detectedAt: now - 2000, contentHash: contentHash(text) });
    assert.equal(a.ok, true);
    assert.ok(a.ref);
    assert.equal((await claimPost({ platform: P, sourceId: '1001', channelId: '42' })).reason, 'already posted');
    const lat = await markSent(a.ref, { sentAt: now });
    assert.deepEqual(lat, { detect_ms: 58_000, send_ms: 2000, total_ms: 60_000 });
    const [[row]] = await pool.query("SELECT status, total_ms, detect_ms, send_ms FROM feed_latency_ledger WHERE platform = 'test' AND source_id = '1001'");
    assert.deepEqual({ ...row, total_ms: Number(row.total_ms), detect_ms: Number(row.detect_ms), send_ms: Number(row.send_ms) }, { status: 'sent', total_ms: 60_000, detect_ms: 58_000, send_ms: 2000 });
    const dup = await claimPost({ platform: P, sourceId: '1002', channelId: '42', contentHash: contentHash(text.toUpperCase()) });
    assert.equal(dup.ok, false);
    assert.match(dup.reason, /same text/);
    const b = await claimPost({ platform: P, sourceId: '1003', channelId: '42' });
    await releaseClaim(b.ref);
    assert.equal((await claimPost({ platform: P, sourceId: '1003', channelId: '42' })).ok, true);
    assert.deepEqual([...await knownIds(P, '42', ['1001', '1003', '9'])].sort(), ['1001', '1003']);
});

test('go-live rows and feed health rows', async () => {
    const started = Date.now() - 20_000;
    const lat = await recordGoLive({ platform: 'testlive', streamerId: 5, startedAt: new Date(started).toISOString(), channelId: '7', guildId: '8', detectedAt: started + 15_000, path: 'push' });
    assert.equal(lat.detect_ms, 15_000);
    const [[g]] = await pool.query("SELECT kind, status, path FROM feed_latency_ledger WHERE platform = 'testlive'");
    assert.deepEqual({ ...g }, { kind: 'live', status: 'sent', path: 'push' });
    _reset();
    reportFail('test:x', 'boom', { platform: 'twitter', label: 'X @x' });
    reportOk('test:y', { platform: 'bluesky', label: 'Jetstream' });
    await tick(pool);
    const [h] = await pool.query("SELECT source_key, consecutive_failures, last_error FROM feed_source_health WHERE source_key LIKE 'test:%' ORDER BY source_key");
    assert.deepEqual(h.map(r => ({ ...r })), [{ source_key: 'test:x', consecutive_failures: 1, last_error: 'boom' }, { source_key: 'test:y', consecutive_failures: 0, last_error: null }]);
    const st = dbState(pool);
    await st.set('test:cursor', '1795262000000000');
    await st.set('test:cursor', '1795262000500000');
    assert.equal(await st.get('test:cursor'), '1795262000500000');
});
