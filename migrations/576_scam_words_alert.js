/**
 * Wave 576 — A switch for the scam wording alert (events/antiScamDetection.js; audit of 29 December 2026, MOD-32). It
 * told the moderators about messages that read like a scam in every server with a channel called mod-log, and could not
 * be switched off.
 *
 * phishing_config.scam_words_alert TINYINT(1), default 1 (on, as before). Set on Protection -> Message threats.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
async function has(pool) {
    const [rows] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phishing_config' AND COLUMN_NAME = 'scam_words_alert'`);
    return rows.length > 0;
}

export async function up(pool) {
    if (!await has(pool)) await pool.query('ALTER TABLE phishing_config ADD COLUMN scam_words_alert TINYINT(1) NOT NULL DEFAULT 1');
}

export async function down(pool) {
    if (await has(pool)) await pool.query('ALTER TABLE phishing_config DROP COLUMN scam_words_alert');
}

export default { up, down };
