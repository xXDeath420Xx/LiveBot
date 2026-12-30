/**
 * Wave 639: "Sync roles" is its own switch.
 *
 *   twitch_role_sync_config.sync_roles   the VIP / moderator role sync of this server is on. Until now this was `enabled`,
 *                                        which every reader of the Twitch connection asks for, so switching the roles off
 *                                        also stopped unfollows, the history import, known-bot bans and /stream.
 *   twitch_role_sync_config.enabled      the channel is connected. Not changed here: where it is 0 now, the sync stays off
 *                                        and nothing starts again by itself (Reconnect on the page does it).
 *
 * Re-runnable: the switch is copied only when the column is new. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM twitch_role_sync_config LIKE 'sync_roles'");
    if (cols.length) return;
    await pool.query('ALTER TABLE twitch_role_sync_config ADD COLUMN IF NOT EXISTS sync_roles TINYINT(1) NOT NULL DEFAULT 1 AFTER enabled');
    await pool.query('UPDATE twitch_role_sync_config SET sync_roles = 0 WHERE enabled = 0');
}

export async function down(pool) {
    await pool.query('ALTER TABLE twitch_role_sync_config DROP COLUMN IF EXISTS sync_roles');
}

export default { up, down };
