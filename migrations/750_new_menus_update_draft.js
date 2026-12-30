/**
 * Wave 750 — The note about the new menus, as a draft (29 December 2026). Only the owner publishes updates
 * (/super-admin/updates, core/cf-updates.js): this puts the text there, marked as edited so that the list of shipped changes
 * never writes over it, and posts nothing.
 *
 * Safe to run twice: a note with this title is only added once, whatever became of it (published, discarded). The site does
 * not need it. Apply directly: import { up } and call up(pool).
 */
export const TITLE = 'The menus of the website have a new order';
export const BODY = `A server's pages are in eight areas now (Safety, Members, Community, Streams and feeds, Voice and music, Automation, Insights, Settings), and the stream bot, Studio Web and Restream are together under "Your channels" at the top of every page. Every page and every saved address still works, "Find a page" also knows the old names, and until 1 February 2027 you can go back to the old menus with one button.`;

export async function up(pool) {
    await pool.query(
        `INSERT INTO cf_updates (kind, title, body, body_edited)
         SELECT 'major', ?, ?, 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM cf_updates WHERE title = ?)`, [TITLE, BODY, TITLE]);
}

export async function down(pool) {
    await pool.query("DELETE FROM cf_updates WHERE title = ? AND status = 'draft'", [TITLE]);
}

export default { up, down };
