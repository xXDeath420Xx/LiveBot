/**
 * Wave 566 — Dashboard change history (core/dashboard-changes.js). Every successful save on a server's dashboard:
 * who made it, when, on which page, and what it changed. Saves through the generic settings API
 * (/api/guilds/:id/feature-config) keep the exact before and after values, so they can be reverted from the page.
 *
 *   dashboard_changes   one row per save. detail (JSON) holds { feature, before, after } for revertable rows.
 *                       revert_of points at the row a revert undid; reverted_at/by mark a row that was undone.
 *                       180 days (data_retention_policy).
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS dashboard_changes (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NULL,
            user_name VARCHAR(100) NULL,
            page VARCHAR(64) NULL,
            method VARCHAR(8) NOT NULL,
            route VARCHAR(255) NOT NULL,
            summary TEXT NULL,
            detail LONGTEXT NULL,
            revertable TINYINT(1) NOT NULL DEFAULT 0,
            revert_of BIGINT UNSIGNED NULL,
            reverted_at TIMESTAMP NULL,
            reverted_by VARCHAR(20) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_guild (guild_id, id),
            KEY idx_guild_page (guild_id, page, id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('dashboard_changes', 'created_at', 180, 1, 'Dashboard change history: who saved what, with before/after for revertable settings')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS dashboard_changes');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'dashboard_changes'").catch(() => {});
}

export default { up, down };
