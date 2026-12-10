/**
 * Migration 530: the self-updating Discord line-up panel (core/stream-bot/community/lineup-panel.js).
 *
 *   stream_bot_lineup_panels   one row per stream bot profile that put its viewer line-up in a Discord channel: the
 *                              server, channel and message, the bot that posted it (only that bot can edit it), and
 *                              how the last edit went (status ok / gone / no_access / no_bot / error, the error shown on
 *                              the dashboard, edited_at = the last successful edit or post).
 *
 * No column names a person (bot_user_id is the posting bot, NOT_PERSON_COLUMNS in core/privacy-map.js); the viewer
 * names live in the profile settings (`viewerQueue`), not here. Hangs off stream_bot_profiles with ON DELETE CASCADE,
 * so it goes with the profile; no retention row of its own.
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS; down() drops the table. `lineupPanelDdl(prefix)` builds the same table under a
 * test prefix (tests/stream-bot-lineup-db.test.js).
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export function lineupPanelDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('lineup_panels')} (
            profile_id BIGINT UNSIGNED NOT NULL,
            guild_id VARCHAR(20) NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            message_id VARCHAR(20) NULL DEFAULT NULL,
            bot_user_id VARCHAR(20) NULL DEFAULT NULL,
            status VARCHAR(16) NOT NULL DEFAULT 'ok',
            error VARCHAR(255) NULL DEFAULT NULL,
            edited_at DATETIME NULL DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (profile_id),
            KEY idx_status (status),
            CONSTRAINT ${prefix}fk_lineup_panels_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

export const LINEUP_PANEL_TABLES = Object.freeze(['lineup_panels']);

export async function up(db) {
    for (const sql of lineupPanelDdl('stream_bot_')) await db.query(sql);
}

export async function down(db) {
    for (const n of [...LINEUP_PANEL_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`stream_bot_${n}\``);
}

export default { up, down };
