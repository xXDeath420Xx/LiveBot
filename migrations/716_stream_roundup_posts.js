/**
 * Wave 716: the monthly round-up of the streamers a server follows (core/stream-roundup.js).
 *
 *   stream_roundup_posts   one row per server and month ('2026-12'), taken before posting, so a month is posted once even
 *                          when two processes look at the same time. message_id stays empty for a month that was skipped:
 *                          no streams, or the round-up was switched on after that month's post was due. No people in it.
 *                          730 days (data_retention_policy).
 *
 * The settings are the `stream-roundup` spec in guild_feature_config, off by default. Nothing is posted by this migration.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS stream_roundup_posts (
            guild_id VARCHAR(20) NOT NULL,
            month CHAR(7) NOT NULL,
            channel_id VARCHAR(20) NULL,
            message_id VARCHAR(20) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, month),
            KEY idx_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('stream_roundup_posts', 'created_at', 730, 1, 'Which months of the stream round-up a server has had')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS stream_roundup_posts');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'stream_roundup_posts'").catch(() => {});
}

export default { up, down };
