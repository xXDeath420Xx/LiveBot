/**
 * Wave 584 — Achievements nobody can earn are not shown (core/lastfm-status.js).
 *
 * Music Lover (link a Last.fm account) and Dedicated Scrobbler (10,000 scrobbles) need Last.fm, which refuses our key
 * without a paid plan. achievements.is_hidden takes them off /engage achievement and the Achievements page. Whoever has
 * one keeps it.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const KEYS = "('music_lover', 'scrobbler')";

export async function up(pool) {
    await pool.query(`UPDATE achievements SET is_hidden = 1 WHERE achievement_key IN ${KEYS}`);
}

export async function down(pool) {
    await pool.query(`UPDATE achievements SET is_hidden = 0 WHERE achievement_key IN ${KEYS}`);
}

export default { up, down };
