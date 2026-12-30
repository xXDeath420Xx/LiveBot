/**
 * Migration 740: Suggestions are numbered per server, starting at 1. Suggestions from before got a number of their server
 * too, and the commands still find them by the old one.
 *
 * People saw the database id, which counts over all servers. Now suggestions.suggestion_number holds the number people see
 * (core/suggestion-number.js), suggestion_counters each server's last one (it only goes up, so a number is never used twice),
 * and suggestions.old_number the id a suggestion from before was shown with.
 *
 * Re-runnable: adds only what is missing. A suggestion without a number yet (made by the old code before the restart)
 * continues after the server's highest number or counter.
 */
const COLUMNS = {
    suggestion_number: 'INT NULL DEFAULT NULL AFTER guild_id',
    old_number: 'INT NULL DEFAULT NULL AFTER suggestion_number',
};
const KEY = 'uniq_guild_suggestion_number';

async function has(db, what, name) {
    const [rows] = await db.query(
        `SELECT 1 FROM information_schema.${what === 'column' ? 'COLUMNS' : 'STATISTICS'}
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'suggestions' AND ${what === 'column' ? 'COLUMN_NAME' : 'INDEX_NAME'} = ? LIMIT 1`, [name]);
    return rows.length > 0;
}

export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS suggestion_counters (
            guild_id     VARCHAR(20) NOT NULL PRIMARY KEY,
            last_number  INT NOT NULL DEFAULT 0,
            updated_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    for (const [name, type] of Object.entries(COLUMNS)) {
        if (!(await has(db, 'column', name))) await db.query(`ALTER TABLE suggestions ADD COLUMN ${name} ${type}`);
    }
    if (!(await has(db, 'index', KEY))) await db.query(`ALTER TABLE suggestions ADD UNIQUE KEY ${KEY} (guild_id, suggestion_number)`);

    await db.query('UPDATE suggestions SET old_number = id, updated_at = updated_at WHERE suggestion_number IS NULL AND old_number IS NULL');
    const [res] = await db.query(`
        UPDATE suggestions s
          JOIN (SELECT id, ROW_NUMBER() OVER (PARTITION BY guild_id ORDER BY id) AS rn
                  FROM suggestions WHERE suggestion_number IS NULL) n ON n.id = s.id
          JOIN (SELECT g.guild_id, GREATEST(COALESCE(MAX(g.suggestion_number), 0), COALESCE(MAX(c.last_number), 0)) AS base
                  FROM suggestions g LEFT JOIN suggestion_counters c ON c.guild_id = g.guild_id
                 GROUP BY g.guild_id) b ON b.guild_id = s.guild_id
           SET s.suggestion_number = b.base + n.rn, s.updated_at = s.updated_at`);
    console.log(`[migrate 740] ${res.affectedRows} suggestion(s) numbered`);

    await db.query(`
        INSERT INTO suggestion_counters (guild_id, last_number)
        SELECT guild_id, MAX(suggestion_number) FROM suggestions WHERE suggestion_number IS NOT NULL GROUP BY guild_id
        ON DUPLICATE KEY UPDATE last_number = GREATEST(last_number, VALUES(last_number))`);
}

export async function down(db) {
    if (await has(db, 'index', KEY)) await db.query(`ALTER TABLE suggestions DROP KEY ${KEY}`);
    for (const name of Object.keys(COLUMNS).reverse()) {
        if (await has(db, 'column', name)) await db.query(`ALTER TABLE suggestions DROP COLUMN ${name}`);
    }
    await db.query('DROP TABLE IF EXISTS suggestion_counters');
}

export default { up, down };
