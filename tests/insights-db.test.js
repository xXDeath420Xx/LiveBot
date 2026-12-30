import './fixtures/test-log-dir.js';
/*
 * Insight rollups and pages against real MariaDB (migration 495): fixtures in message_logs, message_revisions,
 * message_stats, member_join_history, audit_logs, phishing_detections, ai_mod_labels, name_filter_reviews,
 * ai_mod_signatures and feed_latency_ledger for two servers; the nightly job rolls them up; the loaders and the
 * /manage/:guildId/insights/data and /mod-accuracy/data routes answer with the expected numbers, scoped to one server.
 * Every fixture row is removed afterwards. Run only against a throwaway database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';
import { rollupActivityHour, rollupChannelDay, rollupWriteVolume } from '../core/insights/rollups.js';
import { runNightly } from '../jobs/metrics-rollup.js';
import { loadServerInsights, loadModAccuracy, loadGoLiveSpeed, loadTopWriters } from '../core/insights/insights-data.js';
import { checkGoLiveSpeed } from '../jobs/go-live-speed-watch.js';
import { loadPlatformMetrics } from '../dashboard/routes/platform-metrics.js';
import insightsRouter from '../dashboard/routes/features/insights.js';

const G = '100000000000493001';
const G2 = '100000000000493002';
const NOW = Date.parse('2026-11-22T12:00:00Z');
const D = '2026-11-10';   // a Tuesday
const KEY = 'a'.repeat(64);
const PLAT = ['zzt-fast', 'zzt-slow'];
const ROLLUPS = ['guild_activity_hourly', 'guild_channel_daily', 'guild_member_flow_daily', 'guild_retention_weekly', 'guild_write_volume_daily'];

async function cleanup() {
    const gs = [G, G2];
    await pool.query('DELETE FROM message_revisions WHERE guild_id IN (?)', [gs]).catch(() => {});
    for (const t of ['message_logs', 'message_stats', 'member_join_history', 'audit_logs', 'phishing_detections', 'ai_mod_labels', 'name_filter_reviews', 'guild_settings', ...ROLLUPS]) {
        await pool.query(`DELETE FROM ${t} WHERE guild_id IN (?)`, [gs]);
    }
    await pool.query("DELETE FROM ai_mod_signatures WHERE value_hash = ? AND source_guild_id = '100000000000493999'", [KEY]);
    await pool.query('DELETE FROM feed_latency_ledger WHERE platform IN (?)', [PLAT]);
    await pool.query('DELETE FROM subscriptions WHERE streamer_id IN (493001, 493002)'); await pool.query('DELETE FROM stream_uptime WHERE streamer_id IN (493001, 493002)');
    await pool.query("DELETE FROM metrics_rollup_state WHERE name IN ('insights_days', 'member_flow')");
}

async function seed() {
    const msg = (id, g, ch, at, { bot = 0, hook = null, content = 'hello' } = {}) =>
        pool.query('INSERT INTO message_logs (guild_id, channel_id, message_id, author_id, author_tag, content, `timestamp`, is_bot, webhook_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [g, ch, id, '200000000000000001', 'm', content, at, bot, hook]);
    await msg('493000000000000001', G, '300000000000000001', `${D} 14:05:00`);
    await msg('493000000000000002', G, '300000000000000001', `${D} 14:40:00`);
    await msg('493000000000000003', G, '300000000000000002', `${D} 14:59:59`, { content: 'hey there' });
    await msg('493000000000000004', G, '300000000000000001', `${D} 15:00:00`, { bot: 1 });
    await msg('493000000000000005', G, '300000000000000001', `${D} 15:10:00`, { hook: '900000000000000001' });
    await msg('493000000000000006', G2, '300000000000000009', `${D} 14:10:00`);
    const [[log]] = await pool.query("SELECT id FROM message_logs WHERE message_id = '493000000000000001'");
    await pool.query(`INSERT INTO message_revisions (message_log_id, message_id, guild_id, channel_id, author_id, version_at, content, editor_tag, captured_at)
                      VALUES (?, '493000000000000001', ?, '300000000000000001', '200000000000000001', 1, 'abc', 'e', ?)`, [log.id, G, `${D} 16:00:00`]);
    const stat = (g, ch, u, n) => pool.query('INSERT INTO message_stats (guild_id, channel_id, user_id, message_count, stat_date) VALUES (?, ?, ?, ?, ?)', [g, ch, u, n, D]);
    await stat(G, '300000000000000001', '200000000000000001', 5);
    await stat(G, '300000000000000001', '200000000000000002', 2);
    await stat(G, '300000000000000002', '200000000000000001', 1);
    await stat(G2, '300000000000000009', '200000000000000001', 4);

    // Joins: three members in the week of 5 October; one leaves after 2 days, one after 10; one joined 4 days before NOW.
    const join = (u, at) => pool.query("INSERT INTO member_join_history (guild_id, user_id, joined_at, source) VALUES (?, ?, ?, 'live')", [G, u, at]);
    await join('210000000000000001', '2026-10-05 10:00:00');
    await join('210000000000000002', '2026-10-06 10:00:00');
    await join('210000000000000004', '2026-11-18 10:00:00');
    const audit = (type, u, at, g = G) => pool.query('INSERT INTO audit_logs (guild_id, event_type, user_id, target_id, `timestamp`) VALUES (?, ?, ?, ?, ?)', [g, type, u, u, at]);
    await audit('GUILD_MEMBER_JOIN', '210000000000000001', '2026-10-05 10:02:00');   // same join, second source
    await audit('GUILD_MEMBER_JOIN', '210000000000000003', '2026-10-07 10:00:00');
    await audit('GUILD_MEMBER_LEAVE', '210000000000000002', '2026-10-08 10:00:00');
    await audit('GUILD_BAN_ADD', '210000000000000003', '2026-10-17 10:00:00');
    await audit('GUILD_MEMBER_JOIN', '210000000000000009', '2026-10-05 12:00:00', G2);

    // Moderation: an AI flag staff confirmed, a signature catch (shared) staff called fine, an automatic delete,
    // an automatic ban that was undone, and one detection in the other server.
    const det = (src, action, at, ev, g = G) => pool.query(
        "INSERT INTO phishing_detections (guild_id, user_id, channel_id, matched_domain, source, action_taken, created_at, evidence) VALUES (?, '220000000000000001', '300000000000000001', '', ?, ?, ?, ?)",
        [g, src, action, at, ev ? JSON.stringify(ev) : null]);
    const [d1] = await det('ai_moderation', 'review', '2026-11-20 10:00:00', { ai_mod: { signals: ['lure_2_groups'], key: 'b'.repeat(64) } });
    const [d2] = await det('ai_moderation', 'review', '2026-11-20 11:00:00', { ai_mod: { signals: ['signature_exact'], key: KEY } });
    await det('auto-list', 'delete', '2026-11-21 12:00:00', null);
    await det('ai_moderation', 'banned', '2026-11-21 14:00:00', { auto_escalation: { trigger: 'known', undone_by: '9' }, ai_mod: { band: 'known', key: 'c'.repeat(64) } });
    await det('ai_moderation', 'review', '2026-11-21 14:00:00', null, G2);
    await pool.query("INSERT INTO ai_mod_labels (guild_id, detection_id, detector, label, source, created_at) VALUES (?, ?, 'ai_moderation', 'confirmed', 'card', '2026-11-20 12:00:00'), (?, ?, 'ai_moderation', 'fine', 'card', '2026-11-20 12:00:00')",
        [G, d1.insertId, G, d2.insertId]);
    await pool.query("INSERT INTO ai_mod_signatures (scope_guild_id, kind, value_hash, category, source_guild_id) VALUES ('0', 'text', ?, 'scam', '100000000000493999')", [KEY]);
    await pool.query("INSERT INTO name_filter_reviews (guild_id, user_id, status, kind, found_at) VALUES (?, '230000000000000001', 'pending', 'name', '2026-11-21 00:00:00'), (?, '230000000000000002', 'overturned', 'message', '2026-11-21 00:00:00')", [G, G]);

    // Go-live posts: a fast platform and a slow one, inside the last 30 minutes of NOW, plus a backlog post.
    const live = (p, n, ms, ago) => pool.query(
        "INSERT INTO feed_latency_ledger (platform, kind, source_id, channel_id, guild_id, path, status, published_ms, sent_ms, total_ms) VALUES (?, 'live', ?, '1', ?, 'push', 'sent', ?, ?, ?)",
        [p, `s${n}`, G, NOW - ago - ms, NOW - ago, ms]);
    for (const [i, s] of [10, 12, 15, 20].entries()) await live('zzt-fast', i, s * 1000, 60_000 * (i + 1));
    for (const [i, m] of [9, 11, 30].entries()) await live('zzt-slow', 10 + i, m * 60_000, 120_000);
    await live('zzt-slow', 20, 7 * 3600_000, 120_000);

    await pool.query("INSERT INTO guild_settings (guild_id, timezone) VALUES (?, 'America/New_York')", [G]);
    // One streamer announced in two channels, live on three days; and one whose announcements ended.
    await pool.query('INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, departed_at) VALUES (?, 493001, ?, NULL), (?, 493001, ?, NULL), (?, 493002, ?, NOW())', [G, '1', G, '2', G, '1']);
    for (const d of ['2026-11-11', '2026-11-13', '2026-11-16']) await pool.query("INSERT INTO stream_uptime (streamer_id, username, platform, stream_start, stream_end) VALUES (493001, 'rowan', 'twitch', ?, ?), (493002, 'gone', 'twitch', ?, ?)", [`${d} 18:00:00`, `${d} 20:00:00`, `${d} 18:00:00`, `${d} 20:00:00`]);
}

const channels = [
    { id: '300000000000000001', name: 'general', type: 0, viewable: true, createdAt: Date.parse('2026-01-01') },
    { id: '300000000000000002', name: 'memes', type: 0, viewable: true, createdAt: Date.parse('2026-01-01') },
    { id: '300000000000000003', name: 'old-news', type: 5, viewable: true, createdAt: Date.parse('2026-01-01') },
];

test.before(async () => { await cleanup(); await seed(); });
test.after(async () => { await cleanup(); delete global.botManager; await pool.end(); });

test('day rollups: members-only hourly counts, channel counts, write volume; idempotent and scoped', async () => {
    const r = await runNightly(pool, { now: NOW });
    assert.equal(r.days, 90);
    const [[st]] = await pool.query("SELECT DATE_FORMAT(done_through, '%Y-%m-%d') AS d FROM metrics_rollup_state WHERE name = 'insights_days'");
    assert.equal(st.d, '2026-11-21');
    await rollupActivityHour(pool, D);   // a second run changes nothing
    await rollupChannelDay(pool, D);
    await rollupWriteVolume(pool, D);
    const [h] = await pool.query("SELECT guild_id, DATE_FORMAT(hour_utc, '%Y-%m-%d %H') AS h, messages FROM guild_activity_hourly WHERE guild_id IN (?, ?) ORDER BY guild_id, hour_utc", [G, G2]);
    assert.deepEqual(h.map(x => ({ ...x })), [
        { guild_id: G, h: '2026-11-10 14', messages: 3 },     // the bot and the webhook messages at 15:00 are not counted
        { guild_id: G2, h: '2026-11-10 14', messages: 1 },
    ]);
    const [c] = await pool.query('SELECT channel_id, messages FROM guild_channel_daily WHERE guild_id = ? ORDER BY channel_id', [G]);
    assert.deepEqual(c.map(x => ({ ...x })), [{ channel_id: '300000000000000001', messages: 7 }, { channel_id: '300000000000000002', messages: 1 }]);
    const [[w]] = await pool.query('SELECT log_rows, log_bytes, revision_rows, revision_bytes FROM guild_write_volume_daily WHERE guild_id = ? AND day = ?', [G, D]);
    // 5 rows (bots and webhooks are written too): 4 x "hello" + "hey there" + 5 x author tag "m"; one revision "abc" + editor "e"
    assert.deepEqual({ ...w, log_bytes: Number(w.log_bytes), revision_bytes: Number(w.revision_bytes) }, { log_rows: 5, log_bytes: 4 * 5 + 9 + 5, revision_rows: 1, revision_bytes: 4 });
});

test('member flow and retention cohorts', async () => {
    const [f] = await pool.query("SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, joins, leaves FROM guild_member_flow_daily WHERE guild_id = ? ORDER BY day", [G]);
    assert.deepEqual(f.map(x => ({ ...x })), [
        { day: '2026-10-05', joins: 1, leaves: 0 }, { day: '2026-10-06', joins: 1, leaves: 0 }, { day: '2026-10-07', joins: 1, leaves: 0 },
        { day: '2026-10-08', joins: 0, leaves: 1 }, { day: '2026-10-17', joins: 0, leaves: 1 }, { day: '2026-11-18', joins: 1, leaves: 0 },
    ]);
    const [w] = await pool.query("SELECT DATE_FORMAT(week_start, '%Y-%m-%d') AS w, joined, stayed_7d, known_7d, stayed_30d, known_30d FROM guild_retention_weekly WHERE guild_id = ? ORDER BY week_start", [G]);
    assert.deepEqual(w.map(x => ({ ...x })), [
        { w: '2026-10-05', joined: 3, stayed_7d: 2, known_7d: 3, stayed_30d: 1, known_30d: 3 },
        { w: '2026-11-16', joined: 1, stayed_7d: 0, known_7d: 0, stayed_30d: 0, known_30d: 0 },
    ]);
});

test('server insights loader: heatmap in the server timezone, channels, flow, retention', async () => {
    const d = await loadServerInsights(pool, G, { channels, tz: 'America/New_York', now: NOW });
    assert.equal(d.heatmap.total, 3);
    assert.equal(d.heatmap.grid[1][9], 3);   // Tue 14:00 UTC = Tue 09:00 in New York
    assert.equal(d.heatmap.zone, 'America/New_York');
    assert.deepEqual(d.channels.busiest.map(c => [c.name, c.messages]), [['general', 7], ['memes', 1]]);
    assert.deepEqual(d.channels.dead.map(c => c.name), ['old-news']);
    assert.equal(d.flow.length, 26);
    assert.deepEqual(d.flow.find(x => x.week === '2026-10-05'), { week: '2026-10-05', joins: 3, leaves: 1 });
    assert.equal(d.retention.length, 2);
    assert.equal(d.retentionTotals.joined, 4);
    assert.equal(d.retentionTotals.rate7, 2 / 3);
    assert.deepEqual(d.streams.rows.map(r => [r.name, r.platforms, r.streams, r.hours]), [['rowan', ['twitch'], 3, 6]], 'once, though announced in two channels; the ended one is left out');
    const other = await loadServerInsights(pool, G2, { channels: [], tz: 'UTC', now: NOW });
    assert.deepEqual(other.streams, { rows: [], waiting: 0 });
    assert.equal(other.heatmap.total, 1);
    assert.equal(other.retention.length, 1);
});

test('moderation accuracy loader', async () => {
    const m = await loadModAccuracy(pool, G, { days: 30, now: NOW });
    assert.equal(m.totals.detections, 4);
    assert.equal(m.totals.auto, 2);
    assert.equal(m.totals.undone, 1);
    assert.equal(m.totals.precision, 0.5);
    assert.deepEqual(m.signatureFirstPost, { total: 2, shared: 1 });
    assert.equal(m.reviewQueue.pending, 1);
    assert.equal(m.reviewQueue.overturned, 1);
    assert.equal(m.raidWaves.total, 0);   // none (or no raid_waves table before migration 492)
    const other = await loadModAccuracy(pool, G2, { days: 30, now: NOW });
    assert.equal(other.totals.detections, 1);
});

test('go-live speed, the alarm, top writers and the owner console payload', async () => {
    const s = await loadGoLiveSpeed(pool, { now: NOW });
    const m30 = Object.fromEntries(s.windows.m30.filter(r => PLAT.includes(r.platform)).map(r => [r.platform, r]));
    assert.deepEqual([m30['zzt-fast'].n, m30['zzt-fast'].p50, m30['zzt-fast'].p95], [4, 12_000, 20_000]);
    assert.deepEqual([m30['zzt-slow'].n, m30['zzt-slow'].p95, m30['zzt-slow'].over], [3, 30 * 60_000, true]);   // default limit 10 min
    assert.ok(s.backlog >= 1);
    assert.equal(s.daily.find(x => x.platform === 'zzt-fast').days.length, 30);
    const lines = [];
    await checkGoLiveSpeed(pool, { now: NOW, log: { warn: (msg) => lines.push(msg) } });
    assert.ok(lines.some(l => l.startsWith('[GoLiveSpeed] p95 over threshold: zzt-slow 30m 0s')));
    assert.ok(!lines.some(l => l.includes('zzt-fast')));
    const w = await loadTopWriters(pool, { days: 30, now: NOW, names: new Map([[G, 'Fixture server']]) });
    const mine = w.top.find(t => t.guild_id === G);
    assert.equal(mine.name, 'Fixture server');
    assert.equal(mine.rows, 6);
    const p = await loadPlatformMetrics(pool, { days: 30, now: NOW });
    assert.equal(p.thresholds.twitch, 120_000);
    assert.ok(p.writers.top.length >= 2);
});

test('the routes answer JSON for the server only', async () => {
    const fakeGuild = { id: G, channels: { cache: new Map(channels.map(c => [c.id, { ...c, parentId: null, createdTimestamp: c.createdAt }])) } };
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, fakeGuild]]) } }) };
    const app = express();
    app.use(insightsRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const a = await (await fetch(`${base}/manage/${G}/insights/data`)).json();
        assert.equal(a.guildId, G);
        assert.equal(a.botSeesServer, true);
        assert.equal(a.heatmap.zone, 'America/New_York');   // from guild_settings
        // (The routes use the real clock; the dated numbers are checked through the loaders above.)
        assert.equal(a.channels.postableChannels, 3);
        assert.equal(a.flow.length, 26);
        const b = await (await fetch(`${base}/manage/${G}/mod-accuracy/data?days=180`)).json();
        assert.equal(b.days, 180);
        assert.equal(typeof b.totals.detections, 'number');
        assert.equal((await fetch(`${base}/manage/not-a-server/insights/data`)).status, 400);
    } finally { server.close(); }
});
