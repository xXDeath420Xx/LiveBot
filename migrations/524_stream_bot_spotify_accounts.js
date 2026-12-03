/**
 * Migration 524: the streamer's own Spotify account through the Spotify Web API, for "pick up where I left off on
 * Spotify" on the stream bot's Music page (core/stream-bot/music/spotify-web.js and continue.js).
 *
 *   stream_bot_spotify_accounts   one row per stream bot profile that connected Spotify: the Spotify user id and display
 *                                 name, the access and refresh tokens encrypted with utils/encryption.js (access_enc,
 *                                 refresh_enc), when the access token expires (expires_ms, epoch ms), the scopes Spotify
 *                                 granted (read-only: recently played, playback state, private playlists, library), and
 *                                 whether Spotify still accepts it (status ok / revoked, last_error).
 *
 * Not the go-librespot credentials of Spotify-direct (spotify_links, the Discord bot's). Hangs off stream_bot_profiles
 * with ON DELETE CASCADE. Retention: kept until the streamer presses Disconnect or deletes the profile (a revoked
 * token is marked, not kept silently). In SECRET_TABLES (core/privacy-tables.js) because of the tokens; /privacy export
 * lists the Spotify user id, name, scopes and status only (core/stream-bot/music/privacy.js), delete goes with the profile.
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS. `spotifyAccountsDdl(prefix)` builds the same table under a test prefix.
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export function spotifyAccountsDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('spotify_accounts')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            spotify_user_id VARCHAR(64) NOT NULL,
            display_name VARCHAR(100) DEFAULT NULL,
            access_enc TEXT NOT NULL,
            refresh_enc TEXT NOT NULL,
            expires_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
            scopes VARCHAR(300) DEFAULT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'ok',
            last_error VARCHAR(200) DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_profile (profile_id),
            CONSTRAINT ${prefix}fk_spotify_accounts_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

export const SPOTIFY_ACCOUNT_TABLES = Object.freeze(['spotify_accounts']);

export async function up(db) {
    for (const sql of spotifyAccountsDdl('stream_bot_')) await db.query(sql);
}

export async function down(db) {
    for (const n of [...SPOTIFY_ACCOUNT_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`stream_bot_${n}\``);
}

export default { up, down };
