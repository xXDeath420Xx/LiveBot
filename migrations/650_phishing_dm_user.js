/**
 * Migration 650: Phishing links can tell a member by DM that their message was removed (idea MOD-27).
 *
 * phishing_config.dm_user: 1 yes, 0 no, NULL nobody chose yet. NULL does what the server's other filters do: the DM goes
 * out only where the commission filter or the link filter is on and sends one (core/phishing-notice.js tellsMember).
 * Set on Protection -> Phishing links. Re-runnable.
 */
async function has(db) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phishing_config' AND COLUMN_NAME = 'dm_user'`);
    return rows.length > 0;
}

export async function up(db) {
    if (!await has(db)) await db.query('ALTER TABLE phishing_config ADD COLUMN dm_user TINYINT(1) DEFAULT NULL');
}

export async function down(db) {
    if (await has(db)) await db.query('ALTER TABLE phishing_config DROP COLUMN dm_user');
}

export default { up, down };
