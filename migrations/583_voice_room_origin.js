/**
 * Wave 583 — Which join-to-create channel a voice room came from (core/voice-rooms.js).
 *
 *   temp_voice_channels.creator_channel_id   such a channel can ask for a role; whoever takes the room over with /voice claim
 *                                            or /voice transfer needs the same role. NULL for rooms made before: then every
 *                                            role one of the server's channels asks for is needed.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const has = async (pool) => (await pool.query(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'temp_voice_channels' AND COLUMN_NAME = 'creator_channel_id'`))[0].length > 0;

export async function up(pool) {
    if (!(await has(pool))) await pool.query('ALTER TABLE temp_voice_channels ADD COLUMN creator_channel_id VARCHAR(20) NULL');
}

export async function down(pool) {
    if (await has(pool)) await pool.query('ALTER TABLE temp_voice_channels DROP COLUMN creator_channel_id');
}

export default { up, down };
