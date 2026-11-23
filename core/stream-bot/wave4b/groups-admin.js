/*
 * Stream bot wave 4b: the Viewer groups page (/stream/bot/viewers/groups). Wave 4 made the groups (wave4/groups.js,
 * stream_bot_group_members, migration 484) for automations; this is the by-hand side.
 *
 *   parseCsv(text) → rows[][]                     RFC 4180: quotes, doubled quotes, commas and line breaks inside quotes
 *   csvCell(v)                                    one cell, quoted when needed; a leading = + - @ is prefixed with ' so a
 *                                                 spreadsheet never runs it as a formula
 *   importRows(rows, { group })                   → [{ group, platform, login }] from either "group,platform,login" (the
 *                                                 export's own columns, header optional) or one login per line for `group`
 *   createGroupsAdmin({ db, prefix, groups })
 *     overview(pid)                               the groups and how many are in each
 *     members(pid, group, { q, limit })           members, newest first, with an optional name search
 *     addByName(pid, group, name, { platform, by })  → { ok, added, viewer } only a viewer already seen on Twitch, Kick or
 *                                                 YouTube (a record exists); nobody new is invented
 *     remove(pid, group, viewerId) / rename(pid, from, to) / clear(pid, group)
 *     exportCsv(pid, group?) → text               import(pid, text, { group, by }) → { added, already, notFound[], errors[] }
 *
 * Group names follow wave4/groups.js (letters, numbers, space, _ . -, up to 40, stored lower case); 30 groups and 5000
 * members each. Import reads at most 5000 rows. Tested in tests/stream-bot-wave4b.test.js.
 */
import { GROUP_NAME, GROUP_LIMITS, cleanGroup } from '../wave4/groups.js';

export const IMPORT_MAX = 5000;
const PLATFORMS = ['twitch', 'kick', 'youtube'];

export function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const s = String(text ?? '').replace(/^﻿/, '');
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (quoted) {
            if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
            continue;
        }
        if (c === '"' && cell === '') { quoted = true; continue; }
        if (c === ',') { row.push(cell); cell = ''; continue; }
        if (c === '\r') continue;
        if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; if (rows.length > IMPORT_MAX + 1) break; continue; }
        cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

export function csvCell(v) {
    let t = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

const cleanLogin = (v) => String(v ?? '').trim().replace(/^@/, '').toLowerCase().slice(0, 100);

export function importRows(rows, { group = '' } = {}) {
    const out = [];
    if (!rows.length) return out;
    const head = rows[0].map((x) => String(x).trim().toLowerCase());
    const hasHeader = head.includes('login') || head.includes('group') || head.includes('name');
    const col = (n) => head.indexOf(n);
    const body = hasHeader ? rows.slice(1) : rows;
    const gi = hasHeader ? col('group') : (rows[0].length >= 3 ? 0 : -1);
    const pi = hasHeader ? col('platform') : (rows[0].length >= 3 ? 1 : (rows[0].length === 2 ? 0 : -1));
    const li = hasHeader ? (col('login') >= 0 ? col('login') : col('name')) : (rows[0].length >= 3 ? 2 : rows[0].length - 1);
    for (const r of body.slice(0, IMPORT_MAX)) {
        const g = cleanGroup(gi >= 0 && r[gi] ? r[gi] : group);
        const p = pi >= 0 ? String(r[pi] ?? '').trim().toLowerCase() : '';
        const login = cleanLogin(r[li]);
        if (!login) continue;
        out.push({ group: g, platform: PLATFORMS.includes(p) ? p : '', login });
    }
    return out;
}

export function createGroupsAdmin({ db, prefix = 'stream_bot_', groups } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];

    async function findViewer(pid, name, platform = '') {
        const login = cleanLogin(name);
        if (!login) return null;
        const params = [pid, login, login];
        let where = 'profile_id = ? AND (LOWER(login) = ? OR LOWER(display_name) = ?)';
        if (PLATFORMS.includes(platform)) { where += ' AND platform = ?'; params.push(platform); }
        const rows = await q(`SELECT id, platform, login, display_name FROM ${T('viewers')} WHERE ${where} ORDER BY (person_id IS NULL) DESC, last_seen_at DESC LIMIT 1`, params);
        return rows[0] || null;
    }

    return {
        available: () => groups.available(),
        overview: (pid) => groups.list(pid),
        async members(pid, group, { q: text = '', limit = 500 } = {}) {
            const n = Math.min(GROUP_LIMITS.members, Math.max(1, Math.round(Number(limit) || 500)));
            const params = [pid, group];
            let extra = '';
            const t = String(text || '').trim().replace(/^@/, '').slice(0, 100);
            if (t) { const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`; extra = ' AND (v.login LIKE ? OR v.display_name LIKE ?)'; params.push(like, like); }
            return (await q(`SELECT v.id, v.platform, v.login, v.display_name, m.added_at, m.added_by FROM ${T('group_members')} m JOIN ${T('viewers')} v ON v.id = m.viewer_id
                WHERE m.profile_id = ? AND m.group_name = ?${extra} ORDER BY m.added_at DESC, v.id DESC LIMIT ${n}`, params))
                .map((r) => ({ id: Number(r.id), platform: r.platform, login: r.login, name: r.display_name || r.login || 'viewer', addedAt: r.added_at, addedBy: r.added_by || null }));
        },
        async addByName(pid, group, name, { platform = '', by = null } = {}) {
            const g = cleanGroup(group);
            if (!GROUP_NAME.test(g)) return { ok: false, error: 'Group names use letters, numbers, spaces, _ . or -, up to 40.' };
            const v = await findViewer(pid, name, platform);
            if (!v) return { ok: false, error: `No viewer called ${cleanLogin(name).slice(0, 40) || 'that'} has been seen in your chat yet.` };
            const r = await groups.add(pid, g, Number(v.id), by);
            if (r.error) return { ok: false, error: r.error.replace(/^./, (c) => c.toUpperCase()) + '.' };
            return { ok: true, added: r.added, viewer: { id: Number(v.id), platform: v.platform, name: v.display_name || v.login } };
        },
        async remove(pid, group, viewerId) { return groups.remove(pid, cleanGroup(group), Number(viewerId)); },
        async clear(pid, group) { return groups.clear(pid, cleanGroup(group)); },
        async rename(pid, from, to) {
            const a = cleanGroup(from); const b = cleanGroup(to);
            if (!GROUP_NAME.test(b)) return { ok: false, error: 'Group names use letters, numbers, spaces, _ . or -, up to 40.' };
            if (a === b) return { ok: true, moved: 0 };
            // Members already in the new group stay once (INSERT IGNORE), then the old group goes.
            await q(`INSERT IGNORE INTO ${T('group_members')} (profile_id, group_name, viewer_id, added_by, added_at)
                SELECT profile_id, ?, viewer_id, added_by, added_at FROM ${T('group_members')} WHERE profile_id = ? AND group_name = ?`, [b, pid, a]);
            const r = await q(`DELETE FROM ${T('group_members')} WHERE profile_id = ? AND group_name = ?`, [pid, a]);
            return { ok: true, moved: r.affectedRows };
        },
        async exportCsv(pid, group = null) {
            const params = [pid];
            let where = 'm.profile_id = ?';
            if (group) { where += ' AND m.group_name = ?'; params.push(cleanGroup(group)); }
            const rows = await q(`SELECT m.group_name, v.platform, v.login, v.display_name, m.added_at, m.added_by FROM ${T('group_members')} m JOIN ${T('viewers')} v ON v.id = m.viewer_id
                WHERE ${where} ORDER BY m.group_name, v.platform, v.login LIMIT ${GROUP_LIMITS.groups * GROUP_LIMITS.members}`, params);
            const lines = ['group,platform,login,display_name,added_at,added_by'];
            for (const r of rows) lines.push([r.group_name, r.platform, r.login, r.display_name, r.added_at ? new Date(r.added_at).toISOString() : '', r.added_by].map(csvCell).join(','));
            return `${lines.join('\r\n')}\r\n`;
        },
        async import(pid, text, { group = '', by = 'CSV import' } = {}) {
            const items = importRows(parseCsv(text), { group });
            const out = { added: 0, already: 0, notFound: [], errors: [], read: items.length };
            if (!items.length) { out.errors.push('No logins found. Use the columns group, platform, login (like the export), or one login per line.'); return out; }
            for (const it of items) {
                if (!GROUP_NAME.test(it.group)) { if (out.errors.length < 20) out.errors.push(`${it.login}: no group (pick one, or add a group column).`); continue; }
                const v = await findViewer(pid, it.login, it.platform);
                if (!v) { if (out.notFound.length < 200) out.notFound.push(it.login); continue; }
                const r = await groups.add(pid, it.group, Number(v.id), by);
                if (r.error) { if (out.errors.length < 20) out.errors.push(`${it.login}: ${r.error}.`); if (/groups/.test(r.error)) break; continue; }
                if (r.added) out.added++; else out.already++;
            }
            return out;
        },
    };
}

export default { parseCsv, csvCell, importRows, createGroupsAdmin, IMPORT_MAX };
