/**
 * Trivia: the optional "blanks" hint under a question (Arcade page -> "Show the answer as blanks").
 *
 * The right answer is drawn with one underscore per letter or digit, separated by single spaces, a wider
 * gap between words, and everything else (spaces, punctuation) left as it is:
 *
 *   "Abraham Lincoln"  ->  `_ _ _ _ _ _ _   _ _ _ _ _ _ _`
 *   "Mr. T"            ->  `_ _ .   _`
 *
 * It is wrapped in a code span so Discord neither collapses the spaces nor reads the underscores as
 * italics. Pure; no database.
 */

const MAX_ANSWER_CHARS = 120;     // the hint is a hint, not a way to overflow a 1024-character embed field
const WORD_GAP = '   ';

/** The hint text for an answer (already wrapped in a code span), or null when there is nothing to show. */
export function blankAnswer(answer) {
    let text = String(answer ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    text = text.replace(/`/g, "'");
    let clipped = false;
    if ([...text].length > MAX_ANSWER_CHARS) { text = [...text].slice(0, MAX_ANSWER_CHARS).join('').trim(); clipped = true; }
    const words = text.split(' ').map(word =>
        [...word].map(ch => (/[\p{L}\p{N}]/u.test(ch) ? '_' : ch)).join(' '));
    return '`' + words.join(WORD_GAP) + (clipped ? ' …' : '') + '`';
}

/** Is the server's setting on? `cfg` is the Arcade page's saved settings. Off when missing. */
export function blanksEnabled(cfg) {
    const v = cfg?.trivia_show_blanks;
    return v === true || v === 1 || v === '1' || v === 'true';
}
