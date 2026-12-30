/**
 * Wave 712: one live channel for several servers can be set up on the Live alert style page (core/shared-live.js).
 *
 *   cross_network_notifications.include_guild_ids   JSON list of the servers whose live streamers the channel shows. NULL is every server with
 *                                                   the bot, as in the one row that existed before; the page never makes such a row.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE cross_network_notifications ADD COLUMN IF NOT EXISTS include_guild_ids LONGTEXT NULL DEFAULT NULL AFTER target_channel_id');
}

export async function down(pool) {
    // Without the column a row with a list would show every server, so those rows go off first.
    await pool.query('UPDATE cross_network_notifications SET enabled = 0 WHERE include_guild_ids IS NOT NULL').catch(() => {});
    await pool.query('ALTER TABLE cross_network_notifications DROP COLUMN IF EXISTS include_guild_ids');
}

export default { up, down };
