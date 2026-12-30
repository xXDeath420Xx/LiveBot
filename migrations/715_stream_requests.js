/**
 * Wave 715: "Get your stream announced" (core/stream-requests.js). Until now a request lived only in the buttons of a
 * message: the platform and name were typed freely, whoever saw the message could approve it, and a member with closed
 * direct messages never heard back.
 *
 *   stream_requests        one row per request: who asks for which channel, their note, and who answered what.
 *                          `answered`: the member has read the answer (direct message, or the button). 180 days
 *                          (data_retention_policy); /privacy delete removes the member's own rows (core/privacy-map.js).
 *                          `doubt`: why staff should check that the channel is theirs
 *   stream_request_panels  the message with the button, one per server
 *
 * The settings are the `stream-requests` spec in guild_feature_config, off by default. A server that posted a button with
 * /admin setup-requests before is taken over the first time somebody presses it. Nothing is posted by this migration.
 *
 * Until now everybody who could see a request could approve it; now it takes staff, or a role the server chose. Who approved
 * before, and with which role, is recorded nowhere, so no role can be filled in here. The servers that are known to have used
 * the command get `from_before` instead: the page and the overview say "Moderators can approve again once you add their role
 * here" until somebody has saved those settings. Any other server gets it when its old button is pressed.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS stream_requests (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            platform VARCHAR(20) NOT NULL,
            platform_user_id VARCHAR(100) NOT NULL,
            username VARCHAR(100) NOT NULL,
            note VARCHAR(500) NULL,
            doubt ENUM('name','linked') NULL,
            status ENUM('open','approved','refused') NOT NULL DEFAULT 'open',
            reason VARCHAR(300) NULL,
            answered TINYINT(1) NOT NULL DEFAULT 0,
            decided_by VARCHAR(20) NULL,
            decided_at TIMESTAMP NULL,
            card_channel_id VARCHAR(20) NULL,
            card_message_id VARCHAR(20) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_guild (guild_id, status, id),
            KEY idx_user (user_id, guild_id),
            KEY idx_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS stream_request_panels (
            guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
            channel_id VARCHAR(20) NULL,
            message_id VARCHAR(20) NULL,
            from_before TINYINT(1) NOT NULL DEFAULT 0
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`INSERT IGNORE INTO stream_request_panels (guild_id, from_before)
        SELECT DISTINCT guild_id, 1 FROM command_usage_daily WHERE path = 'admin setup-requests' AND errors < uses`).catch(() => {});
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('stream_requests', 'created_at', 180, 1, 'Requests to have a stream announced, and their answers')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS stream_requests');
    await pool.query('DROP TABLE IF EXISTS stream_request_panels');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'stream_requests'").catch(() => {});
}

export default { up, down };
