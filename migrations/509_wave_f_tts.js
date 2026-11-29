/**
 * Migration 509: stream bot Wave F, text to speech 2 (core/stream-bot/tts, wave-f-report.md).
 *
 *   stream_bot_tts_voices     a viewer's saved voice in one streamer's channel (!voice): platform account, voice id, when set.
 *                             Unused for 365 days → removed (data_retention_policy on updated_at).
 *   stream_bot_tts_requests   bookkeeping for a text to speech message that holds loyalty points or a channel point redemption:
 *                             who, the source, the cost, the redemption, the status. No message text. Lets a restart give
 *                             back what it cut off; kept 7 days.
 * The TTS settings, the voice and sound-bite library and the review queue settings live in stream_bot_profiles.settings
 * (`ttsPlus`). Rows go with the stream bot profile (FK cascade). Idempotent.
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const RETENTION = [
    ['stream_bot_tts_voices', 'updated_at', 365, 'Wave F saved text to speech voices (migration 509): removed after a year without a change'],
    ['stream_bot_tts_requests', 'created_at', 7, 'Wave F text to speech requests that held points or a redemption (migration 509): restart refunds'],
];

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_tts_voices (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        login VARCHAR(64) NULL,
        voice VARCHAR(50) NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_profile_account (profile_id, platform, user_id),
        KEY idx_account (platform, user_id),
        KEY idx_updated (updated_at),
        CONSTRAINT fk_sb_tts_voices_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_tts_requests (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        channel_id VARCHAR(64) NULL,
        user_id VARCHAR(64) NULL,
        login VARCHAR(64) NULL,
        name VARCHAR(80) NULL,
        viewer_id BIGINT UNSIGNED NULL,
        source VARCHAR(10) NOT NULL,
        payment VARCHAR(16) NOT NULL,
        reward_id VARCHAR(64) NULL,
        redemption_id VARCHAR(64) NULL,
        cost INT UNSIGNED NOT NULL DEFAULT 0,
        status VARCHAR(12) NOT NULL DEFAULT 'waiting',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at DATETIME NULL DEFAULT NULL,
        PRIMARY KEY (id),
        KEY idx_profile_time (profile_id, created_at),
        KEY idx_status (status, created_at),
        KEY idx_account (platform, user_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_tts_requests_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    await db.query('DROP TABLE IF EXISTS stream_bot_tts_requests');
    await db.query('DROP TABLE IF EXISTS stream_bot_tts_voices');
}

export default { up, down, RETENTION };
