/**
 * Migration 506: stream bot Wave C, channel points and viewer effects (core/stream-bot/effects, wave-c-report.md).
 *
 *   stream_bot_effect_requests   one row per accepted Effect board request: the viewer's platform account, the effect, how it was
 *                                paid (loyalty points held, a channel point redemption, or free for the streamer's tests), the
 *                                status (queued, running, done, refunded, failed) and the automation run. The 72-hour replay and
 *                                refund log; kept 7 days (data_retention_policy). /privacy exports and deletes a viewer's rows.
 * The board's settings, the effect list, the reward rules and the game vote live in stream_bot_profiles.settings (no table).
 * Rows go with the stream bot profile (FK cascade). Idempotent.
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const RETENTION = [
    ['stream_bot_effect_requests', 'created_at', 7, 'Wave C Effect board requests (migration 506): the 72-hour replay and refund log'],
];

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_effect_requests (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        effect_id VARCHAR(16) NOT NULL,
        effect_name VARCHAR(60) NULL,
        platform VARCHAR(8) NOT NULL,
        channel_id VARCHAR(64) NULL,
        user_id VARCHAR(64) NULL,
        login VARCHAR(64) NULL,
        name VARCHAR(80) NULL,
        viewer_id BIGINT UNSIGNED NULL,
        payment VARCHAR(16) NOT NULL,
        reward_id VARCHAR(64) NULL,
        redemption_id VARCHAR(64) NULL,
        price INT UNSIGNED NOT NULL DEFAULT 0,
        quantity SMALLINT UNSIGNED NOT NULL DEFAULT 1,
        option_text VARCHAR(40) NULL,
        source VARCHAR(10) NOT NULL DEFAULT 'chat',
        status VARCHAR(12) NOT NULL DEFAULT 'queued',
        detail VARCHAR(300) NULL,
        run_id BIGINT UNSIGNED NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        finished_at DATETIME NULL DEFAULT NULL,
        refunded_at DATETIME NULL DEFAULT NULL,
        PRIMARY KEY (id),
        KEY idx_profile_time (profile_id, created_at),
        KEY idx_status (status, created_at),
        KEY idx_account (platform, user_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_effect_requests_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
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
    await db.query('DROP TABLE IF EXISTS stream_bot_effect_requests');
}

export default { up, down, RETENTION };
