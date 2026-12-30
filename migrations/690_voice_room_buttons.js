/**
 * Migration 690: The bot posts a message with buttons in the chat of every new voice room, so its owner can rename, limit,
 * lock or hand it on without knowing the commands. Switch it off on the Utilities page, under Temporary voice channels.
 *
 *   temp_voice_channels.panel_message_id   that message, so it follows a lock and a new owner (core/voice-room-panel.js)
 *   dashboard_changes                      one entry on the Utilities page of every server that already had such rooms: the
 *                                          buttons are on there now, and Revert switches them off
 *
 * The switch itself is feature 'utilities', room_buttons (guild_feature_config), on unless a server turns it off. Until this
 * has run, the message is posted and only brought up to date when somebody uses its buttons. Re-runnable.
 * Apply directly: import { up } and call up(pool).
 */
const ROUTE = 'feature-config/utilities', BY = 'CertiFried';
const SUMMARY = 'Utilities: Buttons in the chat of a new voice room: off → on. New in CertiFried: the owner of a room can rename, limit or lock it with buttons.';
const DETAIL = JSON.stringify({ feature: 'utilities', before: { room_buttons: 0 }, after: { room_buttons: 1 } });

export async function up(pool) {
    await pool.query('ALTER TABLE temp_voice_channels ADD COLUMN IF NOT EXISTS panel_message_id VARCHAR(20) NULL DEFAULT NULL');
    const [servers] = await pool.query('SELECT DISTINCT guild_id FROM temp_channel_config');
    const [told] = await pool.query("SELECT guild_id FROM dashboard_changes WHERE route = ? AND user_name = ? AND method = 'UPDATE'", [ROUTE, BY]);
    const done = new Set(told.map((r) => String(r.guild_id)));
    for (const { guild_id: guildId } of servers) {
        if (done.has(String(guildId))) continue;
        await pool.query(
            `INSERT INTO dashboard_changes (guild_id, user_name, page, method, route, summary, detail, revertable)
             VALUES (?, ?, 'utilities', 'UPDATE', ?, ?, ?, 1)`, [guildId, BY, ROUTE, SUMMARY, DETAIL]);
    }
}

export async function down(pool) {
    await pool.query("DELETE FROM dashboard_changes WHERE route = ? AND user_name = ? AND method = 'UPDATE'", [ROUTE, BY]);
    await pool.query('ALTER TABLE temp_voice_channels DROP COLUMN IF EXISTS panel_message_id');
}

export default { up, down };
