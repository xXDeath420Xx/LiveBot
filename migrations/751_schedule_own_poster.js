/**
 * Wave 751: a Twitch schedule can be drawn on the streamer's own poster (layout 'own_poster'). The column keeps the description of that
 * poster: its pictures, the places of each day and the logos (core/schedule-own-poster.js). Empty in every server; nothing changes by itself.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE twitch_schedule_sync_config ADD COLUMN IF NOT EXISTS own_poster LONGTEXT NULL AFTER panel_regions_json');
}

export async function down(pool) {
    await pool.query("UPDATE twitch_schedule_sync_config SET layout = 'rows' WHERE layout = 'own_poster'");
    await pool.query('ALTER TABLE twitch_schedule_sync_config DROP COLUMN IF EXISTS own_poster');
}

export default { up, down };
