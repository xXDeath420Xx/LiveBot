/*
 * Word alerts, the part without a database or Discord (core/word-alerts.js): what counts as the same word, and which of a
 * server's followed words are in a message.
 *
 * A text is read as words: letters and digits (with the signs of C++ and C#), and emoji. Capitals, punctuation and line breaks
 * do not matter, so "node.js" is found in "Node JS" and "4:20" in "at 4:20!". Links, mentions and code are left out: nobody
 * wrote a word there. A followed "word" may be several, which then have to follow each other.
 */

const LEFT_OUT = /```[\s\S]*?```|`[^`]*`|https?:\/\/\S+|<(?:a?:\w+:|[@#][!&]?|t:|\/[^:>]+:|id:)[^>]*>/gi;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:\+\+|[+#](?![\p{L}\p{N}]))?|\p{RI}\p{RI}|\p{Extended_Pictographic}/gu;
// Written without spaces between words: there a followed word is found inside a longer run of letters.
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;

/** Discord shows at most 100 characters in a list to choose from, where a word is picked to remove it. */
export const WORD_MAX = 100;
/** Discord shows at most 4,096 characters in the text of an embed, and somebody's whole list has to fit in it. */
export const LIST_MAX = 4096;

export const wordsOf = (text) => String(text ?? '').normalize('NFKC').replace(LEFT_OUT, ' ').replace(/[\uFE0E\uFE0F]/g, '').toLowerCase().match(WORD) ?? [];

/** What somebody typed, the way it is stored and compared. Empty when there is no word in it. */
export const wordKey = (input) => wordsOf(input).join(' ');

/** What stands in the way of adding `word` to `list`: 'empty', 'long', 'already', 'full', or null. */
export function whyNot(word, list) {
    if (!word) return 'empty';
    if (word.length > WORD_MAX) return 'long';
    if (list.includes(word)) return 'already';
    return [...list, word].join(', ').length > LIST_MAX ? 'full' : null;
}

/**
 * A server's followed words, ready to be looked for.
 * @param {Array<{ id: number, user_id: string, word: string }>} rows
 */
export function buildIndex(rows) {
    const words = new Map();   // word -> Map(user id -> row id)
    const people = new Set();
    for (const r of rows) {
        if (!words.has(r.word)) words.set(r.word, new Map());
        words.get(r.word).set(String(r.user_id), r.id);
        people.add(String(r.user_id));
    }
    const all = [...words.keys()];
    const inside = all.filter((w) => UNSPACED.test(w));
    return { words, people, inside, lengths: [...new Set(all.filter((w) => !UNSPACED.test(w)).map((w) => w.split(' ').length))] };
}

/** The followed words that are in this text, each once. */
export function findWords(index, text) {
    const list = wordsOf(text);
    const found = new Set();
    for (const n of index.lengths) {
        for (let i = 0; i + n <= list.length; i++) {
            const w = n === 1 ? list[i] : list.slice(i, i + n).join(' ');
            if (index.words.has(w)) found.add(w);
        }
    }
    if (index.inside.length) {
        const joined = list.join(' ');
        for (const w of index.inside) if (joined.includes(w)) found.add(w);
    }
    return [...found];
}
