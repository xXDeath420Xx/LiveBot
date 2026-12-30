/*
 * What a page's form shows, for the previews in this folder: every value may be missing (then the saved one counts), of the wrong
 * type, or anything a person sent by hand.
 */

const ID = /^\d{17,20}$/;
const ON = new Set([true, 1, '1', 'on', 'true']);

export function formOf(raw) {
    const values = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const get = (key) => (Object.hasOwn(values, key) ? values[key] : undefined);
    const flat = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
    return {
        has: (key) => get(key) !== undefined,
        /** As it was sent, for a value with a check of its own. */
        raw: get,
        /** Text, or null for an empty box. */
        text: (key, saved = null, max = 2000) => (get(key) === undefined ? saved ?? null : flat(get(key)).trim().slice(0, max) || null),
        /** A channel, a role, or one of `words` ('everyone'); null when none is chosen. */
        id(key, saved = null, words = []) {
            const v = get(key) === undefined ? flat(saved) : flat(get(key));
            return ID.test(v) || words.includes(v) ? v : null;
        },
        ids(key, saved = []) {
            const v = get(key) === undefined ? saved : get(key);
            return (Array.isArray(v) ? v : flat(v).split(',')).map((x) => flat(x).trim()).filter((x) => ID.test(x));
        },
        on: (key, saved = false) => ON.has(get(key) === undefined ? saved : get(key)),
        number(key, saved, min, max) {
            const v = Number(get(key) === undefined || get(key) === '' ? saved : get(key));
            return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : saved;
        },
        /** One of a fixed list. */
        one: (key, saved, allowed) => (allowed.includes(get(key)) ? get(key) : saved),
    };
}
