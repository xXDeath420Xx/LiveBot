/*
 * Shared pieces of the Nightbot and StreamElements parsers (Wave H, gap #24): an empty bundle, cleaned strings, a command
 * entry for the mapper, cron intervals, and loyalty rows keyed by login.
 *
 * Neither bot's export carries Twitch user ids, only names. Loyalty rows therefore carry { platform, login, name, points?,
 * watchMinutes? } and no id; apply.js (importViewersByLogin) matches them to viewer records CertiFried already has, and asks
 * Twitch for the ids of the rest (app token, GET /helix/users?login=), so the import never logs in to Nightbot or
 * StreamElements.
 */
import { slugKey } from './variables.js';

export const str = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
export const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
export const list = (v) => (Array.isArray(v) ? v : []);
export const MAX_ROWS = 50_000;
/** The longest reply that is kept; a chat message has 500 characters. */
export const REPLY_MAX = 2000;
export const LOGIN = /^[a-z0-9_]{1,25}$/;

export function emptyBundle(source, format) {
    return {
        source, format, version: null, name: null,
        commands: [], automations: [], timers: [], counters: [], quotes: [], rewards: [], moderation: null, hotkeys: [],
        integrations: [], obs: null, viewers: null, media: [], dropped: [], files: [], regulars: [], stripped: { fields: 0, values: 0 },
    };
}

/** "!name" for a command name, or null when it cannot be one. */
export function bang(name) {
    const n = str(name, 60).replace(/^[!]+/, '').toLowerCase();
    return n && !/\s/.test(n) ? `!${n}` : null;
}

/**
 * A command for the mapper (same shape as the Firebot parser's): one chat reply, with roles and cooldowns.
 * translate(text, ctx) → { text, unsupported, changes }. options: how it answers and when ({ reply, when }, the channel commands' own
 * options: services/certifried-bot/command-options.js). regulars: it was for the old bot's regulars and everyone above them.
 */
export function commandEntry({ sourceId, name, aliases = [], reply, enabled = true, roles = [], cooldown = {}, uses = null, notes = [], gaps = [], translate, platforms = undefined, updatedAt = null, options = null, regulars = false }) {
    const trig = bang(name);
    if (!trig) return null;
    const countKey = slugKey(`count_${trig.slice(1)}`);
    const whole = String(reply ?? '').trim();
    const t = translate(whole.slice(0, REPLY_MAX), { countKey });
    const text = str(t.text, REPLY_MAX);
    if (whole.length > REPLY_MAX) notes = [...notes, `Only the first ${REPLY_MAX} characters of its reply were taken over`];
    const counters = /\{sdb:incr:/.test(text) ? [{ sourceId: `count:${sourceId}`, name: `${trig} uses`, key: countKey, value: Math.max(0, Math.round(num(uses, 0))), gaps: [] }] : [];
    const entry = {
        sourceId: String(sourceId), name: trig, triggers: [...new Set([trig, ...aliases.map(bang).filter(Boolean)])],
        regex: false, anywhere: false, enabled: enabled !== false, updatedAt: updatedAt == null ? null : str(updatedAt, 40),
        cooldown: { global: Math.max(0, num(cooldown.global, 0)), user: Math.max(0, num(cooldown.user, 0)) }, roles,
        actions: text ? [{ type: 'chat.send', platform: 'event', text }] : [], gaps, notes: [...notes, ...t.changes], vars: t.unsupported, uses: uses == null ? null : num(uses, 0),
    };
    if (platforms) entry.platforms = platforms;
    if (options) entry.options = options;
    if (regulars) entry.regulars = true;
    return { entry, counters };
}

/**
 * Minutes between runs for a Nightbot cron interval ("*\/15 * * * *", "0 * * * *", "0 *\/2 * * *", "30 * * * *"), or null.
 */
export function cronMinutes(expr) {
    const p = String(expr ?? '').trim().split(/\s+/);
    if (p.length !== 5 || p.slice(2).some((x) => x !== '*')) return null;
    const [mi, h] = p;
    let m = mi.match(/^\*\/(\d{1,2})$/);
    if (m && h === '*') return Math.min(60, Math.max(1, Number(m[1])));
    if (/^\d{1,2}$/.test(mi) && h === '*') return 60;
    m = h.match(/^\*\/(\d{1,2})$/);
    if (/^\d{1,2}$/.test(mi) && m) return Math.min(1440, Math.max(1, Number(m[1]))) * 60;
    return null;
}

/** Merge loyalty rows by platform and login (points from one file, watch time from another). */
export function mergeLoyalty(rows) {
    const by = new Map();
    for (const r of rows) {
        const login = str(r.login, 40).replace(/^@/, '').toLowerCase();
        const platform = ['twitch', 'kick', 'youtube'].includes(r.platform) ? r.platform : 'twitch';
        if (!login || (platform !== 'youtube' && !LOGIN.test(login))) continue;
        const k = `${platform}:${login}`;
        const cur = by.get(k) || { platform, login, name: null };
        if (r.name && !cur.name) cur.name = str(r.name, 100);
        if (r.points != null && Number.isFinite(Number(r.points))) cur.points = Math.max(0, Math.round(Number(r.points)));
        if (r.watchMinutes != null && Number.isFinite(Number(r.watchMinutes))) cur.watchMinutes = Math.max(0, Math.round(Number(r.watchMinutes)));
        by.set(k, cur);
        if (by.size >= MAX_ROWS) break;
    }
    return [...by.values()];
}

/** viewers block of a bundle from login rows. */
export function loyaltyViewers(rows, notes = []) {
    const merged = mergeLoyalty(rows);
    if (!merged.length) return null;
    const fields = new Set(['login']);
    for (const r of merged) { if (r.points != null) fields.add('points'); if (r.watchMinutes != null) fields.add('watchMinutes'); }
    return { count: merged.length, fields: [...fields].sort(), rows: merged, settings: null, byLogin: true, notes };
}

/** A small CSV reader (quotes, CRLF). signs: what separates two cells; a table copied from a page has tabs, and commas in its texts. */
export function parseCsv(text, signs = ',;\t') {
    const rows = [];
    let row = [], cell = '', q = false;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) {
            if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
        } else if (c === '"' && !cell.trim()) { q = true; cell = ''; }   // only at the start of a cell: 5" is text
        else if (signs.includes(c)) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
            if (c === '\r' && s[i + 1] === '\n') i++;
            row.push(cell); cell = '';
            if (row.some((x) => x.trim())) rows.push(row);
            row = [];
            if (rows.length > MAX_ROWS) break;
        } else cell += c;
    }
    row.push(cell);
    if (row.some((x) => x.trim())) rows.push(row);
    return rows;
}

/** Does this text look like a loyalty CSV (a header with a name column and points or watch time)? */
export function looksLikeLoyaltyCsv(text) {
    const first = String(text ?? '').split(/\r?\n/, 1)[0].toLowerCase();
    return /(user|name|login)/.test(first) && /(point|watch|minute|hour)/.test(first) && /[,;\t]/.test(first);
}

/** Loyalty CSV → login rows. Columns by header: username / name / login, points, watch minutes (or hours). */
export function loyaltyCsvRows(text) {
    const rows = parseCsv(text);
    if (rows.length < 2) return [];
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const col = (re) => head.findIndex((h) => re.test(h));
    const ci = col(/^(user ?name|username|login|name|user|viewer)$/);
    const pi = col(/points?/);
    const mi = col(/watch|minutes?/);
    const hoursCol = mi >= 0 && /hour/.test(head[mi]);
    const plat = col(/^(platform|provider)$/);
    if (ci < 0) return [];
    return rows.slice(1).map((r) => ({
        platform: plat >= 0 ? String(r[plat] || '').trim().toLowerCase() : 'twitch',
        login: r[ci],
        points: pi >= 0 && r[pi] !== '' ? num(String(r[pi]).replace(/[, ]/g, ''), null) : null,
        watchMinutes: mi >= 0 && r[mi] !== '' ? (hoursCol ? num(r[mi], 0) * 60 : num(String(r[mi]).replace(/[, ]/g, ''), null)) : null,
    }));
}

export default { emptyBundle, commandEntry, cronMinutes, mergeLoyalty, loyaltyViewers, parseCsv, looksLikeLoyaltyCsv, loyaltyCsvRows, bang };
