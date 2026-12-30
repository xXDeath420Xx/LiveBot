/**
 * Migration 691: The bot can show the song under the voice channel while music plays, and the owner of a voice room can set
 * a topic there. The switch for the song is on the Music page.
 *
 *   voice_channel_status        what the bot wrote under a voice channel (core/voice-status.js), so that it only ever replaces or
 *                               clears its own line. One row per channel, deleted when the line is cleared or the room goes.
 *                               The topic of a room is text its owner typed; the row does not say who. 30 days
 *                               (data_retention_policy) for what is left behind when the bot was removed from a server.
 *   music_config.song_status    1 on, 0 off, NULL not chosen: on where the bot has the permission Set Voice Channel Status
 *
 * Until this has run nothing is written under a voice channel. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS voice_channel_status (
            channel_id VARCHAR(20) NOT NULL,
            guild_id VARCHAR(20) NOT NULL,
            kind VARCHAR(10) NOT NULL,
            status VARCHAR(500) NOT NULL,
            set_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (channel_id),
            KEY idx_voice_status_kind (kind),
            KEY idx_voice_status_guild (guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query('ALTER TABLE music_config ADD COLUMN IF NOT EXISTS song_status TINYINT(1) NULL DEFAULT NULL');
    await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
        VALUES ('voice_channel_status', 'set_at', 30, 1, 'What the bot wrote under a voice channel; normally deleted when it is cleared')`).catch(() => {});
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS voice_channel_status');
    await pool.query('ALTER TABLE music_config DROP COLUMN IF EXISTS song_status');
    await pool.query("DELETE FROM data_retention_policy WHERE table_name = 'voice_channel_status'").catch(() => {});
}

export default { up, down };
