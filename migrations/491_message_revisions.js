/*
 * Migration 491 (2026-11-22): message_revisions, every version of an edited message (core/message-revisions.js).
 *
 *   message_log_id   the message_logs row (FK, ON DELETE CASCADE): a version goes wherever its message goes, so a
 *                    server's shorter retention, /privacy opt-out, /privacy delete and the departed-server purge
 *                    (core/departed-message-purge.js) remove versions with the message
 *   message_id       the Discord message (with version_at, unique: several of our bots record the same edit once)
 *   guild_id, channel_id, author_id   scoping for the dashboard's message lookup; author_id for /privacy export
 *   version_at       ms: the version's edited timestamp, or the send time for the version before the first edit
 *   content, embeds_json, attachment_urls   the version (embeds_json: utils/embed-summary.js)
 *   edited_at        when this version was made by an edit (NULL for the version as sent / first stored)
 *   editor_id, editor_tag   who made the edit (the author, or the webhook), NULL when not known
 *   collapsed        bot posts keep at most 25 versions; edits folded into the newest row past that
 *   captured_at      when we stored it
 *
 * No time limit of its own and no backfill. Safe to re-run. Run: npm run migrate -- 491_message_revisions.js
 */
export const TABLE = 'message_revisions';

export const CREATE = `CREATE TABLE IF NOT EXISTS message_revisions (
    id BIGINT NOT NULL AUTO_INCREMENT,
    message_log_id BIGINT NOT NULL,
    message_id VARCHAR(20) NOT NULL,
    guild_id VARCHAR(20) NOT NULL,
    channel_id VARCHAR(20) NOT NULL,
    author_id VARCHAR(20) NOT NULL,
    version_at BIGINT NOT NULL,
    content TEXT NULL,
    embeds_json TEXT NULL,
    attachment_urls TEXT NULL,
    edited_at TIMESTAMP NULL DEFAULT NULL,
    editor_id VARCHAR(20) NULL DEFAULT NULL,
    editor_tag VARCHAR(100) NULL DEFAULT NULL,
    collapsed INT NOT NULL DEFAULT 0,
    captured_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id),
    UNIQUE KEY uniq_message_version (message_id, version_at),
    KEY idx_guild_message (guild_id, message_id),
    KEY idx_log (message_log_id),
    KEY idx_author (author_id),
    CONSTRAINT fk_message_revisions_log FOREIGN KEY (message_log_id) REFERENCES message_logs (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

async function hasTable(db, table) {
    const [rows] = await db.execute(
        'SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db, 'message_logs'))) {
        console.log('[migrate 491] message_logs does not exist; nothing to do');
        return;
    }
    if (await hasTable(db, TABLE)) return;
    await db.execute(CREATE);
}

export async function down(db) {
    await db.execute('DROP TABLE IF EXISTS message_revisions');
}
