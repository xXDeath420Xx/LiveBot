/*
 * Stream bot Wave C: the Effect board, channel point reward rules and the game vote, as stored in the profile settings
 * (stream_bot_profiles.settings, keys `effects`, `rewardRules`, `gameVote`). Pure: cleaning and defaults only.
 *
 *   boardOf(profile)            → { board, effects }   the cleaned board settings and its effect list
 *   cleanBoard(input, prev)     → { ok, value, errors }  board switches and limits
 *   cleanEffect(input, prev)    → { ok, value, errors }  one effect
 *   cleanEffects(list)          → { ok, value, errors }
 *   rulesOf(profile) / cleanRules(list)   reward auto-enable rules and groups
 *   voteOf(profile) / cleanVote(input)    the game vote
 *
 * Effects are priced in loyalty points (the stream bot's own tally) or in channel points (a Twitch or Kick reward linked to
 * the effect). Never Bits, never money: CertiFried does not charge anyone. YouTube viewers can see the board but cannot spend
 * or earn points (youtube/policy.js).
 */
import crypto from 'node:crypto';

export const EFFECT_LIMITS = Object.freeze({
    effects: 60, options: 20, optionLength: 40, name: 60, description: 200, key: 20, price: 1_000_000_000, risePct: 100, decayMinutes: 240,
    cooldown: 3600, sessionMax: 1000, quantity: 50, duration: 600, gap: 120, queue: 50, chaosMinutes: 60, chaosEvery: 600,
});
export const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
export const COMMAND_RE = /^[a-z0-9]{1,20}$/;
export const RANDOM_KEYS = Object.freeze(['random', 'surprise']);

export const BOARD_DEFAULTS = Object.freeze({
    on: false,               // the board takes requests
    command: 'fx',           // !fx key [option] [quantity]
    when: 'live',            // live | always
    paused: false,           // requests wait (refused while paused; the queue does not move)
    gapSeconds: 3,           // pause between two effects
    userCooldownSeconds: 30, // one request per viewer every N seconds (any effect)
    maxQueue: 20,            // requests waiting at most
    replies: true,           // short answers in chat to the viewer who asked
    surprise: { on: false, price: 500 },   // "!fx random": a random effect at a fixed price
    publicBoard: true,       // listed on the public channel page (when that page is on)
});

const int = (v, lo, hi, d) => {
    if (v === '' || v == null) return d;
    const n = Number(v);
    if (!Number.isFinite(n)) return NaN;
    return Math.round(n) >= lo && Math.round(n) <= hi ? Math.round(n) : NaN;
};
const txt = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const bool = (v, d) => (v === undefined ? d : v === true || v === 'true' || v === 1 || v === '1' || v === 'on');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const newId = () => crypto.randomBytes(6).toString('hex');

export function cleanBoard(input = {}, prev = {}) {
    const p = { ...BOARD_DEFAULTS, ...(isObj(prev) ? prev : {}) };
    const i = isObj(input) ? input : {};
    const errors = [];
    const out = {};
    out.on = bool(i.on, !!p.on);
    out.command = txt(i.command ?? p.command, 20).replace(/^!/, '').toLowerCase();
    if (!COMMAND_RE.test(out.command)) errors.push('The chat command is 1 to 20 letters or numbers, such as fx.');
    out.when = ['live', 'always'].includes(i.when ?? p.when) ? (i.when ?? p.when) : 'live';
    out.paused = bool(i.paused, !!p.paused);
    const num = (k, lo, hi, what) => {
        const n = int(i[k] ?? p[k], lo, hi, BOARD_DEFAULTS[k]);
        if (Number.isNaN(n)) { errors.push(`${what} is ${lo} to ${hi}.`); return BOARD_DEFAULTS[k]; }
        return n;
    };
    out.gapSeconds = num('gapSeconds', 0, EFFECT_LIMITS.gap, 'The pause between effects');
    out.userCooldownSeconds = num('userCooldownSeconds', 0, EFFECT_LIMITS.cooldown, 'The wait per viewer');
    out.maxQueue = num('maxQueue', 1, EFFECT_LIMITS.queue, 'The queue length');
    out.replies = bool(i.replies, p.replies !== false);
    out.publicBoard = bool(i.publicBoard, p.publicBoard !== false);
    const ps = isObj(p.surprise) ? p.surprise : BOARD_DEFAULTS.surprise;
    const is = isObj(i.surprise) ? i.surprise : {};
    const sp = int(is.price ?? ps.price, 0, EFFECT_LIMITS.price, 500);
    if (Number.isNaN(sp)) errors.push('The surprise price is a whole number of points.');
    out.surprise = { on: bool(is.on, !!ps.on), price: Number.isNaN(sp) ? 500 : sp };
    return { ok: !errors.length, value: out, errors };
}

/** One effect. `prev` keeps its id. */
export function cleanEffect(input = {}, prev = null) {
    const i = isObj(input) ? input : {};
    const errors = [];
    const name = txt(i.name, EFFECT_LIMITS.name);
    const err = (m) => errors.push(`${name || 'Effect'}: ${m}`);
    const out = { id: prev?.id || (/^[a-f0-9]{12}$/.test(String(i.id || '')) ? String(i.id) : newId()), name };
    if (!name) err('enter a name.');
    out.key = txt(i.key, EFFECT_LIMITS.key).toLowerCase().replace(/\s+/g, '-');
    if (!KEY_RE.test(out.key)) err('the chat word is 1 to 20 letters, numbers, - or _, such as spawn.');
    else if (RANDOM_KEYS.includes(out.key)) err(`"${out.key}" is kept for the surprise effect.`);
    out.description = txt(i.description, EFFECT_LIMITS.description);
    const aid = Number(i.automationId);
    out.automationId = Number.isInteger(aid) && aid > 0 ? aid : null;
    if (!out.automationId) err('pick the automation that carries it out.');
    const n = (k, lo, hi, d, what) => {
        const v = int(i[k], lo, hi, d);
        if (Number.isNaN(v)) { err(`${what} is ${lo} to ${hi}.`); return d; }
        return v;
    };
    out.price = n('price', 0, EFFECT_LIMITS.price, 100, 'the price');
    out.risePct = n('risePct', 0, EFFECT_LIMITS.risePct, 0, 'the price rise per use');
    out.decayMinutes = n('decayMinutes', 0, EFFECT_LIMITS.decayMinutes, 10, 'the time to drift back');
    out.cooldownSeconds = n('cooldownSeconds', 0, EFFECT_LIMITS.cooldown, 0, 'the cooldown');
    out.userCooldownSeconds = n('userCooldownSeconds', 0, EFFECT_LIMITS.cooldown, 0, 'the wait per viewer');
    out.sessionMax = n('sessionMax', 0, EFFECT_LIMITS.sessionMax, 0, 'the most per stream');
    out.maxQuantity = n('maxQuantity', 1, EFFECT_LIMITS.quantity, 1, 'the most at once');
    out.durationSeconds = n('durationSeconds', 0, EFFECT_LIMITS.duration, 0, 'how long it holds the queue');
    const opts = Array.isArray(i.options) ? i.options : String(i.options ?? '').split(/\r?\n|,/);
    out.options = [...new Set(opts.map((o) => txt(o, EFFECT_LIMITS.optionLength)).filter(Boolean))].slice(0, EFFECT_LIMITS.options);
    out.enabled = bool(i.enabled, true);
    out.pointsOn = bool(i.pointsOn, true);   // loyalty points may buy it (else only its channel point reward)
    const rid = (v) => { const s = txt(v, 64); return /^[A-Za-z0-9-]{1,64}$/.test(s) ? s : null; };
    out.twitchRewardId = rid(i.twitchRewardId);
    out.kickRewardId = rid(i.kickRewardId);
    out.connectorCode = txt(i.connectorCode, 64) || null;   // the game mod's own code, for its visible / selectable reports
    if (out.connectorCode && !/^[\w.:-]{1,64}$/.test(out.connectorCode)) err('the game code uses letters, numbers and _ . : - only.');
    if (!out.pointsOn && !out.twitchRewardId && !out.kickRewardId) err('turn on loyalty points or link a channel point reward, or nobody can ask for it.');
    return { ok: !errors.length, value: out, errors };
}

export function cleanEffects(list = []) {
    const errors = [];
    const value = [];
    if (!Array.isArray(list)) return { ok: false, value, errors: ['The effect list is missing.'] };
    if (list.length > EFFECT_LIMITS.effects) errors.push(`At most ${EFFECT_LIMITS.effects} effects.`);
    const keys = new Set();
    for (const raw of list.slice(0, EFFECT_LIMITS.effects)) {
        const r = cleanEffect(raw, raw?.id && /^[a-f0-9]{12}$/.test(String(raw.id)) ? { id: String(raw.id) } : null);
        errors.push(...r.errors);
        if (keys.has(r.value.key)) errors.push(`Two effects use the chat word "${r.value.key}".`);
        keys.add(r.value.key);
        value.push(r.value);
    }
    return { ok: !errors.length, value, errors };
}

/** The board settings and effects of a profile (defaults filled in; bad stored values dropped). */
export function boardOf(profile) {
    const s = isObj(profile?.settings?.effects) ? profile.settings.effects : {};
    const board = cleanBoard(s.board || {}, s.board || {}).value;
    const effects = (Array.isArray(s.list) ? s.list : []).map((e) => cleanEffect(e, { id: e?.id }).value).filter((e) => e.automationId);
    return { board, effects };
}

// ── channel point reward rules (gap #9 refinement) ──
export const RULE_MODES = Object.freeze(['always', 'live', 'offline', 'category', 'title', 'group']);
export const RULE_LIMITS = Object.freeze({ rules: 50, groups: 20, value: 100 });

/**
 * A rule says when a reward is switched on: always (left as is), only while live, only while offline, while the category
 * is one of a list, while the title contains a word, or by its group (switched on and off from chat with !rewards).
 */
export function cleanRules(input = {}) {
    const i = isObj(input) ? input : {};
    const errors = [];
    const rules = [];
    for (const r of (Array.isArray(i.rules) ? i.rules : []).slice(0, RULE_LIMITS.rules)) {
        if (!isObj(r)) continue;
        const platform = r.platform === 'kick' ? 'kick' : 'twitch';
        const rewardId = txt(r.rewardId, 64);
        if (!/^[A-Za-z0-9-]{1,64}$/.test(rewardId)) { errors.push('A rule has no reward.'); continue; }
        const mode = RULE_MODES.includes(r.mode) ? r.mode : 'always';
        const value = txt(r.value, RULE_LIMITS.value);
        if (['category', 'title'].includes(mode) && !value) errors.push(`The ${mode} rule for ${txt(r.title, 45) || 'a reward'} needs a ${mode === 'category' ? 'category' : 'word'}.`);
        const group = txt(r.group, 30).toLowerCase().replace(/\s+/g, '-');
        if (mode === 'group' && !/^[a-z0-9_-]{1,30}$/.test(group)) errors.push(`The group rule for ${txt(r.title, 45) || 'a reward'} needs a group name (letters and numbers).`);
        rules.push({ platform, rewardId, title: txt(r.title, 50), mode, value, group: /^[a-z0-9_-]{1,30}$/.test(group) ? group : '' });
    }
    const groups = {};
    for (const [g, on] of Object.entries(isObj(i.groups) ? i.groups : {}).slice(0, RULE_LIMITS.groups)) {
        if (/^[a-z0-9_-]{1,30}$/.test(g)) groups[g] = !!on;
    }
    return { ok: !errors.length, value: { rules, groups, chatToggle: bool(i.chatToggle, true) }, errors };
}
export function rulesOf(profile) {
    const s = profile?.settings?.rewardRules;
    return cleanRules(isObj(s) ? s : {}).value;
}

/**
 * What one rule wants: true (on), false (off) or null (leave it). ctx: { live, category, title, groups }.
 * Category matches one of a comma list, ignoring case; title matches when it contains the word, ignoring case.
 */
export function ruleWants(rule, ctx = {}) {
    switch (rule.mode) {
        case 'live': return !!ctx.live;
        case 'offline': return !ctx.live;
        case 'category': {
            const cats = rule.value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
            return cats.includes(String(ctx.category || '').trim().toLowerCase());
        }
        case 'title': return String(ctx.title || '').toLowerCase().includes(rule.value.toLowerCase());
        case 'group': return ctx.groups?.[rule.group] === undefined ? null : !!ctx.groups[rule.group];
        default: return null;
    }
}

// ── the game vote (gap #39) ──
export const VOTE_LIMITS = Object.freeze({ games: 25, name: 60, title: 100, minutes: 20160, voters: 20000 });
export function cleanVote(input = {}) {
    const i = isObj(input) ? input : {};
    const errors = [];
    const split = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/\r?\n/)).map((x) => txt(x, VOTE_LIMITS.name)).filter(Boolean);
    const blacklist = [...new Set(split(i.blacklist).map((x) => x.toLowerCase()))].slice(0, 100);
    const games = [...new Map(split(i.games).filter((g) => !blacklist.includes(g.toLowerCase())).map((g) => [g.toLowerCase(), g])).values()];
    if (games.length < 2) errors.push('List at least two games (games on the "never" list are left out).');
    if (games.length > VOTE_LIMITS.games) errors.push(`At most ${VOTE_LIMITS.games} games.`);
    const title = txt(i.title, VOTE_LIMITS.title) || 'What should I play next?';
    const minutes = int(i.minutes, 1, VOTE_LIMITS.minutes, 60);
    if (Number.isNaN(minutes)) errors.push(`The vote runs 1 minute to ${VOTE_LIMITS.minutes / 1440} days.`);
    const command = txt(i.command ?? 'gamevote', 20).replace(/^!/, '').toLowerCase();
    if (!COMMAND_RE.test(command)) errors.push('The vote command is 1 to 20 letters or numbers.');
    return { ok: !errors.length, value: { title, games: games.slice(0, VOTE_LIMITS.games), blacklist, minutes: Number.isNaN(minutes) ? 60 : minutes, command }, errors };
}
export function voteOf(profile) {
    const v = profile?.settings?.gameVote;
    return isObj(v) ? v : null;
}

export default { cleanBoard, cleanEffect, cleanEffects, boardOf, cleanRules, rulesOf, ruleWants, cleanVote, voteOf, BOARD_DEFAULTS, EFFECT_LIMITS, RULE_MODES, VOTE_LIMITS };
