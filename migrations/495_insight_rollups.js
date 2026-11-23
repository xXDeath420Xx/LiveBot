/**
 * Migration 495 (2026-11-22): nightly rollups for the Server insights page, Moderation accuracy and the owner
 * console's write-volume table (core/insights/rollups.js, jobs/metrics-rollup.js).
 *
 *   guild_activity_hourly     messages per server per UTC hour (from message_logs: members only, no bots or
 *                             webhooks; members who turned message logging off with /privacy are not in message_logs)
 *   guild_channel_daily       messages per server, channel and day (from message_stats, every member, no member id)
 *   guild_member_flow_daily   distinct members who joined / left per server and day (member_join_history + the audit
 *                             log's join, leave, kick and ban rows)
 *   guild_retention_weekly    per server and join week (Monday, UTC): joined, and how many stayed 7 / 30 days
 *   guild_write_volume_daily  rows and text bytes written to message_logs and message_revisions per server and day
 *   metrics_rollup_state      how far each rollup has run
 *
 * No member ids anywhere: counts only, so nothing here is personal data and /privacy has nothing to export or delete.
 * Kept 400 days (data_retention_policy). Safe to re-run. Run: npm run migrate -- 495_insight_rollups.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export const DDL = [
    `CREATE TABLE IF NOT EXISTS guild_activity_hourly (
        guild_id VARCHAR(20) NOT NULL,
        hour_utc DATETIME NOT NULL,
        messages INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, hour_utc),
        KEY idx_hour (hour_utc)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS guild_channel_daily (
        guild_id VARCHAR(20) NOT NULL,
        day DATE NOT NULL,
        channel_id VARCHAR(20) NOT NULL,
        messages INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, day, channel_id),
        KEY idx_day (day)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS guild_member_flow_daily (
        guild_id VARCHAR(20) NOT NULL,
        day DATE NOT NULL,
        joins INT UNSIGNED NOT NULL DEFAULT 0,
        leaves INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, day),
        KEY idx_day (day)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS guild_retention_weekly (
        guild_id VARCHAR(20) NOT NULL,
        week_start DATE NOT NULL,
        joined INT UNSIGNED NOT NULL DEFAULT 0,
        stayed_7d INT UNSIGNED NOT NULL DEFAULT 0,
        known_7d INT UNSIGNED NOT NULL DEFAULT 0,
        stayed_30d INT UNSIGNED NOT NULL DEFAULT 0,
        known_30d INT UNSIGNED NOT NULL DEFAULT 0,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, week_start),
        KEY idx_week (week_start)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS guild_write_volume_daily (
        day DATE NOT NULL,
        guild_id VARCHAR(20) NOT NULL,
        log_rows INT UNSIGNED NOT NULL DEFAULT 0,
        log_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
        revision_rows INT UNSIGNED NOT NULL DEFAULT 0,
        revision_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (day, guild_id),
        KEY idx_guild_day (guild_id, day)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS metrics_rollup_state (
        name VARCHAR(40) NOT NULL,
        done_through DATE DEFAULT NULL,
        last_run_at TIMESTAMP NULL DEFAULT NULL,
        last_note VARCHAR(200) DEFAULT NULL,
        PRIMARY KEY (name)
    ) ${TAIL}`,
];

const RETENTION = [
    ['guild_activity_hourly', 'hour_utc', 400, 'Insights heatmap rollup (migration 495): counts only, 400 days.'],
    ['guild_channel_daily', 'day', 400, 'Insights channel rollup (migration 495): counts only, 400 days.'],
    ['guild_member_flow_daily', 'day', 400, 'Insights joins/leaves rollup (migration 495): counts only, 400 days.'],
    ['guild_retention_weekly', 'week_start', 400, 'Insights retention cohorts (migration 495): counts only, 400 days.'],
    ['guild_write_volume_daily', 'day', 400, 'Message-store write volume per server (migration 495): 400 days.'],
];

export async function up(pool) {
    for (const sql of DDL) await pool.query(sql);
    for (const [table, column, days, notes] of RETENTION) {
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
}

export async function down(pool) {
    for (const [table] of RETENTION) await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    for (const t of ['guild_activity_hourly', 'guild_channel_daily', 'guild_member_flow_daily', 'guild_retention_weekly', 'guild_write_volume_daily', 'metrics_rollup_state']) {
        await pool.query(`DROP TABLE IF EXISTS ${t}`);
    }
}
