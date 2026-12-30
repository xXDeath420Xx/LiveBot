/**
 * Wave 581 — Time in voice is no longer lost at a restart (core/voice-activity-manager.js).
 *
 *   voice_open_visits   one row per member who is in voice right now: the channel and since when. last_seen_at is refreshed
 *                       every few minutes, so after a restart a visit that ended meanwhile counts up to then. The row is
 *                       deleted when they leave (the finished visit goes to voice_activity, as before), so the table only
 *                       holds people in voice. The same shape and rules as level_voice_sessions (migration 440), which
 *                       exists only for servers with voice XP on.
 *                       Rows not refreshed for 7 days are deleted (data_retention_policy): a bot that left meanwhile.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS voice_open_visits (
            guild_id     VARCHAR(20) NOT NULL,
            user_id      VARCHAR(20) NOT NULL,
            channel_id   VARCHAR(20) NOT NULL,
            started_at   DATETIME    NOT NULL,
            last_seen_at DATETIME    NOT NULL,
            PRIMARY KEY (guild_id, user_id),
            KEY idx_user (user_id),
            KEY idx_last_seen (last_seen_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('voice_open_visits', 'last_seen_at', 7, 1, 'Who is in voice right now; a row goes when they leave, this catches leftovers')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS voice_open_visits');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'voice_open_visits'").catch(() => {});
}

export default { up, down };
