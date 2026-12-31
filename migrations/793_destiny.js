/**
 * Migration 793: Destiny 2 (core/destiny/): career lookups, clans, leaderboards and the weekly reset post.
 *
 *   destiny_settings      what a server chose (the page "Destiny 2"); off until somebody switches it on. last_week: the week whose reset post
 *                         went out, or the week the server began with
 *   destiny_links         which Bungie name a member says is theirs, in one server; nobody proves it. The numbers are what the leaderboards
 *                         compare, read twice a day; played_ms: when they last played, so that nothing is read again for who did not play.
 *                         left_at: they left the server and are shown nowhere; the row goes 30 days later (jobs/destiny-scheduler.js)
 *   destiny_clans         the clans of a server. seeded_at: since when its members are compared (only while joins and leaves are posted)
 *   destiny_clan_members  who was in a clan when it was last looked at, to see who is new and who left. Bungie names, no Discord accounts.
 *                         missing_since: not in the list any more, for one look so far
 *   destiny_api_state     one row for the whole bot: when the next call to Bungie may be made, a pause Bungie asked for, and how it went
 *
 * The bot runs without these tables: the commands say that Destiny is off, and each process keeps the pace towards Bungie by itself. Re-runnable.
 */
const T = 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_settings (
            guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
            enabled TINYINT(1) NOT NULL DEFAULT 0,
            leaderboards_enabled TINYINT(1) NOT NULL DEFAULT 1,
            clan_posts TINYINT(1) NOT NULL DEFAULT 0,
            clan_channel_id VARCHAR(20) NULL DEFAULT NULL,
            weekly_enabled TINYINT(1) NOT NULL DEFAULT 0,
            weekly_channel_id VARCHAR(20) NULL DEFAULT NULL,
            last_week VARCHAR(10) NULL DEFAULT NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_links (
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            membership_type TINYINT UNSIGNED NOT NULL,
            membership_id VARCHAR(20) NOT NULL,
            bungie_name VARCHAR(64) NOT NULL,
            linked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            played_ms BIGINT NULL DEFAULT NULL,
            minutes INT UNSIGNED NULL DEFAULT NULL,
            raid_clears INT UNSIGNED NULL DEFAULT NULL,
            dungeon_clears INT UNSIGNED NULL DEFAULT NULL,
            pvp_matches INT UNSIGNED NULL DEFAULT NULL,
            pvp_wins INT UNSIGNED NULL DEFAULT NULL,
            pvp_kd DECIMAL(8,3) NULL DEFAULT NULL,
            synced_at DATETIME NULL DEFAULT NULL,
            tried_at DATETIME NULL DEFAULT NULL,
            problem VARCHAR(20) NULL DEFAULT NULL,
            left_at DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (guild_id, user_id),
            UNIQUE KEY uq_account (guild_id, membership_id),
            KEY idx_user (user_id),
            KEY idx_account (membership_id),
            KEY idx_tried (tried_at)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_clans (
            guild_id VARCHAR(20) NOT NULL,
            clan_id VARCHAR(20) NOT NULL,
            name VARCHAR(100) NOT NULL,
            tag VARCHAR(20) NULL DEFAULT NULL,
            members SMALLINT UNSIGNED NULL DEFAULT NULL,
            added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            seeded_at DATETIME NULL DEFAULT NULL,
            checked_at DATETIME NULL DEFAULT NULL,
            problem VARCHAR(255) NULL DEFAULT NULL,
            PRIMARY KEY (guild_id, clan_id)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_clan_members (
            guild_id VARCHAR(20) NOT NULL,
            clan_id VARCHAR(20) NOT NULL,
            membership_id VARCHAR(20) NOT NULL,
            name VARCHAR(64) NOT NULL,
            missing_since DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (guild_id, clan_id, membership_id)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_api_state (
            id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
            next_slot_ms BIGINT NOT NULL DEFAULT 0,
            paused_until_ms BIGINT NOT NULL DEFAULT 0,
            paused_why VARCHAR(20) NULL DEFAULT NULL,
            last_ok_at DATETIME NULL DEFAULT NULL,
            last_problem_at DATETIME NULL DEFAULT NULL,
            last_problem VARCHAR(20) NULL DEFAULT NULL,
            last_problem_code INT NULL DEFAULT NULL
        ) ${T}`);
    await db.query('INSERT IGNORE INTO destiny_api_state (id) VALUES (1)');
}

export async function down(db) {
    for (const table of ['destiny_clan_members', 'destiny_clans', 'destiny_links', 'destiny_settings', 'destiny_api_state']) await db.query(`DROP TABLE IF EXISTS ${table}`);
}

export default { up, down };
