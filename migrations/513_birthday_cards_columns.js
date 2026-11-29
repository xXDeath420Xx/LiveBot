/**
 * Migration 513: the birthday_cards columns production has had for a long time but no migration ever
 * created (they were added by hand). A database built from the migrations alone (CI, a restore, a new
 * server) lacked them, so the bot could not open a card (card_name, slug, card_type), post or close its
 * "sign the card" message (signing_*), or save a card from the website (password_hash, music, wishlist,
 * logo, cover). Types match production exactly. Additive and idempotent: a no-op where they exist.
 */
export const COLUMNS = Object.freeze([
    ['card_name', 'VARCHAR(200) NULL'],
    ['slug', 'VARCHAR(200) NULL'],
    ['signing_message_id', 'VARCHAR(20) NULL'],
    ['signing_channel_id', 'VARCHAR(20) NULL'],
    ['password_hash', 'VARCHAR(255) NULL'],
    ['background_music_url', 'VARCHAR(512) NULL'],
    ['wishlist_url', 'VARCHAR(512) NULL'],
    ['custom_logo_url', 'VARCHAR(512) NULL'],
    ['card_type', "VARCHAR(20) NULL DEFAULT 'board'"],
    ['cover_image_url', 'TEXT NULL'],
]);

export async function up(db) {
    const [t] = await db.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'birthday_cards'");
    if (!t.length) return;
    for (const [name, type] of COLUMNS) {
        await db.query(`ALTER TABLE birthday_cards ADD COLUMN IF NOT EXISTS \`${name}\` ${type}`);
    }
}

/** Nothing: production relied on these columns long before this migration, so they are never dropped. */
export async function down() {}

export default { up, down };
