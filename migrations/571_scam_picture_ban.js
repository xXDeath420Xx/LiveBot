/**
 * Wave 571 — A switch for the ban of whoever posts known scam pictures in three channels within two hours
 * (core/image-blocklist.js). It came with phishing protection whatever that did with links, and could not be switched off.
 *
 * phishing_config.scam_picture_ban TINYINT(1), default 1 (on, as before). Set on Protection -> Phishing links.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
async function has(pool) {
    const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phishing_config' AND COLUMN_NAME = 'scam_picture_ban'`);
    return rows.length > 0;
}

export async function up(pool) {
    if (!await has(pool)) await pool.query('ALTER TABLE phishing_config ADD COLUMN scam_picture_ban TINYINT(1) NOT NULL DEFAULT 1');
}

export async function down(pool) {
    if (await has(pool)) await pool.query('ALTER TABLE phishing_config DROP COLUMN scam_picture_ban');
}

export default { up, down };
