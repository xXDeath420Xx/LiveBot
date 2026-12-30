/*
 * What a Question of the Day channel posts, and posting it (qotd_channels; when is in core/qotd-schedule.js).
 *
 *   nextQuestion(row, { at })     the question that comes next. Reads only, and gives the same answer to everybody who asks: the schedule,
 *                                 "Post one now", /qotd post, the preview on the page and the list of the coming days
 *   questionMessage(row, q)       the message it is posted as: a poll, or an embed
 *   postQOTD(client, row)         posts it and keeps the books: queue, thread, pin, counts, and the history the no-repeat window reads
 *   postNow(guild, row, userId)   the same for somebody who pressed a button or typed /qotd post
 */
import { ChannelType, EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { channelIn } from '../utils/guild-channel.js';
import { whatIsMissing } from './bot-permissions.js';
import { themeColor } from './guild-theme.js';
import { CANNOT_SEE, channelTag, isHiddenChannel } from './hidden-channels.js';
import { pingsIn } from './ping-rules.js';
import { channelsOf, listOf } from './qotd-channels.js';
import { POLL, answersOf, cardsOf, deckOf } from './qotd-decks.js';
import { nextPostAt, whenText } from './qotd-schedule.js';
import { DEFAULT_WINDOW_DAYS, libraryCoverage, pickIndex, selectLibraryQuestion } from './qotd-selector.js';
import { actorIn, refusePing, refusePosting } from './staff-rights.js';

export const TITLE = 'Question of the Day';
/** What the bot may not do in a channel, as sentences: it cannot post there at all, or a post comes out without its thread or pin. */
export function lacksThere(guild, row, channel) {
    return {
        post: whatIsMissing(guild, 'post the question', ['ViewChannel', 'SendMessages', 'EmbedLinks'], channel),
        rest: [row.thread_enabled && whatIsMissing(guild, 'open a thread for each question', ['CreatePublicThreads'], channel),
            row.pin_message && whatIsMissing(guild, 'pin the questions', ['PinMessages'], channel)].filter(Boolean),
    };
}

// ── which question ────────────────────────────────────────────────────────────

/**
 * What is left of a deck after these cards were asked (ids, the oldest first): every card is asked once, then it starts over, but not with
 * the one that was just asked.
 */
export function roundOf(cards, asked) {
    const ids = new Set(cards.map((c) => c.card_id));
    const ours = asked.filter((id) => ids.has(id));
    let used = new Set();
    for (const id of ours) { if (used.size === ids.size) used = new Set(); used.add(id); }
    if (used.size < ids.size) return { left: cards.filter((c) => !used.has(c.card_id)), startsOver: false };
    return { left: cards.length > 1 ? cards.filter((c) => c.card_id !== ours.at(-1)) : cards, startsOver: true };
}

/**
 * The deck of a channel: { cards, left }. With the library behind it a card counts as used for the no-repeat days; alone, until all have
 * been asked. The round of a channel begins after the post qotd_channels.deck_round_from (`newRound`: it begins after this one).
 */
async function deckNow(row, after = []) {
    const deck = row.active_deck_id ? await deckOf(row.guild_id, row.active_deck_id) : null;
    const cards = deck ? await cardsOf(deck.deck_id) : [];
    if (!cards.length) return { cards, left: [] };
    const planned = after.filter((q) => q.card).map((q) => q.card.card_id);
    if (row.source_mode === 'mixed') {
        const [seen] = await pool.execute('SELECT DISTINCT card_id FROM qotd_history WHERE guild_id = ? AND card_id IS NOT NULL AND posted_at > DATE_SUB(NOW(), INTERVAL ? DAY)',
            [row.guild_id, Number(row.repeat_window_days) || DEFAULT_WINDOW_DAYS]);
        const used = new Set([...planned, ...seen.map((r) => r.card_id)]);
        return { cards, left: cards.filter((c) => !used.has(c.card_id)) };
    }
    const [posted] = await pool.execute('SELECT history_id, card_id FROM qotd_history WHERE channel_id = ? AND card_id IS NOT NULL AND history_id > ? ORDER BY history_id', [row.channel_id, Number(row.deck_round_from) || 0]);
    const { left, startsOver } = roundOf(cards, [...posted.map((r) => r.card_id), ...planned]);
    return { cards, left, startsOver, newRound: startsOver && !planned.length ? posted.at(-1)?.history_id ?? null : null };
}

const ofCard = (card, more) => ({ content: String(card.content), answers: answersOf(card.options), imageUrl: card.image_url ?? null, card, ...more });

/**
 * What this channel posts next.
 * @param {object} row  a row of qotd_channels
 * @param {{ at?: Date, after?: object[] }} [when]  at: when it will be posted (the library changes its topic from day to day).
 *        after: questions that come before it and are not posted yet
 * @returns {Promise<{ content: string, answers: string[], imageUrl: string|null, from: 'queue'|'deck'|'library', card?: object, queue?: object, library?: object, tier?: string } | { missing: string }>}
 */
export async function nextQuestion(row, { at = new Date(), after = [] } = {}) {
    // A queued card always wins — someone put it there on purpose.
    const [queued] = await pool.execute(
        'SELECT q.queue_id, q.position AS place, c.card_id, c.content, c.options, c.image_url FROM qotd_queue q JOIN qotd_cards c ON c.card_id = q.card_id WHERE q.channel_id = ? ORDER BY q.position', [row.channel_id]);
    const next = queued.find((q) => !after.some((a) => a.queue?.queue_id === q.queue_id));
    if (next) return ofCard(next, { from: 'queue', queue: { queue_id: next.queue_id, place: next.place } });

    const source = row.source_mode || 'library';
    if (source !== 'library') {
        const { cards, left, newRound } = await deckNow(row, after);
        if (left.length) return ofCard(row.mode === 'sequential' ? left[0] : left[pickIndex(row, at, left.length)], { from: 'deck', newRound });
        if (source === 'deck') return { missing: row.active_deck_id ? (cards.length ? 'its deck has no question left' : 'its deck has no questions yet, add some to it') : 'choose a deck, or take the questions from the library' };
    }
    const { question, tier } = await selectLibraryQuestion(row, { at, after });
    if (!question) return { missing: 'the library has no question for it, let it use more topics' };
    return { content: question.content, answers: answersOf(question.options), imageUrl: null, from: 'library', library: question, tier };
}

/** The next `count` questions with the time of each, as long as the queue and the settings stay as they are. */
export async function upcoming(row, count, now = new Date()) {
    const out = [];
    let at = now, from = row;
    while (out.length < count) {
        const next = nextPostAt(from, at);
        if (!next) break;
        const question = await nextQuestion(row, { at: next, after: out.map((o) => o.question) });
        if (question.missing) break;
        out.push({ at: next, question });
        from = { ...from, last_posted_at: next };
        at = next;
    }
    return out;
}

/** What is left before a question comes back, for what this channel uses: { deck: { left, of }, library: { left, of } }. */
export async function questionsLeft(row) {
    const source = row.source_mode || 'library', out = {};
    if (source !== 'library') { const { cards, left, startsOver } = await deckNow(row); out.deck = { left: startsOver ? cards.length : left.length, of: cards.length }; }
    if (source !== 'deck') { const c = await libraryCoverage(row); out.library = { left: c.left, of: c.different }; }
    return out;
}

// ── the message ───────────────────────────────────────────────────────────────

/** The native poll a question becomes, or null when it is no poll by Discord's limits. A poll message cannot carry an embed. */
function pollOf(row, { content, answers }) {
    if (!['poll', 'mixed'].includes(String(row.post_format || '').toLowerCase())) return null;
    if (answers.length < POLL.fewest || answers.length > POLL.most || content.length > POLL.question || answers.some((a) => a.length > POLL.answer)) return null;
    return {
        question: { text: content },
        answers: answers.map((text) => ({ text })),
        duration: Math.min(768, Math.max(1, Number(row.poll_duration_hours) || 24)),   // Discord accepts 1 to 768 hours
        allowMultiselect: !!row.poll_multiselect,
    };
}

/** The message a question is posted as. What does not fit into a poll is an embed with the answers listed, so the channel still gets its question. */
export function questionMessage(row, question) {
    const content = listOf(row.ping_role_ids).map((id) => `<@&${id}>`).join(' ') || null;
    const allowedMentions = pingsIn(content);
    const poll = pollOf(row, question);
    if (poll) return { content, poll, allowedMentions };
    const embed = new EmbedBuilder()
        .setColor(row.embed_color || themeColor(row.guild_id))
        .setTitle(row.embed_title || TITLE)
        .setDescription([question.content, ...(question.answers.length ? ['', ...question.answers.map((a) => `- ${a}`)] : [])].join('\n'))
        .setTimestamp();
    if (row.embed_description) embed.setFooter({ text: row.embed_description });
    if (/^https?:\/\/\S+$/i.test(question.imageUrl ?? '')) embed.setImage(question.imageUrl);
    return { content, embeds: [embed], allowedMentions };
}

// ── posting ───────────────────────────────────────────────────────────────────

/** "Discussion: 29 December", on the channel's own calendar. */
function threadName(row) {
    const day = (timeZone) => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone });
    let date;
    try { date = day(row.timezone || 'UTC'); } catch { date = day('UTC'); }
    return (row.thread_name || `Discussion: ${date}`).slice(0, 100);
}

/** Pin the new question in place of the one before. */
async function pinInstead(client, channel, message, row) {
    const pinned = await channel.messages.fetchPinned();
    const before = pinned.find((m) => m.author.id === client.user.id && (m.poll || m.embeds[0]?.title === (row.embed_title || TITLE)));   // a poll carries no embed
    if (before) await before.unpin();
    await message.pin();
}

/**
 * Post the next question in a channel.
 * @param {import('discord.js').Client} client  the bot that serves the server
 * @param {object} row  a row of qotd_channels
 * @param {{ at?: Date }} [when]  the time it is posted for, when that is not now
 * @returns {Promise<{ success: true, content: string, from: string, messageId: string, url: string, threadId: string|null } | { success: false, error: string, missing?: true }>}
 *          missing: nothing went wrong, something is not set up
 */
export async function postQOTD(client, row, { at = new Date() } = {}) {
    const where = { channelId: row?.channel_id, guildId: row?.guild_id };
    try {
        const channel = await channelIn(client, row.guild_id, row.channel_id);
        if (!channel) {
            logger.debug('[QOTD] Channel not found', where);
            return { success: false, missing: true, error: 'the channel is gone, or the bot cannot see it' };
        }
        const question = await nextQuestion(row, { at });
        if (question.missing) {
            logger.debug(`[QOTD] Nothing to post: ${question.missing}`, where);
            return { success: false, missing: true, error: question.missing };
        }

        const message = await channel.send(questionMessage(row, question));
        // First of all: whatever goes wrong below, the next check must not post again.
        await pool.execute('UPDATE qotd_channels SET last_posted_at = NOW() WHERE channel_id = ?', [row.channel_id]);
        if (question.queue) {
            await pool.execute('DELETE FROM qotd_queue WHERE queue_id = ?', [question.queue.queue_id]);
            await pool.execute('UPDATE qotd_queue SET position = position - 1 WHERE channel_id = ? AND position > ? ORDER BY position', [row.channel_id, question.queue.place]);
        }

        let threadId = null;
        if (row.thread_enabled && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
            threadId = await message.startThread({ name: threadName(row), autoArchiveDuration: 1440 }).then((t) => t.id)
                .catch((e) => { logger.warn('[QOTD] Failed to create thread', { ...where, error: e.message }); return null; });
        }
        if (row.pin_message) await pinInstead(client, channel, message, row).catch((e) => logger.warn('[QOTD] Failed to pin message', { ...where, error: e.message }));

        const { card, library } = question;
        if (card) {
            await pool.execute('UPDATE qotd_cards SET times_used = times_used + 1, last_used_at = NOW() WHERE card_id = ?', [card.card_id]);
            if (question.from === 'deck') await pool.execute('UPDATE qotd_decks SET times_used = times_used + 1 WHERE deck_id = ?', [row.active_deck_id]);
            if (question.newRound && 'deck_round_from' in row) await pool.execute('UPDATE qotd_channels SET deck_round_from = ? WHERE channel_id = ?', [question.newRound, row.channel_id]);
        } else {
            await pool.execute('UPDATE qotd_library SET times_used = times_used + 1, last_used_at = NOW() WHERE library_id = ?', [library.library_id]);
        }
        // History is what the no-repeat window reads. variant_group and theme are copied in rather than joined back later, so the window
        // survives the library being reworded.
        await pool.execute(
            `INSERT INTO qotd_history (channel_id, guild_id, card_id, library_id, variant_group, theme, message_id, thread_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [row.channel_id, row.guild_id, card?.card_id ?? null, library?.library_id ?? null, library?.variant_group ?? `deck-card-${card.card_id}`, library?.theme ?? null, message.id, threadId]);

        if (question.tier === 'exhausted') logger.warn('[QOTD] Every question of the library was asked here inside the no-repeat window, the oldest came again', where);
        logger.info('[QOTD] Posted', { ...where, from: library ? `library:${library.slug} (${question.tier})` : `${question.from}:${card.card_id}`, messageId: message.id });
        return { success: true, content: question.content, from: question.from, messageId: message.id, url: message.url ?? null, threadId };
    } catch (error) {
        logger.error('[QOTD] Error posting QOTD', { ...where, error: error.message, stack: error.stack });
        return { success: false, error: `Discord did not take it: ${error.message}` };
    }
}

/**
 * Why this person may not have the bot do that, or null (the rules of core/staff-rights.js): who chooses a channel, or has a question asked
 * now, has to be able to write there; the roles that are pinged with it have to be roles they can ping themselves.
 * @param {{ channel?: object|null, roles?: string|string[]|null }} what
 */
export async function refuseAsking(guild, userId, { channel = null, roles = null } = {}) {
    const pinged = listOf(roles).map((id) => guild.roles.cache.get(id)).filter(Boolean);
    if (!channel && !pinged.length) return null;
    if (channel && isHiddenChannel(channel)) return CANNOT_SEE;
    const actor = await actorIn(guild, userId);
    return (channel && await refusePosting(actor, channel)) || pinged.map((role) => refusePing(actor, role)).find(Boolean) || null;
}

/**
 * Why this person may not add words of theirs to what is asked: to the queue of a channel, or to a deck that channels ask from. Whoever
 * writes them has to be able to ping the roles those channels ping. Null when they may.
 */
export async function refuseWords(guild, guildId, userId, { channelId = null, deckId = null }) {
    const asking = (await channelsOf(guildId)).filter((c) => (channelId ? String(c.channel_id) === String(channelId) : Number(c.active_deck_id) === Number(deckId) && c.source_mode !== 'library'));
    const roles = asking.flatMap((c) => listOf(c.ping_role_ids));
    if (!roles.length) return null;
    return guild ? refuseAsking(guild, userId, { roles }) : 'The bot cannot be reached right now. Try again in a minute.';
}

/**
 * "Post one now" and /qotd post: what the schedule would post next, now. It counts as the question of today.
 * @returns {Promise<{ ok: true, say: string, content: string, url: string|null } | { ok: false, error: string }>}
 */
export async function postNow(guild, row, userId, now = new Date()) {
    const channel = guild.channels.cache.get(String(row.channel_id));
    const why = channel ? lacksThere(guild, row, channel).post || await refuseAsking(guild, userId, { channel, roles: row.ping_role_ids }) : 'The channel is gone. Take it off the list.';
    if (why) return { ok: false, error: why };
    const r = await postQOTD(guild.client, row, { at: nextPostAt(row, now) ?? now });
    if (!r.success) return { ok: false, error: `Nothing was posted in ${channelTag(channel)}: ${r.error}.` };
    const next = nextPostAt({ ...row, last_posted_at: now }, now);
    return { ok: true, say: `Posted in ${channelTag(channel)}.${next ? ` The next one comes ${whenText(next, row.timezone, now)}.` : ''}`, content: r.content, url: r.url };
}
