'use strict';
/*
 * Voice commands (0.2.12; learning in 0.2.13): matching what Whisper wrote down against the enabled phrases.
 *
 *   normalise(text)                  lower case, apostrophes dropped ("let's" -> "lets"), everything that is not a letter or
 *                                    digit becomes a space, filler words (uh, um, erm, hmm) removed
 *   similarity(a, b)                 0..1 from the edit distance of two strings (1 = the same)
 *   scorePhrase(transcript, phrase)  { score, how } how well one phrase matches what was heard:
 *                                      whole     the whole transcript compared with the phrase, both with and without
 *                                                spaces (so "pokey check" matches "Pokeycheck"), and word by word
 *                                      contains  the best run of words inside a longer transcript ("ok time for a break
 *                                                now"); a little lower for every extra word beyond four, so a phrase said
 *                                                on its own wins over one buried in a long sentence
 *   matchCommands(transcript, cmds)  { best: { cmd, ...scoreCommand } | null, second } over the commands (objects with .text)
 *   matchWindows(text)               0.2.31 (ruling R36): the parts of a stretch the stream matcher looks at. Up to
 *                                    WINDOW_WHOLE (100) characters: the whole text. Longer: its start (the first WINDOW_HEAD
 *                                    characters, cut back to a word boundary) and its end (the last WINDOW_TAIL, cut forward
 *                                    to a word boundary). A command is said at the start or the end of a long stretch;
 *                                    matching all 600 characters against 123 commands took 0.35-2 s on Electron's main thread
 *   matchStretch(transcript, cmds)   matchCommands over matchWindows(transcript): the window whose best scores highest (the
 *                                    first, the start, on a tie); its { best, second }. J1: the main thread's match (every
 *                                    transcript up to 100 characters; a long one only when the worker cannot answer)
 *   matchParts(text)                 J1: the text itself, then its matchWindows() not already in the list: [text] up to 100
 *                                    characters, else [text, head, tail]
 *   matchFull(transcript, cmds)      J1: matchCommands over matchParts(transcript), the best as in matchStretch (the whole
 *                                    text first on a tie). Up to 100 characters it IS matchStretch; a longer stretch is
 *                                    matched all through (a command in its middle is found) and never scores lower than
 *                                    matchStretch would. A command found inside a long stretch ("contains") loses up to
 *                                    0.08 for the extra words around it (8 or more past 4 extra words), so it scores at
 *                                    most ~0.92 there (the R36 windows, 18+ words, have the same cap): a command whose own
 *                                    threshold is above that (a calibration raised up to CAL_MAX 0.95, or a manual one up
 *                                    to 0.98) fires only when said on its own, never from the middle of a long stretch.
 *                                    Costs 0.3-2 s for 600 characters and 120 commands, so it runs only in the stream
 *                                    matcher's worker thread (voice-match-worker.js, stream-matcher.js)
 *   wholeChecker(transcript)         J1: (text, threshold) => scoreWhole(transcript, text) >= threshold, the transcript
 *                                    normalised once; text may also be wordsOf(text), so a phrase checked against several
 *                                    transcripts is normalised once; a text that cannot reach the threshold (an upper
 *                                    bound from the lengths: edit distance >= the length difference; the word score's
 *                                    precision <= its
 *                                    longest heard words) is not scored at all. The same answers as scoreWhole, so a long
 *                                    transcript against 120 phrases costs well under a millisecond (it was ~20 ms)
 *   stripWake(transcript, wake)      { found, rest } whether the transcript starts with the wake phrase ("hey studio"),
 *                                    allowing one word before it, and what was said after it
 *   biasPrompt(phrases, aliases)     Whisper's initial prompt. 0.2.28: the distinct words of the phrases, then of the most
 *                                    frequent "heard as" aliases (0.2.13), common words left out, sorted A to Z and
 *                                    joined by commas, within PROMPT_MAX. Before 0.2.28 it was every phrase in full:
 *                                    54 phrases overflowed the 600 characters (the last 20 got no hint at all), and on
 *                                    a noise Whisper sometimes wrote one of the prompt's sentences back, word for word,
 *                                    which then fired as a command nobody said ("Camera zoom out", "Ban this song").
 *                                    A word list still teaches the spelling (Pokeycheck, CertiFried) but holds no
 *                                    sentence to copy.
 *   promptWords(text)                the hint words of one phrase (what biasPrompt adds for it)
 *
 * 0.2.13, learning how the streamer says each command:
 *   scoreCommand(transcript, cmd)    { score, how, via, alias, phraseScore, negScore, penalty } for one command with
 *                                    cmd.aliases (how Whisper wrote it when they said it: [{ text }]) and cmd.negatives
 *                                    (things they said that were not this command: [{ text }]):
 *                                      score    max(phrase score, every alias score), less the penalty
 *                                      via      'phrase' or 'alias' (alias: the alias that scored best)
 *                                      penalty  when the words are at least NEG_MIN alike to a "not a command" example:
 *                                               NEG_WEIGHT x (how much closer they are to it than to the command, plus
 *                                               NEG_MARGIN); 0 when the command is clearly closer
 *   calibrate({ cmd, takes, negatives })  the threshold for a command from its training takes: each take scored against
 *                                    the phrase, the aliases and the other takes (leave one out); CAL_MARGIN below the
 *                                    lowest, never under CAL_FLOOR or over CAL_MAX; then checked against ordinary speech
 *                                    (`negatives`): raised above it when every take still passes, otherwise `overlaps`
 *   sameText(a, b)                   whether two texts normalise to the same words
 *
 * Nothing here knows about audio; it only compares text.
 */

const FILLERS = new Set(['uh', 'um', 'umm', 'erm', 'er', 'hmm', 'mm', 'ah']);
// 0.2.31 (final review I6): 600, the length voice-whisper hands on (MATCH_CHARS): a 20 s stretch is long, and a command at
// its end must not be cut off here (it was 200). The stream matcher itself looks only at matchWindows() of a long stretch
// (ruling R36); pc-voice and the wake phrase read its start
const MAX_LEN = 600;

function normalise(text) {
    return String(text ?? '')
        .slice(0, MAX_LEN * 2)
        .toLowerCase()
        .normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[‘’ʼ'`]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .split(' ')
        .filter((w) => w && !FILLERS.has(w))
        .join(' ')
        .slice(0, MAX_LEN);
}

const tokens = (s) => (s ? s.split(' ') : []);

function editDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Array(b.length + 1);
    let cur = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        cur[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        }
        [prev, cur] = [cur, prev];
    }
    return prev[b.length];
}

function similarity(a, b) {
    const x = String(a ?? '');
    const y = String(b ?? '');
    if (!x.length && !y.length) return 1;
    return 1 - editDistance(x, y) / Math.max(x.length, y.length);
}

/**
 * Word by word: each phrase word paired with its best heard word, each heard word used once, weighted by length. Recall is
 * how much of the phrase was heard, precision how much of what was heard belongs to the phrase; the score is both (F1).
 */
function wordScore(heardWords, phraseWords) {
    if (!heardWords.length || !phraseWords.length) return 0;
    const used = new Array(heardWords.length).fill(false);
    let gotP = 0;
    let gotH = 0;
    for (const p of phraseWords) {
        let best = 0;
        let at = -1;
        for (let i = 0; i < heardWords.length; i++) {
            if (used[i]) continue;
            const s = similarity(heardWords[i], p);
            if (s > best) { best = s; at = i; }
        }
        if (at < 0) continue;
        used[at] = true;
        gotP += best * p.length;
        gotH += best * heardWords[at].length;
    }
    const recall = gotP / phraseWords.join('').length;
    const precision = gotH / heardWords.join('').length;
    return recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
}

function compare(heardWords, phraseWords) {
    const joined = similarity(heardWords.join(''), phraseWords.join(''));
    const spaced = similarity(heardWords.join(' '), phraseWords.join(' '));
    return Math.max(joined, spaced, wordScore(heardWords, phraseWords));
}

function scorePhrase(transcript, phrase) {
    const h = tokens(normalise(transcript));
    const p = tokens(normalise(phrase));
    if (!h.length || !p.length) return { score: 0, how: 'whole' };
    const whole = compare(h, p);
    let contains = 0;
    if (h.length > p.length) {
        // runs of words about as long as the phrase (one word shorter or longer, for words Whisper split or joined)
        for (let n = Math.max(1, p.length - 1); n <= Math.min(h.length - 1, p.length + 1); n++) {
            for (let i = 0; i + n <= h.length; i++) contains = Math.max(contains, compare(h.slice(i, i + n), p));
        }
        const extra = h.length - p.length;
        contains -= Math.min(0.08, Math.max(0, extra - 4) * 0.01);
    }
    return contains > whole ? { score: round(contains), how: 'contains' } : { score: round(whole), how: 'whole' };
}

const round = (n) => Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));

const WAKE_DEFAULT = 'hey studio';
const WAKE_MIN = 0.75;
const LEAD_INS = new Set(['ok', 'okay', 'oh', 'so', 'and', 'hi', 'yo', 'right', 'alright', 'hey']);

function stripWake(transcript, wake = WAKE_DEFAULT) {
    const h = tokens(normalise(transcript));
    const w = tokens(normalise(wake) || WAKE_DEFAULT);
    // the wake phrase at the start, perhaps after a lead-in word ("ok hey studio"), perhaps with its words run together;
    // never in the middle of a sentence ("I said hey studio earlier")
    for (let start = 0; start <= (h.length > 1 && LEAD_INS.has(h[0]) ? 1 : 0); start++) {
        for (let n = Math.max(1, w.length - 1); n <= w.length + 1 && start + n <= h.length; n++) {
            if (compare(h.slice(start, start + n), w) >= WAKE_MIN) return { found: true, rest: h.slice(start + n).join(' ') };
        }
    }
    return { found: false, rest: h.join(' ') };
}

// Whisper keeps at most 224 prompt tokens (half its text context); 600 characters of plain words stay well under that.
const PROMPT_MAX = 600;
// 0.2.28: words Whisper writes correctly without help; leaving them out keeps room for the words that need it.
// 0.2.29: everyday English too: with 119 phrases the 0.2.28 list ran out of room and left out "emote" and "raid".
const PROMPT_SKIP = new Set(('a an and are at be but by do for from get go got i im is it its me my of off on or our out over '
    + 'so the them then there this to up us we what with you your ill ive lets thats whats were dont cant all now right some '
    + 'back time turn make put give into just can will '
    + 'about after again against another any away bad before begin best better big bit body both break bring call came cancel '
    + 'change check clean close come comes coming could day did down each end even every few find first five four full gave going '
    + 'good great had has have he her here hide him his how if join just keep kill know last left let like line little live long look '
    + 'lot made many mark may maybe mine minute minutes more most much must name need never new next nice normal not number '
    + 'old once one only open other over own part people place play playing please pull push quick quiet read ready real red '
    + 'run said same save say screen see seen set she should show side sleep small sound start still stop sure take tell than '
    + 'thank that their these they thing things think those three throw through today too took top try two under until upper use '
    + 'very wait wake want was way well went were when where which while who why wide work would yes yet').split(' '));

/** The hint words of one phrase: its words as written (outer punctuation off), common ones left out. */
function promptWords(text) {
    const out = [];
    for (const raw of String(text ?? '').split(/\s+/)) {
        const w = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        const k = normalise(w).replace(/\s+/g, '');
        if (!w || !k || PROMPT_SKIP.has(k) || (k.length < 3 && !/\d/.test(k))) continue;
        out.push({ word: w, key: k });
    }
    return out;
}

function biasPrompt(phrases, aliases = []) {
    const kept = new Map();   // key -> the word as first written
    let len = 0;
    let full = false;
    const add = (p) => {
        for (const { word, key } of promptWords(p)) {
            if (kept.has(key)) continue;
            if (len + word.length + 2 > PROMPT_MAX) { full = true; return; }
            kept.set(key, word);
            len += word.length + 2;
        }
    };
    for (const p of Array.isArray(phrases) ? phrases : []) { add(p); if (full) break; }
    // then the aliases' words, most frequent alias first (the caller sorts them), while there is room
    if (!full) for (const a of Array.isArray(aliases) ? aliases : []) { add(typeof a === 'string' ? a : a?.text); if (full) break; }
    const words = [...kept.values()].sort((x, y) => x.localeCompare(y, 'en', { sensitivity: 'base' }));
    return words.length ? `${words.join(', ')}.` : '';
}

// ── 0.2.13: aliases, negatives and calibration ──
const NEG_MIN = 0.6;
const NEG_MARGIN = 0.1;
const NEG_WEIGHT = 2;
const CAL_MARGIN = 0.05;
const CAL_FLOOR = 0.6;
const CAL_MAX = 0.95;
// 0.2.27: takes that were all heard perfectly put "lowest - margin" at 0.95, so training made a command HARDER to say
// than an untrained one (0.8). Only clearing ordinary speech that scores high (the "raised" case) may go above this.
const CAL_CEIL = 0.8;

const textOf = (x) => (typeof x === 'string' ? x : x?.text);
function sameText(a, b) { const x = normalise(a); return !!x && x === normalise(b); }
/** J1: the normalised words of a text, as the matcher compares them (for wholeChecker). */
function wordsOf(text) { return tokens(normalise(text)); }

/** Whole-utterance closeness, without the "contains" window: "not a command" examples are whole things that were said. */
function scoreWhole(transcript, text) {
    const h = tokens(normalise(transcript));
    const p = tokens(normalise(text));
    if (!h.length || !p.length) return 0;
    return round(compare(h, p));
}

function scoreCommand(transcript, cmd) {
    const phrase = scorePhrase(transcript, cmd?.text);
    let best = { score: phrase.score, how: phrase.how, via: 'phrase', alias: null };
    for (const a of Array.isArray(cmd?.aliases) ? cmd.aliases : []) {
        const t = textOf(a);
        if (!t) continue;
        const r = scorePhrase(transcript, t);
        if (r.score > best.score) best = { score: r.score, how: r.how, via: 'alias', alias: t };
    }
    let negScore = 0;
    for (const n of Array.isArray(cmd?.negatives) ? cmd.negatives : []) {
        const t = textOf(n);
        if (t) negScore = Math.max(negScore, scoreWhole(transcript, t));
    }
    const penalty = negScore >= NEG_MIN ? NEG_WEIGHT * Math.max(0, negScore - best.score + NEG_MARGIN) : 0;
    return { ...best, score: round(best.score - penalty), phraseScore: phrase.score, negScore: round(negScore), penalty: round(penalty) };
}

const WINDOW_WHOLE = 100;
const WINDOW_HEAD = 100;
const WINDOW_TAIL = 150;

function matchWindows(text) {
    const s = String(text ?? '');
    if (s.length <= WINDOW_WHOLE) return [s];
    let head = s.slice(0, WINDOW_HEAD);
    if (/\S/.test(s[WINDOW_HEAD])) {
        // the cut falls inside a word: back to the space before it (a text with no space there keeps the hard cut)
        const at = head.search(/\s\S*$/);
        if (at > 0) head = head.slice(0, at);
    }
    const from = Math.max(0, s.length - WINDOW_TAIL);
    let tail = s.slice(from);
    if (from > 0 && /\S/.test(s[from - 1])) {
        // the cut falls inside a word: on to the space after it
        const at = tail.search(/\s/);
        if (at >= 0 && at < tail.length - 1) tail = tail.slice(at + 1);
    }
    const out = [];
    for (const w of [head.trim(), tail.trim()]) if (w && !out.includes(w)) out.push(w);
    return out.length ? out : [s];
}

function pickBest(parts, commands) {
    let pick = null;
    for (const w of parts) {
        const r = matchCommands(w, commands);
        if (!pick || (r.best && (!pick.best || r.best.score > pick.best.score))) pick = r;
    }
    return pick;
}

function matchStretch(transcript, commands) { return pickBest(matchWindows(transcript), commands); }

function matchParts(text) {
    const s = String(text ?? '');
    const out = [s];
    for (const w of matchWindows(s)) if (!out.includes(w)) out.push(w);
    return out;
}

function matchFull(transcript, commands) { return pickBest(matchParts(transcript), commands); }

function wholeChecker(transcript) {
    const h = tokens(normalise(transcript));
    const hJoined = h.join('').length;
    const hSpaced = h.join(' ').length;
    // the heard words' lengths, longest first, summed: top[k] = the k longest together
    const top = [0];
    for (const n of h.map((w) => w.length).sort((a, b) => b - a)) top.push(top[top.length - 1] + n);
    const ratio = (a, b) => Math.min(a, b) / Math.max(a, b);
    return (text, threshold) => {
        const p = Array.isArray(text) ? text : tokens(normalise(text));
        if (!h.length || !p.length) return 0 >= threshold;
        // similarity(x, y) <= min / max of their lengths; F1 <= 2P / (1 + P) with P <= the |p| longest heard words / all
        const pr = top[Math.min(p.length, h.length)] / hJoined;
        const bound = Math.max(ratio(hJoined, p.join('').length), ratio(hSpaced, p.join(' ').length), pr > 0 ? (2 * pr) / (1 + pr) : 0);
        if (round(bound + 1e-9) < threshold) return false;
        return round(compare(h, p)) >= threshold;
    };
}

function matchCommands(transcript, commands) {
    let best = null;
    let second = null;
    for (const cmd of Array.isArray(commands) ? commands : []) {
        if (!cmd || !cmd.text) continue;
        const r = { cmd, ...scoreCommand(transcript, cmd) };
        if (!best || r.score > best.score) { second = best; best = r; } else if (!second || r.score > second.score) second = r;
    }
    return { best, second };
}

const floor2 = (n) => Math.floor(n * 100 + 1e-9) / 100;
const ceil2 = (n) => Math.ceil(n * 100 - 1e-9) / 100;

/**
 * The threshold for one command from its training takes.
 *   cmd        { text, aliases, negatives } as it is now (aliases learned before count too)
 *   takes      the good takes' transcripts
 *   negatives  things said that were not this command (the voice log's "not a command" lines, other commands' lines)
 * → { threshold, lowest, perTake: [{ text, phraseScore, score }], negMax, overlaps: [{ text, score }], raised }
 */
function calibrate({ cmd, takes, negatives = [] }) {
    const list = (Array.isArray(takes) ? takes : []).map((t) => String(t ?? '')).filter((t) => normalise(t));
    const known = (Array.isArray(cmd?.aliases) ? cmd.aliases : []).map(textOf).filter(Boolean);
    const perTake = list.map((t, i) => {
        // leave this take out (and an alias that is only there because of it): how a new try like it scores against the
        // phrase, the other takes and the aliases learned before
        const twin = list.some((x, j) => j !== i && sameText(x, t));
        const others = [...known.filter((a) => twin || !sameText(a, t)), ...list.filter((_, j) => j !== i)];
        const r = scoreCommand(t, { text: cmd?.text, aliases: others, negatives: cmd?.negatives });
        return { text: t, phraseScore: scorePhrase(t, cmd?.text).score, score: r.score };
    });
    if (!perTake.length) return { threshold: null, lowest: null, perTake, negMax: 0, overlaps: [], raised: false };
    const lowest = Math.min(...perTake.map((p) => p.score));
    let threshold = Math.min(CAL_CEIL, Math.max(CAL_FLOOR, floor2(lowest - CAL_MARGIN)));
    const withTakes = { text: cmd?.text, aliases: [...known, ...list], negatives: cmd?.negatives };
    const scored = (Array.isArray(negatives) ? negatives : []).map(textOf)
        .filter((t, i, all) => t && normalise(t) && !list.some((x) => sameText(x, t)) && !known.some((x) => sameText(x, t)) && all.findIndex((y) => sameText(y, t)) === i)
        .map((t) => ({ text: t, score: scoreCommand(t, withTakes).score }));
    const negMax = scored.reduce((m, x) => Math.max(m, x.score), 0);
    let raised = false;
    let overlaps = scored.filter((x) => x.score >= threshold).sort((a, b) => b.score - a.score);
    if (overlaps.length) {
        const above = ceil2(negMax + 0.02);
        if (above <= lowest && above <= CAL_MAX) { threshold = Math.max(threshold, above); raised = true; overlaps = []; }
    }
    return { threshold, lowest, perTake, negMax: round(negMax), overlaps: overlaps.slice(0, 10), raised };
}

module.exports = { normalise, similarity, editDistance, scorePhrase, scoreWhole, scoreCommand, matchCommands, matchWindows, matchStretch, matchParts, matchFull, wholeChecker, wordsOf, WINDOW_WHOLE, WINDOW_HEAD, WINDOW_TAIL, stripWake, biasPrompt, calibrate, sameText, WAKE_DEFAULT,
    NEG_MIN, NEG_MARGIN, NEG_WEIGHT, CAL_MARGIN, CAL_FLOOR, CAL_MAX, CAL_CEIL, PROMPT_MAX, promptWords };
