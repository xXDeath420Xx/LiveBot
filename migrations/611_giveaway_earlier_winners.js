/**
 * Wave 611: who has won a giveaway before its latest reroll (core/giveaway-draw.js).
 *
 *   giveaways.earlier_winners   JSON list of user ids. `winners` holds only the latest draw, so without this a second reroll could
 *                               draw the first winner again.
 *
 * Until this has run, a reroll leaves out the winners of the draw before it. Re-runnable.
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE giveaways ADD COLUMN IF NOT EXISTS earlier_winners TEXT NULL DEFAULT NULL AFTER winners');
}

export async function down(pool) {
    await pool.query('ALTER TABLE giveaways DROP COLUMN IF EXISTS earlier_winners');
}

export default { up, down };
