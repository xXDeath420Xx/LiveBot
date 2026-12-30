/*
 * Suggestion numbers: one sequence per server, stored on the suggestion (suggestions.suggestion_number, migration 740) and
 * shown everywhere a person sees "Suggestion #N": the post, the review card, direct messages, the commands, the dashboard.
 *
 * Before, people saw the database id, which counts over all servers: a new server's first suggestion was number 92. The ones
 * from then have a number of the server as well, and keep the old one (old_number): it is in their posts and in people's
 * notes, so the commands still find them by it.
 *
 * Database ids stay internal: the buttons under a post and the dashboard's forms go by them, so older posts keep working.
 */
import pool from '../utils/db.js';
import { nextNumber } from './server-counter.js';

/** Before migration 740 has run there is no counter and no column: everything goes by the id, as it did. */
const notYet = (err) => err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR';

/** The next number for a server; null before migration 740. */
export async function nextSuggestionNumber(guildId, db = pool) {
    try { return await nextNumber('suggestion_counters', guildId, db); } catch (err) { if (notYet(err)) return null; throw err; }
}

/** A suggestion's number as people see it. */
export const suggestionNumber = (suggestion) => Number(suggestion?.suggestion_number) || suggestion?.id;

/** '#N' for a suggestions row. */
export const suggestionLabel = (suggestion) => `#${suggestionNumber(suggestion)}`;

/** The suggestion somebody means by a number: the server's own number, else the old one. null when there is none. */
export async function findSuggestion(guildId, number, db = pool) {
    const n = Number(number);
    try {
        const [rows] = await db.execute(
            `SELECT * FROM suggestions
              WHERE guild_id = ? AND (suggestion_number = ? OR old_number = ? OR (suggestion_number IS NULL AND id = ?))
              ORDER BY suggestion_number = ? DESC LIMIT 1`, [guildId, n, n, n, n]);
        return rows[0] || null;
    } catch (err) {
        if (!notYet(err)) throw err;
        const [rows] = await db.execute('SELECT * FROM suggestions WHERE guild_id = ? AND id = ?', [guildId, n]);
        return rows[0] || null;
    }
}

/** The title of a post from before, with the number of today in place of the old one. */
export const retitled = (title, suggestion) => (suggestion?.old_number ? String(title ?? '').replace(`#${suggestion.old_number}`, suggestionLabel(suggestion)) : title);

export default { nextSuggestionNumber, suggestionNumber, suggestionLabel, findSuggestion, retitled };
