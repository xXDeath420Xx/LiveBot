/**
 * Wave 700 — Each emoji is counted for itself (29 December 2026). To the database all standard emoji were the same character
 * (utf8mb4_unicode_ci gives every one of them the same weight), so whatever a member used on a day was added to the first
 * emoji of that day, and Emoji stats and /user emojis put the emoji of all members into one line.
 *
 *   emoji_usage.emoji_id   compared byte by byte (utf8mb4_bin), so the unique key tells them apart
 *   the days before today  standard emoji counted again from the message log, for each member and day of which the log has
 *                          at least as many as were counted then. Other days keep their numbers and are gone after 180 days.
 *
 * Small table (15,000 rows). Before it has run everything works as it did. Safe to run twice: the table's comment says when the
 * counting again is done. Apply directly: import { up } and call up(pool).
 */
import { emojiIn } from '../core/emoji-in-text.js';

const DONE = 'standard emoji recounted (700)';
/** How they were found until now: a flag or a skin tone made two. */
const AS_BEFORE = /(\p{Emoji_Presentation}|\p{Emoji}\uFE0F)/gu;
const keyOf = (r) => `${r.guild_id}|${r.user_id}|${r.day}`;

/** What the message log says about one member and day: { before: how many the old way found, emoji: Map(emoji -> { n, channel }) } */
export function addText(days, row) {
    const before = row.content.match(AS_BEFORE)?.length ?? 0;
    if (!before) return;
    const key = keyOf(row);
    if (!days.has(key)) days.set(key, { guild_id: row.guild_id, user_id: row.user_id, day: row.day, before: 0, emoji: new Map() });
    const day = days.get(key);
    day.before += before;
    for (const e of emojiIn(row.content)) {
        if (e.custom) continue;
        const seen = day.emoji.get(e.id);
        if (seen) seen.n += e.count; else day.emoji.set(e.id, { n: e.count, channel: row.channel_id });
    }
}

/** The days to write again: those of which the log has everything that was counted. `counted`: rows { guild_id, user_id, day, n }. */
export function daysToReplace(days, counted) {
    const then = new Map(counted.map((r) => [keyOf(r), Number(r.n)]));
    return [...days].filter(([key, d]) => d.emoji.size && d.before >= (then.get(key) ?? 0)).map(([, d]) => d);
}

export async function up(pool) {
    const [[table]] = await pool.query(
        `SELECT t.TABLE_COMMENT AS comment, c.COLLATION_NAME AS collation
           FROM information_schema.TABLES t JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
          WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'emoji_usage' AND c.COLUMN_NAME = 'emoji_id'`);
    if (!table) return;
    if (table.collation !== 'utf8mb4_bin') {
        await pool.query('ALTER TABLE emoji_usage MODIFY emoji_id VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL');
    }
    if (String(table.comment).includes(DONE)) return;

    const days = new Map();
    for (let after = 0; ;) {
        const [rows] = await pool.query(
            `SELECT id, guild_id, author_id AS user_id, channel_id, DATE_FORMAT(timestamp, '%Y-%m-%d') AS day, content FROM message_logs
              WHERE id > ? AND timestamp >= CURDATE() - INTERVAL 179 DAY AND timestamp < CURDATE() AND COALESCE(is_bot, 0) = 0
                AND webhook_id IS NULL AND author_id IS NOT NULL AND LENGTH(content) <> CHAR_LENGTH(content)
              ORDER BY id LIMIT 5000`, [after]);
        for (const row of rows) addText(days, row);
        if (rows.length < 5000) break;
        after = rows[rows.length - 1].id;
    }
    const [counted] = await pool.query(
        `SELECT guild_id, user_id, DATE_FORMAT(stat_date, '%Y-%m-%d') AS day, SUM(usage_count) AS n FROM emoji_usage
          WHERE is_custom = 0 AND stat_date < CURDATE() GROUP BY guild_id, user_id, stat_date`);

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        for (const d of daysToReplace(days, counted)) {
            await conn.query('DELETE FROM emoji_usage WHERE guild_id = ? AND user_id = ? AND stat_date = ? AND is_custom = 0', [d.guild_id, d.user_id, d.day]);
            await conn.query('INSERT INTO emoji_usage (guild_id, emoji_id, emoji_name, is_custom, is_animated, user_id, channel_id, usage_count, stat_date) VALUES ?',
                [[...d.emoji].map(([emoji, { n, channel }]) => [d.guild_id, emoji, emoji, 0, 0, d.user_id, channel, n, d.day])]);
        }
        await conn.commit();
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
    await pool.query(`ALTER TABLE emoji_usage COMMENT = '${DONE}'`);
}

/** The old numbers were wrong, and with the old comparison the rows of one day would collide: nothing to go back to. */
export async function down() {}

export default { up, down };
