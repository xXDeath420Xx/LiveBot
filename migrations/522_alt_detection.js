/**
 * Migration 522 - alt-account detection (ban-evasion matching, core/alt-detection.js).
 *
 *   alt_watchlist      a compact profile of each account a server removed, so a new account can be matched against it:
 *                      names (as written and folded), the avatar fingerprint (core/image-fingerprint.js, never the
 *                      picture), account creation time, the invite it had joined with, when and why it was removed.
 *                      guild_id 'global' holds profiles of the shared cross-server ban list (global_ban_entries).
 *                      A safety record (core/privacy-tables.js). Bans stay while the ban stands and go on unban; kick
 *                      and protection-removal rows go 180 days after the removal (jobs/retention-sweeper.js guard);
 *                      global rows are kept in step with the ban list by core/alt-detection.js refreshGlobal().
 *                      removed_at is NULL for a ban read from the ban list when no record says when it was made.
 *   alt_flags          each join flagged as a likely alt: the matched account, the score, level and reasons, what was
 *                      done, and staff's decision. Kept 180 days; a "not an alt" decision is kept while the matched
 *                      account is still on the watch list, so the pair is never flagged again.
 *   join_gate_config   alt_* settings. Off by default; when switched on Medium logs and High quarantines.
 *
 * No IP addresses or device data. Additive and idempotent. down() drops what up() added.
 */
async function hasTable(db, name) {
    const [t] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
    return t.length > 0;
}

async function hasColumn(db, table, column) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

export const CONFIG_COLUMNS = [
    ['alt_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['alt_medium_action', "VARCHAR(12) NOT NULL DEFAULT 'log'"],
    ['alt_high_action', "VARCHAR(12) NOT NULL DEFAULT 'quarantine'"],
    ['alt_watch_kicks', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['alt_watch_protection', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['alt_include_global', 'TINYINT(1) NOT NULL DEFAULT 1'],
    ['alt_backfilled_at', 'DATETIME NULL DEFAULT NULL'],
];

export const RETENTION_ROWS = [
    ['alt_watchlist', 'removed_at', 180, 'Alt detection watch list. Only kick and protection-removal rows are swept (180 days after the removal); bans go on unban, global rows follow the shared ban list.'],
    ['alt_flags', 'created_at', 180, 'Joins flagged as likely alts. "Not an alt" decisions stay while the matched account is on the watch list.'],
];

export async function up(db) {
    if (!(await hasTable(db, 'alt_watchlist'))) {
        await db.query(`
            CREATE TABLE alt_watchlist (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(20) NOT NULL,
                user_id VARCHAR(20) NOT NULL,
                source ENUM('ban','kick','protection','global') NOT NULL,
                reason VARCHAR(255) NULL,
                removed_by VARCHAR(20) NULL,
                removed_at DATETIME NULL,
                username VARCHAR(100) NULL,
                display_name VARCHAR(100) NULL,
                name_key VARCHAR(100) NULL,
                display_key VARCHAR(100) NULL,
                avatar_hash VARCHAR(64) NULL,
                avatar_fp TEXT NULL,
                account_created_at DATETIME NULL,
                invite_code VARCHAR(32) NULL,
                joined_at DATETIME NULL,
                confidence TINYINT UNSIGNED NULL,
                updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uq_guild_user (guild_id, user_id),
                KEY idx_user (user_id),
                KEY idx_removed (removed_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
    if (!(await hasTable(db, 'alt_flags'))) {
        await db.query(`
            CREATE TABLE alt_flags (
                id BIGINT AUTO_INCREMENT PRIMARY KEY,
                guild_id VARCHAR(20) NOT NULL,
                user_id VARCHAR(20) NOT NULL,
                username VARCHAR(100) NULL,
                matched_user_id VARCHAR(20) NOT NULL,
                matched_scope ENUM('server','global') NOT NULL DEFAULT 'server',
                matched_name VARCHAR(100) NULL,
                matched_source VARCHAR(12) NULL,
                level ENUM('low','medium','high') NOT NULL,
                score SMALLINT UNSIGNED NOT NULL,
                reasons TEXT NOT NULL,
                action VARCHAR(12) NOT NULL DEFAULT 'log',
                outcome VARCHAR(16) NOT NULL DEFAULT 'logged',
                problem VARCHAR(255) NULL,
                status ENUM('open','dismissed','confirmed') NOT NULL DEFAULT 'open',
                decided_by VARCHAR(20) NULL,
                decided_at DATETIME NULL,
                created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
                KEY idx_guild_status (guild_id, status, created_at),
                KEY idx_pair (guild_id, user_id, matched_user_id),
                KEY idx_matched (matched_user_id),
                KEY idx_created (created_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
    for (const [name, def] of CONFIG_COLUMNS) {
        if (!(await hasColumn(db, 'join_gate_config', name))) await db.query(`ALTER TABLE join_gate_config ADD COLUMN ${name} ${def}`);
    }
    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, column, days, notes] of RETENTION_ROWS) {
            await db.query(
                `INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
                 VALUES (?, ?, ?, 1, ?)`, [table, column, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) {
        await db.query("DELETE FROM data_retention_policy WHERE table_name IN ('alt_watchlist', 'alt_flags')");
    }
    for (const [name] of CONFIG_COLUMNS) {
        if (await hasColumn(db, 'join_gate_config', name)) await db.query(`ALTER TABLE join_gate_config DROP COLUMN ${name}`);
    }
    await db.query('DROP TABLE IF EXISTS alt_flags');
    await db.query('DROP TABLE IF EXISTS alt_watchlist');
}

export default { up, down };
