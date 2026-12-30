/**
 * Wave 760: two choices about how offences add up. Both start off, which is how it works today, in every server.
 *
 *   automod_heat_config.carry_on               AutoMod heat page, "Heat carries on after a step": a step no longer sets the
 *                                              member's heat back to zero (core/automod-heat.js heatOutcome)
 *   moderation_config.escalation_counts_spam   Moderation page, "Spam protection counts too": what it records counts
 *                                              towards the escalation rules (core/escalation-manager.js)
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE automod_heat_config ADD COLUMN IF NOT EXISTS carry_on TINYINT(1) NOT NULL DEFAULT 0');
    await pool.query('ALTER TABLE moderation_config ADD COLUMN IF NOT EXISTS escalation_counts_spam TINYINT(1) NOT NULL DEFAULT 0');
}

export async function down(pool) {
    await pool.query('ALTER TABLE automod_heat_config DROP COLUMN IF EXISTS carry_on');
    await pool.query('ALTER TABLE moderation_config DROP COLUMN IF EXISTS escalation_counts_spam');
}

export default { up, down };
