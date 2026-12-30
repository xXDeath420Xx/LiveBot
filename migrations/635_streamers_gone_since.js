/**
 * Wave 635: Twitch accounts that no longer exist (jobs/twitch-identity-sync.js, daily and after a restart).
 *
 *   streamers.gone_since   when Twitch first answered that it has no such account (deleted or banned). NULL while it has
 *                          one, and again as soon as it is back. Shown on the Streaming page and in "Feeds that stopped
 *                          working"; nothing is removed because of it.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE streamers ADD COLUMN IF NOT EXISTS gone_since DATETIME NULL DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE streamers DROP COLUMN IF EXISTS gone_since');
}

export default { up, down };
