/*
 * Alt-account detection: the rules (pure: no Discord, no database, no image decoding, so they are unit-tested in
 * tests/alt-detection-logic.test.js). The live side is core/alt-detection.js.
 *
 * Discord does not tell bots that an account is a suspected ban evader (guild member flags have no such bit), so this
 * infers it from what CertiFried already holds: a compact profile of every account a server removed (the watch list,
 * alt_watchlist) and the account that just joined. No IP addresses, no device fingerprints, no extra verification step.
 *
 * A joiner is scored against each watch-list profile. Two kinds of signal:
 *
 *   identity   the same or a near-identical avatar (the avatar-protection fingerprint and thresholds,
 *              core/avatar-match-logic.js: 0.90 and up is the same picture, 0.75 and up a lightly edited copy), and
 *              the same or a near-identical name (username or global display name, compared after lookalike letters,
 *              leetspeak and separators are folded, as the name filters compare them)
 *   context    the account was created after the removal (sooner is stronger), it joined soon after the removal, it
 *              joined with the same invite, it is a very new account
 *
 * Context alone never flags anyone: a new account joining the day after a ban is ordinary. It only adds weight to an
 * identity signal, and is capped (CONTEXT_CAP) so it cannot outweigh one. A weak identity signal (the same common name,
 * "alex") caps the whole score at Low, which is never acted on or logged and only shows in a manual lookup.
 *
 * False-positive guards, each tested:
 *   - a default avatar (no custom picture) never counts: it has no fingerprint, on either side
 *   - flat or near-uniform pictures are refused by usableFingerprint, exactly as avatar protection refuses them
 *   - common and very short names, Discord's generated usernames and names that differ only in digits from a common
 *     word never make a strong name match
 *   - the same user id is never a match: someone coming back on their own account is the rejoin limit's job
 *   - a pair staff marked "not an alt" never matches again
 *
 * Levels: High 70+, Medium 45+, Low 20+. With the default weights the same avatar alone is Medium (50), the same avatar
 * on an account made days after the ban is High, and a distinctive near-identical name on a new account that joined
 * within three days of the ban is High.
 */
import { exactKey, ORDINARY_NAMES, generatedUsername } from './name-filter-logic.js';
import { scoreAgainst, usableFingerprint, DEFAULT_AUTO, DEFAULT_REVIEW } from './avatar-match-logic.js';
import { HOUR, DAY } from '../utils/join-gate-age.js';

// ── settings ─────────────────────────────────────────────────────────────────

/** What a level can do. `apply`: removed with the join gate's Apply button (the application flow). */
export const ALT_ACTIONS = Object.freeze(['log', 'quarantine', 'kick', 'ban', 'apply']);
export const ACTION_LABEL = Object.freeze({
    log: 'Log only', quarantine: 'Quarantine', kick: 'Kick', ban: 'Ban', apply: 'Remove with an application',
});
export const DEFAULT_MEDIUM_ACTION = 'log';
export const DEFAULT_HIGH_ACTION = 'quarantine';

/** Where a watch-list profile came from. `protection`: removed by one of CertiFried's own protections. */
export const WATCH_SOURCES = Object.freeze(['ban', 'kick', 'protection', 'global']);

export function normaliseAltAction(value, fallback = 'log') {
    const v = String(value ?? '').toLowerCase();
    return ALT_ACTIONS.includes(v) ? v : fallback;
}

const flag = (v, dflt) => (v == null ? dflt : !!Number(v));

/** The alt_* columns of a join_gate_config row. Off unless switched on; Medium logs, High quarantines. */
export function settingsFrom(cfg) {
    const c = cfg || {};
    return {
        enabled: flag(c.alt_enabled, false),
        mediumAction: normaliseAltAction(c.alt_medium_action, DEFAULT_MEDIUM_ACTION),
        highAction: normaliseAltAction(c.alt_high_action, DEFAULT_HIGH_ACTION),
        watchKicks: flag(c.alt_watch_kicks, false),
        watchProtection: flag(c.alt_watch_protection, false),
        includeGlobal: flag(c.alt_include_global, true),
        backfilledAt: c.alt_backfilled_at || null,
    };
}

/** Does a removal of this kind go on the watch list? Bans always do; kicks and protection removals when chosen. */
export function shouldWatch(source, settings) {
    if (!settings?.enabled) return false;
    if (source === 'ban') return true;
    if (source === 'kick') return !!settings.watchKicks;
    if (source === 'protection') return !!settings.watchProtection;
    return false;
}

/** The action for a level: Low never acts. */
export function actionFor(level, settings) {
    if (level === 'high') return settings?.highAction || DEFAULT_HIGH_ACTION;
    if (level === 'medium') return settings?.mediumAction || DEFAULT_MEDIUM_ACTION;
    return null;
}

// ── weights and levels ───────────────────────────────────────────────────────

export const LEVELS = Object.freeze({ high: 70, medium: 45, low: 20 });
export const LEVEL_LABEL = Object.freeze({ high: 'High', medium: 'Medium', low: 'Low' });
export const WEIGHTS = Object.freeze({
    avatarSame: 50,       // avatar score >= DEFAULT_AUTO (0.90)
    avatarSimilar: 30,    // avatar score >= DEFAULT_REVIEW (0.75)
    nameSame: 35,         // the same distinctive name
    nameNear: 30,         // a distinctive name with other digits, one or two letters off, or with a few letters added
    nameWeak: 10,         // the same common or very short name: never strong
    createdSoon: 20,      // account created within CREATED_SOON after the removal
    createdAfter: 12,     // created after the removal, later than that
    joinedSoon: 15,       // joined within JOINED_SOON after the removal
    joinedWeek: 8,        // joined within a week after the removal
    inviteSame: 10,       // joined with the invite the removed account had used
    newDay: 15,           // account under a day old
    newWeek: 10,          // account under a week old
});
export const IDENTITY_CAP = 85;
export const CONTEXT_CAP = 40;
export const WEAK_CAP = LEVELS.medium - 1;   // no strong identity signal: Low at most
export const CREATED_SOON_MS = 7 * DAY;
export const JOINED_SOON_MS = 72 * HOUR;
export const JOINED_WEEK_MS = 7 * DAY;
export const MIN_NAME_KEY = 5;              // shorter folded names are never strong

export function levelFor(score) {
    if (score >= LEVELS.high) return 'high';
    if (score >= LEVELS.medium) return 'medium';
    if (score >= LEVELS.low) return 'low';
    return null;
}

const LEVEL_RANK = { low: 1, medium: 2, high: 3 };
export const atLeast = (level, min) => (LEVEL_RANK[level] || 0) >= (LEVEL_RANK[min] || 0);

// ── names ────────────────────────────────────────────────────────────────────

/**
 * Words and first names too common to say anything on their own. Compared folded (nameKey: lower case, lookalikes and
 * leetspeak folded, separators removed), and after trailing digits are cut off ("alex2004" is "alex").
 */
const COMMON_WORDS = `
alex sam chris mike john josh matt dan ben tom max jake ryan nick james david daniel adam ethan noah liam lucas
leo jack harry charlie oscar henry will jay kai ash zoe luna lily mia emma ella sarah anna sophie olivia ava amelia
grace chloe ruby maria kate katie emily jess jessica hannah lucy alice ellie isla rose amy beth kim lee sky
gamer player user admin mod moderator member guest owner staff support helper bot official real thereal
shadow ghost wolf dragon ninja killer king queen prince princess god lord dark night light angel devil demon
fire ice storm thunder blaze phoenix tiger lion bear fox cat dog bunny kitty panda pixel noob pro legend
hunter sniper soldier warrior knight wizard witch reaper toxic savage lucky happy sleepy crazy cool
anonymous unknown nobody someone hello hi test`;

/** The comparison key of a name (exactKey: lookalikes and leetspeak folded, separators removed). '' for nothing. */
export function nameKey(text) {
    return text ? exactKey(String(text).slice(0, 128)) : '';
}

const COMMON = new Set([
    ...COMMON_WORDS.split(/\s+/).filter(Boolean).map((w) => nameKey(w)),
    ...ORDINARY_NAMES.map((n) => nameKey(n)),
]);

/**
 * A name's comparison parts: the whole name folded (key), and the name without the digits it ends with, folded (base).
 * The digits are cut off BEFORE folding, because folding reads digits as letters ("shadow99" would become "shadowgg").
 */
export function nameParts(text) {
    const t = String(text ?? '').trim().slice(0, 128);
    const m = t.match(/^(.*?)[\s._-]*(\d+)$/u);
    const baseText = m && m[1] ? m[1] : t;
    return { text: t, key: nameKey(t), base: nameKey(baseText), digits: m ? m[2] : '' };
}

/** Is this name too common or too short to mean anything on its own? Takes a name or its nameParts. */
export function isGenericName(name) {
    const p = typeof name === 'string' ? nameParts(name) : name;
    if (!p?.key) return true;
    if (/^\d+$/.test(p.text)) return true;
    if (p.base.length < MIN_NAME_KEY || COMMON.has(p.key) || COMMON.has(p.base)) return true;
    // Discord's generated usernames (adjective.noun1234) look alike by construction.
    if (generatedUsername(p.text.toLowerCase())) return true;
    return false;
}

/** Damerau-Levenshtein (optimal string alignment), capped: max + 1 once it is clearly further. */
export function editDistance(a, b, max = 2) {
    a = String(a); b = String(b);
    if (Math.abs(a.length - b.length) > max) return max + 1;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        let rowMin = Infinity;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
            rowMin = Math.min(rowMin, d[i][j]);
        }
        if (rowMin > max) return max + 1;
    }
    return d[a.length][b.length];
}

/**
 * How two names relate, or null. { kind: 'same'|'numbers'|'near'|'contains', weak, distance? }. Takes the names as
 * written (or their nameParts). `weak` only for 'same': a common or short name that happens to be equal. Every other
 * kind needs distinctive names on both sides.
 */
export function compareNames(a, b) {
    const A = typeof a === 'string' ? nameParts(a) : a;
    const B = typeof b === 'string' ? nameParts(b) : b;
    if (!A?.key || !B?.key) return null;
    const weak = isGenericName(A) || isGenericName(B);
    if (A.key === B.key) return { kind: 'same', weak };
    if (weak) return null;
    if (A.base === B.base) return { kind: 'numbers', weak: false };
    const [x, y] = [A.base, B.base];
    const min = Math.min(x.length, y.length);
    const d = editDistance(x, y, 2);
    if ((min >= 6 && d <= 1) || (min >= 10 && d <= 2)) return { kind: 'near', distance: d, weak: false };
    const [sh, lo] = x.length <= y.length ? [x, y] : [y, x];
    if (sh.length >= 6 && lo.length - sh.length <= 4 && lo.includes(sh)) return { kind: 'contains', weak: false };
    return null;
}

/** A profile's names: [{ field: 'username'|'display', text, key, base, digits }], blanks and repeats (by key) left out. */
export function namesOf({ username = null, globalName = null } = {}) {
    const out = [];
    const seen = new Set();
    for (const [field, text] of [['username', username], ['display', globalName]]) {
        const p = nameParts(text);
        if (!p.text || !p.key || seen.has(p.key)) continue;
        seen.add(p.key);
        out.push({ field, ...p, text: p.text.slice(0, 100) });
    }
    return out;
}

const FIELD = { username: 'username', display: 'display name' };
const q = (s) => `"${String(s).slice(0, 40)}"`;

/** The strongest name relation between two profiles' names, as a scored reason, or null. */
export function bestNameMatch(joinerNames, candidateNames) {
    let best = null;
    for (const j of joinerNames || []) {
        for (const c of candidateNames || []) {
            const m = compareNames(j, c);
            if (!m) continue;
            const points = m.kind === 'same' ? (m.weak ? WEIGHTS.nameWeak : WEIGHTS.nameSame) : WEIGHTS.nameNear;
            if (best && best.points >= points) continue;
            let text;
            if (m.kind === 'same' && m.weak) text = `Same ${FIELD[j.field]} ${q(j.text)} as their ${FIELD[c.field]}, but it is a common or short name`;
            else if (m.kind === 'same') text = `Same name: ${FIELD[j.field]} ${q(j.text)}, their ${FIELD[c.field]} ${q(c.text)}`;
            else if (m.kind === 'numbers') text = `${cap(FIELD[j.field])} ${q(j.text)} is their ${FIELD[c.field]} ${q(c.text)} with other numbers`;
            else if (m.kind === 'near') text = `${cap(FIELD[j.field])} ${q(j.text)} is ${m.distance === 1 ? 'one letter' : 'two letters'} off their ${FIELD[c.field]} ${q(c.text)}`;
            else text = `${cap(FIELD[j.field])} ${q(j.text)} contains their ${FIELD[c.field]} ${q(c.text)}`;
            best = { key: 'name', points, strong: !(m.kind === 'same' && m.weak), text, kind: m.kind };
        }
    }
    return best;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ── scoring ──────────────────────────────────────────────────────────────────

/** Epoch ms of a Discord snowflake, or NaN. */
export function snowflakeTime(id) {
    try { return Number((BigInt(String(id)) >> 22n) + 1420070400000n); } catch { return NaN; }
}

/** "1 day", "3 days", "5 hours", "1 minute": a duration in the largest unit that is not misleading. */
export function span(ms) {
    const n = (v, unit) => `${v} ${unit}${v === 1 ? '' : 's'}`;
    if (ms < HOUR) return n(Math.max(1, Math.round(ms / 60_000)), 'minute');
    if (ms < DAY) return n(Math.round(ms / HOUR), 'hour');
    return n(Math.round(ms / DAY), 'day');
}

const toMs = (v) => (v == null || v === '' ? NaN : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v));

/**
 * An avatar description for scoring from a fingerprint (core/image-fingerprint.js avatarFingerprint, or variants parsed
 * from a stored string with bits/contrast unknown). usable is false for a flat or near-uniform picture.
 */
export function avatarOf(fp, { trusted = false } = {}) {
    if (!fp?.variants?.length) return null;
    const usable = trusted ? true : usableFingerprint({ bits: Number(fp.bits), contrast: Number(fp.contrast) });
    return { variants: fp.variants, usable };
}

const REMOVED_VERB = { ban: 'was banned', kick: 'was kicked', protection: 'was removed', global: 'went on the shared ban list' };

/**
 * One joiner against one watch-list profile.
 *
 * joiner     { userId, username, globalName, names?, avatar?: { variants, bits, contrast } | null, createdAt, joinedAt, inviteCode }
 * candidate  { userId, username, displayName, names?, avatar?: { variants, usable } | null, removedAt, source, inviteCode }
 * @returns {{ score:number, level:string|null, strong:boolean, reasons: Array<{key,points,text}> } | null}
 *          null when nothing about the two accounts' identities matches.
 */
export function scoreCandidate(joiner, candidate, { now = Date.now(), ignoreInvites = null } = {}) {
    if (!joiner || !candidate || String(joiner.userId) === String(candidate.userId)) return null;
    const identity = [];

    // Avatar: both sides must have a real, informative picture (usable: true, see avatarOf). A default avatar has no
    // fingerprint at all, and a flat one is refused.
    const jv = joiner.avatar?.variants;
    const cv = candidate.avatar?.variants;
    if (jv?.length && cv?.length && joiner.avatar.usable === true && candidate.avatar.usable === true) {
        const { score } = scoreAgainst(jv, cv);
        const pct = Math.round(score * 100);
        if (score >= DEFAULT_AUTO) identity.push({ key: 'avatar', points: WEIGHTS.avatarSame, strong: true, text: `Same avatar (${pct}% alike)` });
        else if (score >= DEFAULT_REVIEW) identity.push({ key: 'avatar', points: WEIGHTS.avatarSimilar, strong: true, text: `Very similar avatar (${pct}% alike)` });
    }

    const name = bestNameMatch(joiner.names || namesOf(joiner),
        candidate.names || namesOf({ username: candidate.username, globalName: candidate.displayName }));
    if (name) identity.push(name);
    if (!identity.length) return null;

    const strong = identity.some((r) => r.strong);
    const context = [];
    const removedAt = toMs(candidate.removedAt);
    const createdAt = toMs(joiner.createdAt);
    const joinedAt = Number.isFinite(toMs(joiner.joinedAt)) ? toMs(joiner.joinedAt) : now;
    const verb = REMOVED_VERB[candidate.source] || 'was removed';

    if (Number.isFinite(removedAt) && Number.isFinite(createdAt) && createdAt > removedAt) {
        const gap = createdAt - removedAt;
        if (gap <= CREATED_SOON_MS) context.push({ key: 'created', points: WEIGHTS.createdSoon, text: `Account created ${span(gap)} after the matched account ${verb}` });
        else context.push({ key: 'created', points: WEIGHTS.createdAfter, text: `Account created after the matched account ${verb} (${span(gap)} later)` });
    }
    if (Number.isFinite(removedAt) && joinedAt >= removedAt) {
        const gap = joinedAt - removedAt;
        if (gap <= JOINED_SOON_MS) context.push({ key: 'joined', points: WEIGHTS.joinedSoon, text: `Joined ${span(gap)} after the matched account ${verb}` });
        else if (gap <= JOINED_WEEK_MS) context.push({ key: 'joined', points: WEIGHTS.joinedWeek, text: `Joined ${span(gap)} after the matched account ${verb}` });
    }
    const invite = joiner.inviteCode ? String(joiner.inviteCode) : null;
    if (invite && candidate.inviteCode && invite === String(candidate.inviteCode) && !(ignoreInvites && ignoreInvites.has(invite))) {
        context.push({ key: 'invite', points: WEIGHTS.inviteSame, text: `Joined with the same invite (${invite}) the matched account used` });
    }
    if (Number.isFinite(createdAt)) {
        const age = Math.max(0, now - createdAt);
        if (age < DAY) context.push({ key: 'new', points: WEIGHTS.newDay, text: `Account is ${span(age)} old` });
        else if (age < 7 * DAY) context.push({ key: 'new', points: WEIGHTS.newWeek, text: `Account is ${span(age)} old` });
    }

    const idPoints = Math.min(IDENTITY_CAP, identity.reduce((s, r) => s + r.points, 0));
    const ctxPoints = Math.min(CONTEXT_CAP, context.reduce((s, r) => s + r.points, 0));
    let score = idPoints + ctxPoints;
    if (!strong) score = Math.min(score, WEAK_CAP);
    return {
        score,
        level: levelFor(score),
        strong,
        reasons: [...identity, ...context].map(({ key, points, text }) => ({ key, points, text })),
    };
}

/**
 * A joiner against a watch list: the matches at or above `minLevel`, strongest first (then the latest removal).
 * `dismissed`: matched user ids staff marked "not an alt" for this joiner.
 * @returns {Array<{ candidate, score, level, strong, reasons }>}
 */
export function rankMatches(joiner, candidates, { now = Date.now(), dismissed = null, minLevel = 'low', limit = 10, ignoreInvites = null } = {}) {
    const out = [];
    const joinerNames = joiner.names || namesOf(joiner);
    const j = { ...joiner, names: joinerNames };
    for (const c of candidates || []) {
        if (!c || String(c.userId) === String(joiner.userId)) continue;
        if (dismissed && dismissed.has(String(c.userId))) continue;
        const r = scoreCandidate(j, c, { now, ignoreInvites });
        if (!r || !r.level || !atLeast(r.level, minLevel)) continue;
        out.push({ candidate: c, ...r });
    }
    out.sort((a, b) => (b.score - a.score) || (toMs(b.candidate.removedAt) || 0) - (toMs(a.candidate.removedAt) || 0));
    return out.slice(0, Math.max(1, limit));
}

/** Reasons as one block of text for a log field or a stored row (each on its own line). */
export function reasonsText(reasons, max = 1000) {
    const text = (reasons || []).map((r) => `- ${r.text}`).join('\n');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The stored reasons (alt_flags.reasons JSON) back as a list; tolerates a damaged value. */
export function parseReasons(value) {
    if (Array.isArray(value)) return value;
    try {
        const v = JSON.parse(value || '[]');
        return Array.isArray(v) ? v.filter((r) => r && typeof r.text === 'string') : [];
    } catch { return []; }
}

export default {
    ALT_ACTIONS, ACTION_LABEL, WATCH_SOURCES, LEVELS, LEVEL_LABEL, WEIGHTS, normaliseAltAction, settingsFrom, shouldWatch,
    actionFor, levelFor, atLeast, avatarOf, nameKey, nameParts, isGenericName, editDistance, compareNames, namesOf, bestNameMatch, snowflakeTime,
    scoreCandidate, rankMatches, reasonsText, parseReasons,
};
