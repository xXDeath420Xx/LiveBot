/**
 * Migration 543: remember when Buy Me a Coffee stopped accepting a linked user's key.
 *
 * bmc_user_links.key_rejected_at: epoch milliseconds of the first 401/403 from Buy Me a Coffee, or NULL while the key
 * works. core/buymeacoffee-manager.js sets it once, then checks the key again only every few hours instead of every
 * poll, clears it when the key works again or is replaced, and shows it in /creator buymeacoffee status and on the
 * dashboard page.
 */
async function hasColumn(db) {
    const [rows] = await db.execute(
        `SELECT COUNT(*) AS n FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name = 'bmc_user_links' AND column_name = 'key_rejected_at'`);
    return Number(rows[0].n) > 0;
}

export async function up(db) {
    if (await hasColumn(db)) return;
    await db.query('ALTER TABLE bmc_user_links ADD COLUMN key_rejected_at BIGINT NULL DEFAULT NULL AFTER last_extra_id');
    console.log('[543] bmc_user_links.key_rejected_at added');
}

export async function down(db) {
    if (!(await hasColumn(db))) return;
    await db.query('ALTER TABLE bmc_user_links DROP COLUMN key_rejected_at');
}

export default { up, down };
