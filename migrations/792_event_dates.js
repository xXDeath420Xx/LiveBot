/**
 * Migration 792: polls that find a date for an event, and a calendar link for each server.
 *
 *   event_date_polls       one card with several dates (core/event-date-polls.js). dates: unix seconds, in order, as JSON; last_at: the last
 *                          of them. choosing_at, chosen: somebody is choosing that date (its place in the list). stopped_at: voting is over,
 *                          and host_told_at: the host was told. closed_at: a date was chosen, or it was cancelled, or none was chosen in time;
 *                          voters_told_at: those who are in were told; settled_at: the minute job has seen that it is closed
 *   event_date_votes       for each person who voted one row for each date: can they make it, and since when they say so (their place in line)
 *   event_calendar_links   the secret address of a server's calendar (core/event-calendar.js): sealed, and found by its hash. No row: off
 *   steam_game_nights      poll_id: the poll an event came from. It is unique, so a poll makes one event however often it is asked to;
 *                          revision and changed_at: what a calendar needs to see that an event was changed
 *
 * Votes and polls that are over go after 400 days, like the answers to event cards. The code runs without all of this: there are no polls
 * and no calendar then, and the event cards work as before. Re-runnable.
 */
const T = 'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
const RETENTION = [
    ['event_date_votes', 'said_at', 'Who can make which date of a date poll'],
    ['event_date_polls', 'closed_at', 'Date polls that are over'],
];

export async function up(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS event_date_polls (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            guild_id VARCHAR(20) NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            message_id VARCHAR(20) NULL DEFAULT NULL,
            host_id VARCHAR(20) NOT NULL,
            title VARCHAR(200) NOT NULL,
            note VARCHAR(1500) NULL DEFAULT NULL,
            ping_role_id VARCHAR(20) NULL DEFAULT NULL,
            timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
            dates VARCHAR(500) NOT NULL,
            last_at DATETIME NOT NULL,
            closes_at DATETIME NOT NULL,
            stopped_at DATETIME NULL DEFAULT NULL,
            host_told_at DATETIME NULL DEFAULT NULL,
            choosing_at DATETIME NULL DEFAULT NULL,
            chosen TINYINT UNSIGNED NULL DEFAULT NULL,
            closed_at DATETIME NULL DEFAULT NULL,
            cancelled TINYINT(1) NOT NULL DEFAULT 0,
            voters_told_at DATETIME NULL DEFAULT NULL,
            settled_at DATETIME NULL DEFAULT NULL,
            tried_at DATETIME NULL DEFAULT NULL,
            problem VARCHAR(255) NULL DEFAULT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            KEY idx_guild (guild_id, closed_at),
            KEY idx_due (settled_at, closes_at)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS event_date_votes (
            poll_id INT UNSIGNED NOT NULL,
            discord_user_id VARCHAR(20) NOT NULL,
            place TINYINT UNSIGNED NOT NULL,
            can TINYINT(1) NOT NULL DEFAULT 0,
            said_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
            PRIMARY KEY (poll_id, discord_user_id, place),
            KEY idx_user (discord_user_id)
        ) ${T}`);
    await db.query(`
        CREATE TABLE IF NOT EXISTS event_calendar_links (
            guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
            token VARCHAR(255) NOT NULL,
            token_hash CHAR(64) NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_token (token_hash)
        ) ${T}`);
    await db.query(`
        ALTER TABLE steam_game_nights
            ADD COLUMN IF NOT EXISTS poll_id INT UNSIGNED NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS revision INT UNSIGNED NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS changed_at DATETIME NULL DEFAULT NULL,
            ADD UNIQUE KEY IF NOT EXISTS uq_poll (poll_id)`);
    for (const [table, column, notes] of RETENTION) {
        await db.query('INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, 400, 1, ?)', [table, column, notes]).catch(() => {});
    }
}

export async function down(db) {
    await db.query('ALTER TABLE steam_game_nights DROP KEY IF EXISTS uq_poll, DROP COLUMN IF EXISTS poll_id, DROP COLUMN IF EXISTS revision, DROP COLUMN IF EXISTS changed_at');
    await db.query('DROP TABLE IF EXISTS event_date_votes');
    await db.query('DROP TABLE IF EXISTS event_date_polls');
    await db.query('DROP TABLE IF EXISTS event_calendar_links');
    for (const [table] of RETENTION) await db.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]).catch(() => {});
}

export default { up, down };
