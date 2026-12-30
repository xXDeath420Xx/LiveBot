/**
 * The dashboard's Question of the Day page below its channels (partials/manage/_qotd.ejs): what comes next, the server's own decks, and what
 * members suggested. The channels themselves are the page's list (core/page-lists/qotd.js).
 *
 *   GET    /api/guilds/:guildId/qotd/next?channel_id=            the coming questions of a channel with their times, the queued ones first
 *   POST   /api/guilds/:guildId/qotd/queue                       { channel_id, card_id } or { channel_id, content }
 *   DELETE /api/guilds/:guildId/qotd/queue/:queueId              take one entry off the queue
 *   GET    /api/guilds/:guildId/qotd/decks                       its own decks, then the shared ones, with the channels that use them
 *   POST   /api/guilds/:guildId/qotd/decks                       { name }
 *   PUT    /api/guilds/:guildId/qotd/decks/:id                   { name }
 *   DELETE /api/guilds/:guildId/qotd/decks/:id                   channels that used it go on with the library
 *   POST   /api/guilds/:guildId/qotd/decks/:id/shuffle
 *   GET    /api/guilds/:guildId/qotd/decks/:id/cards
 *   POST   /api/guilds/:guildId/qotd/decks/:id/cards             { text }: one question per line
 *   PUT    /api/guilds/:guildId/qotd/cards/:id                   { content, answers, image_url }
 *   DELETE /api/guilds/:guildId/qotd/cards/:id
 *   GET    /api/guilds/:guildId/qotd/suggestions                 pending /qotd suggest entries + the server's decks
 *   POST   /api/guilds/:guildId/qotd/suggestions/:id/approve     { deck_id? } adds it as a card, marks it approved
 *   POST   /api/guilds/:guildId/qotd/suggestions/:id/deny        { note? } marks it denied
 *
 * qotd_queue has no guild_id, so every queue query is scoped through qotd_channels.guild_id; decks and cards through
 * core/qotd-decks.js. Gated by apiCheckGuildAdmin at the parent router, like every /guilds/:guildId route.
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { channelName } from '../../../../core/page-lists/words.js';
import { channelsOf, qotdEnabledFor } from '../../../../core/qotd-channels.js';
import { MOST_CHARS, addCards, answersOf, cardFrom, cardOf, cardsOf, createDeck, decksFor, deckOf, deleteCard, deleteDeck, ensureDeck, putCard, renameDeck, shuffleDeck, updateCard } from '../../../../core/qotd-decks.js';
import { nextQuestion, refuseWords, upcoming } from '../../../../core/qotd-poster.js';
import { whenText } from '../../../../core/qotd-schedule.js';
import { userBits } from '../../../../core/user-display.js';

const router = express.Router({ mergeParams: true });
const ID = /^\d{17,20}$/;
const CARD_TYPES = new Set(['question', 'fact', 'quote', 'poll', 'custom']);
const SUGGESTION_DECK = 'Member suggestions';
const DASHBOARD_DECK = 'Dashboard questions';
/** How many of the coming questions the page shows, besides the queued ones. */
const AHEAD = 7;

const posInt = (v) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const guildOf = (req) => req.guildObject || global.botManager?.getClientForGuild?.(req.params.guildId)?.guilds.cache.get(req.params.guildId) || null;
const short = (s) => (s.length > 60 ? `${s.slice(0, 59)}…` : s);

/** run(req, res), with one plain sentence when the database or Discord did not answer. */
const answer = (failed, run) => async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        await run(req, res);
    } catch (error) {
        logger.error(`[QOTD API] ${failed}`, { guildId: req.params.guildId, error: error.message });
        if (!res.headersSent) res.status(500).json({ error: failed });
    }
};
/** Why the person asking may not add words of theirs there (core/qotd-poster.js), or null. */
const refuses = (req, where) => refuseWords(guildOf(req), req.params.guildId, req.user?.id, where);
/** What a deck function answered, with the line for "Recent changes". */
function done(res, r, summary, body = {}) {
    if (!r.ok) return res.status(400).json({ error: r.error });
    res.locals.changeSummary = summary(r);
    res.json({ ok: true, ...body });
}

/* ------------------------------------------------------------------ what comes next */

router.get('/next', answer('Could not load the coming questions.', async (req, res) => {
    const { guildId } = req.params, now = new Date();
    const channels = await channelsOf(guildId);
    const row = channels.find((c) => String(c.channel_id) === String(req.query.channel_id)) ?? channels[0];
    const list = channels.map((c) => ({ channel_id: String(c.channel_id), enabled: !!Number(c.enabled) }));
    if (!row) return res.json({ channels: list, channel_id: null, items: [], missing: null });

    const [queue] = await pool.execute('SELECT queue_id, added_by FROM qotd_queue WHERE channel_id = ? ORDER BY position, queue_id', [row.channel_id]);
    const addedBy = new Map(queue.map((q) => [q.queue_id, q.added_by]));
    const decks = new Map((await decksFor(guildId)).map((d) => [d.deck_id, d.deck_name]));
    const running = !!Number(row.enabled) && await qotdEnabledFor(guildId);
    const plan = await upcoming({ ...row, enabled: 1 }, queue.length + AHEAD, now);
    const guild = guildOf(req);
    res.json({
        channels: list, channel_id: String(row.channel_id), running,
        items: plan.map(({ at, question: q }) => ({
            when: running ? whenText(at, row.timezone, now) : null, content: q.content, answers: q.answers, from: q.from,
            source: q.from === 'library' ? q.library.theme : q.from === 'deck' ? decks.get(row.active_deck_id) ?? null : null,
            queue_id: q.queue?.queue_id ?? null, added_by: q.queue && addedBy.get(q.queue.queue_id) ? userBits(guild, addedBy.get(q.queue.queue_id)) : null,
        })),
        missing: plan.length ? null : (await nextQuestion(row)).missing ?? null,
    });
}));

router.post('/queue', answer('Could not queue it. Nothing was changed.', async (req, res) => {
    const { guildId } = req.params;
    const channelId = String(req.body?.channel_id || '');
    const cardIdIn = req.body?.card_id ? posInt(req.body.card_id) : null;
    const userId = req.user?.id || null;
    if (!ID.test(channelId)) return res.status(400).json({ error: 'Pick a channel.' });
    const written = cardIdIn ? {} : cardFrom({ content: req.body?.content });
    const why = written.error ?? await refuses(req, { channelId });
    if (why) return res.status(400).json({ error: why });

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const refuse = async (error) => { await conn.rollback(); res.status(400).json({ error }); };
        const [[ch]] = await conn.execute('SELECT channel_id FROM qotd_channels WHERE channel_id = ? AND guild_id = ? FOR UPDATE', [channelId, guildId]);
        if (!ch) return await refuse('That channel does not post questions. Add it under Channels first.');

        let cardId = cardIdIn, content = written.card?.content;
        if (cardId) {
            const [[card]] = await conn.execute('SELECT card_id, deck_id, content FROM qotd_cards WHERE card_id = ?', [cardId]);
            if (!card || !(await deckOf(guildId, card.deck_id, { db: conn }))) return await refuse('That question is not in one of this server\'s decks.');
            content = card.content;
        } else {
            const deckId = await ensureDeck(conn, guildId, DASHBOARD_DECK, 'Questions written on the dashboard to queue.', userId);
            cardId = await putCard(conn, deckId, written.card, 'question', userId);
        }

        // The channel row is locked above, so two adds to the same channel cannot take the same position.
        const [[{ last }]] = await conn.execute('SELECT COALESCE(MAX(position), 0) AS last FROM qotd_queue WHERE channel_id = ?', [channelId]);
        const [result] = await conn.execute('INSERT INTO qotd_queue (channel_id, card_id, position, added_by) VALUES (?, ?, ?, ?)', [channelId, cardId, Number(last) + 1, userId]);
        await conn.commit();
        logger.info('[QOTD API] card queued', { guildId, channelId, cardId, queueId: result.insertId, by: userId });
        res.locals.changeSummary = `Queued a question in ${channelName(guildOf(req), channelId)}: ${short(content)}`;
        res.json({ ok: true, queue_id: result.insertId, card_id: cardId, position: Number(last) + 1 });
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
}));

router.delete('/queue/:queueId', answer('Could not remove it. Nothing was changed.', async (req, res) => {
    const { guildId } = req.params;
    const queueId = posInt(req.params.queueId);
    if (!queueId) return res.status(400).json({ error: 'Bad queue entry.' });
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [[row]] = await conn.execute(
            'SELECT q.queue_id, q.channel_id, q.position FROM qotd_queue q JOIN qotd_channels ch ON ch.channel_id = q.channel_id WHERE q.queue_id = ? AND ch.guild_id = ? FOR UPDATE', [queueId, guildId]);
        if (!row) { await conn.rollback(); return res.status(404).json({ error: 'That entry is no longer queued.' }); }
        // Close the gap, the way core/qotd-poster.js does after posting.
        await conn.execute('DELETE FROM qotd_queue WHERE queue_id = ?', [row.queue_id]);
        await conn.execute('UPDATE qotd_queue SET position = position - 1 WHERE channel_id = ? AND position > ? ORDER BY position', [row.channel_id, row.position]);
        await conn.commit();
        logger.info('[QOTD API] queue entry removed', { guildId, queueId, by: req.user?.id });
        res.locals.changeSummary = `Took a question off the queue of ${channelName(guildOf(req), row.channel_id)}`;
        res.json({ ok: true });
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
}));

/* ------------------------------------------------------------------ decks */

router.get('/decks', answer('Could not load the decks.', async (req, res) => {
    const { guildId } = req.params;
    const [decks, channels] = await Promise.all([decksFor(guildId), channelsOf(guildId)]);
    const usedBy = (id) => channels.filter((c) => c.active_deck_id === id && c.source_mode !== 'library').map((c) => String(c.channel_id));
    res.json({ decks: decks.map((d) => ({ deck_id: d.deck_id, name: d.deck_name, cards: d.card_count, community: d.community, used_by: usedBy(d.deck_id) })) });
}));
router.post('/decks', answer('Could not make the deck.', async (req, res) => {
    const r = await createDeck(req.params.guildId, { name: req.body?.name }, req.user.id);
    done(res, r, () => `Made the deck "${r.deck.deck_name}"`, { deck_id: r.deck?.deck_id });
}));
router.put('/decks/:id', answer('Could not rename the deck.', async (req, res) => {
    done(res, await renameDeck(req.params.guildId, req.params.id, req.body?.name), (r) => `Renamed a deck to "${r.deck.deck_name}"`);
}));
router.delete('/decks/:id', answer('Could not delete the deck.', async (req, res) => {
    const r = await deleteDeck(req.params.guildId, req.params.id);
    const names = (r.channels ?? []).map((id) => channelName(guildOf(req), id)).join(', ');
    done(res, r, () => `Deleted the deck "${r.deck.deck_name}"`, { message: names ? `Deleted. ${names} takes its questions from the library now.` : 'Deleted.' });
}));
router.post('/decks/:id/shuffle', answer('Could not shuffle the deck.', async (req, res) => {
    done(res, await shuffleDeck(req.params.guildId, req.params.id), (r) => `Shuffled the deck "${r.deck.deck_name}"`);
}));

router.get('/decks/:id/cards', answer('Could not load the questions of this deck.', async (req, res) => {
    const deck = await deckOf(req.params.guildId, req.params.id);
    if (!deck) return res.status(404).json({ error: 'That deck is not there any more.' });
    res.json({ cards: (await cardsOf(deck.deck_id)).map((c) => ({ card_id: c.card_id, content: c.content, answers: answersOf(c.options), image_url: c.image_url, asked: Number(c.times_used) || 0 })) });
}));
router.post('/decks/:id/cards', answer('Could not add them. Nothing was changed.', async (req, res) => {
    const lines = text(req.body?.text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const why = await refuses(req, { deckId: req.params.id });
    if (why) return res.status(400).json({ error: why });
    const r = await addCards(req.params.guildId, req.params.id, lines.map((content) => ({ content })), req.user.id);
    done(res, r, () => `Added ${lines.length === 1 ? 'a question' : `${lines.length} questions`} to the deck "${r.deck.deck_name}"`, { added: lines.length });
}));
router.put('/cards/:id', answer('Could not save the question.', async (req, res) => {
    const b = req.body ?? {}, card = await cardOf(req.params.guildId, req.params.id);
    const why = card && await refuses(req, { deckId: card.deck_id });
    if (why) return res.status(400).json({ error: why });
    done(res, await updateCard(req.params.guildId, req.params.id, { content: b.content, answers: Array.isArray(b.answers) ? b.answers : undefined, imageUrl: b.image_url }), (r) => `Changed a question in the deck "${r.card.deck_name}"`);
}));
router.delete('/cards/:id', answer('Could not delete the question.', async (req, res) => {
    done(res, await deleteCard(req.params.guildId, req.params.id), (r) => `Deleted a question from the deck "${r.card.deck_name}": ${short(r.card.content)}`);
}));

/* ------------------------------------------------------------------ suggestions */

router.get('/suggestions', answer('Could not load the suggestions.', async (req, res) => {
    const { guildId } = req.params;
    const [rows] = await pool.execute(
        `SELECT suggestion_id, user_id, content, suggestion_type, created_at
           FROM qotd_suggestions WHERE guild_id = ? AND status = 'pending'
          ORDER BY created_at ASC, suggestion_id ASC LIMIT 200`,
        [guildId]);
    const guild = guildOf(req);
    const [[{ reviewed }]] = await pool.execute(
        "SELECT COUNT(*) AS reviewed FROM qotd_suggestions WHERE guild_id = ? AND status <> 'pending'", [guildId]);
    res.json({
        suggestions: rows.map((r) => ({
            suggestion_id: r.suggestion_id, content: r.content, suggestion_type: r.suggestion_type || 'question',
            created_at: r.created_at, user: userBits(guild, r.user_id),
        })),
        reviewed: Number(reviewed) || 0,
        // Only the server's own decks: a suggestion must not land in a deck every server shares.
        decks: (await decksFor(guildId)).filter((d) => !d.community),
    });
}));

router.post('/suggestions/:id/approve', answer('Could not approve it. Nothing was changed.', async (req, res) => {
    const { guildId } = req.params;
    const id = posInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Bad suggestion.' });
    const wantDeck = req.body?.deck_id ? posInt(req.body.deck_id) : null;
    if (req.body?.deck_id && !wantDeck) return res.status(400).json({ error: 'Bad deck.' });
    const userId = req.user?.id || null;

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const refuse = async (error, status = 400) => { await conn.rollback(); res.status(status).json({ error }); };
        const [[s]] = await conn.execute('SELECT * FROM qotd_suggestions WHERE suggestion_id = ? AND guild_id = ? FOR UPDATE', [id, guildId]);
        if (!s) return await refuse('That suggestion is gone.', 404);
        if (s.status !== 'pending') return await refuse(`Already ${s.status}.`, 409);

        let deckId;
        if (wantDeck) {
            const own = await deckOf(guildId, wantDeck, { own: true, db: conn });
            if (!own) return await refuse('That deck is not one of this server\'s decks.');
            deckId = own.deck_id;
        } else {
            deckId = await ensureDeck(conn, guildId, SUGGESTION_DECK, 'Questions members sent with /qotd suggest and staff approved.', userId);
        }
        const why = await refuses(req, { deckId });
        if (why) return await refuse(why);
        const { card, error } = cardFrom({ content: String(s.content || '').slice(0, MOST_CHARS) });
        if (error) return await refuse('The suggestion is empty.');
        const cardId = await putCard(conn, deckId, card, CARD_TYPES.has(s.suggestion_type) ? s.suggestion_type : 'custom', s.user_id);

        await conn.execute(
            `UPDATE qotd_suggestions SET status = 'approved', reviewed_by = ?, reviewed_at = NOW(), deck_id = ?, card_id = ?
              WHERE suggestion_id = ?`,
            [userId, deckId, cardId, id]);
        await conn.commit();
        logger.info('[QOTD API] suggestion approved', { guildId, suggestionId: id, deckId, cardId, by: userId });
        res.json({ ok: true, deck_id: deckId, card_id: cardId });
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
}));

router.post('/suggestions/:id/deny', answer('Could not deny it. Nothing was changed.', async (req, res) => {
    const { guildId } = req.params;
    const id = posInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Bad suggestion.' });
    const [result] = await pool.execute(
        `UPDATE qotd_suggestions SET status = 'denied', reviewed_by = ?, reviewed_at = NOW(), review_note = ?
          WHERE suggestion_id = ? AND guild_id = ? AND status = 'pending'`,
        [req.user?.id || null, text(req.body?.note).slice(0, 500) || null, id, guildId]);
    if (!result.affectedRows) return res.status(409).json({ error: 'That suggestion was already reviewed or is gone.' });
    logger.info('[QOTD API] suggestion denied', { guildId, suggestionId: id, by: req.user?.id });
    res.json({ ok: true });
}));

export default router;
