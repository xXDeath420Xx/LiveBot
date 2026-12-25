/**
 * 556 — network-wide "never announce these streamers" list (core/streamer-blocklist.js).
 *
 *   global_streamer_blocklist
 *     Same columns as guild_streamer_blocklist (migration 479) without guild_id: an entry here applies in
 *     every server the network's bots are in, on top of each server's own list. Only the bot owner edits
 *     it (the Blocked streamers page shows the section to super-admins only).
 *
 *     platform             twitch | kick | youtube | tiktok | trovo | facebook | rumble
 *     platform_user_id     the account id when known (Twitch always: resolved on add), so a rename keeps the block
 *     username             login, lower case
 *     display_name         as the platform shows it, for the page
 *     streamer_discord_id  the streamer's Discord account when we know it (media showcase, auto-track by
 *                          presence). Not named discord_user_id for the reason given in migration 479.
 *     reason               optional note
 *     added_by             who added it
 *
 * A configuration table: no retention policy. Idempotent.
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS global_streamer_blocklist (
            id INT AUTO_INCREMENT PRIMARY KEY,
            platform VARCHAR(16) NOT NULL,
            platform_user_id VARCHAR(64) NULL DEFAULT NULL,
            username VARCHAR(64) NOT NULL,
            display_name VARCHAR(100) NULL DEFAULT NULL,
            streamer_discord_id VARCHAR(20) NULL DEFAULT NULL,
            reason VARCHAR(255) NULL DEFAULT NULL,
            added_by VARCHAR(20) NULL DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_platform_user (platform, username)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS global_streamer_blocklist');
}
