/**
 * Wave 730 — Word alerts: a member follows words in a server and gets a private message when somebody writes one
 * (core/word-alerts.js). Off in every server until its staff switch it on (guild_feature_config, feature 'word-alerts', which
 * needs no migration).
 *
 *   word_alerts   one row per word a member follows in a server, written the way it is compared (lower case, one space between
 *                 words; compared byte by byte, so that two emoji are never the same word). Only the member sees their list.
 *                 A row goes when they remove it, leave the server or use /privacy delete, and with the server's other rows 30
 *                 days after CertiFried left. No message and no text of one is kept anywhere.
 *
 * Until it has run, nobody can follow a word and nothing is sent. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS word_alerts (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT,
            guild_id VARCHAR(20) NOT NULL,
            user_id VARCHAR(20) NOT NULL,
            word VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_word_alerts (guild_id, user_id, word),
            KEY idx_word_alerts_user (user_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS word_alerts');
}

export default { up, down };
