/**
 * Migration 549: when the welcome DM goes (core/greeting-manager.js welcomeDmWhen). 'join' keeps what every
 * server has today; 'rules' waits until the member has accepted the server's rules screening, for servers
 * that use the DM to point new members to a roles channel.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM welcome_settings LIKE 'dm_welcome_when'");
    if (cols.length) return;
    await db.query(`ALTER TABLE welcome_settings
        ADD COLUMN dm_welcome_when ENUM('join', 'rules') NOT NULL DEFAULT 'join' AFTER dm_welcome_message`);
}

export async function down(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM welcome_settings LIKE 'dm_welcome_when'");
    if (cols.length) await db.query('ALTER TABLE welcome_settings DROP COLUMN dm_welcome_when');
}

export default { up, down };
