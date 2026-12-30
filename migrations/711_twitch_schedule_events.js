/**
 * Wave 711: "Also add the next streams to Discord events" on the Twitch schedules page (core/twitch-schedule-events.js).
 *
 *   twitch_schedule_sync_config.discord_events   the switch of one schedule. Off until staff turn it on.
 *   ... events_problem / events_waiting          what the page says: 'permission' (Create Events is missing) or 'full' (Discord allows 100 open
 *                                                events per server) and how many streams wait for a place.
 *   twitch_schedule_events                       which Discord event belongs to which planned stream. Only events in here are ever changed or
 *                                                cancelled. One row per stream (the key), so two processes never make two events for it; rows go
 *                                                a day after the stream was planned to start.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`ALTER TABLE twitch_schedule_sync_config
        ADD COLUMN IF NOT EXISTS discord_events TINYINT(1) NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS events_problem VARCHAR(16) NULL,
        ADD COLUMN IF NOT EXISTS events_waiting SMALLINT UNSIGNED NOT NULL DEFAULT 0`);
    await pool.query(`CREATE TABLE IF NOT EXISTS twitch_schedule_events (
        guild_id    VARCHAR(20)  NOT NULL,
        streamer_id INT UNSIGNED NOT NULL,
        segment_id  VARCHAR(190) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'the id Twitch gave the planned stream, or custom:<day>',
        sync_id     INT UNSIGNED NOT NULL,
        event_id    VARCHAR(20)  NULL COMMENT 'NULL while it is being made',
        starts_at   DATETIME     NOT NULL,
        shown       TEXT         NULL COMMENT 'JSON of what we wrote into the event, to see what the streamer changed',
        removed     TINYINT(1)   NOT NULL DEFAULT 0 COMMENT 'staff deleted the event: it is not made again',
        touched_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, streamer_id, segment_id),
        KEY idx_sync (sync_id),
        KEY idx_start (starts_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS twitch_schedule_events');
    await pool.query(`ALTER TABLE twitch_schedule_sync_config
        DROP COLUMN IF EXISTS discord_events, DROP COLUMN IF EXISTS events_problem, DROP COLUMN IF EXISTS events_waiting`);
}

export default { up, down };
