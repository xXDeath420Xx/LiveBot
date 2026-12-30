/**
 * Wave 786: the Action log says for whom one of our bots acted.
 *
 * Discord's audit log names the bot, not the person who asked it to. The bot knows (a command, a button, the dashboard),
 * and keeps it with the row (core/log-who.js):
 *
 *   audit_logs.for_user_id   that person, or NULL: nobody asked, somebody else did it, or the row is from before
 *
 * A column of its own, not part of metadata, so that the "Done by" filter finds it. Added at the end of the table, which
 * InnoDB does without rewriting the rows. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS for_user_id VARCHAR(20) DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE audit_logs DROP COLUMN IF EXISTS for_user_id');
}

export default { up, down };
