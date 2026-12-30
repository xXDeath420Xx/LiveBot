/**
 * Migration 651: anti-nuke also counts channels and roles created in bulk (idea MOD-54), on the existing anti_nuke_config row.
 *
 *   max_channel_creates, max_role_creates   how many one person or bot may create within 5 minutes (default 50 each, far above
 *                                           setting up a server by hand). Our own bots never count, as for the other limits.
 *   create_action                           what happens then: 'same' = what the server chose for the other limits, 'alert' =
 *                                           only an alert. Every server that has a row now gets 'alert', so nobody is acted on
 *                                           by a rule they never saw; a server that sets anti-nuke up later gets 'same'.
 *
 * No personal data. Re-runnable: a choice made since the first run is kept.
 */
const COLUMNS = [
    ['max_channel_creates', 'INT NOT NULL DEFAULT 50'],
    ['max_role_creates', 'INT NOT NULL DEFAULT 50'],
    ['create_action', "VARCHAR(10) NOT NULL DEFAULT 'alert'"],   // fills the rows there are; the default for new ones follows
];

async function hasColumn(db, column) {
    const [rows] = await db.query(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'anti_nuke_config' AND COLUMN_NAME = ?", [column]);
    return rows.length > 0;
}

export async function up(db) {
    for (const [column, type] of COLUMNS) {
        if (!await hasColumn(db, column)) await db.query(`ALTER TABLE anti_nuke_config ADD COLUMN ${column} ${type}`);
    }
    await db.query("ALTER TABLE anti_nuke_config ALTER COLUMN create_action SET DEFAULT 'same'");
}

export async function down(db) {
    for (const [column] of COLUMNS) {
        if (await hasColumn(db, column)) await db.query(`ALTER TABLE anti_nuke_config DROP COLUMN ${column}`);
    }
}

export default { up, down };
