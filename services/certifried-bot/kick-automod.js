/**
 * Per-channel content automod for the Kick chat bot. Pure rule evaluation
 * (evaluateMessage) so it's unit-testable; the live hook (runKickAutomod) loads
 * the channel's features_enabled settings, evaluates, and deletes + warns on a
 * violation. Defender (banlist/phishing) is separate and runs first.
 *
 * Settings live in tokes_channels.features_enabled (JSON), under an `automod`
 * key, e.g. { automod: { caps:true, caps_pct:70, links:true, symbols:true,
 * max_len:0, min_len_for_caps:8 } }. Absent/false = rule off (no behavior change).
 *
 * Studio Web chat filters (2026-11-22): the same rules run on Twitch too (services/certifried-bot/automod.js), with
 * `repeats` (repeat_chars, repeat_words), `warn` (false: delete without a chat line) and `exempt` { mod, vip, sub }
 * (isExempt; the broadcaster is always skipped). cleanAutomodSettings checks a dashboard save. Tested in
 * tests/studio-web-gaps.test.js.
 * Studio Web gaps part 3 (2026-11-22): `punish` per rule (filter-punish.js): delete, timeout, or delete first and time out a
 * repeat; Kick timeouts use the channel bot sign-in (moderation:ban). Tested in tests/studio-web-gaps-3.test.js.
 * Wave B (2026-11-23, wave-b-report.md; filter-addons.js): `lookalikes` (banned words also meet look-alike spellings), `zalgo`
 * (zalgo_marks stacked marks), `emote_cap` (more than emote_max emotes), `numbers` (numbers_pct % digits once there are
 * numbers_min digits), `me` (Twitch /me lines), `fake_removal` (text pretending a moderator removed something), `stylised`
 * (stylised_pct % fancy letters), `clips_allow` (the link filter lets clips of this channel and of `clip_channels` through),
 * `double_purge` (a second, delayed removal for laggy chat after purge_delay seconds). evaluateMessage takes a context with
 * the live data: { emotes: count, action: a /me line, channel: this channel's login, clipOwners: { slug: login } }.
 * Tested in tests/wave-b-filters.test.js.
 */
import realPool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { parsePermit, grantPermit, hasPermit, permitReply } from './link-permits.js';
import { cleanPunish, punishFor, offences as liveOffences, punishText, kickFilterTimeout } from './filter-punish.js';
import { foldLookalikes, zalgoScore, stylisedShare, numberShare, isFakeRemoval, onlyAllowedClips, countEmotes } from './filter-addons.js';

const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|gg|tv|xyz|live|co|me|link|store|shop)\b)/i;
const SYMBOL_RE = /[^\p{L}\p{N}\s]/gu;

/**
 * Evaluate a message against a channel's automod settings.
 * @returns {{ rule:string, reason:string }|null}  the first violated rule, or null
 */
export function evaluateMessage(text, settings = {}, ctx = {}) {
    const msg = String(text || '');
    if (!msg.trim()) return null;
    const c = ctx && typeof ctx === 'object' ? ctx : {};

    // Wave B: pretend moderator messages and zalgo first; both are about what chat will SEE.
    if (settings.fake_removal && isFakeRemoval(msg)) return { rule: 'fake_removal', reason: 'pretend moderator messages are not allowed' };
    if (settings.zalgo && zalgoScore(msg) >= clampInt(settings.zalgo_marks, 2, 20, 3)) return { rule: 'zalgo', reason: 'stacked (zalgo) characters are not allowed' };

    // Banned words/phrases — checked FIRST (most explicit rule). `words` is an
    // array or comma-separated string of terms; a term containing '*' matches as
    // a wildcard prefix/suffix/infix, otherwise it matches on word boundaries
    // (so "ass" doesn't hit "class"). Case-insensitive.
    if (settings.words) {
        const lower = msg.toLowerCase();
        // Wave B: with `lookalikes` on, the folded text ("fr3e" to "free", Cyrillic, fullwidth, fancy letters) is checked too,
        // against the folded term.
        const folded = settings.lookalikes ? foldLookalikes(msg) : null;
        const esc = (t, star) => t.replace(star ? /[.+?^${}()|[\]\\]/g : /[.*+?^${}()|[\]\\]/g, '\\$&');
        const terms = (Array.isArray(settings.words) ? settings.words : String(settings.words).split(','))
            .map(t => String(t).trim().toLowerCase()).filter(Boolean);
        for (const term of terms) {
            if (term.includes('*')) {
                // Wildcard: escape regex chars, * → .*
                const pat = esc(term, true).replace(/\*/g, '.*');
                if (new RegExp(pat, 'i').test(lower) || (folded != null && new RegExp(esc(foldLookalikes(term), true).replace(/\*/g, '.*'), 'i').test(folded))) {
                    return { rule: 'words', reason: 'that word is not allowed here' };
                }
            } else {
                // Whole-word match (unicode-aware boundaries via non-letter lookaround).
                const word = (p) => new RegExp(`(^|[^\\p{L}\\p{N}])${p}([^\\p{L}\\p{N}]|$)`, 'iu');
                if (word(esc(term, false)).test(lower) || (folded != null && word(esc(foldLookalikes(term), false)).test(folded))) {
                    return { rule: 'words', reason: 'that word is not allowed here' };
                }
            }
        }
    }

    // Links — block any URL-like token.
    if (settings.links && URL_RE.test(msg)) {
        // Wave B: clips of this channel (and of the approved channels) pass when `clips_allow` is on.
        const allowed = settings.clips_allow ? [c.channel, ...splitList(settings.clip_channels)].filter(Boolean) : [];
        if (!(allowed.length && onlyAllowedClips(msg, { allowed, owners: c.clipOwners || {} }))) return { rule: 'links', reason: 'links are not allowed' };
    }

    // Excessive caps — only on messages of a meaningful length.
    if (settings.caps) {
        const minLen = Number.isInteger(settings.min_len_for_caps) ? settings.min_len_for_caps : 8;
        const letters = msg.replace(/[^A-Za-z]/g, '');
        if (letters.length >= minLen) {
            const caps = (msg.match(/[A-Z]/g) || []).length;
            const pct = (caps / letters.length) * 100;
            const limit = Number.isFinite(settings.caps_pct) ? settings.caps_pct : 70;
            if (pct >= limit) return { rule: 'caps', reason: 'too many capital letters' };
        }
    }

    // Symbol spam — high ratio of non-alphanumeric, non-space chars.
    if (settings.symbols) {
        const total = msg.replace(/\s/g, '').length;
        if (total >= 8) {
            const syms = (msg.match(SYMBOL_RE) || []).length;
            if ((syms / total) * 100 >= (Number.isFinite(settings.symbols_pct) ? settings.symbols_pct : 60)) {
                return { rule: 'symbols', reason: 'too many symbols' };
            }
        }
    }

    // Repeats (Studio Web chat filters, 2026-11-22): one character N or more times in a row ("aaaaaaaaaa", "!!!!!!!!!!"),
    // or one word N or more times in the same message ("spam spam spam spam spam").
    if (settings.repeats) {
        const runAt = clampInt(settings.repeat_chars, 4, 50, 10);
        if (new RegExp(`(\\S)\\1{${runAt - 1},}`, 'u').test(msg)) return { rule: 'repeats', reason: 'too many repeated characters' };
        const wordsAt = clampInt(settings.repeat_words, 3, 50, 5);
        const seen = new Map();
        for (const w of msg.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
            if (w.length < 2) continue;
            const n = (seen.get(w) || 0) + 1;
            if (n >= wordsAt) return { rule: 'repeats', reason: 'too many repeated words' };
            seen.set(w, n);
        }
    }

    // Max length — block over a configured character count (0 = off).
    if (settings.max_len && Number(settings.max_len) > 0 && msg.length > Number(settings.max_len)) {
        return { rule: 'max_len', reason: `message too long (max ${settings.max_len})` };
    }

    // Wave B add-ons.
    if (settings.emote_cap) {
        const max = clampInt(settings.emote_max, 1, 100, 10);
        if (Number(c.emotes) > max) return { rule: 'emote_cap', reason: `too many emotes (max ${max})` };
    }
    if (settings.numbers) {
        const n = numberShare(msg);
        if (n.digits >= clampInt(settings.numbers_min, 4, 50, 8) && n.share * 100 >= clampInt(settings.numbers_pct, 30, 100, 70)) return { rule: 'numbers', reason: 'too many numbers' };
    }
    if (settings.me && c.action === true) return { rule: 'me', reason: '/me messages are not allowed' };
    if (settings.stylised && stylisedShare(msg) * 100 >= clampInt(settings.stylised_pct, 20, 100, 50)) return { rule: 'stylised', reason: 'fancy lettering is not allowed' };

    return null;
}

const splitList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[\s,]+/)).map((x) => String(x).trim().replace(/^@/, '').toLowerCase()).filter((x) => /^[a-z0-9_-]{2,40}$/.test(x));
export const ADDON_KEYS = Object.freeze(['lookalikes', 'zalgo', 'zalgo_marks', 'emote_cap', 'emote_max', 'numbers', 'numbers_pct', 'numbers_min', 'me', 'fake_removal', 'stylised', 'stylised_pct', 'clips_allow', 'clip_channels', 'double_purge', 'purge_delay']);
export const ADDON_LIMITS = Object.freeze({ zalgoMarks: [2, 20], emoteMax: [1, 100], numbersPct: [30, 100], numbersMin: [4, 50], stylisedPct: [20, 100], clipChannels: 50, purgeDelay: [1, 10] });
/** The Wave B add-on settings from a dashboard save, each value checked. */
export function cleanAddons(input = {}, previous = {}) {
    // A save that does not mention an add-on (the Kick channel page's older form) keeps what was saved before.
    const p = previous && typeof previous === 'object' ? previous : {};
    const r = { ...Object.fromEntries(ADDON_KEYS.map((k) => [k, p[k]])), ...Object.fromEntries(Object.entries(input || {}).filter(([, v]) => v !== undefined)) };
    const bool = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
    const L = ADDON_LIMITS;
    const chans = [...new Set(splitList(r.clip_channels))];
    return {
        value: {
            lookalikes: bool(r.lookalikes),
            zalgo: bool(r.zalgo), zalgo_marks: clampInt(r.zalgo_marks, ...L.zalgoMarks, 3),
            emote_cap: bool(r.emote_cap), emote_max: clampInt(r.emote_max, ...L.emoteMax, 10),
            numbers: bool(r.numbers), numbers_pct: clampInt(r.numbers_pct, ...L.numbersPct, 70), numbers_min: clampInt(r.numbers_min, ...L.numbersMin, 8),
            me: bool(r.me), fake_removal: bool(r.fake_removal),
            stylised: bool(r.stylised), stylised_pct: clampInt(r.stylised_pct, ...L.stylisedPct, 50),
            clips_allow: bool(r.clips_allow), clip_channels: chans.slice(0, L.clipChannels).join(', '),
            double_purge: bool(r.double_purge), purge_delay: clampInt(r.purge_delay, ...L.purgeDelay, 2),
        },
        errors: chans.length > L.clipChannels ? [`Approved clip channels: at most ${L.clipChannels}.`] : [],
    };
}

function clampInt(v, lo, hi, d) {
    const n = Math.round(Number(v));
    return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n));
}

/**
 * Who the filters skip (Studio Web chat filters, 2026-11-22; StreamElements / Streamlabs "exclude" levels). The broadcaster is
 * always skipped. `exempt` is { mod, vip, sub } from features_enabled.automod.exempt; a key left out keeps the platform's old
 * behaviour: on Twitch moderators and VIPs were always skipped, on Kick moderators only.
 *   roles: { broadcaster, mod, vip, sub }
 */
export const EXEMPT_DEFAULTS = Object.freeze({ twitch: Object.freeze({ mod: true, vip: true, sub: false }), kick: Object.freeze({ mod: true, vip: false, sub: false }) });
export function isExempt(roles = {}, exempt = null, platform = 'twitch') {
    if (roles.broadcaster) return true;
    const d = EXEMPT_DEFAULTS[platform] || EXEMPT_DEFAULTS.twitch;
    const e = exempt && typeof exempt === 'object' ? exempt : {};
    const on = (k) => (typeof e[k] === 'boolean' ? e[k] : d[k]);
    return (!!roles.mod && on('mod')) || (!!roles.vip && on('vip')) || (!!roles.sub && on('sub'));
}

/** The filter settings a dashboard save may write (features_enabled.automod), every value checked. Unknown keys are dropped
 *  except ai_mode, which the Kick page owns and a Twitch save keeps. Returns { ok, errors[], value }. */
export const AUTOMOD_LIMITS = Object.freeze({ words: 4000, capsPct: [10, 100], capsMin: [1, 100], symbolsPct: [10, 100], maxLen: [0, 500], repeatChars: [4, 50], repeatWords: [3, 50] });
export function cleanAutomodSettings(input = {}, previous = {}, { platform = 'twitch' } = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const p = previous && typeof previous === 'object' ? previous : {};
    const errors = [];
    const bool = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
    const L = AUTOMOD_LIMITS;
    const words = (Array.isArray(r.words) ? r.words.join(',') : String(r.words ?? ''))
        .replace(/[\u0000-\u001f\u007f]/g, ' ');
    if (words.length > L.words) errors.push(`Banned words: at most ${L.words.toLocaleString('en-US')} characters.`);
    const terms = words.slice(0, L.words).split(',').map((t) => t.trim()).filter(Boolean);
    const bad = terms.filter((t) => t.replace(/\*/g, '').length < 2);
    if (bad.length) errors.push('Banned words: each word or phrase needs at least 2 letters besides *.');
    const ex = r.exempt && typeof r.exempt === 'object' ? r.exempt : {};
    const value = {
        links: bool(r.links),
        caps: bool(r.caps), caps_pct: clampInt(r.caps_pct, ...L.capsPct, 70), min_len_for_caps: clampInt(r.min_len_for_caps, ...L.capsMin, 8),
        symbols: bool(r.symbols), symbols_pct: clampInt(r.symbols_pct, ...L.symbolsPct, 60),
        repeats: bool(r.repeats), repeat_chars: clampInt(r.repeat_chars, ...L.repeatChars, 10), repeat_words: clampInt(r.repeat_words, ...L.repeatWords, 5),
        max_len: clampInt(r.max_len, ...L.maxLen, 0),
        words: [...new Set(terms.filter((t) => !bad.includes(t)))].join(', '),
        warn: r.warn === undefined ? true : bool(r.warn),
        exempt: { mod: ex.mod === undefined ? true : bool(ex.mod), vip: ex.vip === undefined ? true : bool(ex.vip), sub: bool(ex.sub) },
    };
    // Wave B add-ons (filter-addons.js).
    const addons = cleanAddons(r, p);
    Object.assign(value, addons.value);
    errors.push(...addons.errors);
    // Punishments (filter-punish.js): delete (the default), timeout, or delete first and time out a repeat.
    const pun = cleanPunish(r.punish, { platform });
    errors.push(...pun.errors);
    value.punish = pun.value;
    if (['off', 'detect', 'enforce'].includes(p.ai_mode)) value.ai_mode = p.ai_mode;
    return { ok: !errors.length, errors, value };
}

// ── Live runtime ────────────────────────────────────────────────────────────

const CACHE_TTL_MS = 60_000;

// The real-wired instance's cache lives on the factory output so each
// makeLoadAutomod() gets its own (tests stay isolated; prod shares one).
export function makeLoadAutomod({ pool, ttlMs = CACHE_TTL_MS }) {
    const cache = new Map(); // channelPk -> { automod, expiresAt }
    const loadAutomod = async function loadAutomod(channelPk) {
        const key = Number(channelPk);
        const cached = cache.get(key);
        if (cached && cached.expiresAt > Date.now()) return cached.automod;
        let automod = null;
        try {
            const [[row]] = await pool.execute(
                'SELECT features_enabled FROM tokes_channels WHERE id = ?', [key]
            );
            const raw = row?.features_enabled;
            const feats = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : null;
            automod = (feats && feats.automod) || null;
        } catch (err) {
            logger.warn('[KickAutomod] Failed to load settings', { channelPk, error: err.message });
        }
        cache.set(key, { automod, expiresAt: Date.now() + ttlMs });
        return automod;
    };
    loadAutomod.clear = (channelPk) => { if (channelPk != null) cache.delete(Number(channelPk)); };
    return loadAutomod;
}

const loadAutomod = makeLoadAutomod({ pool: realPool });

export function clearKickAutomodCache(channelPk) {
    loadAutomod.clear(channelPk);
}

/**
 * handleMessage hook: returns true if the message violated automod and was
 * actioned (deleted + optional warn). Mods/broadcaster are exempt. Best-effort:
 * never throws into the chat pipeline. `deleteMessage` is the bot's delete fn.
 */
export async function runKickAutomod({ channelPk, channelId = null, channelName = '', userId = null, messageId, message, username, isMod, isBroadcaster, isVip = false, isSubscriber = false, reply, deleteMessage,
    timeout = kickFilterTimeout, offenceLog = liveOffences, trusted = null, setTimer = (fn, ms) => setTimeout(fn, ms).unref?.(), load = loadAutomod }) {
    try {
        if (channelPk == null) return false;
        // !permit @name (moderators and the broadcaster, only while the link filter is on): links allowed for 60 seconds.
        // Wave B: also a trusted viewer the streamer allowed !permit (core/stream-bot/moderation/chat-hooks.js).
        let permitFor = (isMod || isBroadcaster) ? parsePermit(message) : null;
        if (!permitFor && parsePermit(message) && channelId) {
            const s0 = await load(channelPk);
            if (s0?.links) {
                try {
                    const check = trusted || (await import('../../core/stream-bot/moderation/chat-hooks.js')).trustedFor;
                    if (await check({ platform: 'kick', channelId, userId, login: username, command: 'permit' })) permitFor = parsePermit(message);
                } catch { /* not trusted */ }
            }
        }
        if (permitFor) {
            const s = await load(channelPk);
            if (!s?.links) return false;
            grantPermit(`kick:${channelPk}`, permitFor);
            if (typeof reply === 'function') { try { reply(permitReply(permitFor)); } catch (_) { /* ignore */ } }
            return true;
        }
        if (isBroadcaster) return false;
        const settings = await load(channelPk);
        if (!settings) return false;
        if (isExempt({ mod: !!isMod, vip: !!isVip, sub: !!isSubscriber }, settings.exempt, 'kick')) return false;
        const ctx = { emotes: countEmotes({ text: message, platform: 'kick' }), channel: String(channelName || '').toLowerCase() };
        let hit = evaluateMessage(message, settings, ctx);
        // A permitted viewer's link passes; the other rules still apply to the same message.
        if (hit?.rule === 'links' && hasPermit(`kick:${channelPk}`, username)) hit = evaluateMessage(message, { ...settings, links: false }, ctx);
        if (!hit) return await kickAiCheck({ channelPk, messageId, message, username, settings, deleteMessage });

        // Punishment (filter-punish.js): the broadcaster and moderators are never timed out.
        const roles = { broadcaster: !!isBroadcaster, mod: !!isMod, vip: !!isVip, sub: !!isSubscriber };
        let p = punishFor({ rule: hit.rule, settings, roles, platform: 'kick', channel: channelPk, user: userId || username, offenceLog });
        if (p.action === 'timeout' && !(channelId && /^\d{1,20}$/.test(String(userId || '')))) p = { ...p, action: 'delete', seconds: null };

        if (messageId && typeof deleteMessage === 'function') {
            try { await deleteMessage(messageId); } catch (_) { /* best effort */ }
            // Wave B double purge: Kick has no purge, so the same message is removed again after purge_delay seconds.
            if (settings.double_purge && p.action !== 'timeout') {
                setTimer(() => { Promise.resolve().then(() => deleteMessage(messageId)).catch(() => {}); }, Math.max(1, Math.min(10, Number(settings.purge_delay) || 2)) * 1000);
            }
        }
        let timedOut = false;
        if (p.action === 'timeout') {
            const r = await timeout({ channelId, user: { id: userId, login: username, name: username }, seconds: p.seconds, rule: hit.rule, offence: p.offence, logger });
            timedOut = !!r?.ok;
        }
        if (typeof reply === 'function' && settings.warn !== false) {
            try { reply(`@${username} ${hit.reason}${timedOut ? `, ${punishText(p)}` : ''}.`); } catch (_) { /* ignore */ }
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * The shared AI layer (core/ai-moderation.js, local models only) for a message no rule caught, when the channel
 * set automod.ai_mode to 'detect' or 'enforce' (off by default). enforce deletes clear cases; nothing is ever banned.
 * Decisions go to kbd_enforcement_log (platform 'kick', channel = the tokes_channels id).
 */
async function kickAiCheck({ channelPk, messageId, message, username, settings, deleteMessage }) {
    const mode = ['detect', 'enforce'].includes(settings?.ai_mode) ? settings.ai_mode : 'off';
    if (mode === 'off') return false;
    try {
        const { screenChat } = await import('../../core/ai-moderation.js');
        const r = await screenChat({ platform: 'kick', channelId: String(channelPk), userId: String(username || ''), text: message, mode });
        if (!r || r.action === 'none') return false;
        const reason = `AI ${r.label} ${Math.round(r.confidence * 100)}%${r.reason ? `: ${r.reason}` : ''}`.slice(0, 255);
        let ok = false;
        if (r.action === 'delete' && messageId && typeof deleteMessage === 'function') {
            try { await deleteMessage(messageId); ok = true; } catch (_) { ok = false; }
        }
        await realPool.execute(
            'INSERT INTO kbd_enforcement_log (platform, channel_id, target_user_id, target_username, action, reason, success) VALUES (?, ?, ?, ?, ?, ?, ?)',
            ['kick', String(channelPk), null, String(username || 'unknown').slice(0, 255), r.action === 'delete' ? 'delete' : 'detected', reason, r.action === 'delete' ? (ok ? 1 : 0) : 1],
        ).catch(() => {});
        return ok;
    } catch {
        return false;
    }
}
