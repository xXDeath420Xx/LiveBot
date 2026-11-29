/**
 * Per-channel keyword auto-responders for the Kick/Tokes bot.
 *
 * matchResponder() is pure (no DB/IO) so it's unit-testable: given the active
 * responders for a channel, a message, and a "last fired" timestamp map, it
 * returns the responder to fire (or null). The DB-backed loader + the
 * handleMessage hook live below it.
 *
 * Wave B keyword phrase groups (gap #47, 2026-11-23; migration 505): match_type 'groups' fires on a rule instead of one trigger:
 *   rule_json = { all: [phrases], any: [phrases], none: [phrases] }
 *     all   every one of these must be in the message        any   at least one of these
 *     none  "must not contain": none of these may be in it (works with every match type, not only groups)
 *   A phrase written @name stands for a named phrase list of the channel (features_enabled.phrase_lists = { name: [phrases] }),
 *   so one list ("@greetings") can serve many responders. Phrases match as whole words, ignoring case.
 *   matchResponder returns the responder with `matched`, the rule that fired in words ("all: discord, link · any: where"), which is
 *   logged and kept on the row (last_match, last_fired_at) so the dashboard shows why it fired.
 *   cleanRule(input) / cleanPhraseLists(input) check a dashboard save. Tested in tests/wave-b-keywords.test.js.
 */
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';

const MATCHERS = {
    contains: (msg, trig) => msg.includes(trig),
    exact:    (msg, trig) => msg === trig,
    starts:   (msg, trig) => msg.startsWith(trig),
    word:     (msg, trig) => msg.split(/\s+/).includes(trig)
};

/**
 * Decide which (if any) responder fires for a message.
 * @param {Array}  responders  active responders: {id, trigger_text, match_type, response, cooldown}
 * @param {string} message     raw chat message
 * @param {Map}    lastFired   id -> last-fire epoch ms (per channel; caller owns it)
 * @param {number} now         current epoch ms
 * @returns the matching responder, or null
 */
export const RULE_LIMITS = Object.freeze({ phrases: 30, phraseLen: 100, lists: 30, listPhrases: 100, listName: 30 });
const LIST_NAME = /^[a-z0-9_-]{1,30}$/;
const cleanPhrase = (p) => String(p ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().toLowerCase().slice(0, RULE_LIMITS.phraseLen);
const splitPhrases = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,\n]/)).map(cleanPhrase).filter(Boolean);

/** A rule from a save: { value: { all, any, none }, errors }. Unknown @lists are kept (the list may be added later). */
export function cleanRule(input) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const value = {};
    for (const k of ['all', 'any', 'none']) {
        const list = [...new Set(splitPhrases(r[k]))];
        if (list.length > RULE_LIMITS.phrases) errors.push(`At most ${RULE_LIMITS.phrases} phrases in each box.`);
        if (list.some((p) => p.startsWith('@') && !LIST_NAME.test(p.slice(1)))) errors.push('A phrase list name is letters, digits, - and _ only (for example @greetings).');
        value[k] = list.slice(0, RULE_LIMITS.phrases);
    }
    return { value, errors: [...new Set(errors)] };
}

/** Named phrase lists from a save: { value: { name: [phrases] }, errors }. Input: an object, or "name: a, b" lines. */
export function cleanPhraseLists(input) {
    const errors = [];
    const value = {};
    let entries = [];
    if (typeof input === 'string') entries = input.split('\n').map((l) => l.split(':')).filter((x) => x.length >= 2).map(([n, ...rest]) => [n, rest.join(':')]);
    else if (input && typeof input === 'object') entries = Object.entries(input);
    for (const [rawName, phrases] of entries) {
        const name = String(rawName || '').trim().replace(/^@/, '').toLowerCase();
        if (!LIST_NAME.test(name)) { errors.push(`"${String(rawName).slice(0, 30)}" is not a list name (letters, digits, - and _).`); continue; }
        const list = [...new Set(splitPhrases(phrases).filter((p) => !p.startsWith('@')))];
        if (list.length > RULE_LIMITS.listPhrases) errors.push(`List ${name}: at most ${RULE_LIMITS.listPhrases} phrases.`);
        if (list.length) value[name] = list.slice(0, RULE_LIMITS.listPhrases);
    }
    if (Object.keys(value).length > RULE_LIMITS.lists) errors.push(`At most ${RULE_LIMITS.lists} phrase lists.`);
    return { value: Object.fromEntries(Object.entries(value).slice(0, RULE_LIMITS.lists)), errors: [...new Set(errors)] };
}

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasPhrase = (msg, phrase) => new RegExp(`(^|[^\\p{L}\\p{N}])${escRe(phrase)}([^\\p{L}\\p{N}]|$)`, 'iu').test(msg);
/** Expand @list references; an unknown list stands for nothing. */
const expand = (phrases, lists) => (phrases || []).flatMap((p) => (p.startsWith('@') ? (lists?.[p.slice(1)] || []).map((x) => ({ phrase: x, via: p })) : [{ phrase: p, via: null }]));

/** Does the rule hold for the message? → { ok, matched } (matched: the phrases that made it fire, in words). */
export function ruleMatches(rule, message, lists = {}) {
    const msg = String(message || '').toLowerCase();
    const r = rule && typeof rule === 'object' ? rule : {};
    for (const { phrase } of expand(r.none, lists)) if (hasPhrase(msg, phrase)) return { ok: false };
    const parts = [];
    const all = expand(r.all, lists);
    // An @list inside "all of" means "any phrase from that list"; plain phrases must each be there.
    const groups = new Map();
    for (const x of all) { const k = x.via || `=${x.phrase}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x.phrase); }
    const allHits = [];
    for (const [, opts] of groups) {
        const hit = opts.find((p) => hasPhrase(msg, p));
        if (!hit) return { ok: false };
        allHits.push(hit);
    }
    if (allHits.length) parts.push(`all: ${allHits.join(', ')}`);
    const any = expand(r.any, lists);
    if (any.length) {
        const hit = any.find((x) => hasPhrase(msg, x.phrase));
        if (!hit) return { ok: false };
        parts.push(`any: ${hit.via ? `${hit.via} (${hit.phrase})` : hit.phrase}`);
    }
    if (!parts.length) return { ok: false };   // an empty rule never fires
    return { ok: true, matched: parts.join(' · ') };
}

export function matchResponder(responders, message, lastFired, now, { lists = {} } = {}) {
    const msg = String(message || '').toLowerCase();
    if (!msg) return null;
    for (const r of responders) {
        const rule = typeof r.rule_json === 'string' ? (() => { try { return JSON.parse(r.rule_json); } catch { return null; } })() : (r.rule_json || null);
        let matched = null;
        if (r.match_type === 'groups') {
            const m = ruleMatches(rule, msg, lists);
            if (!m.ok) continue;
            matched = m.matched;
        } else {
            const trig = String(r.trigger_text || '').toLowerCase();
            if (!trig) continue;
            const matcher = MATCHERS[r.match_type] || MATCHERS.contains;
            if (!matcher(msg, trig)) continue;
            // "Must not contain" works with the plain match types too.
            if (rule?.none?.length && expand(rule.none, lists).some(({ phrase }) => hasPhrase(msg, phrase))) continue;
            matched = `${r.match_type || 'contains'}: ${trig}`;
        }
        const last = lastFired.get(r.id);
        // A responder that has never fired (no entry) always fires. Otherwise it
        // must be past its cooldown window. On cooldown → stop (don't fall through
        // to a different responder for the same trigger).
        if (last != null) {
            const cdMs = Math.max(0, Number(r.cooldown) || 0) * 1000;
            if (now - last < cdMs) return null;
        }
        return { ...r, matched };
    }
    return null;
}

// ── DB-backed runtime ───────────────────────────────────────────────────────

const CACHE_TTL_MS = 60_000;
const cache = new Map();           // channelPk -> { responders, expiresAt }
const lastFiredByChannel = new Map(); // channelPk -> Map(id -> epoch ms)

export function clearAutoResponderCache(channelPk) {
    if (channelPk != null) cache.delete(Number(channelPk));
}

export function makeLoadResponders({ pool }) {
    return async function loadResponders(channelPk) {
        const key = Number(channelPk);
        const cached = cache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.responders;
        // Wave B: the channel's named phrase lists (features_enabled.phrase_lists) travel with the responders.
        let lists = {};
        try {
            const [[ch]] = await pool.execute('SELECT features_enabled FROM tokes_channels WHERE id = ?', [key]);
            const f = ch?.features_enabled ? (typeof ch.features_enabled === 'string' ? JSON.parse(ch.features_enabled) : ch.features_enabled) : {};
            lists = f?.phrase_lists && typeof f.phrase_lists === 'object' ? f.phrase_lists : {};
        } catch { lists = {}; }
        const [rows] = await pool.execute(
            `SELECT id, trigger_text, match_type, response, cooldown, rule_json
             FROM tokes_auto_responders
             WHERE channel_id = ? AND is_enabled = 1`,
            [key]
        );
        rows.lists = lists;
        cache.set(key, { responders: rows, expiresAt: Date.now() + CACHE_TTL_MS });
        return rows;
    };
}

const loadResponders = makeLoadResponders({ pool: realPool });

/**
 * handleMessage hook: check a non-command chat message against this channel's
 * auto-responders and reply if one fires. `channelPk` is the tokes_channels PK.
 * Returns true if it replied (so the caller can stop). Best-effort: never throws
 * into the chat pipeline.
 *
 * @param processTemplate optional ({{var}}) renderer; falls back to a tiny
 *        {{username}}/{{channel_name}} substitution if not supplied.
 */
export async function runAutoResponders({ channelPk, channelName, username, message, reply }, processTemplate) {
    try {
        if (channelPk == null || typeof reply !== 'function') return false;
        const responders = await loadResponders(channelPk);
        if (!responders.length) return false;

        let fired = lastFiredByChannel.get(Number(channelPk));
        if (!fired) { fired = new Map(); lastFiredByChannel.set(Number(channelPk), fired); }

        const hit = matchResponder(responders, message, fired, Date.now(), { lists: responders.lists || {} });
        if (!hit) return false;
        try { logger.debug?.(`[AutoResponder] #${hit.id} fired in channel ${channelPk}: ${hit.matched}`); } catch { /* ignore */ }

        fired.set(hit.id, Date.now());
        let text = hit.response;
        if (typeof processTemplate === 'function') {
            text = processTemplate(hit.response, { username, channel_name: channelName });
        } else {
            text = String(hit.response)
                .replace(/\{\{username\}\}/g, () => username || '')
                .replace(/\{\{channel_name\}\}/g, () => channelName || '');
        }
        reply(text);
        // Fire-and-forget usage bump (don't block chat).
        realPool.execute('UPDATE tokes_auto_responders SET use_count = use_count + 1, last_match = ?, last_fired_at = NOW() WHERE id = ?', [String(hit.matched || '').slice(0, 200), hit.id]).catch(() => {});
        return true;
    } catch {
        return false; // never break chat
    }
}
