/**
 * Migration 551: the "pick your roles" reminder DM (core/role-reminder.js). welcome_settings.role_reminder_days (0 = off)
 * and role_reminder_message; welcome_role_reminders holds one row per member who joined while it was on, due that many
 * days later, so turning it on never DMs the members who were already there.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM welcome_settings LIKE 'role_reminder_%'");
    const have = new Set(cols.map((c) => c.Field));
    if (!have.has('role_reminder_days')) {
        await db.query('ALTER TABLE welcome_settings ADD COLUMN role_reminder_days TINYINT UNSIGNED NOT NULL DEFAULT 0');
    }
    if (!have.has('role_reminder_message')) {
        await db.query('ALTER TABLE welcome_settings ADD COLUMN role_reminder_message TEXT NULL');
    }
    await db.query(`CREATE TABLE IF NOT EXISTS welcome_role_reminders (
        guild_id VARCHAR(20) NOT NULL,
        user_id VARCHAR(20) NOT NULL,
        due_at DATETIME NOT NULL,
        status ENUM('pending','sending','sent','skipped') NOT NULL DEFAULT 'pending',
        outcome VARCHAR(32) NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        done_at DATETIME NULL,
        PRIMARY KEY (guild_id, user_id),
        KEY idx_due (status, due_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS welcome_role_reminders');
    const [cols] = await db.query("SHOW COLUMNS FROM welcome_settings LIKE 'role_reminder_%'");
    for (const c of cols) await db.query(`ALTER TABLE welcome_settings DROP COLUMN ${c.Field}`);
}

export default { up, down };
