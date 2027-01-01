/**
 * Migration 795: which streamers automatic tracking put on a server's list, and when.
 *
 *   subscriptions.auto_added_at   set when automatic tracking made the row (core/auto-track-note.js): a member's Discord status showed
 *                                 them streaming, or they signed in to a Kick account. Empty for everybody staff, a team or the member
 *                                 added. The Streamers page says "Added automatically" by these names.
 *
 * Rows from before stay empty. Nothing written then says for certain that automatic tracking made a row: the origin 'member' is also
 * written for a member's own link, and the link 'seen' also for a streamer staff added from "Rescan live". No label is better than a
 * wrong one, so only adds from now on are marked. The code runs without the column: nothing is marked then. Re-runnable.
 */
export async function up(pool) {
    await pool.query('ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS auto_added_at DATETIME DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE subscriptions DROP COLUMN IF EXISTS auto_added_at');
}

export default { up, down };
