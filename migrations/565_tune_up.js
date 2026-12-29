/**
 * Wave 565 — Server tune-up (core/tune-up; owner request 2026-12-28). The dashboard scans a server for changes worth
 * making, each with its evidence (silent channels, empty roles, Administrator roles and what their holders used,
 * @everyone powers, verification, AutoMod, welcome screen), or builds a layout from a few answers. Before anything
 * changes it takes a server backup; afterwards an admin can undo exactly what one run changed.
 *
 *   server_tuneup_runs   one row per apply or build: who, the backup taken first (server_backups.id), and per item
 *                        what was done and the state needed to put it back (items JSON). undone_at / undo_items
 *                        record an undo. 365 days.
 * The weekly re-scan setting lives in guild_feature_config (feature 'tune_up'), which needs no migration.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS server_tuneup_runs (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            guild_id VARCHAR(20) NOT NULL,
            kind ENUM('tuneup','build') NOT NULL,
            created_by VARCHAR(20) NULL,
            backup_id INT NULL,
            items LONGTEXT NOT NULL,
            summary TEXT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            undone_at TIMESTAMP NULL,
            undone_by VARCHAR(20) NULL,
            undo_items LONGTEXT NULL,
            PRIMARY KEY (id),
            KEY idx_guild (guild_id, id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('server_tuneup_runs', 'created_at', 365, 1, 'Server tune-up runs: what was changed and how to undo it')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS server_tuneup_runs');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'server_tuneup_runs'").catch(() => {});
}

export default { up, down };
