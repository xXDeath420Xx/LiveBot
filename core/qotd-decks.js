/*
 * A server's own questions: decks and the cards in them (qotd_decks, qotd_cards). One set of rules for /qotd deck, /qotd card and the page.
 *
 * A deck belongs to one server. Shared decks (no server, is_community) can be used by everybody and changed by nobody here. Every function
 * answers { ok: true, ... } or { ok: false, error }, the error being a sentence for the person who asked.
 */
import pool from '../utils/db.js';

export const MOST_CHARS = 2000;
/** Discord's limits for a poll. */
export const POLL = Object.freeze({ question: 300, answer: 55, fewest: 2, most: 10 });
const GONE = 'That deck is not one of this server\'s decks.';
const NO_CARD = 'That question is not in one of this server\'s decks.';
const no = (error) => ({ ok: false, error });

/** Answers come out of the database as JSON text, or already parsed. */
export function answersOf(raw) {
    if (!raw) return [];
    try {
        const list = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return Array.isArray(list) ? list.map((o) => String(o ?? '').trim()).filter(Boolean) : [];
    } catch {
        return [];
    }
}

/** One card as it is saved, { card }, or { error }. `answers` make it a poll where the channel posts polls. */
export function cardFrom({ content, answers = [], imageUrl = null } = {}) {
    const text = String(content ?? '').trim();
    if (!text) return { error: 'Write the question first.' };
    if (text.length > MOST_CHARS) return { error: `A question can have up to ${MOST_CHARS.toLocaleString('en-US')} characters.` };
    const options = answersOf(answers);
    if (options.length) {
        if (options.length < POLL.fewest || options.length > POLL.most) return { error: `Discord allows ${POLL.fewest} to ${POLL.most} answers in a poll.` };
        const long = options.find((o) => o.length > POLL.answer);
        if (long) return { error: `Discord allows ${POLL.answer} characters in an answer. This one is longer: "${long}"` };
        if (text.length > POLL.question) return { error: `Discord allows ${POLL.question} characters in the question of a poll.` };
    }
    const image = String(imageUrl ?? '').trim() || null;
    if (image && (!/^https?:\/\/[^\s]+$/i.test(image) || image.length > 2048)) return { error: 'The picture has to be a link that starts with https://.' };
    return { card: { content: text, options: options.length ? JSON.stringify(options) : null, image_url: image } };
}

/** The decks a server can use: its own, then the shared ones. */
export async function decksFor(guildId) {
    const [rows] = await pool.execute(
        `SELECT deck_id, deck_name, description, deck_type, card_count, guild_id FROM qotd_decks
          WHERE guild_id = ? OR (guild_id IS NULL AND is_community = 1) ORDER BY guild_id IS NULL, deck_name, deck_id`, [String(guildId)]);
    return rows.map(({ guild_id: guild, ...d }) => ({ ...d, card_count: Number(d.card_count) || 0, community: guild === null }));
}

/** A deck this server can use, or with `own` one it can change; else null. */
export async function deckOf(guildId, deckId, { own = false, db = pool } = {}) {
    const [[deck]] = await db.execute('SELECT * FROM qotd_decks WHERE deck_id = ?', [Number(deckId) || 0]);
    if (!deck) return null;
    return String(deck.guild_id) === String(guildId) || (!own && deck.guild_id === null && deck.is_community) ? deck : null;
}

/** The cards of a deck in their order. */
export async function cardsOf(deckId) {
    return (await pool.execute('SELECT card_id, content, options, image_url, times_used FROM qotd_cards WHERE deck_id = ? ORDER BY position, card_id', [Number(deckId) || 0]))[0];
}

const recount = (db, deckId) => db.execute('UPDATE qotd_decks SET card_count = (SELECT COUNT(*) FROM qotd_cards WHERE deck_id = ?) WHERE deck_id = ?', [deckId, deckId]);

/** Put a checked card at the end of a deck. `db` may be a connection inside a transaction. */
export async function putCard(db, deckId, { content, options = null, image_url = null }, type, userId) {
    const [[{ last }]] = await db.execute('SELECT COALESCE(MAX(position), 0) AS last FROM qotd_cards WHERE deck_id = ?', [deckId]);
    const [res] = await db.execute('INSERT INTO qotd_cards (deck_id, content, options, card_type, image_url, position, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [deckId, content, options, type, image_url, Number(last) + 1, userId]);
    await recount(db, deckId);
    return res.insertId;
}

/** The server's deck with this name, made when it is not there yet. */
export async function ensureDeck(db, guildId, name, description, userId) {
    const [[found]] = await db.execute('SELECT deck_id FROM qotd_decks WHERE guild_id = ? AND deck_name = ? ORDER BY deck_id LIMIT 1', [String(guildId), name]);
    if (found) return found.deck_id;
    const [res] = await db.execute('INSERT INTO qotd_decks (guild_id, deck_name, description, deck_type, created_by) VALUES (?, ?, ?, ?, ?)', [String(guildId), name, description, 'question', userId]);
    return res.insertId;
}

export async function createDeck(guildId, { name, description = null, type = 'question' }, userId) {
    const called = String(name ?? '').trim().slice(0, 100);
    if (!called) return no('Give the deck a name.');
    const [res] = await pool.execute('INSERT INTO qotd_decks (guild_id, deck_name, description, deck_type, created_by) VALUES (?, ?, ?, ?, ?)',
        [String(guildId), called, String(description ?? '').trim().slice(0, 500) || null, type, String(userId)]);
    return { ok: true, deck: await deckOf(guildId, res.insertId, { own: true }) };
}

export async function renameDeck(guildId, deckId, name) {
    const called = String(name ?? '').trim().slice(0, 100);
    if (!called) return no('Give the deck a name.');
    const deck = await deckOf(guildId, deckId, { own: true });
    if (!deck) return no(GONE);
    await pool.execute('UPDATE qotd_decks SET deck_name = ? WHERE deck_id = ?', [called, deck.deck_id]);
    return { ok: true, deck: { ...deck, deck_name: called } };
}

/** Delete a deck with its cards. A channel that used it goes on with the library: `channels` has their ids. */
export async function deleteDeck(guildId, deckId) {
    const deck = await deckOf(guildId, deckId, { own: true });
    if (!deck) return no(GONE);
    const [used] = await pool.execute("SELECT channel_id FROM qotd_channels WHERE guild_id = ? AND active_deck_id = ? AND source_mode <> 'library'", [String(guildId), deck.deck_id]);
    await pool.execute("UPDATE qotd_channels SET active_deck_id = NULL, source_mode = 'library' WHERE guild_id = ? AND active_deck_id = ?", [String(guildId), deck.deck_id]);
    await pool.execute('DELETE FROM qotd_decks WHERE deck_id = ?', [deck.deck_id]);
    return { ok: true, deck, channels: used.map((r) => String(r.channel_id)) };
}

export async function shuffleDeck(guildId, deckId) {
    const deck = await deckOf(guildId, deckId, { own: true });
    if (!deck) return no(GONE);
    const ids = (await cardsOf(deck.deck_id)).map((c) => c.card_id);
    if (!ids.length) return no('This deck has no questions yet.');
    for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    for (const [i, id] of ids.entries()) await pool.execute('UPDATE qotd_cards SET position = ? WHERE card_id = ?', [i + 1, id]);
    return { ok: true, deck, cards: ids.length };
}

/** Add questions to a deck: all of them or, when one cannot be saved, none. `cards` as for cardFrom(). */
export async function addCards(guildId, deckId, cards, userId) {
    const deck = await deckOf(guildId, deckId, { own: true });
    if (!deck) return no(GONE);
    const checked = cards.map(cardFrom);
    const wrong = checked.findIndex((c) => c.error);
    if (wrong >= 0) return no(cards.length > 1 ? `Line ${wrong + 1}: ${checked[wrong].error}` : checked[wrong].error);
    if (!checked.length) return no('Write the question first.');
    const type = ['question', 'fact', 'quote', 'poll'].includes(deck.deck_type) ? deck.deck_type : 'question';
    const conn = await pool.getConnection();
    const ids = [];
    try {
        await conn.beginTransaction();
        for (const { card } of checked) ids.push(await putCard(conn, deck.deck_id, card, type, String(userId)));
        await conn.commit();
    } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
    } finally {
        conn.release();
    }
    return { ok: true, deck, ids };
}

/** A card of one of this server's own decks, with the deck's name; else null. */
export async function cardOf(guildId, cardId) {
    const [[card]] = await pool.execute('SELECT c.*, d.deck_name, d.guild_id FROM qotd_cards c JOIN qotd_decks d ON d.deck_id = c.deck_id WHERE c.card_id = ?', [Number(cardId) || 0]);
    return card && String(card.guild_id) === String(guildId) ? card : null;
}

/** Change a card. What `change` does not name stays as it is. */
export async function updateCard(guildId, cardId, change) {
    const card = await cardOf(guildId, cardId);
    if (!card) return no(NO_CARD);
    const { card: next, error } = cardFrom({ content: change.content ?? card.content, answers: change.answers ?? card.options, imageUrl: change.imageUrl === undefined ? card.image_url : change.imageUrl });
    if (error) return no(error);
    await pool.execute('UPDATE qotd_cards SET content = ?, options = ?, image_url = ? WHERE card_id = ?', [next.content, next.options, next.image_url, card.card_id]);
    return { ok: true, card: { ...card, ...next } };
}

export async function deleteCard(guildId, cardId) {
    const card = await cardOf(guildId, cardId);
    if (!card) return no(NO_CARD);
    await pool.execute('DELETE FROM qotd_cards WHERE card_id = ?', [card.card_id]);
    await recount(pool, card.deck_id);
    return { ok: true, card };
}
