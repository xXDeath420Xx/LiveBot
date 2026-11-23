/**
 * Migration 484 (stream bot wave 4, 2026-11-21; core/stream-bot/wave4):
 *
 *   stream_bot_variables.expires_at   NULL for a value kept until changed (every row so far). "Set a value that expires" sets it;
 *                                      the once-a-minute sweep deletes the row when the time has passed and raises
 *                                      "A value that expires ran out". The row goes with the variable (profile delete, a
 *                                      viewer's /privacy delete), so nothing new is kept.
 *   stream_bot_group_members          viewers the streamer put in one of their own groups (Streamer.bot user groups, Firebot
 *                                      custom roles): profile, group name, the viewer record and when. Hangs off
 *                                      stream_bot_profiles and stream_bot_viewers with ON DELETE CASCADE, so a streamer's
 *                                      profile delete and a viewer record's delete take the rows with them;
 *                                      core/stream-bot/wave4/privacy.js also exports and deletes them by account. Kept until
 *                                      the streamer or an automation takes the viewer out; no retention row (like the points).
 *
 * Idempotent. `wave4Ddl(prefix)` builds the same under a test prefix.
 * Run: npm run migrate -- 484_stream_bot_wave4.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export function wave4Ddl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('group_members')} (
            profile_id BIGINT UNSIGNED NOT NULL,
            group_name VARCHAR(40) NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            added_by VARCHAR(100) DEFAULT NULL,
            added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (profile_id, group_name, viewer_id),
            KEY idx_viewer (viewer_id),
            CONSTRAINT ${prefix}fk_groupmem_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_groupmem_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

async function columnExists(db, table, column) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

export async function addExpiry(db, prefix = 'stream_bot_') {
    const table = `${prefix}variables`;
    if (await columnExists(db, table, 'expires_at')) return false;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN expires_at DATETIME NULL DEFAULT NULL, ADD KEY idx_expires (expires_at)`);
    return true;
}

export async function up(db) {
    if (await addExpiry(db, 'stream_bot_')) console.log('[migrate 484] added stream_bot_variables.expires_at');
    for (const sql of wave4Ddl('stream_bot_')) await db.query(sql);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS `stream_bot_group_members`');
    if (await columnExists(db, 'stream_bot_variables', 'expires_at')) await db.query('ALTER TABLE `stream_bot_variables` DROP KEY idx_expires, DROP COLUMN expires_at');
}

export default { up, down, wave4Ddl, addExpiry };
