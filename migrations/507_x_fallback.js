/**
 * Migration 507 (2026-11-23): the X (Twitter) cookie fallback (core/feeds/x-fallback.js, x-fallback-research.md §4).
 *
 *   x_fallback_session   one row (id = 1): the owner's X session cookie, sealed with utils/secret-field.js (AES-256-GCM,
 *                        BOT_ENCRYPTION_KEY), the on/off switch (off until the owner turns it on), and the session's
 *                        health: ok / untested / rate_limited / needs_new_cookie, last OK, the last error CLASS (never a
 *                        message from X), the 429 back-off and the last "Test now" result. Never exported or returned.
 *   x_fallback_calls     one row per request the fallback sent to X (the X handle read, when, the outcome class): the
 *                        cross-process rate budget (3 min per account, 20 per 15 min, 600 per day). Kept 3 days.
 *   feed_source_health   + last_source: which source served the account's last check (fxtwitter / x-web / rss / none).
 *
 * No personal data: the handles are the public X accounts the servers follow; the cookie belongs to the bot owner's
 * own throwaway account. Additive and idempotent. Run: npm run migrate -- 507_x_fallback.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

async function hasColumn(db, table, column) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export const RETENTION = [
    ['x_fallback_calls', 'created_at', 3, 'X cookie fallback request log (migration 507): the rate budget needs 24 h'],
];

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS x_fallback_session (
        id TINYINT UNSIGNED NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 0,
        cookie_sealed TEXT NULL,
        saved_at DATETIME NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'not_configured',
        last_ok_at DATETIME NULL,
        last_error VARCHAR(40) NULL,
        last_error_at DATETIME NULL,
        rate_limited_until BIGINT NULL,
        last_test_result VARCHAR(40) NULL,
        last_test_at DATETIME NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id)
    ) ${TAIL}`);
    await db.query('INSERT IGNORE INTO x_fallback_session (id, enabled, status) VALUES (1, 0, \'not_configured\')');

    await db.query(`CREATE TABLE IF NOT EXISTS x_fallback_calls (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        handle VARCHAR(32) NOT NULL,
        called_ms BIGINT NOT NULL,
        outcome VARCHAR(40) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_called (called_ms),
        KEY idx_handle_called (handle, called_ms),
        KEY idx_created (created_at)
    ) ${TAIL}`);

    if (await hasTable(db, 'feed_source_health') && !(await hasColumn(db, 'feed_source_health', 'last_source'))) {
        await db.query('ALTER TABLE feed_source_health ADD COLUMN last_source VARCHAR(16) NULL DEFAULT NULL AFTER last_error');
    }

    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) {
        await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    }
    if (await hasTable(db, 'feed_source_health') && await hasColumn(db, 'feed_source_health', 'last_source')) {
        await db.query('ALTER TABLE feed_source_health DROP COLUMN last_source');
    }
    await db.query('DROP TABLE IF EXISTS x_fallback_calls');
    await db.query('DROP TABLE IF EXISTS x_fallback_session');
}

export default { up, down, RETENTION };
