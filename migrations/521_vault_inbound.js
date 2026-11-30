/**
 * Migration 521 - vault inbound upload links (vault desktop tier, 2026-11-29).
 *
 *   vault_inbound_links    one row per upload link the owner hands to an outsider. Only the SHA-256 of the token is
 *                          stored (a database dump hands out no working links); expires_at is NOT NULL on purpose.
 *   vault_inbound_uploads  one row per file a sender starts through a link. The bytes never touch the server disk;
 *                          they go to the owner's PC. received_bytes is the confirmed offset (the PC's ack), the
 *                          authority on where an upload is. Quota rules live in core/vault-inbound.js.
 *
 * Additive and idempotent: each table is created only when it is missing. down() drops both (uploads first).
 */
async function hasTable(db, name) {
    const [t] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
    return t.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db, 'vault_inbound_links'))) {
        await db.query(`
            CREATE TABLE vault_inbound_links (
                token_hash CHAR(64) NOT NULL PRIMARY KEY,
                created_by VARCHAR(20) NOT NULL,
                label VARCHAR(120) NULL,
                max_bytes BIGINT UNSIGNED NOT NULL,
                max_files INT UNSIGNED NULL,
                password_hash VARCHAR(255) NULL,
                expires_at DATETIME NOT NULL,
                revoked_at DATETIME NULL,
                files_started INT UNSIGNED NOT NULL DEFAULT 0,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
    if (!(await hasTable(db, 'vault_inbound_uploads'))) {
        await db.query(`
            CREATE TABLE vault_inbound_uploads (
                upload_id CHAR(32) NOT NULL PRIMARY KEY,
                link_hash CHAR(64) NOT NULL,
                original_name VARCHAR(255) NOT NULL,
                folder VARCHAR(160) NOT NULL,
                size_bytes BIGINT UNSIGNED NOT NULL,
                received_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
                status ENUM('uploading','done','abandoned') NOT NULL DEFAULT 'uploading',
                final_name VARCHAR(255) NULL,
                sender_ip_hash CHAR(64) NULL,
                created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                completed_at DATETIME NULL,
                INDEX idx_link (link_hash),
                INDEX idx_status_updated (status, updated_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    }
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS vault_inbound_uploads');
    await db.query('DROP TABLE IF EXISTS vault_inbound_links');
}

export default { up, down };
