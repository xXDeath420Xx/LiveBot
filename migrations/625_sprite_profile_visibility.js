/**
 * Wave 625 — Fortnite sprite tracker: every collector decides who sees their collection (core/sprite-account.js).
 *
 *   epic_sprite_accounts.is_public   1 = anyone can open the profile and find it on the compare page, 0 = only its owner.
 *                                    New accounts start private. Profiles that existed before this stay visible, as
 *                                    they were: the column is added with 1, and only then the default becomes 0.
 *
 * Re-runnable: a second run finds the column and does not touch anybody's choice.
 */
export async function up(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM epic_sprite_accounts LIKE 'is_public'");
    if (!cols.length) await pool.query('ALTER TABLE epic_sprite_accounts ADD COLUMN is_public TINYINT(1) NOT NULL DEFAULT 1');
    await pool.query('ALTER TABLE epic_sprite_accounts ALTER COLUMN is_public SET DEFAULT 0');
}

export async function down(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM epic_sprite_accounts LIKE 'is_public'");
    if (cols.length) await pool.query('ALTER TABLE epic_sprite_accounts DROP COLUMN is_public');
}

export default { up, down };
