/**
 * Wave 637: the event schedule runs on the server's clock.
 *
 *   event_schedule_events.recur_tz         the time zone a weekly event's time was given in, so 19:00 stays 19:00 when the
 *                                          clocks change. NULL = UTC: every event from before this migration.
 *   event_schedule_config.custom_message   up to 2,000 characters, as Discord and the page allow (it was 500).
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query('ALTER TABLE event_schedule_events ADD COLUMN IF NOT EXISTS recur_tz VARCHAR(64) NULL DEFAULT NULL AFTER recur_end_min');
    await pool.query('ALTER TABLE event_schedule_config MODIFY custom_message VARCHAR(2000) NULL DEFAULT NULL');
}

export async function down(pool) {
    await pool.query('ALTER TABLE event_schedule_events DROP COLUMN IF EXISTS recur_tz');
}

export default { up, down };
