/**
 * Migration 794: Destiny 2, second part: Xûr, proof that a Bungie name is somebody's own, and roles for the members of a clan.
 *
 *   destiny_accounts      whose Bungie account it is, proven by signing in with Bungie once (core/destiny/signin.js). One for each person, one
 *                         person for each account. No token is kept: the sign-in is over when this row is written. In which servers it counts
 *                         is in destiny_links, as for a name that was only typed; a link is confirmed when this table has the same pair
 *   destiny_clan_roles    the role for members of a clan of a server. rank_name: 'all', or a rank of the clan in words
 *   destiny_role_grants   the roles the bot gave because of that. Only these are ever taken back. given_at: Discord said yes (NULL: asked, and
 *                         no answer yet); missing_since: not in the clan any more, for one look so far; take_back: staff decided that it goes, whatever the clan says
 *   destiny_settings      the switches for both, off; last_xur: the visit that was posted, or the one the server began with
 *   destiny_clans         tried_at: the last look, whole or not (checked_at: the last whole one); misses: how many in a row were not whole;
 *                         gone_since: Bungie knows no such clan any more
 *   destiny_api_state     xur_*: is he here, since when, when that was looked at last, and the answers without him
 *                         in a row (a visit is over after three of them in half an hour)
 *
 * The code needs this together with 793: until both have run, the commands and the page say that Destiny 2 is not ready yet, and the jobs wait
 * (notReady in core/destiny/bungie.js). Re-runnable.
 */
const T = 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_accounts (
            user_id VARCHAR(20) NOT NULL PRIMARY KEY,
            membership_type TINYINT UNSIGNED NOT NULL,
            membership_id VARCHAR(20) NOT NULL,
            bungie_name VARCHAR(64) NOT NULL,
            confirmed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_account (membership_id)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_clan_roles (
            guild_id VARCHAR(20) NOT NULL,
            clan_id VARCHAR(20) NOT NULL,
            rank_name VARCHAR(16) NOT NULL DEFAULT 'all',
            role_id VARCHAR(20) NOT NULL,
            PRIMARY KEY (guild_id, clan_id, rank_name)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS destiny_role_grants (
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            role_id VARCHAR(20) NOT NULL,
            asked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            given_at DATETIME NULL DEFAULT NULL,
            missing_since DATETIME NULL DEFAULT NULL,
            take_back TINYINT(1) NOT NULL DEFAULT 0,
            PRIMARY KEY (guild_id, user_id, role_id),
            KEY idx_user (user_id)
        ) ${T}`);
    await db.query(`
        ALTER TABLE destiny_settings
            ADD COLUMN IF NOT EXISTS xur_enabled TINYINT(1) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS xur_channel_id VARCHAR(20) NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS last_xur VARCHAR(30) NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS clan_roles_enabled TINYINT(1) NOT NULL DEFAULT 0`);
    await db.query(`
        ALTER TABLE destiny_clans
            ADD COLUMN IF NOT EXISTS tried_at DATETIME NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS misses SMALLINT UNSIGNED NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS gone_since DATETIME NULL DEFAULT NULL`);
    await db.query(`
        ALTER TABLE destiny_api_state
            ADD COLUMN IF NOT EXISTS xur_here TINYINT(1) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS xur_visit VARCHAR(30) NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS xur_looked_ms BIGINT NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS xur_misses TINYINT UNSIGNED NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS xur_missing_ms BIGINT NOT NULL DEFAULT 0`);
}

export async function down(db) {
    for (const table of ['destiny_role_grants', 'destiny_clan_roles', 'destiny_accounts']) await db.query(`DROP TABLE IF EXISTS ${table}`);
    await db.query('ALTER TABLE IF EXISTS destiny_settings DROP COLUMN IF EXISTS xur_enabled, DROP COLUMN IF EXISTS xur_channel_id, DROP COLUMN IF EXISTS last_xur, DROP COLUMN IF EXISTS clan_roles_enabled');
    await db.query('ALTER TABLE IF EXISTS destiny_clans DROP COLUMN IF EXISTS tried_at, DROP COLUMN IF EXISTS misses, DROP COLUMN IF EXISTS gone_since');
    await db.query('ALTER TABLE IF EXISTS destiny_api_state DROP COLUMN IF EXISTS xur_here, DROP COLUMN IF EXISTS xur_visit, DROP COLUMN IF EXISTS xur_looked_ms, DROP COLUMN IF EXISTS xur_misses, DROP COLUMN IF EXISTS xur_missing_ms');
}

export default { up, down };
