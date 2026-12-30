/*
 * Migration 780 (2026-12-29): how long our own pages and requests take, per address pattern and day (core/page-times.js).
 *
 *   page_times   one row per day (UTC) and pattern, for all servers together: how many answers, how long in all and at the
 *                longest, how many took over 1 and over 3 seconds. No server, no person, no address as it was asked for.
 *
 * Kept 90 days (jobs/retention-sweeper.js). Until it has run, the counts stay in memory. Safe to re-run.
 */
export const RETENTION_ROWS = Object.freeze([
    ['page_times', 'day', 90, 'How long our own pages take, per address pattern and day: 90 days (780).'],
]);

export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS page_times (
            day DATE NOT NULL,
            route VARCHAR(190) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
            requests INT UNSIGNED NOT NULL,
            total_ms BIGINT UNSIGNED NOT NULL,
            max_ms INT UNSIGNED NOT NULL,
            slow INT UNSIGNED NOT NULL,
            very_slow INT UNSIGNED NOT NULL,
            PRIMARY KEY (day, route)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    for (const row of RETENTION_ROWS) {
        await db.query('INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)', row);
    }
}

export async function down(db) {
    for (const [table] of RETENTION_ROWS) await db.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    await db.query('DROP TABLE IF EXISTS page_times');
}

export default { up, down, RETENTION_ROWS };
