/**
 * Levels from another bot (29 December 2026): "Levels from another bot" on the Leveling page.
 *
 * The list comes from the admin, pasted or picked as a file; the bot never fetches one. MEE6's terms of use allow no automated program to
 * read its pages (https://mee6.xyz/terms.pdf, 20 February 2023), so the page links to the data of the server's own board, which the admin
 * opens and copies. The same box takes a plain list, one member per line, for any other bot.
 *
 *   readList(text, ...)      the members and numbers in it, or why it cannot be used
 *   planImport(...)          who gets which level; pure
 *   importLevels(guild, ...) both on the server's own data; with `save` it is written. The preview and the save are the same call.
 *
 * Levels only go up unless the admin chose to replace them. Nobody is told: there is no level-up post for a level that was brought over, it is
 * not XP of this week or month (core/level-periods.js), and reward roles are given with "Give to everyone who qualifies". Only members who are
 * in the server are kept; the rest of the list is dropped.
 */
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { everyone } from './all-members.js';
import { takeXp } from './level-periods.js';
import { recurveMembers } from './leveling-settings.js';
import { normalizeCurve, totalXp, levelFromTotal, xpForLevel } from './xp-curve.js';

/** What stays as it was at the other bot: 'both' takes MEE6's curve over for the whole server. */
export const KEEP = Object.freeze(['level', 'xp', 'both']);
/** The most a member can have (user_levels.xp is an INT; the Leveling page's own ceiling). */
const MAX_TOTAL = 2_000_000_000, MAX_LEVEL = 1000;
/** Members on one page of MEE6's board, the most it gives. */
export const MEE6_PAGE = 1000;
export const mee6BoardUrl = (guildId, page = 0) => `https://mee6.xyz/api/plugins/levels/leaderboard/${guildId}?limit=${MEE6_PAGE}&page=${page}`;

export const PROBLEMS = Object.freeze({
    empty: 'Paste a list or pick a file first.',
    private: 'MEE6 says this board is private. In MEE6\'s dashboard, open Leaderboard and switch on "Make my server\'s leaderboard public", then open the link again. You can switch it off afterwards.',
    none: 'MEE6 answered with an error instead of a board. Check on MEE6\'s dashboard that Levels is on for this server.',
    server: 'That list is from another server.',
    cut: 'The data is cut off somewhere. Select everything on that page (Ctrl+A), copy it and paste it again.',
    nothing: 'No line with a member and a number was found. Write one member per line: an ID, a mention or a username, and then the number.',
    noXp: 'This list has levels but no XP, so only the level can stay the same.',
    noLevel: 'This list has XP but no levels, so only the XP can stay the same.',
    members: 'Discord did not send the member list just now. Try again in a minute.',
});

const ID = /^\d{15,20}$/;
const pick = (o, keys) => keys.map((k) => o[k]).find((v) => v !== undefined && v !== null && v !== '');
/** 1204, '1204', '1,204' and '1.204' -> 1204; anything else null. */
function whole(v) {
    const text = String(v ?? '').trim();
    const n = /^\d{1,3}([.,\s]\d{3})+$/.test(text) && typeof v !== 'number' ? Number(text.replace(/\D/g, '')) : text === '' ? NaN : Number(text);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Every JSON value in a text, also when several were pasted one after another. `cut`: the last one has no end. */
function jsonIn(text) {
    const safe = text.replace(/([:[,]\s*)(\d{17,20})(?=\s*[,}\]])/g, '$1"$2"');   // an ID written as a number would lose its last digits
    const found = [];
    for (let i = 0; i < safe.length; i++) {
        if (safe[i] !== '{' && safe[i] !== '[') continue;
        let depth = 0, quoted = false, end = -1;
        for (let j = i; j < safe.length; j++) {
            const c = safe[j];
            if (quoted) { if (c === '\\') j++; else if (c === '"') quoted = false; } else if (c === '"') quoted = true;
            else if (c === '{' || c === '[') depth++;
            else if ((c === '}' || c === ']') && --depth === 0) { end = j; break; }
        }
        if (end < 0) return { found, cut: true };
        try { found.push(JSON.parse(safe.slice(i, end + 1))); } catch { return { found, cut: found.length > 0 }; }
        i = end;
    }
    return { found, cut: false };
}

const listsIn = (doc) => (Array.isArray(doc) ? [doc] : Object.values(doc ?? {}).filter(Array.isArray)).filter((a) => a.some((x) => x && typeof x === 'object' && !Array.isArray(x)));
function entryOf(o) {
    const inside = Array.isArray(o.detailed_xp) ? o.detailed_xp : [];   // MEE6: XP inside the level, XP the level needs, total
    return {
        id: String(pick(o, ['id', 'user_id', 'userId', 'userID', 'discord_id', 'member_id']) ?? o.user?.id ?? ''),
        name: String(pick(o, ['username', 'name', 'tag']) ?? o.user?.username ?? ''),
        xp: whole(pick(o, ['xp', 'total_xp', 'totalXp', 'totalXP', 'exp', 'experience'])), level: whole(pick(o, ['level', 'lvl'])),
        share: inside[1] > 0 ? Math.min(1, inside[0] / inside[1]) : 0,
    };
}

const COLUMN = { id: /^(user|discord|member)?[\s_-]*id$/i, name: /^(user[\s_-]*name|user|name|tag|member)$/i, xp: /^(total[\s_-]*)?(xp|exp|experience)$/i, level: /^(level|lvl)$/i };
const cells = (line, by) => [...line.matchAll(new RegExp(`(?:^|${by})(?:\\s*"((?:[^"]|"")*)"\\s*|([^${by}]*))`, 'g'))].map((m) => (m[1] ?? m[2] ?? '').replace(/""/g, '"').trim());

/** "juniper.vale 25", "<@100000000000000001>, 12,400 XP", "3. @rowan: level 7": who it is about, the last number, and its unit if there is one. */
function partsOf(line) {
    // An ID and then columns, without a heading: "100000000000000001,7,1200". Elsewhere a comma before three digits means thousands.
    const columns = /^(\d{15,20})([,;\t])(?:.*\2)?\s*(\d+)$/.exec(line);
    if (columns) return { who: columns[1], value: Number(columns[3]), unit: '' };
    const m = /^(.*?)[\s,;:|]+(level|lvl\.?|xp)?[\s:]*(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(level|lvl\.?|xp)?$/i.exec(line);
    return m && { who: m[1], value: whole(m[3]), unit: m[2] || m[4] || '' };
}

function linesIn(text, numbers) {
    const entries = [], unread = [];
    const lines = text.split(/\r?\n/).map((l, i) => [l.trim(), i + 1]).filter(([l]) => l);
    const by = ['\t', ';', ','].find((d) => lines[0]?.[0].includes(d));
    const head = by ? cells(lines[0][0], by).map((c) => Object.keys(COLUMN).find((k) => COLUMN[k].test(c))) : [];
    if (head.includes('id') || head.includes('name')) {
        for (const [line, at] of lines.slice(1)) {
            const row = {}; cells(line, by).forEach((c, i) => { if (head[i]) row[head[i]] ??= c; });
            const e = { id: row.id?.replace(/\D/g, '') ?? '', name: (row.name ?? '').replace(/^@/, ''), xp: whole(row.xp), level: whole(row.level), share: 0 };
            if ((ID.test(e.id) || e.name) && (e.xp !== null || e.level !== null)) entries.push(e); else unread.push({ at, line });
        }
        return { entries, unread };
    }
    for (const [line, at] of lines) {
        const { who, value, unit } = partsOf(line) ?? { who: '' };
        const id = /(?<!\d)(\d{15,20})(?!\d)/.exec(who)?.[1] ?? '';
        const name = id ? '' : who.replace(/^\d+[.)]\s+/, '').replace(/^@/, '').replace(/[\s,;:|]+$/, '');
        if (!(id || name) || /^(level|lvl\.?|xp)$/i.test(name)) { unread.push({ at, line }); continue; }
        const isXp = unit ? /xp/i.test(unit) : numbers === 'xp';
        entries.push({ id, name, xp: isXp ? value : null, level: isXp ? null : value, share: 0 });
    }
    return { entries, unread };
}

/**
 * @param {string} text  data of a board (JSON, also several pages after one another) or one member per line
 * @param {{ guildId: string, numbers?: 'level'|'xp' }} opts  numbers: what a bare number in a plain list is
 * @returns {{ problem?: keyof PROBLEMS, entries?: { id: string, name: string, xp: number|null, level: number|null, share: number }[],
 *          unread?: { at: number, line: string }[], mee6?: boolean, nextPage?: number|null }}
 *          share: how far into the level, 0 to 1; nextPage: the page of MEE6's board that seems to be missing
 */
export function readList(text, { guildId, numbers = 'level' }) {
    const body = String(text ?? '').replace(/^\uFEFF/, '').trim();
    if (!body) return { problem: 'empty' };
    const { found, cut } = /[[{]\s*["{[\]]/.test(body) ? jsonIn(body) : { found: [], cut: false };
    if (found.length || cut) {
        if (cut) return { problem: 'cut' };
        const entries = [], pages = new Map();
        for (const doc of found) {
            const list = listsIn(doc).find((a) => a.some((x) => pick(x ?? {}, ['id', 'user_id', 'userId', 'userID', 'discord_id', 'member_id']) ?? x?.user?.id)) ?? [];
            const status = Number(doc?.status_code ?? doc?.status ?? 0);
            if (!list.length && (status >= 400 || doc?.error)) return { problem: status === 401 || status === 403 ? 'private' : 'none' };
            const from = doc?.guild?.id ?? list.find((x) => x?.guild_id)?.guild_id;
            if (from && String(from) !== String(guildId)) return { problem: 'server' };
            if (Array.isArray(doc?.players)) pages.set(Number(doc.page) || 0, doc.players.length);
            entries.push(...list.filter((x) => x && typeof x === 'object').map(entryOf).filter((e) => ID.test(e.id) && (e.xp !== null || e.level !== null)));
        }
        if (!entries.length) return { problem: 'nothing' };
        const last = pages.size ? Math.max(...pages.keys()) : 0;
        const missing = [...Array(last + 1).keys()].find((p) => pages.size && !pages.has(p));
        return { entries, unread: [], mee6: pages.size > 0, nextPage: missing ?? (pages.get(last) >= MEE6_PAGE ? last + 1 : null) };
    }
    const { entries, unread } = linesIn(body, numbers);
    return entries.length ? { entries, unread, mee6: false, nextPage: null } : { problem: 'nothing' };
}

/**
 * Who gets which level.
 * @param {object} p
 * @param {object[]} p.entries  from readList
 * @param {Map<string, object>} p.members  everybody in the server
 * @param {Map<string, { level: number, xp: number }>} p.current  the levels here
 * @param {string} p.from  the server's curve now   @param {'level'|'xp'|'both'} p.keep   @param {boolean} p.replace  also lower somebody
 * @returns {{ problem?: string, curve: string, rows: { id: string, before: object, after: object, change: 'up'|'down'|'same' }[],
 *          gone: number, unknown: string[], others: { up: number, down: number } }}
 *          before and after: { level, xp, total }; others: members not on the list whose level changes with the curve
 */
export function planImport({ entries, members, current, from, keep, replace }) {
    const curve = keep === 'both' ? 'mee6' : from;
    if (keep !== 'level' && entries.every((e) => e.xp === null)) return { problem: 'noXp' };
    if (keep === 'level' && entries.every((e) => e.level === null)) return { problem: 'noLevel' };
    const byName = new Map([...members].map(([id, m]) => [String(m.user?.username ?? '').toLowerCase(), id]));
    const here = (id) => { const has = current.get(id), level = Number(has?.level) || 0, xp = Number(has?.xp) || 0, total = totalXp(level, xp, from); return { was: { level, xp, total }, now: { ...levelFromTotal(total, curve), total } }; };
    const rows = new Map(), unknown = [];
    let gone = 0;
    for (const e of entries) {
        const id = e.id || byName.get(e.name.toLowerCase());
        const member = id ? members.get(id) : null;
        if (!member) { if (e.id) gone++; else unknown.push(e.name); continue; }
        if (member.user?.bot || (keep === 'level' ? e.level : e.xp) === null) continue;
        const level = Math.min(MAX_LEVEL, e.level ?? 0);
        const there = Math.min(MAX_TOTAL, keep === 'level' ? totalXp(level, Math.floor(e.share * xpForLevel(level + 1, curve)), curve) : e.xp);
        const { was, now } = here(id);
        const total = replace ? there : Math.max(now.total, there);
        rows.set(id, { id, before: was, after: { ...levelFromTotal(total, curve), total }, change: total > was.total ? 'up' : total < was.total ? 'down' : 'same' });
    }
    const others = { up: 0, down: 0 };
    if (curve !== from) for (const id of current.keys()) if (!rows.has(id)) { const { was, now } = here(id); if (now.level > was.level) others.up++; else if (now.level < was.level) others.down++; }
    return { curve, rows: [...rows.values()].sort((a, b) => b.after.total - a.after.total), gone, unknown, others };
}

/**
 * The preview, and with `save` the import itself.
 * @param {import('discord.js').Guild} guild
 * @param {string} text
 * @param {{ numbers?: 'level'|'xp', keep?: 'level'|'xp'|'both', replace?: boolean, save?: boolean }} opts
 */
export async function importLevels(guild, text, { numbers = 'level', keep = 'level', replace = false, save = false, refuse = null } = {}) {
    const g = String(guild.id), list = readList(text, { guildId: g, numbers });
    if (list.problem) return { problem: list.problem };
    const { members, complete } = await everyone(guild, { timeMs: 20_000, freshMs: 5 * 60_000 });
    if (!complete) return { problem: 'members' };
    const [levels] = await pool.execute('SELECT user_id, level, xp FROM user_levels WHERE guild_id = ?', [g]);
    const [[config]] = await pool.execute('SELECT xp_curve FROM level_config WHERE guild_id = ?', [g]);
    const from = normalizeCurve(config?.xp_curve);
    const plan = planImport({ entries: list.entries, members, current: new Map(levels.map((r) => [String(r.user_id), r])), from, keep, replace });
    if (plan.problem) return { problem: plan.problem };
    const refused = save && refuse ? await refuse(plan.rows) : null;
    if (refused) return { refused };
    if (save) await write(g, plan, from);
    return { ...plan, listed: list.entries.length, unread: list.unread, nextPage: list.nextPage, saved: save };
}

async function write(guildId, { rows, curve }, from) {
    if (curve !== from) {
        await recurveMembers(guildId, from, curve);
        await pool.execute(   // a server without a row keeps levels switched off
            'INSERT INTO level_config (guild_id, enabled, xp_curve) VALUES (?, 0, ?) ON DUPLICATE KEY UPDATE xp_curve = VALUES(xp_curve)', [guildId, curve]);
        configCache.invalidate('level_config', guildId);
    }
    const changed = rows.filter((r) => r.change !== 'same');
    for (let i = 0; i < changed.length; i += 500) {
        await pool.query('INSERT INTO user_levels (guild_id, user_id, xp, level) VALUES ? ON DUPLICATE KEY UPDATE xp = VALUES(xp), level = VALUES(level)',
            [changed.slice(i, i + 500).map((r) => [guildId, r.id, r.after.xp, r.after.level])]);
    }
    for (const r of changed) if (r.change === 'down') await takeXp(guildId, r.id, r.before.total - r.after.total);
}
