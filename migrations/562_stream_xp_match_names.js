/**
 * Wave 562 — Stream XP: count viewers by name (core/stream-xp/rules.js nameMatch; owner request 2026-12-27).
 *
 * level_config.stream_xp_match_names TINYINT(1), default 1 (on): a Twitch viewer whose login is exactly a member's
 * Discord username earns Stream XP as that member without linking. Viewers only: which streams count still needs a
 * real link. Stream XP itself stays off until a server switches it on (561), so this changes nothing on its own.
 *
 * No data: the Discord username index is built in memory from the member cache (jobs/stream-xp-scheduler.js).
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    const [have] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'level_config' AND COLUMN_NAME = 'stream_xp_match_names'`,
    );
    if (!have.length) {
        await pool.query('ALTER TABLE level_config ADD COLUMN stream_xp_match_names TINYINT(1) NOT NULL DEFAULT 1');
    }
}

export async function down(pool) {
    const [have] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'level_config' AND COLUMN_NAME = 'stream_xp_match_names'`,
    );
    if (have.length) await pool.query('ALTER TABLE level_config DROP COLUMN stream_xp_match_names');
}
