/**
 * Migration 525: translation settings and member preferences (core/translate/config.js).
 *
 *   translation_config        one row per guild: whether the translation features are on, the languages its members
 *                             use (JSON array of en/de/es), flag-reaction translation and how long those replies stay
 *                             (minutes, 0 = keep), the channels where every message is translated (JSON array of
 *                             channel ids), voice captions, reading translations aloud and in which language.
 *   translation_user_prefs    one row per member: their saved language (NULL = none) and whether they opted out of
 *                             being translated.
 *
 * Retention: kept until the guild removes the bot or the member clears their preferences. No message text is stored.
 * Idempotent: CREATE TABLE IF NOT EXISTS.
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export const TRANSLATION_TABLES = Object.freeze(['translation_config', 'translation_user_prefs']);

export function translationDdl() {
    return [
        `CREATE TABLE IF NOT EXISTS translation_config (
            guild_id VARCHAR(20) NOT NULL,
            enabled TINYINT NOT NULL DEFAULT 0,
            languages JSON NULL,
            reactions TINYINT NOT NULL DEFAULT 1,
            reaction_delete_after_min SMALLINT NOT NULL DEFAULT 10,
            auto_channels JSON NULL,
            voice_captions TINYINT NOT NULL DEFAULT 0,
            voice_speak TINYINT NOT NULL DEFAULT 0,
            voice_speak_language VARCHAR(5) NOT NULL DEFAULT 'en',
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id)
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS translation_user_prefs (
            user_id VARCHAR(20) NOT NULL,
            language VARCHAR(5) NULL,
            opted_out TINYINT NOT NULL DEFAULT 0,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id)
        ) ${TAIL}`,
    ];
}

export async function up(db) {
    for (const sql of translationDdl()) await db.query(sql);
}

export async function down(db) {
    for (const n of [...TRANSLATION_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`${n}\``);
}

export default { up, down };
