/*
 * The card packs offered in the Cards Against Humanity pages. Listing them counts the cards of every pack (1.6 million rows),
 * and the answer changes only when someone imports or edits a pack, so the public list is kept for ten minutes. A player's own
 * packs are always read fresh.
 */
import pool from '../../utils/db.js';
import { listDecks } from '../../core/cah-deck-importer.js';

export const KEEP_MS = 10 * 60_000;
/** Shown before the picker is opened: the ones ticked from the start, the player's own, then the newest. */
export const FIRST = 40;

export function createPackList({ list = listDecks, db = pool, now = Date.now } = {}) {
    const kept = new Map();      // language -> { at, value: Promise }
    const everyone = (language) => {
        const hit = kept.get(language);
        if (hit && now() - hit.at < KEEP_MS) return hit.value;
        const value = Promise.resolve(list({ limit: 10000, forUserId: null, onlyWithCards: true, language }));
        kept.set(language, { at: now(), value });
        value.catch(() => { if (kept.get(language)?.value === value) kept.delete(language); });   // ask again next time
        return value;
    };
    const own = async (userId) => (await db.execute(`
        SELECT d.id, d.cast_id, d.name, d.description, d.source, d.author_username, d.nsfw, d.is_public, d.owner_user_id, d.language,
               (SELECT COUNT(*) FROM cah_white_cards w WHERE w.deck_id = d.id) AS white_count,
               (SELECT COUNT(*) FROM cah_black_cards b WHERE b.deck_id = d.id) AS black_count
        FROM cah_decks d WHERE d.owner_user_id = ? AND d.source = 'custom' ORDER BY d.imported_at DESC LIMIT 500`, [String(userId)]))[0]
        .filter((d) => Number(d.white_count) + Number(d.black_count) > 0);

    /** Every pack this player may use, their own first. */
    async function packsFor(userId, { language = 'en' } = {}) {
        const all = await everyone(language);
        if (!userId) return all;
        const mine = (await own(userId)).filter((d) => language === 'all' || d.language === language);
        const ids = new Set(mine.map((d) => d.id));
        return [...mine, ...all.filter((d) => !ids.has(d.id))];
    }
    return { packsFor };
}

const ticked = (d) => d.source === 'builtin' && !d.nsfw;
/** A pack as the picker reads it (public/js/cah-packs.js): [id, name, code, nsfw, white, black, ticked from the start]. */
export const compact = (d) => [d.id, d.name || '', d.cast_id || '', d.nsfw ? 1 : 0, Number(d.white_count) || 0, Number(d.black_count) || 0, ticked(d) ? 1 : 0];
export const firstPacks = (packs, userId = null) => {
    const on = packs.filter(ticked); const mine = packs.filter((d) => userId && d.owner_user_id === userId && !ticked(d)); const seen = new Set([...on, ...mine]);
    return [...on, ...mine, ...packs.filter((d) => !seen.has(d))].slice(0, Math.max(FIRST, on.length)).map(compact);
};

export const { packsFor } = createPackList();
export default { packsFor, firstPacks, compact, createPackList };
