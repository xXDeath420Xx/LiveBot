/**
 * Wave 788: temporary voice channels are left out of the log.
 *
 * The bot makes a voice channel when somebody joins the channel for it, and deletes it when it is empty (core/voice-rooms.js). That one was
 * made, changed or deleted is not logged any more, except where a server asks for it:
 *
 *   logging_config.log_voice_rooms   "Also log temporary voice channels" on the Logging page. Off for everybody.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE logging_config ADD COLUMN IF NOT EXISTS log_voice_rooms TINYINT(1) NOT NULL DEFAULT 0');
}

export async function down(pool) {
    await pool.query('ALTER TABLE logging_config DROP COLUMN IF EXISTS log_voice_rooms');
}

export default { up, down };
