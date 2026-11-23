/**
 * Migration 486 (stream bot wave 4b, 2026-11-21; core/stream-bot/wave4b):
 *
 *   stream_bot_countdowns        the "Countdown on stream" step's running countdowns: profile, name, the end time (or the
 *                                seconds left while paused), the look, the overlay it is meant for and its subathon rules. So
 *                                a restart or an overlay reload no longer loses them. Deleted when the countdown ends or is
 *                                cleared, and with the profile (FK cascade). Streamer settings only, no viewer data.
 *   stream_bot_decks             phone control decks: profile, name, grid size and buttons (what each runs: an automation, an
 *                                OBS scene, a sound, showing or hiding a source, muting an input). Streamer settings only.
 *   stream_bot_deck_keys         which deck a deck key opens and which of its buttons that key may press (NULL: all). The key
 *                                itself is a stream_bot_devices row of kind 'deck' (only its SHA-256 is kept, Revoke works as
 *                                for any device); FK cascades to the deck and the device row, so a revoked key's row goes when
 *                                the device row is purged (30 days, migration 462).
 *   stream_bot_widget_moderation super-admin kill switch for custom HTML widgets: a row per overlay that was switched off (who,
 *                                why, when), and overlay_id 0 switches every custom widget off. No FK: a row for an overlay
 *                                that is later deleted does nothing.
 *
 * Idempotent. `wave4bDdl(prefix)` builds the same under a test prefix.
 * Run: npm run migrate -- 486_stream_bot_wave4b.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export function wave4bDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('countdowns')} (
            profile_id BIGINT UNSIGNED NOT NULL,
            name VARCHAR(30) NOT NULL,
            data TEXT NOT NULL,
            ends_at DATETIME NULL DEFAULT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (profile_id, name),
            KEY idx_ends (ends_at),
            CONSTRAINT ${prefix}fk_countdowns_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('decks')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            name VARCHAR(60) NOT NULL,
            layout MEDIUMTEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_profile (profile_id, id),
            CONSTRAINT ${prefix}fk_decks_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('deck_keys')} (
            device_id BIGINT UNSIGNED NOT NULL,
            deck_id BIGINT UNSIGNED NOT NULL,
            profile_id BIGINT UNSIGNED NOT NULL,
            label VARCHAR(60) NOT NULL,
            allowed TEXT DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (device_id),
            KEY idx_deck (deck_id),
            KEY idx_profile (profile_id),
            CONSTRAINT ${prefix}fk_deckkeys_deck FOREIGN KEY (deck_id) REFERENCES ${t('decks')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_deckkeys_device FOREIGN KEY (device_id) REFERENCES ${t('devices')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('widget_moderation')} (
            overlay_id BIGINT UNSIGNED NOT NULL,
            blocked_by VARCHAR(32) NOT NULL,
            reason VARCHAR(300) NOT NULL DEFAULT '',
            blocked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (overlay_id)
        ) ${TAIL}`,
    ];
}

export async function up(db) {
    for (const sql of wave4bDdl('stream_bot_')) await db.query(sql);
}

export async function down(db) {
    for (const t of ['widget_moderation', 'deck_keys', 'decks', 'countdowns']) await db.query(`DROP TABLE IF EXISTS \`stream_bot_${t}\``);
}

export default { up, down, wave4bDdl };
