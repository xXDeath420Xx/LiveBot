/**
 * Migration 713: how much of a channel's YouTube use of a day was sending, deleting and time-outs.
 *
 * One channel may use a quarter of what reading leaves of the day (core/stream-bot/youtube/quota.js). The count has to survive a
 * restart, or a share would start again with each one:
 *
 *   stream_bot_youtube_quota.action_units   the part of `units` that was not our own reading
 *
 * Rows from before stay at 0. The code runs without the column too, and then forgets the shares at a restart. Re-runnable.
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE stream_bot_youtube_quota ADD COLUMN IF NOT EXISTS action_units INT UNSIGNED NOT NULL DEFAULT 0 AFTER calls');
}

export async function down(pool) {
    await pool.query('ALTER TABLE stream_bot_youtube_quota DROP COLUMN IF EXISTS action_units');
}

export default { up, down };
