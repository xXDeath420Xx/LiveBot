/**
 * Migration 616: A member can be away (AFK) in more than one server at a time. Each server keeps its own message and
 * gives the name back when the member writes there again.
 *
 * afk_statuses gets one row per member and server instead of one per member (core/afk-manager.js; until this has run a
 * second server still takes the row over). Re-runnable: does nothing once the key has both columns.
 */
async function primaryKey(db) {
    const [rows] = await db.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'afk_statuses' AND INDEX_NAME = 'PRIMARY'`);
    return rows.map(r => r.c);
}

export async function up(db) {
    const key = await primaryKey(db);
    if (!key.length || key.includes('guild_id')) return;
    await db.query('ALTER TABLE afk_statuses DROP PRIMARY KEY, ADD PRIMARY KEY (user_id, guild_id)');
}

export async function down(db) {
    if (!(await primaryKey(db)).includes('guild_id')) return;
    // Back to one row per member only when nobody is away in two servers.
    const [twice] = await db.query('SELECT user_id FROM afk_statuses GROUP BY user_id HAVING COUNT(*) > 1 LIMIT 1');
    if (!twice.length) await db.query('ALTER TABLE afk_statuses DROP PRIMARY KEY, ADD PRIMARY KEY (user_id)');
}

export default { up, down };
