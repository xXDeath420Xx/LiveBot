/**
 * Migration 503: stream bot wave A, "commands, timers and channel basics" (core/stream-bot/channel-basics, wave-a-report.md).
 *
 *   tokes_global_command_config  the channel bot's ready-made commands: uptime, game, title, followage, accountage, lurk, commands.
 *                                Built-ins like !so and !source (services/certifried-bot/command-registry.js), but OFF in every
 *                                channel until the channel switches them on (command-registry.js builtinOn). Inserted once and
 *                                never overwritten (INSERT IGNORE keeps later edits).
 *   tokes_channel_commands.custom_name   a channel's new name for a built-in (rename); NULL keeps the key
 *   stream_bot_timer_groups      timers that take turns (channel-basics/timer-groups.js)
 *   tokes_timers.group_id        the group a stream bot timer belongs to (NULL: it runs on its own, as before)
 *   stream_bot_bot_accounts      the streamer's own bot account per platform (Twitch / Kick); tokens encrypted with
 *                                utils/encryption.js; status active | needs_reauth, last_error in plain words
 * No viewer data. Rows go with the stream bot profile (FK cascade). Idempotent.
 */
async function hasConstraint(db, table, name) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]);
    return rows.length > 0;
}

const DEFAULTS = [
    ['uptime', '[]', 'utility', 'How long the stream has been live', 10],
    ['game', '["category"]', 'utility', 'The category now; mods can type !game <name> to change it', 10],
    ['title', '[]', 'utility', 'The stream title; mods can type !title <text> to change it', 10],
    ['followage', '["followtime"]', 'utility', 'How long a viewer has followed (Twitch)', 10],
    ['accountage', '["created"]', 'utility', 'How old a viewer\'s account is (Twitch)', 10],
    ['lurk', '[]', 'fun', 'Tell chat you are watching quietly', 30],
    ['commands', '["cmds"]', 'utility', 'The commands this channel answers', 15],
];

export async function up(db) {
    for (const [key, aliases, category, description, cooldown] of DEFAULTS) {
        await db.query(`INSERT IGNORE INTO tokes_global_command_config
            (command_key, is_enabled, default_aliases, default_response, category, description, cooldown_default, mod_only, broadcaster_only)
            VALUES (?, 1, ?, NULL, ?, ?, ?, 0, 0)`, [key, aliases, category, description, cooldown]);
    }
    await db.query('ALTER TABLE tokes_channel_commands ADD COLUMN IF NOT EXISTS custom_name VARCHAR(50) NULL DEFAULT NULL AFTER command_key');

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_timer_groups (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        name VARCHAR(60) NOT NULL,
        interval_min INT NOT NULL DEFAULT 15,
        min_chat_lines INT NOT NULL DEFAULT 0,
        only_live TINYINT(1) NOT NULL DEFAULT 0,
        platforms VARCHAR(10) NOT NULL DEFAULT 'all',
        rotation VARCHAR(8) NOT NULL DEFAULT 'rotate',
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        next_index INT NOT NULL DEFAULT 0,
        last_sent_at TIMESTAMP NULL DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        KEY idx_profile (profile_id),
        CONSTRAINT fk_sb_timer_groups_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await db.query('ALTER TABLE tokes_timers ADD COLUMN IF NOT EXISTS group_id BIGINT UNSIGNED NULL DEFAULT NULL');
    await db.query('ALTER TABLE tokes_timers ADD KEY IF NOT EXISTS idx_group (group_id)');
    if (!(await hasConstraint(db, 'tokes_timers', 'fk_tokes_timers_sb_group'))) {
        await db.query(`ALTER TABLE tokes_timers ADD CONSTRAINT fk_tokes_timers_sb_group FOREIGN KEY (group_id)
                        REFERENCES stream_bot_timer_groups (id) ON DELETE SET NULL`);
    }

    await db.query(`CREATE TABLE IF NOT EXISTS stream_bot_bot_accounts (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        profile_id BIGINT UNSIGNED NOT NULL,
        platform VARCHAR(8) NOT NULL,
        bot_user_id VARCHAR(32) NOT NULL,
        bot_login VARCHAR(64) NOT NULL DEFAULT '',
        access_token TEXT NULL,
        refresh_token TEXT NULL,
        expires_at DATETIME NULL DEFAULT NULL,
        scopes VARCHAR(500) NOT NULL DEFAULT '',
        status VARCHAR(16) NOT NULL DEFAULT 'active',
        last_error VARCHAR(300) NULL DEFAULT NULL,
        last_used_at TIMESTAMP NULL DEFAULT NULL,
        linked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uk_profile_platform (profile_id, platform),
        KEY idx_bot_user (platform, bot_user_id),
        CONSTRAINT fk_sb_bot_accounts_profile FOREIGN KEY (profile_id) REFERENCES stream_bot_profiles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    if (await hasConstraint(db, 'tokes_timers', 'fk_tokes_timers_sb_group')) await db.query('ALTER TABLE tokes_timers DROP FOREIGN KEY fk_tokes_timers_sb_group');
    await db.query('ALTER TABLE tokes_timers DROP KEY IF EXISTS idx_group, DROP COLUMN IF EXISTS group_id');
    await db.query('DROP TABLE IF EXISTS stream_bot_timer_groups');
    await db.query('DROP TABLE IF EXISTS stream_bot_bot_accounts');
    await db.query('ALTER TABLE tokes_channel_commands DROP COLUMN IF EXISTS custom_name');
    await db.query("DELETE FROM tokes_global_command_config WHERE command_key IN ('uptime', 'game', 'title', 'followage', 'accountage', 'lurk', 'commands')");
}
