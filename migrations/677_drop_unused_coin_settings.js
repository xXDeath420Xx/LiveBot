/**
 * Migration 677: takes away the settings of the coin games that nothing reads, each by its name (audit finding GAME-54):
 *
 *   economy_config.tax_rate, inflation_protection     never used
 *   economy_config.max_bet_amount                     the highest bet is gambling_config.max_bet
 *   gambling_config.house_edge                        every game has its own odds (core/gambling-manager.js)
 *   currency_config                                   name and emoji of the coins are economy_config.currency_name and currency_emoji
 *
 * No page showed them and no command could set them. On 29 December 2026 every server had the default in the four columns, and the table held
 * one row, with the default names. The switches per gambling game stay: the games read them (coinflip_enabled and so on). A server backup that
 * still holds one of these restores as before and says what it left out (core/backup-restore.js). Re-runnable.
 */
export async function up(db) {
    await db.query('ALTER TABLE economy_config DROP COLUMN IF EXISTS tax_rate, DROP COLUMN IF EXISTS inflation_protection, DROP COLUMN IF EXISTS max_bet_amount');
    await db.query('ALTER TABLE gambling_config DROP COLUMN IF EXISTS house_edge');
    await db.query('DROP TABLE IF EXISTS currency_config');
}

/** The columns and the table as they were, with the defaults every server had. */
export async function down(db) {
    await db.query(`ALTER TABLE economy_config ADD COLUMN IF NOT EXISTS max_bet_amount BIGINT DEFAULT 10000, ADD COLUMN IF NOT EXISTS tax_rate DECIMAL(3,2) DEFAULT 0.00,
        ADD COLUMN IF NOT EXISTS inflation_protection TINYINT(1) DEFAULT 1`);
    await db.query('ALTER TABLE gambling_config ADD COLUMN IF NOT EXISTS house_edge DECIMAL(5,2) DEFAULT 2.00');
    await db.query(`CREATE TABLE IF NOT EXISTS currency_config (
        guild_id VARCHAR(255) NOT NULL PRIMARY KEY, primary_name VARCHAR(50) DEFAULT 'Tokes', primary_emoji VARCHAR(50) DEFAULT NULL,
        secondary_name VARCHAR(50) DEFAULT 'Dabs', secondary_emoji VARCHAR(50) DEFAULT NULL, enabled TINYINT(1) DEFAULT 0,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export default { up, down };
