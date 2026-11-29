/**
 * Migration 505: stream bot Wave B, moderation depth (core/stream-bot/moderation, wave-b-report.md).
 *
 *   stream_bot_chat_log             searchable chat history, only for profiles that switch it on (Studio Web Moderation);
 *                                   kept 14 days (data_retention_policy). Viewer text, so /privacy exports and deletes it.
 *   stream_bot_mod_log              what CertiFried's moderation did (sweeps with their undo data, lockdowns, AutoMod queue
 *                                   decisions, shared-ban actions, trusted-viewer timeouts, pings); kept 90 days
 *   stream_bot_shared_ban_members   the opt-in to the shared ban list per profile and platform (share; apply off | review | auto;
 *                                   auto_consent_at: when the streamer agreed to automatic bans in their channel)
 *   stream_bot_shared_bans          the shared list (one row per source profile, platform, viewer); kept 365 days
 *   stream_bot_shared_ban_matches   a listed viewer chatted in a "review" channel and waits for Ban / Ignore; kept 90 days
 *   tokes_auto_responders           match_type 'groups', rule_json (all / any / none phrases), last_match, last_fired_at
 * Rows go with the stream bot profile (FK cascade). Idempotent.
 */
async function hasColumn(db, table, column) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const RETENTION = [
    ['stream_bot_chat_log', 'created_at', 14, 'Wave B chat history (migration 505): only profiles that switched it on'],
    ['stream_bot_mod_log', 'created_at', 90, 'Wave B moderation log (migration 505): sweeps, lockdowns, AutoMod queue, shared bans'],
    ['stream_bot_shared_bans', 'created_at', 365, 'Wave B shared ban list entries (migration 505)'],
    ['stream_bot_shared_ban_matches', 'created_at', 90, 'Wave B shared ban list matches waiting for review (migration 505)'],
];

export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_chat_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        channel_id VARCHAR(64) NULL,
        message_id VARCHAR(64) NULL,
        user_id VARCHAR(64) NULL,
        login VARCHAR(64) NULL,
        name VARCHAR(80) NULL,
        roles VARCHAR(80) NULL,
        text VARCHAR(600) NOT NULL,
        removed VARCHAR(16) NULL DEFAULT NULL,
        occurred_at DATETIME(3) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_profile_time (profile_id, occurred_at),
        KEY idx_profile_login (profile_id, login),
        KEY idx_profile_message (profile_id, message_id),
        KEY idx_account (platform, user_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_chat_log_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_mod_log (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NULL,
        kind VARCHAR(20) NOT NULL,
        action VARCHAR(20) NOT NULL,
        target_id VARCHAR(64) NULL,
        target_login VARCHAR(64) NULL,
        detail JSON NULL,
        undo_data JSON NULL,
        actor VARCHAR(80) NULL,
        undone_at DATETIME NULL DEFAULT NULL,
        expires_at DATETIME NULL DEFAULT NULL,
        expired_at DATETIME NULL DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_profile_kind (profile_id, kind, id),
        KEY idx_expires (expires_at),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_mod_log_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_shared_ban_members (
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        channel_id VARCHAR(64) NOT NULL,
        login VARCHAR(64) NULL,
        share TINYINT(1) NOT NULL DEFAULT 0,
        apply VARCHAR(8) NOT NULL DEFAULT 'off',
        auto_consent_at DATETIME NULL DEFAULT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (profile_id, platform),
        KEY idx_share (platform, share),
        CONSTRAINT fk_sb_shared_members_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_shared_bans (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        source_profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        login VARCHAR(64) NULL,
        reason VARCHAR(300) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_source_user (source_profile_id, platform, user_id),
        KEY idx_user (platform, user_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_shared_bans_profile FOREIGN KEY (source_profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_shared_ban_matches (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        ban_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        user_id VARCHAR(64) NOT NULL,
        login VARCHAR(64) NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at DATETIME NULL DEFAULT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uk_profile_ban (profile_id, ban_id),
        KEY idx_profile_status (profile_id, status),
        KEY idx_account (platform, user_id),
        KEY idx_created (created_at),
        CONSTRAINT fk_sb_shared_matches_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE,
        CONSTRAINT fk_sb_shared_matches_ban FOREIGN KEY (ban_id) REFERENCES stream_bot_shared_bans (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    if (await hasTable(db, 'tokes_auto_responders')) {
        await db.query("ALTER TABLE tokes_auto_responders MODIFY match_type ENUM('contains','exact','starts','word','groups') NOT NULL DEFAULT 'contains'");
        if (!(await hasColumn(db, 'tokes_auto_responders', 'rule_json'))) await db.query('ALTER TABLE tokes_auto_responders ADD COLUMN rule_json TEXT NULL DEFAULT NULL');
        if (!(await hasColumn(db, 'tokes_auto_responders', 'last_match'))) await db.query('ALTER TABLE tokes_auto_responders ADD COLUMN last_match VARCHAR(200) NULL DEFAULT NULL');
        if (!(await hasColumn(db, 'tokes_auto_responders', 'last_fired_at'))) await db.query('ALTER TABLE tokes_auto_responders ADD COLUMN last_fired_at TIMESTAMP NULL DEFAULT NULL');
    }

    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) {
        await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    }
    if (await hasTable(db, 'tokes_auto_responders')) {
        await db.query("DELETE FROM tokes_auto_responders WHERE match_type = 'groups'");
        for (const c of ['rule_json', 'last_match', 'last_fired_at']) if (await hasColumn(db, 'tokes_auto_responders', c)) await db.query(`ALTER TABLE tokes_auto_responders DROP COLUMN ${c}`);
        await db.query("ALTER TABLE tokes_auto_responders MODIFY match_type ENUM('contains','exact','starts','word') NOT NULL DEFAULT 'contains'");
    }
    await db.query('DROP TABLE IF EXISTS stream_bot_shared_ban_matches');
    await db.query('DROP TABLE IF EXISTS stream_bot_shared_bans');
    await db.query('DROP TABLE IF EXISTS stream_bot_shared_ban_members');
    await db.query('DROP TABLE IF EXISTS stream_bot_mod_log');
    await db.query('DROP TABLE IF EXISTS stream_bot_chat_log');
}

export default { up, down, RETENTION };
