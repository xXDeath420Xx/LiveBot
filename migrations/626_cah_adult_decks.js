/**
 * Wave 626 — Cards Against Humanity: packs from other sites say when they hold adult cards (core/cah-adult-check.js).
 *
 *   cah_decks.nsfw = 1 for every imported deck (source cast or manydecks) whose cards hold adult words, are not in
 *   English, or are too few to tell. They were nearly all marked clean, so a host could deal them in a server that has
 *   NSFW packs switched off. Decks without cards are skipped: the import checks them when their cards arrive.
 *
 * Only ever sets the mark, never takes one away. No card is changed. Re-runnable: a second run looks at the decks that
 * are still marked clean. Reads one deck at a time (about 1.6 million cards in all, a minute or so).
 */
import { looksAdult } from '../core/cah-adult-check.js';

export async function up(db) {
    const [decks] = await db.query("SELECT id, name, description, source FROM cah_decks WHERE source IN ('cast', 'manydecks') AND nsfw = 0 ORDER BY id");
    let adult = [];
    const mark = async () => {
        if (adult.length) await db.query('UPDATE cah_decks SET nsfw = 1 WHERE id IN (?)', [adult]);
        adult = [];
    };
    for (const deck of decks) {
        const [white] = await db.query('SELECT text FROM cah_white_cards WHERE deck_id = ?', [deck.id]);
        const [black] = await db.query('SELECT text FROM cah_black_cards WHERE deck_id = ?', [deck.id]);
        const cards = [...white, ...black].map((c) => c.text);
        if (!cards.length) continue;
        // A Many Decks description is our own line ("Many Decks, author, language"), so it says nothing about the cards.
        if (looksAdult([deck.name, deck.source === 'cast' ? deck.description : '', ...cards])) adult.push(deck.id);
        if (adult.length >= 200) await mark();
    }
    await mark();
}

/** Nothing to take back: which marks this run set is not recorded, and clearing them would show adult packs as clean again. */
export async function down() {}

export default { up, down };
