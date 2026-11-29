/*
 * Stream bot Wave G: the "Points games and economy" settings, kept in the profile settings JSON under `economy` (no table).
 * Pure. Live state that is not a setting (the lock box code and jackpot, the season dates, the last reset) is under
 * `economyState`, so a dashboard save never overwrites it.
 *
 *   GAME_KEYS / GAME_SPECS        each game's fields with limits and labels (the Studio Web page renders its form from them)
 *   economyOf(raw)                stored value → complete settings (bad values replaced, unknown keys dropped)
 *   cleanEconomy(input, current)  a dashboard save → { ok, errors[], value }
 *   stateOf(raw)                  stored `economyState` → { lockbox, season, lastResetAt }
 *   parseWords(text) / parseQuestions(text)
 *
 * Everything starts switched off. Loyalty points only: no game takes Bits, money or channel points, and nothing converts points
 * into anything with a cash value.
 */
import { TIER_BASES } from './rules.js';

const int = (v, [lo, hi], d) => {
    if (v === '' || v === null || v === undefined) return d;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const dec = (v, [lo, hi], d) => {
    if (v === '' || v === null || v === undefined) return d;
    const n = Math.round(Number(v) * 100) / 100;
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const BET = [1, 1_000_000_000];

/** One entry per game: its chat word (default), what it is, and its numeric fields: [key, label, [lo, hi], default, unit]. */
export const GAME_SPECS = Object.freeze({
    roulette: { word: '!roulette', label: 'Roulette', help: 'A single-zero wheel. !roulette 100 red (or black, even, odd, low, high, green, or a number 1-36). Colours and even/odd pay 1 to 1; a number or green pays 35 to 1.',
        fields: [['min', 'Smallest bet', BET, 10, 'points'], ['max', 'Largest bet', BET, 5000, 'points']] },
    fish: { word: '!fish', label: 'Fishing', help: 'Bait costs points; a catch pays a multiple of it. Half of casts catch nothing, 3 in 100 land a legendary fish. On average a cast returns about 94 of every 100 points of bait.',
        fields: [['cost', 'Bait cost', [1, 1_000_000], 50, 'points']] },
    bomb: { word: '!bomb', label: 'Defuse the bomb', help: '!bomb 100 blue: three wires (red, blue, green), one of them stops the bomb. The right wire wins the bet times the payout.',
        fields: [['min', 'Smallest bet', BET, 10, 'points'], ['max', 'Largest bet', BET, 5000, 'points'], ['payout', 'Payout on the right wire', [1, 2], 1.9, '× the bet']] },
    steal: { word: '!steal', label: 'Steal', help: '!steal @name 100. If it works, the points move from them to the thief; if it fails, the thief pays them the same amount.',
        fields: [['chance', 'Chance it works', [5, 60], 35, '%'], ['max', 'Most per steal', BET, 1000, 'points'], ['targetCooldownSec', 'A viewer can be robbed once every', [60, 86_400], 600, 's']] },
    lockbox: { word: '!lockbox', label: 'Lock box', help: '!lockbox 123 guesses the code. Each guess costs points and goes into the jackpot; a wrong guess says how many digits are right and in place. The right code wins the jackpot.',
        fields: [['guessCost', 'Cost of a guess', [1, 1_000_000], 25, 'points'], ['seed', 'Starting jackpot', [0, 1_000_000], 500, 'points'], ['digits', 'Digits in the code', [2, 5], 3, 'digits']] },
    potato: { word: '!potato', label: 'Hot potato', help: '!potato 100 starts a round; others join with !potato for the same stake. Whoever holds the potato when it goes off loses their stake to the rest. Needs two players.',
        fields: [['min', 'Smallest stake', BET, 10, 'points'], ['max', 'Largest stake', BET, 2000, 'points'], ['joinSec', 'Time to join', [15, 300], 45, 's']] },
    race: { word: '!race', label: 'Race betting', help: '!race 100 3 backs runner 3. After the betting window the race runs; everyone who backed the winner shares everything that was bet. If nobody backed the winner, everyone gets their points back.',
        fields: [['min', 'Smallest bet', BET, 10, 'points'], ['max', 'Largest bet', BET, 5000, 'points'], ['joinSec', 'Betting window', [15, 300], 60, 's'], ['racers', 'Runners', [2, 6], 4, 'runners']] },
    survive: { word: '!survive', label: 'Last viewer standing', help: '!survive 100 joins. After the window, players drop out round by round; the last one standing takes everything that was put in.',
        fields: [['min', 'Smallest stake', BET, 10, 'points'], ['max', 'Largest stake', BET, 2000, 'points'], ['joinSec', 'Time to join', [15, 300], 60, 's']] },
    pool: { word: '!bet', label: 'Bet pool', help: 'Moderators open a question with up to 6 answers (!pool open Will we win? | yes | no); viewers !bet 1 100. Close the betting, then pick the answer: the winners share everything that was bet. Points are held until then and given back if it is cancelled.',
        fields: [['min', 'Smallest bet', BET, 1, 'points'], ['max', 'Largest bet', BET, 100_000, 'points']] },
    hangman: { word: '!hangman', label: 'Hangman', help: 'Moderators start it (!hangman start); everyone guesses with !guess e or !guess the whole word. Whoever finishes the word wins the prize. Free to play.',
        fields: [['prize', 'Prize', [0, 1_000_000], 200, 'points'], ['lives', 'Wrong guesses allowed', [3, 12], 7, 'guesses']], words: true },
    scramble: { word: '!scramble', label: 'Word scramble', help: 'Moderators start it; the first to type the unscrambled word in chat wins the prize. Free to play.',
        fields: [['prize', 'Prize', [0, 1_000_000], 100, 'points'], ['answerSec', 'Time to answer', [10, 300], 60, 's']], words: true },
    quiz: { word: '!quiz', label: 'Trivia for points', help: 'Moderators start it; the first to type the right answer in chat wins the prize. Free to play. (Named !quiz so it never answers alongside the channel bot\'s own !trivia.)',
        fields: [['prize', 'Prize', [0, 1_000_000], 100, 'points'], ['answerSec', 'Time to answer', [10, 300], 45, 's']], questions: true },
});
export const GAME_KEYS = Object.freeze(Object.keys(GAME_SPECS));
export const COOLDOWN_LIMITS = Object.freeze([0, 3600]);

export const DEFAULT_WORDS = Object.freeze(['lantern', 'compass', 'harvest', 'thunder', 'meadow', 'pebble', 'orchard', 'glacier', 'firefly', 'voyage', 'kettle', 'blossom', 'canyon', 'riddle', 'marble']);
export const DEFAULT_QUESTIONS = Object.freeze([
    { q: 'How many sides does a hexagon have?', a: ['6', 'six'] },
    { q: 'Which planet is known as the red planet?', a: ['mars'] },
    { q: 'What is the largest ocean on Earth?', a: ['pacific', 'pacific ocean'] },
    { q: 'How many minutes are in two hours?', a: ['120'] },
]);
export const LIMITS = Object.freeze({
    words: 200, word: 24, questions: 100, question: 200, answers: 5, answer: 60,
    tiers: 10, tierName: 30, passTiers: 30, passName: 40, badge: 30, dropWords: 30,
});
export const DROP_DEFAULTS = Object.freeze({ enabled: false, amount: 100, claimers: 5, claimSec: 60, minMinutes: 20, maxMinutes: 45, words: Object.freeze(['grab', 'mine', 'loot', 'catch']) });
export const PASS_REWARD_KINDS = Object.freeze(['badge', 'item', 'points']);

/** A word list from a textarea or an array: one word per line or comma, letters only, 3-24 letters, no repeats. */
export function parseWords(v, max = LIMITS.words) {
    const raw = Array.isArray(v) ? v : String(v ?? '').split(/[\n,]+/);
    return [...new Set(raw.map((w) => String(w).trim().toLowerCase()).filter((w) => /^[a-z]{3,24}$/.test(w)))].slice(0, max);
}
/** Questions from a textarea ("Question | answer | other answer", one per line) or an array of { q, a[] }. */
export function parseQuestions(v) {
    const lines = Array.isArray(v) ? v : String(v ?? '').split('\n');
    const out = [];
    for (const l of lines) {
        const parts = typeof l === 'object' && l ? [l.q, ...(Array.isArray(l.a) ? l.a : [l.a])] : String(l).split('|');
        const q = clean(parts[0], LIMITS.question);
        const a = [...new Set(parts.slice(1).map((x) => clean(x, LIMITS.answer)).filter(Boolean))].slice(0, LIMITS.answers);
        if (q && a.length) out.push({ q, a });
        if (out.length >= LIMITS.questions) break;
    }
    return out;
}

function cleanGame(key, raw) {
    const spec = GAME_SPECS[key];
    const r = obj(raw);
    const g = { enabled: bool(r.enabled, false), cooldownSec: int(r.cooldownSec, COOLDOWN_LIMITS, key === 'steal' ? 120 : 10) };
    for (const [f, , range, d] of spec.fields) g[f] = f === 'payout' ? dec(r[f], range, d) : int(r[f], range, d);
    if ('min' in g && 'max' in g && g.max < g.min) g.max = g.min;
    if (spec.words) { const w = parseWords(r.words); g.words = w.length ? w : [...DEFAULT_WORDS]; }
    if (spec.questions) { const q = parseQuestions(r.questions); g.questions = q.length ? q : DEFAULT_QUESTIONS.map((x) => ({ q: x.q, a: [...x.a] })); }
    return g;
}

function cleanTiers(list) {
    const out = [];
    const keys = new Set();
    for (const t of Array.isArray(list) ? list.slice(0, LIMITS.tiers) : []) {
        const name = clean(t?.name, LIMITS.tierName);
        if (!name) continue;
        let key = String(t?.key || name).toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) || `tier${out.length + 1}`;
        while (keys.has(key)) key = `${key.slice(0, 18)}${out.length}`;
        keys.add(key);
        const basis = TIER_BASES.includes(t?.basis) ? t.basis : 'watch';
        out.push({ key, name, basis, min: basis === 'grant' ? 0 : int(t?.min, [0, 1_000_000_000], 0), multiplier: dec(t?.multiplier, [1, 5], 1) });
    }
    return out;
}

function cleanPass(raw) {
    const r = obj(raw);
    const tiers = [];
    for (const t of Array.isArray(r.tiers) ? r.tiers.slice(0, LIMITS.passTiers) : []) {
        const name = clean(t?.name, LIMITS.passName);
        const xp = int(t?.xp, [1, 100_000_000], null);
        if (!name || xp == null) continue;
        const rw = obj(t?.reward);
        const kind = PASS_REWARD_KINDS.includes(rw.kind) ? rw.kind : 'badge';
        const reward = kind === 'points' ? { kind, amount: int(rw.amount, [1, 1_000_000], 100) }
            : kind === 'item' ? { kind, itemId: int(rw.itemId, [1, Number.MAX_SAFE_INTEGER], null) }
                : { kind: 'badge', badge: clean(rw.badge || name, LIMITS.badge) };
        if (kind === 'item' && !reward.itemId) continue;
        tiers.push({ name, xp, reward });
    }
    tiers.sort((a, b) => a.xp - b.xp);
    return {
        enabled: bool(r.enabled, false), name: clean(r.name, LIMITS.passName) || 'Season pass', seasonDays: int(r.seasonDays, [7, 180], 30),
        xpPerMinute: int(r.xpPerMinute, [0, 100], 1), xpPerMessage: int(r.xpPerMessage, [0, 100], 1), tiers,
    };
}

export function economyOf(raw) {
    const s = obj(raw);
    const games = {};
    for (const k of GAME_KEYS) games[k] = cleanGame(k, obj(s.games)[k]);
    const d = obj(s.drops);
    const minM = int(d.minMinutes, [5, 240], DROP_DEFAULTS.minMinutes);
    const words = parseWords(d.words, LIMITS.dropWords);
    const rs = obj(s.reset);
    return {
        games,
        drops: {
            enabled: bool(d.enabled, false), amount: int(d.amount, [1, 1_000_000], DROP_DEFAULTS.amount), claimers: int(d.claimers, [1, 50], DROP_DEFAULTS.claimers),
            claimSec: int(d.claimSec, [10, 300], DROP_DEFAULTS.claimSec), minMinutes: minM, maxMinutes: Math.max(minM, int(d.maxMinutes, [5, 240], DROP_DEFAULTS.maxMinutes)),
            words: words.length ? words : [...DROP_DEFAULTS.words],
        },
        tiers: cleanTiers(obj(s.tiers).list ?? s.tiers),
        reset: { mode: ['off', 'monthly', 'season'].includes(rs.mode) ? rs.mode : 'off', keepPercent: int(rs.keepPercent, [0, 90], 0) },
        pass: cleanPass(s.pass),
        link: { enabled: bool(obj(s.link).enabled, false) },
        trade: { enabled: bool(obj(s.trade).enabled, false) },
    };
}

/** A dashboard save, merged over the current settings: { ok, errors, value }. */
export function cleanEconomy(input, current = {}) {
    const i = obj(input);
    const errors = [];
    const cur = economyOf(current);
    const merged = { ...cur, ...i, games: { ...cur.games } };
    for (const k of GAME_KEYS) if (obj(i.games)[k]) merged.games[k] = { ...cur.games[k], ...obj(i.games)[k] };
    for (const k of GAME_KEYS) {
        const g = obj(i.games)[k];
        if (!g) continue;
        for (const [f, label, [lo, hi]] of GAME_SPECS[k].fields) {
            if (g[f] === undefined) continue;
            const n = Number(g[f]);
            if (g[f] === '' || !Number.isFinite(n) || n < lo || n > hi) errors.push(`${GAME_SPECS[k].label}: ${label} must be ${lo} to ${hi.toLocaleString('en-US')}.`);
        }
        if (g.min !== undefined && g.max !== undefined && Number(g.max) < Number(g.min)) errors.push(`${GAME_SPECS[k].label}: the largest bet is below the smallest.`);
        if (GAME_SPECS[k].questions && g.questions !== undefined && !parseQuestions(g.questions).length) errors.push(`${GAME_SPECS[k].label}: add at least one line like "Question | answer".`);
    }
    const tl = obj(i.tiers).list ?? i.tiers;
    if (Array.isArray(tl)) tl.forEach((t, n) => { if (!clean(t?.name, 30)) errors.push(`Tier ${n + 1}: enter a name.`); });
    const p = obj(i.pass);
    if (Array.isArray(p.tiers)) p.tiers.forEach((t, n) => {
        if (!clean(t?.name, 40)) errors.push(`Pass tier ${n + 1}: enter a name.`);
        if (!(Number(t?.xp) >= 1)) errors.push(`Pass tier ${n + 1}: enter the XP to reach it (1 or more).`);
        if (t?.reward?.kind === 'item' && !(Number(t.reward.itemId) >= 1)) errors.push(`Pass tier ${n + 1}: pick a store item for the reward.`);
    });
    return { ok: !errors.length, errors, value: economyOf(merged) };
}

export function stateOf(raw) {
    const s = obj(raw);
    const lb = obj(s.lockbox);
    const se = obj(s.season);
    return {
        lockbox: { code: /^\d{2,5}$/.test(String(lb.code || '')) ? String(lb.code) : null, jackpot: int(lb.jackpot, [0, 1_000_000_000_000], 0), guesses: int(lb.guesses, [0, 1e9], 0) },
        season: { key: clean(se.key, 20) || null, startedAt: Number(se.startedAt) || null, endsAt: Number(se.endsAt) || null },
        lastResetAt: Number(s.lastResetAt) || null,
        prevSeasonEndsAt: Number(s.prevSeasonEndsAt) || null,
    };
}

export default { GAME_SPECS, GAME_KEYS, economyOf, cleanEconomy, stateOf, parseWords, parseQuestions, DEFAULT_WORDS, DEFAULT_QUESTIONS, LIMITS, DROP_DEFAULTS, PASS_REWARD_KINDS };
