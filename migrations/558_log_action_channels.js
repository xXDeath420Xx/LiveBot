/**
 * Wave 558 — a channel per log action.
 *
 * The Logging page routed a whole event to one channel: "Member updated" (roles added, roles removed,
 * nickname, timeout, ...) all went to the same place, so a server with both a #role-log and a #member-log
 * could only fill one of them. A row here sends that one action to its own channel while the rest of its
 * event keeps the event's channel. No row means the action follows its event. sendLogEmbed reads it
 * (core/log-manager.js); a channel that no longer exists falls back to the event's channel.
 * Only actions of several-action events are stored (core/log-actions.js planActionChannels).
 *
 *   guild_id    VARCHAR(20)  the server
 *   action      VARCHAR(48)  action key from core/log-actions.js, e.g. 'memberUpdate.rolesAdded'
 *   channel_id  VARCHAR(20)  the channel it posts to
 *
 * Owner request 2026-12-25.
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS log_action_channels (
            guild_id   VARCHAR(20) NOT NULL,
            action     VARCHAR(48) NOT NULL,
            channel_id VARCHAR(20) NOT NULL,
            created_at TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (guild_id, action)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
}

export async function down(pool) {
    await pool.query('DROP TABLE IF EXISTS log_action_channels');
}
