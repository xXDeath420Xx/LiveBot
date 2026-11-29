/*
 * Command options (Wave H, gap #45): per command, how it answers and when it runs. Stored as JSON text in cmd_options
 * (tokes_custom_commands and tokes_channel_commands, migration 511). A command with no options behaves exactly as before.
 *
 *   reply      'plain'   the answer as a normal chat line (default)
 *              'reply'   a threaded reply to the viewer's message (Twitch reply_parent_message_id, Kick reply_to_message_id)
 *              'mention' the answer starts with @viewer
 *              'whisper' Twitch only: a whisper from the streamer's account (user:manage:whispers); elsewhere, or without
 *                        the scope, it falls back to @viewer in chat
 *   when       'any' (default) | 'live' (only while the channel is live) | 'offline' (only while it is not)
 *   expiresAt  ISO time or null: after it the command stops answering; onExpiry 'off' switches it off, 'delete' removes it
 *              (a sweep does this within ten minutes; until then the handler already ignores it)
 *   crowd      { count, seconds }: count 0 = off; 2-50 different viewers must type it within seconds (5-600) before it
 *              answers once; then it starts counting again
 *
 *   cleanOptions(input, { now }) → { ok, value, errors[] }        value is null when everything is at its default
 *   parseOptions(text) → options (defaults filled; junk → defaults)
 *   optionsText(value) → the column text (null for defaults)
 *   isExpired(opts, now)
 *   whenAllows(opts, live)  live: true | false | null (unknown: allowed, so a Twitch hiccup never silences a command)
 *   createCrowdGate({ now }) .hit(key, userId, crowd) → true when this use completes the crowd (it answers now)
 *   styleText(style, text, username) → text for the mention fallback
 * Pure; tested in tests/wave-h-commands.test.js.
 */
export const REPLY_STYLES = Object.freeze(['plain', 'reply', 'mention', 'whisper']);
export const WHEN = Object.freeze(['any', 'live', 'offline']);
export const ON_EXPIRY = Object.freeze(['off', 'delete']);
export const CROWD = Object.freeze({ count: [2, 50], seconds: [5, 600] });
export const DEFAULTS = Object.freeze({ reply: 'plain', when: 'any', expiresAt: null, onExpiry: 'off', crowd: Object.freeze({ count: 0, seconds: 60 }) });

const intIn = (v, [lo, hi]) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };

export function cleanOptions(input = {}, { now = Date.now() } = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const v = { reply: DEFAULTS.reply, when: DEFAULTS.when, expiresAt: null, onExpiry: DEFAULTS.onExpiry, crowd: { ...DEFAULTS.crowd } };
    if (r.reply != null && r.reply !== '') {
        if (REPLY_STYLES.includes(r.reply)) v.reply = r.reply; else errors.push('Pick how the command answers: plain, as a reply, with an @mention, or as a whisper.');
    }
    if (r.when != null && r.when !== '') {
        if (WHEN.includes(r.when)) v.when = r.when; else errors.push('Pick when the command works: always, only while live, or only while offline.');
    }
    if (r.expiresAt != null && r.expiresAt !== '') {
        const t = Date.parse(String(r.expiresAt));
        if (!Number.isFinite(t)) errors.push('The end date is not a date.');
        else if (t <= now) errors.push('The end date has to be in the future.');
        else v.expiresAt = new Date(t).toISOString();
    }
    if (r.onExpiry != null && r.onExpiry !== '') {
        if (ON_EXPIRY.includes(r.onExpiry)) v.onExpiry = r.onExpiry; else errors.push('At the end date the command is either switched off or deleted.');
    }
    const c = r.crowd && typeof r.crowd === 'object' ? r.crowd : null;
    if (c && c.count != null && c.count !== '' && Number(c.count) !== 0) {
        const count = intIn(c.count, CROWD.count);
        const seconds = intIn(c.seconds ?? 60, CROWD.seconds);
        if (count == null) errors.push(`"Fires after" needs ${CROWD.count[0]} to ${CROWD.count[1]} different viewers (or 0 for off).`);
        else if (seconds == null) errors.push(`The crowd window is ${CROWD.seconds[0]} to ${CROWD.seconds[1]} seconds.`);
        else v.crowd = { count, seconds };
    }
    const isDefault = v.reply === 'plain' && v.when === 'any' && !v.expiresAt && v.crowd.count === 0;
    return { ok: errors.length === 0, errors, value: isDefault ? null : v };
}

export function parseOptions(text) {
    let raw = null;
    if (text && typeof text === 'object') raw = text;
    else if (text) { try { raw = JSON.parse(String(text)); } catch { raw = null; } }
    const v = { reply: DEFAULTS.reply, when: DEFAULTS.when, expiresAt: null, onExpiry: DEFAULTS.onExpiry, crowd: { ...DEFAULTS.crowd } };
    if (!raw || typeof raw !== 'object') return v;
    if (REPLY_STYLES.includes(raw.reply)) v.reply = raw.reply;
    if (WHEN.includes(raw.when)) v.when = raw.when;
    if (raw.expiresAt && Number.isFinite(Date.parse(raw.expiresAt))) v.expiresAt = new Date(Date.parse(raw.expiresAt)).toISOString();
    if (ON_EXPIRY.includes(raw.onExpiry)) v.onExpiry = raw.onExpiry;
    const count = intIn(raw.crowd?.count, CROWD.count); const seconds = intIn(raw.crowd?.seconds, CROWD.seconds);
    if (count != null && seconds != null) v.crowd = { count, seconds };
    return v;
}

export const optionsText = (value) => (value ? JSON.stringify(value) : null);
export const isExpired = (opts, now = Date.now()) => !!(opts?.expiresAt && Date.parse(opts.expiresAt) <= now);
export function whenAllows(opts, live) {
    if (!opts || opts.when === 'any' || live == null) return true;
    return opts.when === 'live' ? live === true : live === false;
}

export function styleText(style, text, username) {
    const t = String(text ?? '');
    if (style !== 'mention' && style !== 'whisper' && style !== 'reply') return t;
    const name = String(username || '').replace(/^@/, '');
    if (!name || new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(t)) return t;
    return `@${name} ${t}`;
}

/** "Fires after N viewers type it": memory only; a restart starts each count again. */
export function createCrowdGate({ now = () => Date.now(), maxKeys = 5000 } = {}) {
    const seen = new Map();   // key -> Map(userId -> at)
    return {
        hit(key, userId, crowd) {
            if (!crowd || !crowd.count) return true;
            const t = now();
            let m = seen.get(key);
            if (!m) { if (seen.size >= maxKeys) seen.clear(); m = new Map(); seen.set(key, m); }
            for (const [u, at] of m) if (t - at > crowd.seconds * 1000) m.delete(u);
            m.set(String(userId), t);
            if (m.size >= crowd.count) { seen.delete(key); return true; }
            return false;
        },
        waiting(key) { return seen.get(key)?.size || 0; },
        clear() { seen.clear(); },
    };
}

/** Plain words for the options, for chat confirmations and the page. */
export function describeOptions(o) {
    if (!o) return '';
    const parts = [];
    if (o.reply && o.reply !== 'plain') parts.push({ reply: 'answers as a reply', mention: 'answers with an @mention', whisper: 'answers in a whisper' }[o.reply]);
    if (o.when === 'live') parts.push('only while live'); else if (o.when === 'offline') parts.push('only while offline');
    if (o.expiresAt) parts.push(`${o.onExpiry === 'delete' ? 'deleted' : 'switched off'} after ${o.expiresAt.slice(0, 10)}`);
    if (o.crowd?.count) parts.push(`fires after ${o.crowd.count} viewers type it within ${o.crowd.seconds} s`);
    return parts.join(', ');
}

export default { cleanOptions, parseOptions, optionsText, isExpired, whenAllows, createCrowdGate, styleText, describeOptions, REPLY_STYLES, WHEN, ON_EXPIRY, CROWD, DEFAULTS };
