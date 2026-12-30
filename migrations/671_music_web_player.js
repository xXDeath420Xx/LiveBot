/**
 * Wave 671 — The web player (/player/:guildId) can be switched on for a server's members, on the Music page.
 *
 *   music_config.web_player   1: on. 0 for every server that has music settings already, and for new ones.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const has = async (pool) => (await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'music_config' AND COLUMN_NAME = 'web_player'`))[0].length > 0;

export async function up(pool) {
    if (!(await has(pool))) await pool.query('ALTER TABLE music_config ADD COLUMN web_player TINYINT(1) NOT NULL DEFAULT 0');
}

export async function down(pool) {
    if (await has(pool)) await pool.query('ALTER TABLE music_config DROP COLUMN web_player');
}

export default { up, down };
