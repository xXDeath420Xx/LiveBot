/**
 * Migration 548: viewer opt-outs (core/viewer-optouts.js). One row per Twitch, Kick or YouTube account whose owner chose,
 * on /privacy/viewer, that CertiFried stops keeping their chat ('chat') or stops keeping anything about them ('all').
 * Only the platform, the account id, the login they signed in with (lower case: a Kick @mention names a person by login only)
 * and the choice are kept: it is what lets the bot leave them out. Removing the choice on the same page deletes the row.
 */
export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS viewer_privacy_optouts (
        platform VARCHAR(10) NOT NULL,
        platform_user_id VARCHAR(32) NOT NULL,
        login VARCHAR(100) NULL,
        level ENUM('chat', 'all') NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (platform, platform_user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS viewer_privacy_optouts');
}

export default { up, down };
