/**
 * Wave 701 — XP per member and day (29 December 2026), for "This week" and "This month" on the level boards
 * (core/level-periods.js).
 *
 *   level_xp_daily   one row per server, member and day on the server's own clock: xp (messages, reactions, streams, bonuses and what
 *                    staff add) and voice_xp, which does not raise the level
 *
 * The key starts with server and day, which is how a board reads it. Kept 180 days like the other activity counts
 * (data_retention_policy); /privacy delete removes a member's rows (core/privacy-map.js). Nothing is copied into it: what somebody earned
 * per day before today is not known, so the boards go by messages until a whole week or month is counted.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export const RETENTION_ROWS = [
    ['level_xp_daily', 'day', 180, 'XP per member and day (701): 180 days, as the other activity counts.'],
];

export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS level_xp_daily (
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            day DATE NOT NULL,
            xp INT NOT NULL DEFAULT 0,
            voice_xp INT NOT NULL DEFAULT 0,
            PRIMARY KEY (guild_id, day, user_id),
            KEY idx_level_xp_daily_user (user_id),
            KEY idx_level_xp_daily_day (day)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [policy] = await pool.query(
        "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'data_retention_policy'");
    if (!policy.length) return;
    for (const [table, column, days, notes] of RETENTION_ROWS) {
        await pool.query(
            `INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
             ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column)`, [table, column, days, notes]);
    }
}

export async function down(pool) {
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'level_xp_daily'").catch(() => {});
    await pool.query('DROP TABLE IF EXISTS level_xp_daily');
}

export default { up, down, RETENTION_ROWS };
