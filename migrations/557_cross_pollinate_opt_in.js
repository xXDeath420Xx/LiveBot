/**
 * Wave 557 — cross-pollination is off unless a server turns it on.
 *
 * Cross-pollination (utils/streamer-cross-pollinate.js) subscribes a server to streamers that server never added:
 * every member tracked anywhere in the network when the server first saves a default stream channel, and every
 * server a member is in when they are tracked somewhere else. Having a default channel was taken as consent; it
 * is not. It also spreads any wrong Discord link on a streamer row to every server that person is in
 * (2026-12-24: two unrelated Twitch channels were announced as one member's own).
 *
 *   guilds.cross_pollinate_enabled  TINYINT(1) NOT NULL DEFAULT 0   1 = this server takes cross-pollinated streamers
 *
 * Every existing server starts at 0, whatever it had before. Subscriptions already made stay; they are the
 * server's to remove. Owner ruling 2026-12-25: "Cross pollinate should always remain OFF unless explicitly
 * turned on."
 * Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM guilds LIKE 'cross_pollinate_enabled'");
    if (!cols.length) {
        await pool.query('ALTER TABLE guilds ADD COLUMN cross_pollinate_enabled TINYINT(1) NOT NULL DEFAULT 0');
    }
}

export async function down(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM guilds LIKE 'cross_pollinate_enabled'");
    if (cols.length) await pool.query('ALTER TABLE guilds DROP COLUMN cross_pollinate_enabled');
}
