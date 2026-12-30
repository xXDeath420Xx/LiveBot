/**
 * Wave 638: a shoutout ends.
 *
 *   subscriptions.shoutout_until   when a streamer added with /alerts shoutout add leaves the list again (30 days later).
 *                                  NULL: no end, as for every streamer from before this migration.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS shoutout_until DATETIME NULL DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE subscriptions DROP COLUMN IF EXISTS shoutout_until');
}

export default { up, down };
