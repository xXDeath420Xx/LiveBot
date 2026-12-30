/**
 * Wave 714: twitch_link_refusals, which member is NOT which Twitch account (LIVE-19). Staff say so with "Not the same" on the Role sync page, and
 * core/streamer-links.js does not offer that pair again. A few rows per server. They go with the server, with the member's data and with the
 * Twitch account's.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`CREATE TABLE IF NOT EXISTS twitch_link_refusals (
        guild_id        VARCHAR(20) NOT NULL,
        discord_user_id VARCHAR(20) NOT NULL,
        twitch_user_id  VARCHAR(20) NOT NULL,
        created_at      DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, discord_user_id, twitch_user_id),
        KEY idx_discord_user (discord_user_id),
        KEY idx_twitch_user (twitch_user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS twitch_link_refusals');
}

export default { up, down };
