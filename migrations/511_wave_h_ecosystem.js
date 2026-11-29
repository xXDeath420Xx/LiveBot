/**
 * Migration 511: stream bot Wave H, ecosystem and command depth (wave-h-report.md). Additive only. Idempotent.
 *
 *   stream_bot_activity_log    who changed what (#54): the owner, an editor, a moderator in chat, an import, a pack, a developer
 *                              key or Studio's AI tools; area, action, target and a short before/after. Kept 180 days.
 *   stream_bot_editors         delegated editors (#54): a CertiFried account the streamer let into named areas of Studio Web.
 *                              An invite is a one-time link (only its sha256 is stored); revoked rows are kept for the log.
 *   stream_bot_api_keys        developer event API keys (#26): per streamer, scoped, revocable. Only the sha256 of a key is stored;
 *                              the key itself is shown once when it is made.
 *   tokes_custom_commands      + cmd_options (#45): reply style, live-only / offline-only, expiry, "fires after N viewers type it"
 *   tokes_channel_commands     + cmd_options (#45) for the built-in commands
 *   tokes_giveaway_prize_keys  prize keys for giveaways (#52): stored encrypted (utils/encryption.js); a winner sees theirs once on
 *                              a reveal page, signed in as the winning account. Only the sha256 of the reveal link is stored. A key
 *                              is wiped 30 days after it was shown (or its link expired); rows go after 400 days.
 *   tokes_giveaway_schedules   scheduled giveaways (#52): open on a timer, draw after N minutes, give the next key from a list
 * Everything starts switched off. Nothing here records money.
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
export const RETENTION = Object.freeze([
    ['stream_bot_activity_log', 'created_at', 180, 'Wave H activity log (migration 511): who changed which command, filter, reward, automation or setting'],
    ['tokes_giveaway_prize_keys', 'created_at', 400, 'Wave H giveaway prize keys (migration 511): the key itself is wiped 30 days after it was shown'],
]);

/** The stream bot tables under a prefix (tests use a throwaway one; constraint names carry it so they never clash). */
export function waveHDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('activity_log')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            actor_kind VARCHAR(10) NOT NULL,
            actor_id VARCHAR(64) NULL,
            actor_name VARCHAR(100) NULL,
            area VARCHAR(20) NOT NULL,
            action VARCHAR(20) NOT NULL,
            target VARCHAR(120) NULL,
            detail MEDIUMTEXT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_profile_time (profile_id, created_at),
            KEY idx_profile_area (profile_id, area, created_at),
            KEY idx_created (created_at),
            CONSTRAINT ${prefix}fk_sb_activity_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('editors')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            user_id VARCHAR(32) NULL,
            user_name VARCHAR(100) NULL,
            label VARCHAR(60) NULL,
            areas VARCHAR(200) NOT NULL,
            status VARCHAR(10) NOT NULL DEFAULT 'invited',
            invite_hash CHAR(64) NULL,
            invite_expires_at DATETIME NULL DEFAULT NULL,
            twitch_login VARCHAR(40) NULL,
            created_by VARCHAR(100) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            accepted_at DATETIME NULL DEFAULT NULL,
            revoked_at DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uq_invite (invite_hash),
            KEY idx_profile (profile_id, status),
            KEY idx_user (user_id, status),
            CONSTRAINT ${prefix}fk_sb_editors_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('api_keys')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            name VARCHAR(60) NOT NULL,
            key_prefix VARCHAR(16) NOT NULL,
            key_hash CHAR(64) NOT NULL,
            scopes VARCHAR(400) NOT NULL,
            created_by VARCHAR(100) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            last_used_at DATETIME NULL DEFAULT NULL,
            revoked_at DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (id),
            UNIQUE KEY uq_key_hash (key_hash),
            KEY idx_profile (profile_id),
            CONSTRAINT ${prefix}fk_sb_api_keys_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

/** The channel bot giveaway tables under a prefix ('tokes_' in production). */
export function prizeDdl(prefix = 'tokes_', channelsTable = 'tokes_channels') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('giveaway_prize_keys')} (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            channel_id INT UNSIGNED NOT NULL,
            pool VARCHAR(40) NOT NULL DEFAULT 'default',
            label VARCHAR(80) NOT NULL,
            key_enc TEXT NULL,
            status VARCHAR(10) NOT NULL DEFAULT 'ready',
            giveaway_id INT NULL,
            winner_platform VARCHAR(10) NULL,
            winner_user_id VARCHAR(64) NULL,
            winner_name VARCHAR(100) NULL,
            reveal_hash CHAR(64) NULL,
            assigned_at DATETIME NULL DEFAULT NULL,
            reveal_until DATETIME NULL DEFAULT NULL,
            revealed_at DATETIME NULL DEFAULT NULL,
            wiped_at DATETIME NULL DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_reveal (reveal_hash),
            KEY idx_channel_pool (channel_id, pool, status),
            KEY idx_giveaway (giveaway_id),
            KEY idx_created (created_at),
            CONSTRAINT ${prefix}fk_prize_keys_channel FOREIGN KEY (channel_id) REFERENCES \`${channelsTable}\` (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('giveaway_schedules')} (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            channel_id INT UNSIGNED NOT NULL,
            title VARCHAR(200) NOT NULL,
            keyword VARCHAR(30) NOT NULL DEFAULT 'join',
            rules TEXT NULL,
            pool VARCHAR(40) NOT NULL DEFAULT 'default',
            every_hours SMALLINT UNSIGNED NOT NULL DEFAULT 24,
            open_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 10,
            only_live TINYINT(1) NOT NULL DEFAULT 1,
            enabled TINYINT(1) NOT NULL DEFAULT 0,
            next_run_at DATETIME NULL DEFAULT NULL,
            last_run_at DATETIME NULL DEFAULT NULL,
            last_giveaway_id INT NULL,
            last_result VARCHAR(200) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_channel (channel_id),
            KEY idx_due (enabled, next_run_at),
            CONSTRAINT ${prefix}fk_giveaway_schedules_channel FOREIGN KEY (channel_id) REFERENCES \`${channelsTable}\` (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

export const WAVE_H_TABLES = Object.freeze(['activity_log', 'editors', 'api_keys']);
export const PRIZE_TABLES = Object.freeze(['giveaway_prize_keys', 'giveaway_schedules']);

export async function up(db) {
    for (const sql of waveHDdl('stream_bot_')) await db.query(sql);
    if (await hasTable(db, 'tokes_channels')) for (const sql of prizeDdl('tokes_')) await db.query(sql);
    for (const table of ['tokes_custom_commands', 'tokes_channel_commands']) {
        if (await hasTable(db, table)) await db.query(`ALTER TABLE \`${table}\` ADD COLUMN IF NOT EXISTS cmd_options TEXT NULL DEFAULT NULL`);
    }
    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    for (const table of ['tokes_custom_commands', 'tokes_channel_commands']) {
        if (await hasTable(db, table)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN IF EXISTS cmd_options`);
    }
    for (const n of [...PRIZE_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`tokes_${n}\``);
    for (const n of [...WAVE_H_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`stream_bot_${n}\``);
}

export default { up, down };
