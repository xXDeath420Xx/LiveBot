/*
 * Privacy retention (migration 497): activity statistics are kept 180 days (message_stats) and voice sessions 365 days
 * (voice_activity), but all-time totals survive: the sweep adds expired rows into member_activity_totals in the same
 * transaction that deletes them (jobs/retention-sweeper.js ROLLUPS). DB test (tests/ci-db-list.txt): throwaway source
 * tables and synthetic guild ids, cleaned up afterwards.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const pool = (await import('../utils/db.js')).default;
const { sweepTable, ROLLUPS } = await import('../jobs/retention-sweeper.js');
const GUILD = `99${crypto.randomInt(1e9, 9e9)}000000`;

test.after(async () => {
    await pool.query('DELETE FROM member_activity_totals WHERE guild_id = ?', [GUILD]).catch(() => {});
    await pool.end().catch(() => {});
});

test('policy rows from migration 497', async () => {
    const [rows] = await pool.query(
        "SELECT table_name, timestamp_column, retain_days, enabled FROM data_retention_policy WHERE table_name IN ('message_stats', 'voice_activity', 'member_activity', 'tokes_session_logs', 'twitch_ai_mod_queue', 'twitch_chat_notifications', 'twitch_chatter_sightings', 'link_policy_decisions') ORDER BY table_name");
    const by = Object.fromEntries(rows.map((r) => [r.table_name, [r.timestamp_column, Number(r.retain_days), Number(r.enabled)]]));
    assert.deepEqual(by.message_stats, ['stat_date', 180, 1]);
    assert.deepEqual(by.voice_activity, ['joined_at', 365, 1]);
    assert.deepEqual(by.member_activity, ['updated_at', 365, 1]);
    assert.deepEqual(by.tokes_session_logs, ['created_at', 30, 1]);
    assert.deepEqual(by.twitch_ai_mod_queue, ['created_at', 90, 1]);
    assert.deepEqual(by.twitch_chat_notifications, ['occurred_at', 90, 1]);
    assert.deepEqual(by.twitch_chatter_sightings, ['last_seen_at', 90, 1]);
    assert.deepEqual(by.link_policy_decisions, ['created_at', 90, 1]);
    assert.ok(ROLLUPS.message_stats && ROLLUPS.voice_activity);
});

test('message_stats: expired rows are added to the totals and deleted; recent rows stay; a second run adds nothing', async () => {
    const t = `rr_ms_${crypto.randomBytes(4).toString('hex')}`;
    const [[{ schema }]] = await pool.query('SELECT DATABASE() AS `schema`');
    await pool.query(`CREATE TABLE \`${t}\` LIKE message_stats`);
    try {
        await pool.query(`INSERT INTO \`${t}\` (guild_id, channel_id, user_id, message_count, character_count, word_count, stat_date) VALUES
            (?, 'c1', 'u1', 10, 100, 20, CURDATE() - INTERVAL 300 DAY),
            (?, 'c2', 'u1', 5, 50, 10, CURDATE() - INTERVAL 200 DAY),
            (?, 'c1', 'u2', 7, 70, 14, CURDATE() - INTERVAL 250 DAY),
            (?, 'c1', 'u1', 3, 30, 6, CURDATE() - INTERVAL 10 DAY)`, [GUILD, GUILD, GUILD, GUILD]);
        const r = await sweepTable(schema, { table_name: t, timestamp_column: 'stat_date', retain_days: 180, rollupTable: 'message_stats' });
        assert.equal(r.deleted, 3);
        const [left] = await pool.query(`SELECT user_id, message_count FROM \`${t}\``);
        assert.deepEqual(left.map((x) => [x.user_id, x.message_count]), [['u1', 3]]);
        const [tot] = await pool.query('SELECT user_id, messages, characters, words FROM member_activity_totals WHERE guild_id = ? ORDER BY user_id', [GUILD]);
        assert.deepEqual(tot.map((x) => [x.user_id, Number(x.messages), Number(x.characters), Number(x.words)]), [['u1', 15, 150, 30], ['u2', 7, 70, 14]]);
        const again = await sweepTable(schema, { table_name: t, timestamp_column: 'stat_date', retain_days: 180, rollupTable: 'message_stats' });
        assert.equal(again.deleted, 0);
        const [[u1]] = await pool.query("SELECT messages FROM member_activity_totals WHERE guild_id = ? AND user_id = 'u1'", [GUILD]);
        assert.equal(Number(u1.messages), 15, 'not added twice');
    } finally {
        await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    }
});

test('voice_activity: expired sessions roll up into voice seconds and sessions; rows with no member are just deleted', async () => {
    const t = `rr_va_${crypto.randomBytes(4).toString('hex')}`;
    const [[{ schema }]] = await pool.query('SELECT DATABASE() AS `schema`');
    await pool.query(`CREATE TABLE \`${t}\` LIKE voice_activity`);
    try {
        await pool.query(`INSERT INTO \`${t}\` (guild_id, user_id, channel_id, joined_at, left_at, duration) VALUES
            (?, 'u1', 'v1', NOW() - INTERVAL 400 DAY, NOW() - INTERVAL 400 DAY, 600),
            (?, 'u1', 'v1', NOW() - INTERVAL 380 DAY, NOW() - INTERVAL 380 DAY, 300),
            (?, NULL, 'v1', NOW() - INTERVAL 390 DAY, NULL, 100),
            (?, 'u1', 'v1', NOW() - INTERVAL 5 DAY, NOW() - INTERVAL 5 DAY, 60)`, [GUILD, GUILD, GUILD, GUILD]);
        const r = await sweepTable(schema, { table_name: t, timestamp_column: 'joined_at', retain_days: 365, rollupTable: 'voice_activity' });
        assert.equal(r.deleted, 3);
        const [[tot]] = await pool.query("SELECT voice_seconds, voice_sessions FROM member_activity_totals WHERE guild_id = ? AND user_id = 'u1'", [GUILD]);
        assert.deepEqual([Number(tot.voice_seconds), Number(tot.voice_sessions)], [900, 2]);
    } finally {
        await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    }
});

test('stat roles read all-time totals: the window plus the rollup', async () => {
    const { paramsFor } = await import('../core/statrole-manager.js');
    assert.deepEqual(paramsFor('SELECT ? + ? + ? + ?', ['g', 'u']), ['g', 'u', 'g', 'u']);
    assert.deepEqual(paramsFor('SELECT ? + ?', ['g', 'u']), ['g', 'u']);
});
