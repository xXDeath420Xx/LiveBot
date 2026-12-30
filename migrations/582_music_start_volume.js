/**
 * Wave 582 — The volume music starts with can be chosen on the Music page.
 *
 *   music_config.start_volume   1 to 100. NULL: 80, as it always was. (default_volume is an old column nothing has read; it
 *                               says 50 for servers that never chose it, so it is left alone.)
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const has = async (pool) => (await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'music_config' AND COLUMN_NAME = 'start_volume'`))[0].length > 0;

export async function up(pool) {
    if (!(await has(pool))) await pool.query('ALTER TABLE music_config ADD COLUMN start_volume TINYINT UNSIGNED NULL');
}

export async function down(pool) {
    if (await has(pool)) await pool.query('ALTER TABLE music_config DROP COLUMN start_volume');
}

export default { up, down };
