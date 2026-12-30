/**
 * Wave 717: counter channels can show a YouTube channel's subscribers (core/youtube-subscribers.js). The column that says
 * what a display shows is an ENUM, so the new kind has to be in it, or saving one is refused.
 *
 * The channel and its last number are in the display's own config. Nothing changes for the displays there are.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
const BEFORE = ['members', 'humans', 'bots', 'online', 'channels', 'roles', 'boosts', 'time', 'date', 'role', 'twitch_followers'];
const column = (types) => `ALTER TABLE stat_display_channels MODIFY COLUMN stat_type ENUM(${types.map((t) => `'${t}'`).join(', ')}) NOT NULL`;

export async function up(pool) {
    await pool.query(column([...BEFORE, 'youtube_subscribers']));
}

export async function down(pool) {
    await pool.query("DELETE FROM stat_display_channels WHERE stat_type = 'youtube_subscribers'");
    await pool.query(column(BEFORE));
}

export default { up, down };
