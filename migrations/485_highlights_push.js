/**
 * Migration 485 (2026-11-21): stream highlights (core/highlights) and Web Push for the installable dashboard (core/web-push).
 *
 *   stream_highlight_minutes   per-minute chat counts of an opted-in stream bot profile's Twitch / Kick channel: lines, distinct
 *                              chatters, emotes, laughing, hype, capitals, clip requests, the most repeated word's count.
 *                              No message text, no chatter ids. Kept 30 days.
 *   stream_highlight_streams   one row per broadcast: start, end, the Twitch VOD, the state of the PC audio check and the
 *                              audio peaks it sent (timestamps and scores only). Kept 180 days.
 *   stream_highlight_moments   the ranked moments of a broadcast and any clip made from one. Kept 180 days.
 *   push_subscriptions         one row per device: the push service endpoint and device keys, encrypted; the endpoint's
 *                              SHA-256 as the unique key. Removed after 120 days without being seen.
 *   push_preferences           per-person notification settings (which categories, which servers).
 *
 * The highlights tables hang off stream_bot_profiles with ON DELETE CASCADE (a profile delete takes them). The push tables
 * are keyed by discord_user_id: /privacy export finds them (secret-like columns redacted) and delete removes them
 * (core/privacy-tables.js DELETE_PLAN).
 *
 * Safe to re-run. Run: npm run migrate -- 485_highlights_push.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
const JSON_COL = (name) => `\`${name}\` LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL CHECK (\`${name}\` IS NULL OR json_valid(\`${name}\`))`;

export const DDL = [
    `CREATE TABLE IF NOT EXISTS stream_highlight_minutes (
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(16) NOT NULL,
        channel_id VARCHAR(64) NOT NULL,
        minute DATETIME NOT NULL,
        \`lines\` INT UNSIGNED NOT NULL DEFAULT 0,
        chatters INT UNSIGNED NOT NULL DEFAULT 0,
        emotes INT UNSIGNED NOT NULL DEFAULT 0,
        laugh INT UNSIGNED NOT NULL DEFAULT 0,
        hype INT UNSIGNED NOT NULL DEFAULT 0,
        caps INT UNSIGNED NOT NULL DEFAULT 0,
        clip INT UNSIGNED NOT NULL DEFAULT 0,
        top_repeat INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (profile_id, platform, channel_id, minute),
        KEY idx_minute (minute),
        CONSTRAINT fk_hl_minutes_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS stream_highlight_streams (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(16) NOT NULL,
        channel_id VARCHAR(64) NOT NULL,
        channel_login VARCHAR(100) DEFAULT NULL,
        stream_id VARCHAR(64) DEFAULT NULL,
        started_at DATETIME(3) NOT NULL,
        ended_at DATETIME(3) DEFAULT NULL,
        state VARCHAR(16) NOT NULL DEFAULT 'live',
        open_key VARCHAR(140) DEFAULT NULL,
        rank_after DATETIME DEFAULT NULL,
        ranked_at DATETIME DEFAULT NULL,
        notified_at DATETIME DEFAULT NULL,
        vod_id VARCHAR(32) DEFAULT NULL,
        vod_url VARCHAR(255) DEFAULT NULL,
        vod_created_at DATETIME(3) DEFAULT NULL,
        vod_duration_s INT UNSIGNED DEFAULT NULL,
        audio_state VARCHAR(16) NOT NULL DEFAULT 'none',
        audio_lease_hash CHAR(64) DEFAULT NULL,
        audio_leased_until DATETIME DEFAULT NULL,
        audio_attempts INT UNSIGNED NOT NULL DEFAULT 0,
        audio_source VARCHAR(24) DEFAULT NULL,
        ${JSON_COL('audio_peaks')},
        audio_error VARCHAR(255) DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_open (open_key),
        KEY idx_profile (profile_id, started_at),
        KEY idx_rank (state, rank_after),
        KEY idx_audio (audio_state, ended_at),
        CONSTRAINT fk_hl_streams_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS stream_highlight_moments (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        stream_ref BIGINT UNSIGNED NOT NULL,
        profile_id BIGINT UNSIGNED NOT NULL,
        rank_no SMALLINT UNSIGNED NOT NULL,
        at DATETIME(3) NOT NULL,
        offset_s INT UNSIGNED NOT NULL,
        score DECIMAL(8,2) NOT NULL DEFAULT 0,
        ${JSON_COL('reasons')},
        clip_id VARCHAR(100) DEFAULT NULL,
        clip_url VARCHAR(255) DEFAULT NULL,
        clip_edit_url VARCHAR(500) DEFAULT NULL,
        clip_created_at DATETIME DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_stream (stream_ref, rank_no),
        KEY idx_profile (profile_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_hl_moments_stream FOREIGN KEY (stream_ref) REFERENCES stream_highlight_streams (id) ON DELETE CASCADE,
        CONSTRAINT fk_hl_moments_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS push_subscriptions (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        discord_user_id VARCHAR(20) NOT NULL,
        endpoint_hash CHAR(64) NOT NULL,
        endpoint_encrypted TEXT NOT NULL,
        keys_encrypted TEXT NOT NULL,
        device_label VARCHAR(60) DEFAULT NULL,
        device_kind VARCHAR(12) NOT NULL DEFAULT 'desktop',
        failures INT UNSIGNED NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_success_at DATETIME DEFAULT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_endpoint (endpoint_hash),
        KEY idx_user (discord_user_id)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS push_preferences (
        discord_user_id VARCHAR(20) NOT NULL,
        ${JSON_COL('prefs')},
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (discord_user_id)
    ) ${TAIL}`,
];

const RETENTION = [
    ['stream_highlight_minutes', 'minute', 30, 'Per-minute chat counts for highlights (no text, no names).'],
    ['stream_highlight_streams', 'started_at', 180, 'Highlights broadcasts, their VOD and PC audio peaks; moments go with them (FK cascade).'],
    ['stream_highlight_moments', 'created_at', 180, 'Ranked highlight moments and clip links.'],
    ['push_subscriptions', 'last_seen_at', 120, 'Web Push devices not seen for 120 days.'],
];

export async function up(pool) {
    for (const sql of DDL) await pool.query(sql);
    for (const [table, column, days, notes] of RETENTION) {
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
}

export async function down(pool) {
    for (const t of ['stream_highlight_moments', 'stream_highlight_streams', 'stream_highlight_minutes', 'push_subscriptions', 'push_preferences']) {
        await pool.query(`DELETE FROM data_retention_policy WHERE table_name = ?`, [t]);
    }
    await pool.query('DROP TABLE IF EXISTS stream_highlight_moments');
    await pool.query('DROP TABLE IF EXISTS stream_highlight_streams');
    await pool.query('DROP TABLE IF EXISTS stream_highlight_minutes');
    await pool.query('DROP TABLE IF EXISTS push_subscriptions');
    await pool.query('DROP TABLE IF EXISTS push_preferences');
}
