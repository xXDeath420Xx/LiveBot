/**
 * Wave 567 — Browsers a person has signed in to the dashboard with (core/sign-ins.js), so a sign-in from a new one can be
 * told to them.
 *
 *   dashboard_devices   one row per person and browser. device_hash is the SHA-256 of the random id in the browser's
 *                       cf_device cookie; name is what the browser says it is ("Chrome on Windows").
 *                       400 days after the last sign-in (data_retention_policy), as long as the cookie lasts.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS dashboard_devices (
            user_id VARCHAR(20) NOT NULL,
            device_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
            name VARCHAR(80) NULL,
            first_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_seen TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, device_hash),
            KEY idx_last_seen (last_seen)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('dashboard_devices', 'last_seen', 400, 1, 'Browsers people signed in to the dashboard with, to tell them about a new one')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS dashboard_devices');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'dashboard_devices'").catch(() => {});
}

export default { up, down };
