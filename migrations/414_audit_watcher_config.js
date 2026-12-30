/**
 * Wave 414 — audit bot report watcher settings.
 *
 * events/globalBanReportWatcher.js had its watched channels and its authorised reporter roles
 * hard-coded. They move here so the owner can edit them from the dashboard (the audit bot page).
 * (The values of 2026-11-18 were filled in with this migration; a new copy starts with none.)
 *
 *   audit_watch_channels  one row per channel whose reports are read
 *     guild_id    VARCHAR(20)   server the channel belongs to
 *     channel_id  VARCHAR(20)   PK
 *     category    VARCHAR(24)   'auto' = work it out from the report text (inferCategory), or a fixed
 *                               global_ban_entries.category for every entry filed from this channel
 *     label       VARCHAR(100)  name shown in logs and on the dashboard
 *     enabled     TINYINT(1)    0 = kept but not read
 *   audit_watch_roles     roles whose members' reports are acted on
 *     guild_id, role_id (PK)
 *
 * An empty table means "nothing watched" / "nobody authorised".
 * Owner request 2026-11-18 ("make it manageable from my dashboard").
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS audit_watch_channels (
            guild_id   VARCHAR(20)  NOT NULL,
            channel_id VARCHAR(20)  NOT NULL,
            category   VARCHAR(24)  NOT NULL DEFAULT 'auto',
            label      VARCHAR(100) NOT NULL DEFAULT '',
            enabled    TINYINT(1)   NOT NULL DEFAULT 1,
            updated_by VARCHAR(20)  DEFAULT NULL,
            created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (channel_id),
            KEY idx_guild (guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS audit_watch_roles (
            guild_id   VARCHAR(20) NOT NULL,
            role_id    VARCHAR(20) NOT NULL,
            updated_by VARCHAR(20) DEFAULT NULL,
            created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (role_id),
            KEY idx_guild (guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS audit_watch_roles');
    await pool.query('DROP TABLE IF EXISTS audit_watch_channels');
}
