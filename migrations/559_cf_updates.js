/**
 * Wave 559 — CertiFried updates: posts that tell servers what changed in the bot.
 *
 * Nothing ever announced a change. Drafts now fill in from the changes that ship (core/cf-updates.js reads the
 * deployed git history); the owner edits one and presses Publish on the owner console (/super-admin/updates).
 * Publishing posts it in the CertiFried server's updates channel, adds it to /changelog, and posts it in every
 * server that picked a channel for it, through that server's own bot. Servers opt in; none receive it by default.
 *
 *   cf_updates          id, kind ('roundup' | 'major'), title, body (Discord markdown), status ('draft' | 'published'
 *                       | 'discarded'), body_edited (1 once the owner saved their own text: later changes are attached
 *                       but never rewrite it), created_at, updated_at, published_at, published_by, source_message_id
 *   cf_update_commits   sha, subject, committed_at, update_id (NULL until a draft takes it), seen_at.
 *                       Each shipped commit is read once, so a commit never lands in two drafts.
 *   cf_update_posts     update_id + guild_id: channel, message, status ('sent' | 'failed'), error, posted_at.
 *                       What each server received, so a failed one can be sent again.
 *   cf_update_settings  one row: the CertiFried server and its updates channel.
 *   guilds.cf_updates_channel_id  the channel a server receives updates in; NULL = off (the default).
 *
 * Owner request 2026-12-25.
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cf_updates (
            id                INT UNSIGNED NOT NULL AUTO_INCREMENT,
            kind              ENUM('roundup','major') NOT NULL DEFAULT 'roundup',
            title             VARCHAR(256) NOT NULL,
            body              TEXT NOT NULL,
            status            ENUM('draft','published','discarded') NOT NULL DEFAULT 'draft',
            body_edited       TINYINT(1) NOT NULL DEFAULT 0,
            created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            published_at      DATETIME NULL,
            published_by      VARCHAR(20) NULL,
            source_message_id VARCHAR(20) NULL,
            PRIMARY KEY (id),
            KEY idx_status (status, published_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cf_update_commits (
            sha          CHAR(40) NOT NULL,
            subject      VARCHAR(512) NOT NULL,
            committed_at DATETIME NOT NULL,
            update_id    INT UNSIGNED NULL,
            seen_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (sha),
            KEY idx_update (update_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cf_update_posts (
            update_id  INT UNSIGNED NOT NULL,
            guild_id   VARCHAR(20) NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            message_id VARCHAR(20) NULL,
            status     ENUM('sent','failed') NOT NULL,
            error      VARCHAR(255) NULL,
            posted_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (update_id, guild_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cf_update_settings (
            id                TINYINT UNSIGNED NOT NULL DEFAULT 1,
            source_guild_id   VARCHAR(20) NULL,
            source_channel_id VARCHAR(20) NULL,
            updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    const [cols] = await pool.query("SHOW COLUMNS FROM guilds LIKE 'cf_updates_channel_id'");
    if (!cols.length) await pool.query('ALTER TABLE guilds ADD COLUMN cf_updates_channel_id VARCHAR(20) NULL DEFAULT NULL');
}

export async function down(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM guilds LIKE 'cf_updates_channel_id'");
    if (cols.length) await pool.query('ALTER TABLE guilds DROP COLUMN cf_updates_channel_id');
    for (const t of ['cf_update_settings', 'cf_update_posts', 'cf_update_commits', 'cf_updates']) {
        await pool.query(`DROP TABLE IF EXISTS ${t}`);
    }
}
