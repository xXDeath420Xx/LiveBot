/**
 * Wave 564 — Proxy members and fronting (core/proxy; owner request 2026-12-28). A member who is a plural system (DID, OSDD
 * and others) registers the people who share their account; a message that starts or ends with a member's brackets is
 * reposted under that member's name and avatar through a webhook, and the system can say who is at the front.
 *
 *   proxy_systems   one row per Discord user: the system's name, a tag added after every member's name, autoproxy mode
 *                   ('off' | 'front' | 'latch' | 'member') with its member, whether others may see the front, the time of
 *                   the last switch. A system belongs to the account, not a server: it works wherever proxying is on.
 *   proxy_members   the members: name (unique per system), display name, pronouns, description, colour, avatar (a file
 *                   CertiFried stores, never a link it does not own), brackets (prefix and/or suffix), message count.
 *   proxy_fronters  who is at the front now, and since when (several members can co-front).
 *   proxy_switches  each change of front (the member names as they were), for "who was fronting" history. 365 days.
 *   proxy_messages  each reposted message: who sent it, as which member, where. Lets moderators see the real account
 *                   (/proxy whois, the ❓ reaction, the dashboard list) and the sender edit or delete their own. 90 days.
 * Per-server settings live in guild_feature_config (feature 'proxy'), which needs no migration. Proxying is off until a
 * server switches it on. /privacy delete removes a member's rows (core/privacy-map.js).
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const RETENTION = [
    ['proxy_messages', 'created_at', 90, 'Proxied message log: who sent each reposted message (moderation trace, edit/delete)'],
    ['proxy_switches', 'switched_at', 365, 'Front switch history of plural systems'],
];

export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proxy_systems (
            user_id VARCHAR(20) NOT NULL,
            name VARCHAR(100) NULL,
            tag VARCHAR(40) NULL,
            autoproxy_mode ENUM('off','front','latch','member') NOT NULL DEFAULT 'off',
            autoproxy_member_id INT UNSIGNED NULL,
            latch_member_id INT UNSIGNED NULL,
            front_public TINYINT(1) NOT NULL DEFAULT 1,
            front_changed_at TIMESTAMP NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proxy_members (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            user_id VARCHAR(20) NOT NULL,
            name VARCHAR(80) NOT NULL,
            display_name VARCHAR(80) NULL,
            pronouns VARCHAR(40) NULL,
            description VARCHAR(1000) NULL,
            color CHAR(7) NULL,
            avatar_file VARCHAR(120) NULL,
            prefix VARCHAR(40) NULL,
            suffix VARCHAR(40) NULL,
            message_count INT UNSIGNED NOT NULL DEFAULT 0,
            last_used_at TIMESTAMP NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_proxy_members_name (user_id, name),
            KEY idx_proxy_members_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proxy_fronters (
            user_id VARCHAR(20) NOT NULL,
            member_id INT UNSIGNED NOT NULL,
            since TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, member_id),
            KEY idx_proxy_fronters_member (member_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proxy_switches (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            user_id VARCHAR(20) NOT NULL,
            member_names VARCHAR(1000) NOT NULL DEFAULT '',
            switched_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY idx_proxy_switches_user (user_id, switched_at),
            KEY idx_proxy_switches_at (switched_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS proxy_messages (
            message_id VARCHAR(20) NOT NULL,
            guild_id VARCHAR(20) NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            thread_id VARCHAR(20) NULL,
            webhook_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            member_id INT UNSIGNED NULL,
            member_name VARCHAR(80) NOT NULL,
            original_id VARCHAR(20) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (message_id),
            KEY idx_proxy_messages_guild (guild_id, created_at),
            KEY idx_proxy_messages_user (user_id, channel_id, created_at),
            KEY idx_proxy_messages_at (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    for (const [table, column, days, notes] of RETENTION) {
        await pool.query(`INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes)
            VALUES (?, ?, ?, 1, ?)`, [table, column, days, notes]);
    }
}

export async function down(pool) {
    for (const t of ['proxy_messages', 'proxy_switches', 'proxy_fronters', 'proxy_members', 'proxy_systems']) {
        await pool.query(`DROP TABLE IF EXISTS ${t}`);
    }
    await pool.query(`DELETE FROM data_retention_policy WHERE table_name IN ('proxy_messages', 'proxy_switches')`);
}
