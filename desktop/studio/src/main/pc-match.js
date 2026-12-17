'use strict';
/*
 * PC voice commands (0.2.31): what was said after the lead word ("computer") → one action from pc-commands.json, with
 * its blanks filled only from lists built on this PC. Nothing heard ever becomes a path, an argument or a command line:
 * a blank either selects an entry of a list (an app, a window, a folder, a monitor, a program with sound), or is one
 * of a few fixed words (a side, a kind of file, a number 0-100), or is a file name that is later only compared with the
 * names of files already in a chosen folder.
 *
 *   normaliseNumbers(text)        voice-match normalise(), then number words as digits ("forty five" → "45",
 *                                 "a hundred" → "100", "fourty" accepted) and "percent" / "per cent" / "%" dropped;
 *                                 a minus sign before a digit becomes the word "minus" ("-10" → "minus 10", refused)
 *   parse(text, lists)            { action, safety, targets } | { incomplete: true } | { ambiguous: [names] } | null
 *                                 The whole transcript must fit one pattern: literal words exactly (after normalise;
 *                                 minimize/maximize count as minimise/maximise), each blank by voice-match similarity
 *                                 >= MIN_SIM against an entry's words. The best fit wins (mean blank score, then a
 *                                 website nickname fit over a list-blank fit, then the pattern with more literal words, then the
 *                                 order in pc-commands.json).
 *                                   {window}  "this" / "this window" / "it" = 'foreground'; windows of one program
 *                                             within AMBIGUOUS of the best: the top of the z-order (lowest z) wins;
 *                                             windows of two different programs that close → { ambiguous }.
 *                                             Cleanup K2 (R44): a File Explorer folder window also has folderWords
 *                                             (its folder name, pc-lists); a window named by them is its own target,
 *                                             so two folder windows that close (two "Downloads") → { ambiguous }, as
 *                                             is a folder window as close as another program's window ("chrome");
 *                                             { ambiguous } names programs only, never a title
 *                                   {app} {folder} {monitor} {program}  two different entries that close → { ambiguous }
 *                                   {number}  one integer 0-100, otherwise the pattern does not fit (never clamped)
 *                                   {folder}  after "from" fills targets.from, after "to" targets.to, else targets.folder
 *                                   select    'named' when the pattern has {filename}, 'today' after "today's",
 *                                             else 'newest' when it has {kind}
 *                                   {site}    voice browser: the heard words (numbers as digits, nothing trimmed), up to
 *                                             MAX_SLOT_WORDS. A fit to one of lists.sites (website nicknames, >= MIN_SIM,
 *                                             two names within AMBIGUOUS → { ambiguous }) scores its similarity and sets
 *                                             targets.nickname = true; on an equal score a nickname fit beats a fit that
 *                                             filled a list blank (app, window, folder, monitor, program: "go to kumabot"
 *                                             opens the website even with an app of that name), never a phrase of literal
 *                                             words ("go to the next tab" stays tab.next with a nickname "the next tab").
 *                                             Otherwise a free blank at WEB_FREE_SCORE (0.75, below MIN_SIM: "go to
 *                                             Discord" stays app.focus), refused when it starts with "the" / "my" (R6)
 *                                             or ends with "on" (a pause before the platform: "go to member31 on" is held
 *                                             as "go to {handle} on {platform}", never guessed as a site)
 *                                   {handle}  free, the heard words, up to MAX_SLOT_WORDS, WEB_FREE_SCORE
 *                                   {topic}   free, the heard words, up to MAX_WORDS, WEB_FREE_SCORE; never only "this",
 *                                             "topic" or "this topic" (a pause after "google this": held, not searched)
 *                                   {platform} web-address platform() of up to 2 words → its id ("twitter" → "x"), score 1
 *                                 No fit, but the transcript is the start of a pattern that stops before a blank or a
 *                                 word ("move the newest clip to", "... to my") → { incomplete: true }. A start that
 *                                 ends on a free blank ({filename} {site} {handle} {topic}) is not one ("open Photoshop"
 *                                 is not "open {filename} from" nor "open {handle} on {platform}").
 *   collisions(phrases, lists, leadWord = 'computer')
 *                                 the stream phrases that would also parse as a PC command, and those whose first
 *                                 normalised word(s) are the lead word ("Computer lights on"): in both the stream
 *                                 command wins (pc-voice asks isStreamWhole first)
 *   isCommandStart(text)          the first word is the first word of some pattern ("minimise", "set", "open" ...):
 *                                 the caller's "refused" (an attempt at a command) versus "noise" (chatter)
 *
 * Lists = { apps: [{ id, name, words }], windows: [{ id, title, process, words, folderWords?, z }], folders: [{ id, name, words }],
 *           monitors: [{ id, name, words }], programs: [{ process, words }], sites: [{ name, words }] }
 *         (words: spoken forms, normalised; sites are the owner's website nicknames)
 */

const { normalise, similarity } = require('./voice-match');
const { platform } = require('./web-address');   // web-address requires only voice-match: no cycle
const COMMANDS = require('./pc-commands.json');

const MIN_SIM = 0.8;
const AMBIGUOUS = 0.05;
const MAX_SLOT_WORDS = 6;
const MAX_WORDS = 40;
const FREE_SCORE = 0.9;            // a {filename} fits anything, so a pattern with a list or a fixed word beats it
const WEB_FREE_SCORE = 0.75;       // {site} {handle} {topic}: below MIN_SIM, so any list fit ("go to {app}") beats them
const EPS = 1e-9;

// Heard words are looked up in Maps (own keys only): 'constructor' or '__proto__' is never a spelling, a number or a kind (A5)
const SPELLING = new Map(Object.entries({ minimize: 'minimise', maximize: 'maximise', unminimize: 'unminimise' }));
const canon = (w) => SPELLING.get(w) || w;
const tokens = (s) => (s ? s.split(' ') : []);

// ── numbers ──
const UNITS = new Map(Object.entries({ zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 }));
const TENS = new Map(Object.entries({ twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 }));
const isNumberWord = (w) => UNITS.has(w) || TENS.has(w) || w === 'hundred';
/** w as a unit from 1 to 9, else 0. */
const digit = (w) => { const n = UNITS.get(w); return n >= 1 && n <= 9 ? n : 0; };

/** One number said as words from w[i]: { value, next } or null. "a hundred", "two hundred and five", "forty five". */
function readNumber(w, i) {
    let j = i;
    let value = 0;
    let got = false;
    if (w[j + 1] === 'hundred' && (w[j] === 'a' || digit(w[j]))) {
        value = (w[j] === 'a' ? 1 : digit(w[j])) * 100; j += 2; got = true;
    } else if (w[j] === 'hundred') {
        value = 100; j += 1; got = true;
    }
    if (got && w[j] === 'and' && w[j + 1] !== undefined && (UNITS.has(w[j + 1]) || TENS.has(w[j + 1]))) j += 1;
    if (TENS.has(w[j])) {
        value += TENS.get(w[j]); j += 1; got = true;
        if (digit(w[j])) { value += digit(w[j]); j += 1; }
    } else if (UNITS.has(w[j])) {
        value += UNITS.get(w[j]); j += 1; got = true;
    }
    return got ? { value, next: j } : null;
}

// A sign that starts a word: hyphen-minus, minus sign, the dashes ("–10", "—10"), also with spaces after it ("- 10").
const SIGN_BEFORE_NUMBER = new RegExp(`(^|\\s)[-\u2010-\u2015\u2212\uFE63\uFF0D]\\s*(?=\\d|(?:${[...UNITS.keys(), ...TENS.keys()].join('|')})\\b)`, 'gi');

/** signs=false is for names on this PC (an entry "Fallout - 4" is not a negative number): the sign is just dropped. */
function normaliseNumbers(text, signs = true) {
    // normalise() turns every sign into a space, so "-10" would become "10": keep the minus as a word ("minus 10"),
    // which no {number} accepts. Only a sign that starts a word and stands before a number; "forty-five" is untouched.
    const src = String(text ?? '');
    const w = tokens(normalise(signs ? src.replace(SIGN_BEFORE_NUMBER, '$1minus ') : src));
    const out = [];
    for (let i = 0; i < w.length;) {
        const n = isNumberWord(w[i]) || (w[i] === 'a' && w[i + 1] === 'hundred') ? readNumber(w, i) : null;
        if (n) { out.push(String(n.value)); i = n.next; } else { out.push(w[i]); i += 1; }
        if (!/^\d+$/.test(out[out.length - 1])) continue;
        if (w[i] === 'percent') i += 1; else if (w[i] === 'per' && w[i + 1] === 'cent') i += 2;
    }
    return out.join(' ');
}

// ── the blanks ──
const LEADING = new Set(['the', 'my']);
const FOREGROUND = new Set(['this', 'this window', 'it']);
const KINDS = new Map(Object.entries({ clip: 'clip', clips: 'clip', video: 'clip', videos: 'clip', screenshot: 'screenshot', screenshots: 'screenshot',
    download: 'download', downloads: 'download', file: 'file', files: 'file' }));
const SIDES = new Set(['left', 'right', 'top', 'bottom']);
// {topic}: the words of "google this topic ..." alone are a pause, not a topic (final fix 10)
const BARE_TOPIC = new Set(['this', 'topic', 'this topic']);
// the list blanks: a website nickname beats a fit of one of these on an equal score, never a phrase of literal words
const LIST_SLOTS = new Set(['app', 'window', 'folder', 'monitor', 'program']);

/** The span without a leading "the"/"my" and a trailing noun ("my Clips folder" → "clips"); '' when nothing is left. */
function trimSpan(span, tail) {
    let a = 0;
    let b = span.length;
    if (a < b && LEADING.has(span[a])) a += 1;
    if (tail && b > a && tail.includes(span[b - 1])) b -= 1;
    return span.slice(a, b).join(' ');
}

const wordCache = new Map();
/** An entry's spoken form as a transcript would arrive (numbers as digits: "Forza Horizon five" ↔ "forza horizon 5"). */
function spoken(w) {
    let v = wordCache.get(w);
    if (v === undefined) {
        if (wordCache.size > 5000) wordCache.clear();
        v = normaliseNumbers(w, false);
        wordCache.set(w, v);
    }
    return v;
}

// The edit distance is at least the difference in length, so a pair too different in length can never reach MIN_SIM.
const reachable = (a, b) => 1 - Math.abs(a.length - b.length) / Math.max(a.length, b.length) >= MIN_SIM;
const best = (a, b) => (reachable(a, b) ? similarity(a, b) : 0);

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
    'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TEN_WORDS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
function numberWords(n) {
    if (n < 20) return ONES[n];
    if (n < 100) return TEN_WORDS[Math.floor(n / 10)] + (n % 10 ? ` ${ONES[n % 10]}` : '');
    return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${numberWords(n % 100)}` : ''}`;
}
/** What was heard with its digits as words again ("1 note" → "one note"), so a name like "OneNote" is compared as spoken. */
const unconverted = (heard) => heard.replace(/\b\d{1,3}\b/g, (d) => numberWords(Number(d)));

function closeness(heard, word) {
    const w = spoken(word);
    if (!heard || !w) return 0;
    let s = Math.max(best(heard, w), best(heard.replace(/ /g, ''), w.replace(/ /g, '')));
    // number words in a name ("OneNote") are converted on the heard side but are letters in the name: compare unconverted too
    const raw = unconverted(heard);
    if (raw !== heard || w !== word) {
        const names = w === word ? [w] : [w, word];
        for (const h of raw !== heard ? [heard, raw] : [heard]) {
            for (const n of names) s = Math.max(s, best(h, n), best(h.replace(/ /g, ''), n.replace(/ /g, '')));
        }
    }
    return s;
}

/** The best closeness of what was heard to any of these words (0 when there are none). */
function wordsScore(heard, words) {
    let s = 0;
    for (const w of Array.isArray(words) ? words : []) s = Math.max(s, closeness(heard, w));
    return s;
}

/** Entries at least MIN_SIM alike to what was heard, and those within AMBIGUOUS of the best: { top, near } | null. */
function nearest(heard, entries) {
    const scored = [];
    for (const e of Array.isArray(entries) ? entries : []) {
        const s = wordsScore(heard, e?.words);
        if (s >= MIN_SIM) scored.push({ e, s });
    }
    if (!scored.length) return null;
    const top = Math.max(...scored.map((x) => x.s));
    return { top, near: scored.filter((x) => x.s >= top - AMBIGUOUS - EPS).map((x) => x.e) };
}

/**
 * The {window} blank (R44): each window scored by its program words and, for a folder window, its folder words. A window
 * named by its folder (folderWords closer than its program words) is its own target ('w:' + id); one named by its
 * program counts with that program's other windows ('p:' + process). Two targets within AMBIGUOUS → { ambiguous }.
 */
function nearestWindow(heard, windows) {
    const scored = [];
    for (const e of Array.isArray(windows) ? windows : []) {
        const p = wordsScore(heard, e?.words);
        const f = wordsScore(heard, e?.folderWords);
        const s = Math.max(p, f);
        if (s >= MIN_SIM) scored.push({ e, s, target: f > p ? `w:${e.id}` : `p:${e.process}` });
    }
    if (!scored.length) return null;
    const top = Math.max(...scored.map((x) => x.s));
    const near = scored.filter((x) => x.s >= top - AMBIGUOUS - EPS);
    const targets = distinct(near, (x) => x.target);
    if (targets.length > 1) return { ambiguous: targets.map((x) => x.e.process), score: top };
    // two windows of one program (two Chrome windows): the most recently active one, top of the z-order
    const pick = near.reduce((a, b) => ((Number(b.e.z) < Number(a.e.z)) ? b : a)).e;
    return { value: pick.id, score: top };
}

const distinct = (list, key) => [...new Map(list.map((e) => [key(e), e])).values()];

/** A list blank: one entry (value + score), or { ambiguous: names } when two different ones are about as close. */
function fromList(heard, entries, { key, value, name }) {
    const r = nearest(heard, entries);
    if (!r) return null;
    const near = distinct(r.near, key);
    if (near.length > 1) return { ambiguous: near.map(name), score: r.top };
    return { value: value(near[0]), score: r.top, label: name(near[0]) };
}

const SLOTS = {
    app: { key: 'app', max: MAX_SLOT_WORDS,
        fill: (span, L) => fromList(trimSpan(span, ['app']), L.apps, { key: (e) => e.id, value: (e) => e.id, name: (e) => e.name }) },
    folder: { key: 'folder', max: MAX_SLOT_WORDS,
        fill: (span, L) => fromList(trimSpan(span, ['folder']), L.folders, { key: (e) => e.id, value: (e) => e.id, name: (e) => e.name }) },
    monitor: { key: 'monitor', max: MAX_SLOT_WORDS,
        fill: (span, L) => fromList(trimSpan(span), L.monitors, { key: (e) => e.id, value: (e) => e.id, name: (e) => e.name }) },
    program: { key: 'program', max: MAX_SLOT_WORDS,
        fill: (span, L) => fromList(trimSpan(span), L.programs, { key: (e) => e.process, value: (e) => e.process, name: (e) => e.process }) },
    window: { key: 'window', max: MAX_SLOT_WORDS,
        fill: (span, L) => {
            if (FOREGROUND.has(span.join(' '))) return { value: 'foreground', score: 1 };
            return nearestWindow(trimSpan(span, ['window']), L.windows);
        } },
    number: { key: 'number', max: 1,
        fill: (span) => (/^\d{1,3}$/.test(span[0]) && Number(span[0]) <= 100 ? { value: Number(span[0]), score: 1 } : null) },
    kind: { key: 'kind', max: 1, fill: (span) => (KINDS.has(span[0]) ? { value: KINDS.get(span[0]), score: 1 } : null) },
    side: { key: 'side', max: 2,
        fill: (span) => (SIDES.has(span[0]) && (span.length === 1 || span[1] === 'side' || span[1] === 'half') ? { value: span[0], score: 1 } : null) },
    filename: { key: 'filename', max: MAX_SLOT_WORDS, free: true, fill: (span) => ({ value: span.join(' '), score: FREE_SCORE }) },
    // voice browser: the heard words, numbers as digits; the runner's resolver turns them into a checked address
    site: { key: 'site', max: MAX_SLOT_WORDS, free: true, fill: (span, L) => fillSite(span, L.sites) },
    handle: { key: 'handle', max: MAX_SLOT_WORDS, free: true, fill: (span) => ({ value: span.join(' '), score: WEB_FREE_SCORE }) },
    topic: { key: 'topic', max: MAX_WORDS, free: true, fill: (span) => (BARE_TOPIC.has(span.join(' ')) ? null : { value: span.join(' '), score: WEB_FREE_SCORE }) },
    platform: { key: 'platform', max: 2, fill: (span) => { const id = platform(span.join(' ')); return id ? { value: id, score: 1 } : null; } },
};

/**
 * {site}: one of the owner's website nicknames (as close as a list entry: >= MIN_SIM, two different names within
 * AMBIGUOUS → { ambiguous }), flagged nickname; else free at WEB_FREE_SCORE. A free site never starts with "the" or "my"
 * (R6: "go to the next scene" is a stream phrase, not a website); a nickname may ("the verge"). A free site never ends
 * with "on" (final fix 10: "go to member31 on" is a held start).
 */
function fillSite(span, sites) {
    const heard = span.join(' ');
    const r = fromList(heard, sites, { key: (e) => e.name, value: () => heard, name: (e) => e.name });
    if (r) return { ...r, nickname: true };
    if (LEADING.has(span[0])) return null;
    // "go to member31 on" and a pause: the start of "go to {handle} on {platform}", held for the rest (final fix 10)
    if (span[span.length - 1] === 'on') return null;
    return { value: heard, score: WEB_FREE_SCORE };
}

// ── the patterns ──
function compile(action, pattern, order) {
    const out = [];
    for (const part of String(pattern).split(/(\{[a-z]+\})/)) {
        const slot = /^\{([a-z]+)\}$/.exec(part);
        if (slot) {
            if (!SLOTS[slot[1]]) throw new Error(`pc-commands.json: unknown slot {${slot[1]}} in "${pattern}"`);
            const prev = out[out.length - 1];
            const key = slot[1] === 'folder' && prev?.lit && (prev.lit === 'from' || prev.lit === 'to') ? prev.lit : SLOTS[slot[1]].key;
            out.push({ slot: slot[1], key });
        } else {
            for (const w of tokens(normalise(part))) out.push({ lit: canon(w) });
        }
    }
    if (!out.length || !out[0].lit) throw new Error(`pc-commands.json: "${pattern}" must start with a word`);
    const select = out.some((t) => t.slot === 'filename') ? 'named'
        : out.some((t) => t.lit === 'todays') ? 'today'
            : out.some((t) => t.slot === 'kind') ? 'newest' : null;
    // "open {app}" and "open {folder}" read the same aloud; "close {app}" and "close {window}" are different on purpose
    const sameSpoken = out.map((t) => (t.lit ? t.lit : t.slot === 'app' || t.slot === 'folder' ? '*' : `{${t.slot}}`)).join(' ');
    return { action: action.id, safety: action.safety, tokens: out, literals: out.filter((t) => t.lit).length, select, order, sameSpoken };
}

const PATTERNS = [];
for (const a of COMMANDS.actions) for (const p of a.patterns) PATTERNS.push(compile(a, p, PATTERNS.length));
const FIRST_WORDS = new Set(PATTERNS.map((p) => p.tokens[0].lit));

/** Every way the words fit one pattern: the best whole fit, and whether they are the start of it. */
function fitPattern(pat, words, lists) {
    let best = null;
    let started = false;
    const fills = [];
    const walk = (ti, wi) => {
        if (wi === words.length) {
            if (ti === pat.tokens.length) {
                const c = candidate(pat, fills);
                if (better(c, best)) best = c;
            } else if (!SLOTS[pat.tokens[ti - 1]?.slot]?.free) {
                started = true;
            }
            return;
        }
        if (ti === pat.tokens.length) return;
        const t = pat.tokens[ti];
        if (t.lit) {
            if (canon(words[wi]) === t.lit) walk(ti + 1, wi + 1);
            return;
        }
        const spec = SLOTS[t.slot];
        for (let n = 1; n <= spec.max && wi + n <= words.length; n++) {
            const span = words.slice(wi, wi + n);
            const f = spec.fill(span, lists);
            if (f) {
                fills.push({ key: t.key, slot: t.slot, ...f });
                walk(ti + 1, wi + n);
                fills.pop();
            } else if (wi + n === words.length && span.every((w) => LEADING.has(w))) {
                started = true;   // "... to my" and then a pause
            }
        }
    };
    walk(0, 0);
    return { best, started };
}

function candidate(pat, fills) {
    const targets = {};
    let ambiguous = null;
    let sum = 0;
    let nickname = false;
    let listFill = false;
    const labels = [];
    for (const f of fills) {
        sum += f.score;
        if (f.nickname) nickname = true;
        if (LIST_SLOTS.has(f.slot)) listFill = true;
        if (f.ambiguous) ambiguous = ambiguous || f.ambiguous; else targets[f.key] = f.value;
        if (f.label !== undefined && (f.slot === 'app' || f.slot === 'folder')) labels.push(f.label);
    }
    if (pat.select) targets.select = pat.select;
    if (nickname && !ambiguous) targets.nickname = true;
    return { pat, targets, ambiguous, labels, nickname, listFill, score: fills.length ? sum / fills.length : 1 };
}

function better(c, best) {
    if (!best) return true;
    if (Math.abs(c.score - best.score) > EPS) return c.score > best.score;
    // a website nickname is the owner's explicit choice: it beats an app or a folder (any list blank) of the same score
    // (§5.2); never a phrase of literal words: a nickname "the next tab" does not take "go to the next tab" (final fix 14)
    if (c.nickname !== best.nickname && (c.nickname ? best : c).listFill) return c.nickname;
    if (c.pat.literals !== best.pat.literals) return c.pat.literals > best.pat.literals;
    return c.pat.order < best.pat.order;
}

const asList = (x) => (Array.isArray(x) ? x : []);

function parse(text, lists) {
    const words = tokens(normaliseNumbers(text));
    if (!words.length || words.length > MAX_WORDS) return null;
    const L = { apps: asList(lists?.apps), windows: asList(lists?.windows), folders: asList(lists?.folders),
        monitors: asList(lists?.monitors), programs: asList(lists?.programs), sites: asList(lists?.sites) };
    const first = canon(words[0]);
    let best = null;
    let started = false;
    const fits = [];
    for (const pat of PATTERNS) {
        if (pat.tokens[0].lit !== first) continue;
        const r = fitPattern(pat, words, L);
        if (r.best) { fits.push(r.best); if (better(r.best, best)) best = r.best; }
        started = started || r.started;
    }
    if (best && !best.ambiguous) {
        // the same words fit "open {app}" and "open {folder}" about equally: say so, as for two entries of one list
        const rival = fits.find((c) => c !== best && c.pat.action !== best.pat.action && c.pat.sameSpoken === best.pat.sameSpoken
            && c.score >= best.score - AMBIGUOUS - EPS && !c.ambiguous);
        if (rival) return { ambiguous: [...best.labels, ...rival.labels] };
    }
    if (best) return best.ambiguous ? { ambiguous: best.ambiguous } : { action: best.pat.action, safety: best.pat.safety, targets: best.targets };
    return started ? { incomplete: true } : null;
}

function collisions(streamPhrases, lists, leadWord = 'computer') {
    const lead = normalise(leadWord) || 'computer';
    const startsWithLead = (p) => { const w = normalise(p); return w === lead || w.startsWith(`${lead} `); };
    let r;
    return asList(streamPhrases).filter((p) => typeof p === 'string' && (startsWithLead(p) || (r = parse(p, lists), r?.action || r?.ambiguous)));
}

function isCommandStart(text) {
    const first = tokens(normalise(text))[0];
    return !!first && FIRST_WORDS.has(canon(first));
}

module.exports = { normaliseNumbers, parse, collisions, isCommandStart, MIN_SIM, AMBIGUOUS, WEB_FREE_SCORE };
