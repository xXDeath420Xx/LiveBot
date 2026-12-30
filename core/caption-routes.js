/*
 * "Send some videos to another channel" on the TikTok page (feed_caption_routes): when the caption of a creator's video has one of the words of
 * a rule, the video goes to the channel of that rule and not to the creator's own. jobs/tiktok-video-checker.js asks channelForCaption for every
 * new video; dashboard/routes/api/features/tiktok-captions.js is the page's side.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

/** Characters of all words of a rule together; far more than anybody types. */
export const WORDS_MAX = 4000;

/** Something the person can put right; the message is shown to them. */
export class CaptionRouteError extends Error {}

const wordsOf = (row) => { try { return JSON.parse(row.match_terms || '[]').map(String); } catch { return []; } };

/** "Ellie, #dogmom, , ellie" -> ['ellie', '#dogmom']: separated by commas or lines, each once, in small letters. */
export function parseWords(text) {
    const words = String(text ?? '').split(/[,\n]/).map((w) => w.trim().toLowerCase().replace(/\s+/g, ' ')).filter((w) => w && w !== '#');
    return [...new Set(words)];
}

/** The word of the list that is in the caption, or null. Whole words only ("cat" is not in "education"); a #tag counts as it is written. */
export function wordIn(words, caption) {
    const hay = String(caption || '').toLowerCase();
    return words.find((w) => {
        const word = String(w).toLowerCase().trim();
        if (!word) return false;
        if (word.startsWith('#')) return hay.includes(word);
        return new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(hay);
    }) ?? null;
}

/** Where a video of this creator goes because of its caption: { channelId, word }, or null for the creator's own channel. Never throws. */
export async function channelForCaption(subscriptionId, caption) {
    try {
        const [rows] = await pool.execute('SELECT match_terms, channel_id FROM feed_caption_routes WHERE subscription_id = ? AND enabled = 1 ORDER BY id', [subscriptionId]);
        for (const row of rows) {
            const word = wordIn(wordsOf(row), caption);
            if (word) return { channelId: String(row.channel_id), word };
        }
    } catch (e) {
        // A mistake here must never swallow a post: it goes to the creator's own channel.
        logger.error(`[TikTok Video Checker] caption routing failed: ${e.message}`);
    }
    return null;
}

/** A server's rules, by creator. `creator` is null when they are not followed any more. */
export async function captionRoutes(guildId) {
    const [rows] = await pool.execute(
        `SELECT r.id, r.subscription_id, r.match_terms, r.channel_id, s.username FROM feed_caption_routes r
           LEFT JOIN subscriptions sub ON sub.subscription_id = r.subscription_id AND sub.guild_id = r.guild_id LEFT JOIN streamers s ON s.streamer_id = sub.streamer_id
          WHERE r.guild_id = ? AND r.enabled = 1 ORDER BY r.id`, [guildId]);
    return rows.map((r) => ({ id: Number(r.id), creatorId: Number(r.subscription_id), creator: r.username || null, words: wordsOf(r), channelId: String(r.channel_id) }))
        .sort((a, b) => String(a.creator).localeCompare(String(b.creator)) || a.id - b.id);
}

/**
 * Make a rule, or change one (id). The channel was checked by the caller; the creator must be a TikTok creator this server follows.
 * @returns {Promise<number>} the id of the rule
 */
export async function saveCaptionRoute(guildId, { id = null, creatorId, words, channelId }) {
    const list = parseWords(words);
    if (!list.length) throw new CaptionRouteError('Write at least one word or #hashtag.');
    if (list.join(',').length > WORDS_MAX) throw new CaptionRouteError(`These are too many words: at most ${WORDS_MAX} characters together.`);
    const [[creator]] = await pool.execute(
        "SELECT sub.subscription_id FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id WHERE sub.subscription_id = ? AND sub.guild_id = ? AND s.platform = 'tiktok'", [Number(creatorId) || 0, guildId]);
    if (!creator) throw new CaptionRouteError('Choose one of the TikTok creators of this server.');
    if (id === null) {
        const [made] = await pool.execute('INSERT INTO feed_caption_routes (subscription_id, guild_id, match_terms, channel_id, enabled) VALUES (?, ?, ?, ?, 1)',
            [creator.subscription_id, guildId, JSON.stringify(list), channelId]);
        return Number(made.insertId);
    }
    const [changed] = await pool.execute('UPDATE feed_caption_routes SET subscription_id = ?, match_terms = ?, channel_id = ? WHERE id = ? AND guild_id = ?',
        [creator.subscription_id, JSON.stringify(list), channelId, id, guildId]);
    if (!changed.affectedRows) throw new CaptionRouteError('That rule is not there any more. Reload the page.');
    return id;
}

/** False when there is no such rule in this server. */
export async function removeCaptionRoute(guildId, id) {
    const [gone] = await pool.execute('DELETE FROM feed_caption_routes WHERE id = ? AND guild_id = ?', [id, guildId]);
    return gone.affectedRows > 0;
}

export default { parseWords, wordIn, channelForCaption, captionRoutes, saveCaptionRoute, removeCaptionRoute };
