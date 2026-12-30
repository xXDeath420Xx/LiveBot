/**
 * Migration 675: "High or low" gets a switch of its own on the Gambling page, like the other gambling games have had in the
 * table since the beginning (gambling_config.coinflip_enabled and so on; core/gambling-manager.js reads them all now).
 * On for every server, as it was. Until this has run the game simply counts as on. Re-runnable.
 */
export async function up(db) {
    await db.query('ALTER TABLE gambling_config ADD COLUMN IF NOT EXISTS highlow_enabled TINYINT(1) DEFAULT 1 AFTER roulette_enabled');
}

export async function down(db) {
    await db.query('ALTER TABLE gambling_config DROP COLUMN IF EXISTS highlow_enabled');
}

export default { up, down };
