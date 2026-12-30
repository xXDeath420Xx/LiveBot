/**
 * Wave 636: the same Bluesky account may post in more than one channel of a server, as YouTube, X and RSS feeds do.
 *
 *   bluesky_feeds   one row per server, account AND channel. The old key had no channel, so adding an account to a second
 *                   channel moved the feed there and said it was added.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE bluesky_feeds ADD UNIQUE KEY IF NOT EXISTS uniq_guild_handle_channel (guild_id, bluesky_handle(191), channel_id)');
    await pool.query('ALTER TABLE bluesky_feeds DROP INDEX IF EXISTS uniq_guild_handle');
}

export async function down(pool) {
    // Put back only while no account posts in two channels: the old key would refuse those rows.
    const [[{ n }]] = await pool.query('SELECT COUNT(*) - COUNT(DISTINCT guild_id, bluesky_handle) AS n FROM bluesky_feeds');
    if (Number(n)) throw new Error('Some Bluesky accounts post in two channels: remove those feeds first.');
    await pool.query('ALTER TABLE bluesky_feeds ADD UNIQUE KEY IF NOT EXISTS uniq_guild_handle (guild_id, bluesky_handle(191))');
    await pool.query('ALTER TABLE bluesky_feeds DROP INDEX IF EXISTS uniq_guild_handle_channel');
}

export default { up, down };
