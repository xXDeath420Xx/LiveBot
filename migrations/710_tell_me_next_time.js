/**
 * Wave 710: "Tell me next time", a button under go-live posts (core/go-live-pings.js).
 *
 *   guilds.go_live_tell_me              the server's switch, on the Live alert style page. Off until staff turn it on.
 *   go_live_pings                       which member wants to be mentioned when which streamer goes live, in which server. A row goes when the
 *                                       member presses the button again, leaves the server or deletes their data, and when the server no
 *                                       longer follows the streamer.
 *   live_announcements.ping_message_id  longer: with many people the mentions need several messages, and each is deleted with the post.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE guilds ADD COLUMN IF NOT EXISTS go_live_tell_me TINYINT(1) NOT NULL DEFAULT 0');
    await pool.query(`CREATE TABLE IF NOT EXISTS go_live_pings (
        guild_id    VARCHAR(20) NOT NULL,
        streamer_id BIGINT      NOT NULL,
        user_id     VARCHAR(20) NOT NULL,
        created_at  DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, streamer_id, user_id),
        KEY idx_user (user_id, guild_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query('ALTER TABLE live_announcements MODIFY ping_message_id TEXT NULL DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS go_live_pings');
    await pool.query('ALTER TABLE guilds DROP COLUMN IF EXISTS go_live_tell_me');
}

export default { up, down };
