/**
 * Migration 796: a content warning on an approved confession, and roles that may review confessions.
 *
 *   confessions.content_warning          the short line a reviewer typed when approving "with warning" (core/confession-review.js).
 *                                        The post shows it in plain view and hides the confession's text behind spoiler marks.
 *                                        Empty for a confession approved without one, and for every confession from before.
 *   confession_config.reviewer_role_ids  a JSON list of role ids. Their members may approve and reject from the card in the review
 *                                        channel without Manage Server. Empty: only Manage Server and bot manager roles, as before.
 *
 * The warning is written by staff about a member's confession; it says nothing about who sent it (that stays in
 * confession_senders). It goes with the confession row, in backups and when the row is deleted.
 * The code runs without either column: no warning is shown then, and there are no reviewer roles. Re-runnable.
 */
export async function up(pool) {
    await pool.query('ALTER TABLE confessions ADD COLUMN IF NOT EXISTS content_warning VARCHAR(100) DEFAULT NULL');
    await pool.query('ALTER TABLE confession_config ADD COLUMN IF NOT EXISTS reviewer_role_ids TEXT DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE confessions DROP COLUMN IF EXISTS content_warning');
    await pool.query('ALTER TABLE confession_config DROP COLUMN IF EXISTS reviewer_role_ids');
}

export default { up, down };
