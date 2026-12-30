/**
 * Migration 662: The bot can remind a role to bump the server on DISBOARD, once it is possible again. Set it up on the
 * Reminders page. Off until you switch it on.
 *
 * bump_reminders: one row per server (core/bump-reminder.js). remind_at is the one reminder still to be sent; sending it
 * clears it first. Nobody's id is stored, not even who bumped. Re-runnable.
 */
export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS bump_reminders (
            guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
            enabled TINYINT(1) NOT NULL DEFAULT 0,
            channel_id VARCHAR(20) NULL DEFAULT NULL,
            role_id VARCHAR(20) NULL DEFAULT NULL,
            message VARCHAR(1500) NULL DEFAULT NULL,
            wait_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 120,
            quiet_from CHAR(5) NULL DEFAULT NULL,
            quiet_to CHAR(5) NULL DEFAULT NULL,
            last_bump_at DATETIME NULL DEFAULT NULL,
            last_bump_channel_id VARCHAR(20) NULL DEFAULT NULL,
            remind_at DATETIME NULL DEFAULT NULL,
            reminded_at DATETIME NULL DEFAULT NULL,
            problem VARCHAR(255) NULL DEFAULT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            KEY idx_remind_at (remind_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS bump_reminders');
}

export default { up, down };
