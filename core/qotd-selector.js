import crypto from 'crypto';
import pool from '../utils/db.js';

/*
 * Picks the next QOTD question for a channel.
 *
 * Three guarantees, in priority order:
 *
 *   1. HARD — no question, and no reworded twin of one, repeats in a guild inside its
 *      rolling window (default 90 days). Enforced on variant_group, so rewordings count
 *      as the same question. This is the only rule never relaxed while any candidate
 *      survives it.
 *   2. SOFT — a question another guild posted in the last cross_guild_spacing_days is
 *      held back, so two servers don't run the same prompt the same week.
 *   3. SOFT — a per-guild theme rotation, offset by a hash of the guild id, so servers
 *      drift onto different topics on the same calendar day even when they draw from the
 *      same pool.
 *
 * The final pick is a deterministic hash of (guild, channel, day of the post) indexed into the
 * candidate list — NOT ORDER BY RAND(). Random draws are what produced the same question
 * three times in a month; and an unseeded random would still let two guilds collide on the
 * same day by chance. A guild-salted index cannot. It also means that whoever asks for the next
 * question (the schedule, "Post one now", a preview) gets the same one.
 */

const DEFAULT_WINDOW_DAYS = 90;
const DEFAULT_CROSS_GUILD_DAYS = 14;
const THEME_COOLDOWN_POSTS = 4;   // don't revisit a theme within this many posts
const AFTER_ALL_POSTED = 1e15;    // a time later than any post, for the questions that are planned but not posted yet

function dayIndex(at) {
    return Math.floor(at.getTime() / 86_400_000);
}

function hashInt(...parts) {
    const digest = crypto.createHash('sha256').update(parts.join(':')).digest();
    return digest.readUInt32BE(0);
}

/** Which of `n` candidates a channel gets on the day of `at`. */
export const pickIndex = ({ guild_id: guildId, channel_id: channelId }, at, n) => hashInt('qotd-pick', guildId, channelId, dayIndex(at)) % n;

function placeholders(n) {
    return Array(n).fill('?').join(',');
}

function parseThemeBlocklist(raw) {
    if (!raw) return [];
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
        return [];
    }
}

/** The questions a channel may get, by its format and the topics it leaves out, and the groups its server has seen inside its window. */
async function libraryFor(config) {
    const windowDays = Number(config.repeat_window_days) || DEFAULT_WINDOW_DAYS;
    const blocked = parseThemeBlocklist(config.theme_blocklist);
    const blockClause = blocked.length ? ` AND theme NOT IN (${placeholders(blocked.length)})` : '';
    /* A channel set to polls must only ever draw poll cards — an open question
       posted into a poll channel has no answers to vote on and reads as a bug.
       'mixed' takes the whole pool; anything else is questions, as before. */
    const format = String(config.post_format || 'question').toLowerCase();
    const typeClause = format === 'poll' ? " AND card_type = 'poll'"
        : format === 'mixed' ? ''
            : " AND card_type <> 'poll'";
    const [library] = await pool.execute(
        `SELECT library_id, slug, content, options, theme, variant_group, card_type
         FROM qotd_library
         WHERE active = 1${typeClause}${blockClause}
         ORDER BY library_id`,
        blocked
    );
    // By group, so rewordings are covered by whichever twin was actually posted.
    const [seenRows] = await pool.execute(
        `SELECT DISTINCT variant_group FROM qotd_history
         WHERE guild_id = ? AND variant_group IS NOT NULL
           AND posted_at > DATE_SUB(NOW(), INTERVAL ? DAY)`,
        [config.guild_id, windowDays]
    );
    return { library, seenHere: new Set(seenRows.map(r => r.variant_group)), windowDays };
}

/**
 * Choose the next library question for a channel.
 *
 * @param {Object} config - a qotd_channels row
 * @param {Object} [options]
 * @param {Date} [options.at] - when it will be posted: the topic changes from day to day
 * @param {Object[]} [options.after] - questions (core/qotd-poster.js nextQuestion) that come before it
 *        and are not posted yet, so the coming days can be looked at without posting anything
 * @returns {Promise<{question: Object|null, tier: string, stats: Object}>}
 */
export async function selectLibraryQuestion(config, { at = new Date(), after = [] } = {}) {
    const day = dayIndex(at);
    const guildId = config.guild_id;
    const crossDays = Number(config.cross_guild_spacing_days ?? DEFAULT_CROSS_GUILD_DAYS);
    const { library, seenHere, windowDays } = await libraryFor(config);
    const planned = after.filter(q => q.library).map(q => q.library);
    for (const q of planned) seenHere.add(q.variant_group);

    // What OTHER guilds have posted recently. Soft — relaxed before rule 1 is touched.
    const [elsewhereRows] = crossDays > 0
        ? await pool.execute(
            `SELECT DISTINCT variant_group FROM qotd_history
             WHERE guild_id <> ? AND variant_group IS NOT NULL
               AND posted_at > DATE_SUB(NOW(), INTERVAL ? DAY)`,
            [guildId, crossDays]
        )
        : [[]];
    const seenElsewhere = new Set(elsewhereRows.map(r => r.variant_group));

    // Themes from this guild's most recent posts, for local spacing.
    const [recentThemeRows] = await pool.execute(
        `SELECT theme FROM qotd_history
         WHERE guild_id = ? AND theme IS NOT NULL
         ORDER BY posted_at DESC LIMIT ${THEME_COOLDOWN_POSTS}`,
        [guildId]
    );
    const recentThemes = new Set([...[...planned].reverse(), ...recentThemeRows].slice(0, THEME_COOLDOWN_POSTS).map(r => r.theme));

    if (!library.length) {
        return { question: null, tier: 'empty-library', stats: { total: 0 } };
    }

    const unseenHere = library.filter(q => !seenHere.has(q.variant_group));

    // Per-guild theme rotation: same day, different servers, different topic.
    const themes = [...new Set(library.map(q => q.theme))].sort();
    const rotationTheme = themes[(hashInt('qotd-theme', guildId) + day) % themes.length];

    const fresh = unseenHere.filter(q => !seenElsewhere.has(q.variant_group));
    const themeSpaced = q => !recentThemes.has(q.theme);

    const tiers = [
        ['rotation',      fresh.filter(q => q.theme === rotationTheme && themeSpaced(q))],
        ['fresh-spaced',  fresh.filter(themeSpaced)],
        ['fresh',         fresh],
        ['unseen-spaced', unseenHere.filter(themeSpaced)],
        ['unseen',        unseenHere],
    ];

    for (const [tier, candidates] of tiers) {
        if (!candidates.length) continue;
        return {
            question: candidates[pickIndex(config, at, candidates.length)],
            tier,
            stats: {
                total: library.length,
                unseenHere: unseenHere.length,
                fresh: fresh.length,
                windowDays,
                rotationTheme,
            },
        };
    }

    // Every question in the library has been posted in this guild inside its window: the one that was asked longest ago comes again.
    // core/qotd-poster.js says so in the log when it is posted.
    const [lastRows] = await pool.execute(
        `SELECT variant_group, MAX(posted_at) AS last_seen FROM qotd_history
         WHERE guild_id = ? AND variant_group IS NOT NULL GROUP BY variant_group`,
        [guildId]
    );
    const lastSeen = new Map(lastRows.map(r => [r.variant_group, new Date(r.last_seen).getTime()]));
    planned.forEach((q, i) => lastSeen.set(q.variant_group, AFTER_ALL_POSTED + i));
    const seen = q => lastSeen.get(q.variant_group) ?? 0;

    return {
        question: library.reduce((oldest, q) => (seen(q) < seen(oldest) ? q : oldest)),
        tier: 'exhausted',
        stats: { total: library.length, unseenHere: 0, fresh: 0, windowDays },
    };
}

/**
 * How many questions a channel can still get before the window forces a repeat. Rewordings of one question count once.
 * @param {Object} config - a qotd_channels row; { guild_id } alone stands for a channel with nothing changed
 */
export async function libraryCoverage(config) {
    const { library, seenHere, windowDays } = await libraryFor(config);
    const groups = [...new Set(library.map(q => q.variant_group))];
    return { questions: library.length, different: groups.length, left: groups.filter(g => !seenHere.has(g)).length, windowDays };
}

/** The library's topics with the number of questions in each. */
export async function libraryThemes() {
    const [rows] = await pool.execute('SELECT theme, COUNT(*) AS n FROM qotd_library WHERE active = 1 GROUP BY theme ORDER BY theme');
    return rows.map(r => ({ theme: r.theme, n: Number(r.n) }));
}

export { DEFAULT_WINDOW_DAYS, DEFAULT_CROSS_GUILD_DAYS };
