/**
 * Migration 676: Evolution Stones in a member's Pokémon inventory. /pokemon shop sells them, and /pokemon evolve needs one for the kinds
 * that do not evolve by level (core/pokemon-items.js). Nobody has any to begin with. Re-runnable.
 */
export async function up(db) {
    await db.query('ALTER TABLE user_inventory ADD COLUMN IF NOT EXISTS evolution_stones INT DEFAULT 0 AFTER rare_candies');
}

export async function down(db) {
    await db.query('ALTER TABLE user_inventory DROP COLUMN IF EXISTS evolution_stones');
}

export default { up, down };
