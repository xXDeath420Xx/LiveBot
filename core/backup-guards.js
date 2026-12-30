/*
 * What restoring a backup never undoes, whatever the backup says. core/backup-settings.js asks it when it writes the bot's
 * settings, core/backup-restore.js for the server itself and for the preview. The database is passed in.
 *
 * Deletions: the members' own rows (birthdays, reminders) come back only when everything kept for the server was deleted
 * after the backup was made (guilds.data_purged_at, 30 days after the bot left), and only once. Nothing comes back of
 * somebody who had their data deleted since, also not their roles, and not who they are in a row that stays (a streamer of
 * the server comes back without the member it was linked to). The record of that is the "delete" row of
 * privacy_actions_log: it has to outlive every backup, so that table has no retention rule.
 *
 * Blocks: a guard (core/backup-tables.js) is only added to, and whoever is muted, in quarantine, not verified yet, or shut
 * out of a channel stays so.
 */
import { SETTINGS } from './backup-tables.js';
import { DELETE_PLAN, ANONYMISE_PLAN } from './privacy-tables.js';

const words = (text) => (text || '').split(/\s+/).filter(Boolean);
const capital = (text) => text[0].toUpperCase() + text.slice(1);

/** For a table with the members' own rows: the columns that say whose a row is. Empty for every other table. */
export const ownColumns = (table) => DELETE_PLAN.filter((step) => step.table === table).map((step) => step.column);

/** Does /privacy delete take a member out of rows of this table, and leave the rows? */
export const namesMembers = (table) => ANONYMISE_PLAN.some((step) => step.table === table);
const namedIn = (table, row, gone) => ANONYMISE_PLAN.filter((step) => step.table === table && gone.has(String(row[step.column])));

/** A row of a backup without the columns that name somebody in `gone`: the row that is there now keeps its own. */
export function withoutNames(table, row, gone) {
    const out = new Set(namedIn(table, row, gone).flatMap((step) => step.set));
    return out.size ? Object.fromEntries(Object.entries(row).filter(([column]) => !out.has(column))) : row;
}

// ── deletions ──────────────────────────────────────────────────────────────────────────────────

/**
 * What was deleted after a backup was made.
 * @returns {Promise<{ purgedAt: number, gone: Set<string> }>}  purgedAt: when everything kept for the server was deleted, in
 *          ms; 0 when it was not. gone: people who had their data deleted
 */
export async function deletedSince(db, guildId, backupId) {
    const [[purge]] = await db.query(
        `SELECT UNIX_TIMESTAMP(g.data_purged_at) AS s FROM server_backups b JOIN guilds g ON g.guild_id = b.guild_id
          WHERE b.id = ? AND b.guild_id = ? AND g.data_purged_at > b.created_at`, [backupId, String(guildId)]);
    // A backup of a big server takes minutes: it may have read somebody's rows just before they were deleted.
    const [people] = await db.query(
        `SELECT DISTINCT l.user_id AS id FROM server_backups b JOIN privacy_actions_log l ON l.action_type = 'delete' AND l.timestamp > b.created_at - INTERVAL 10 MINUTE
          WHERE b.id = ? AND b.guild_id = ?`, [backupId, String(guildId)]);
    return { purgedAt: Number(purge?.s || 0) * 1000, gone: new Set(people.map((r) => String(r.id))) };
}

/**
 * Take out of a backup what does not come back.
 * @param {object} norm  the backup as normalizeSnapshot() in core/backup-restore.js gives it; changed in place
 * @param {{ purgedAt: number, gone: Set<string> }} since  from deletedSince()
 * @param {Record<string, number>} [broughtBack]  tables with members' own rows that a restore brought back already, and when
 * @returns {string[]} what the preview says about it
 */
export function leaveOut(norm, { purgedAt, gone }, broughtBack = {}) {
    const people = new Set(norm.members.map((m) => m.id).filter((id) => gone.has(id)));
    norm.members = norm.members.filter((m) => !gone.has(m.id));
    const stay = [];
    const back = [];
    norm.botConfig = norm.botConfig && { ...norm.botConfig };
    for (const [table, rows] of Object.entries(norm.botConfig || {})) {
        const { own } = SETTINGS[table] || {};
        if (!rows?.length) continue;
        if (!own) {
            if (!gone.size || !namesMembers(table)) continue;
            for (const row of rows) for (const step of namedIn(table, row, gone)) people.add(String(row[step.column]));
            norm.botConfig[table] = rows.map((row) => withoutNames(table, row, gone));
            continue;
        }
        if (purgedAt <= (broughtBack[table] || 0)) { stay.push(own); delete norm.botConfig[table]; continue; }
        const whose = (row) => ownColumns(table).map((c) => String(row[c])).filter((id) => gone.has(id));
        rows.flatMap(whose).forEach((id) => people.add(id));
        norm.botConfig[table] = rows.filter((row) => !whose(row).length);
        back.push(`${norm.botConfig[table].length} ${own}`);
    }
    return [
        ...(stay.length ? [capital(`${stay.join(' and ')} stay as the members have them now.`)] : []),
        ...(back.length ? [`Everything kept for this server was deleted after the backup was made, so ${back.join(' and ')} come back too.`] : []),
        ...(people.size ? [`${people.size === 1 ? '1 person' : `${people.size} people`} had their data deleted since the backup was made. What it has of them is left out.`] : []),
    ];
}

/**
 * A restore keeps everybody's roles and nickname for up to 90 days, for people who rejoin (guild_settings.backup_restore_data).
 * It is one list per server, so /privacy delete takes the member out of it here.
 * @returns {Promise<number>} in how many lists the member was
 */
export async function forgetRejoinRoles(db, userId) {
    const [rows] = await db.query('SELECT guild_id, backup_restore_data AS list FROM guild_settings WHERE backup_restore_data LIKE ?', [`%"${userId}"%`]);
    for (const { guild_id: guildId, list } of rows) {
        await db.query('UPDATE guild_settings SET backup_restore_data = ? WHERE guild_id = ?', [JSON.stringify(JSON.parse(list).filter((m) => m.userId !== userId)), guildId]);
    }
    return rows.length;
}

// ── blocks ─────────────────────────────────────────────────────────────────────────────────────

/**
 * Who and what is held back at this moment.
 * @param {Record<string, object[]>} guards  from readGuards() in core/backup-settings.js
 * @returns {Promise<{ people: Set<string>, role: string|null, ids: Set<string>, locked: Set<string> }>}  the people in
 *          quarantine and its role; the roles and channels that hold somebody back; the channels that are locked
 */
export async function heldBack(db, guildId, guards) {
    const ids = async (sql) => new Set((await db.query(sql, [String(guildId)]))[0].map((r) => String(r.id)));
    const named = Object.entries(guards).flatMap(([table, rows]) => words(SETTINGS[table].holds).flatMap((c) => rows.map((r) => r[c])));
    return {
        people: await ids('SELECT user_id AS id FROM quarantined_users WHERE guild_id = ?'),
        role: guards.quarantine_config?.[0]?.quarantine_role_id || null,
        ids: new Set(named.filter(Boolean).map(String)),
        locked: await ids('SELECT channel_id AS id FROM lockdowns WHERE guild_id = ?'),
    };
}

/** Does this entry do anything? A filter can be switched off, or marked as removed so that its template does not add it again. */
const inForce = (row) => Number(row.enabled ?? 1) !== 0 && !row.removed_at;

/** Which row of now each row of the backup is: the one with its id, else the one about the same thing. */
function twinsOf(now, saved, about) {
    const of = new Map();
    const taken = new Set();
    for (const key of [(r) => (r.id === undefined ? null : `${r.id}`), (r) => about.map((c) => String(r[c]).toLowerCase()).join('\n')]) {
        const free = new Map(now.filter((r) => !taken.has(r)).map((r) => [key(r), r]));
        for (const row of saved) {
            const twin = of.has(row) || key(row) === null ? null : free.get(key(row));
            if (twin && !taken.has(twin)) { of.set(row, twin); taken.add(twin); }
        }
    }
    return { of, taken };
}

const parsed = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };

/** Read or write a column, or with column.key one value in its JSON. */
const read = (row, path) => { const [column, key] = path.split('.'); const v = parsed(row?.[column]); return key ? v?.[key] : v; };
const write = (row, path, value) => { const [column, key] = path.split('.'); row[column] = JSON.stringify(key ? { ...parsed(row[column]), [key]: value } : value); };

/** Add to a list in the backup's row what the row of now has more in it. */
function joinLists(row, twin, path) {
    const list = (r) => { const v = read(r, path); return Array.isArray(v) ? v : []; };
    const lacks = (items) => { const has = new Set(items.map((x) => String(x).toLowerCase())); return (x) => !has.has(String(x).toLowerCase()); };
    const saved = list(row), now = list(twin);
    const newer = now.filter(lacks(saved));
    if (newer.length) write(row, path, [...saved, ...newer]);
    return { added: saved.filter(lacks(now)).length, newer: newer.length };
}

/**
 * What a restore makes of a guard, or of the members' own rows: the backup is added to what is there, and nothing is lifted.
 * @param {string} table
 * @param {object[]} now  the rows as they are
 * @param {object[]} saved  the backup's
 * @param {(id: string) => boolean} [exists]  is this role or channel on the server?
 * @returns {{ rows: object[], added: number, newer: number, staysOn: boolean }}  the rows to write; how many entries come
 *          back; how many stay that the backup does not have; whether something stays on that the backup has off
 */
export function addToGuard(table, now, saved, exists = () => true) {
    const s = SETTINGS[table];
    const about = words(s.entries || s.about);
    const { of, taken } = twinsOf(now, saved, about);
    const rows = [];
    let added = 0;
    let staysOn = false;
    let newer = about.length ? now.filter((r) => !taken.has(r) && inForce(r)).length : 0;
    for (const row of saved) {
        const twin = of.get(row);
        if (s.entries && twin && (inForce(twin) || !inForce(row))) continue;
        const out = { ...row, ...(twin?.id !== undefined ? { id: twin.id } : {}) };
        if (about.length && (s.entries || !twin) && inForce(row)) added++;
        for (const path of words(s.lists)) { const l = joinLists(out, twin, path); added += l.added; newer += l.newer; }
        if (twin && !s.entries) {
            for (const c of Object.keys(out)) {
                const lifts = /(^|_)enabled$/.test(c) ? Number(twin[c]) === 1 && Number(out[c]) !== 1 : out[c] === 'off' && twin[c] && twin[c] !== 'off';
                if (lifts) { out[c] = twin[c]; staysOn = true; }
            }
            for (const c of words(s.holds)) if (twin[c] && exists(String(twin[c]))) out[c] = twin[c];
            for (const path of words(s.live)) if (path.includes('.') && read(twin, path) != null) write(out, path, read(twin, path));
        }
        rows.push(out);
    }
    return { rows, added, newer, staysOn };
}

/** What the preview says about the guards: what the backup adds, and what stays that it does not have. */
export function guardLines(guards, botConfig, exists) {
    const lines = [];
    const on = [];
    for (const [table, now] of Object.entries(guards)) {
        if (!botConfig[table]?.length) continue;
        const { guard } = SETTINGS[table];
        const { added, newer, staysOn } = addToGuard(table, now, botConfig[table], exists);
        const parts = [
            ...(added ? [added === 1 ? '1 entry is added from the backup' : `${added} entries are added from the backup`] : []),
            ...(newer ? [newer === 1 ? '1 newer one stays' : `${newer} newer ones stay`] : []),
        ];
        if (parts.length) lines.push(capital(`${guard}: ${parts.join(', ')}.`));
        if (staysOn) on.push(guard);
    }
    if (on.length) lines.push(`On now but off in the backup, so ${on.length === 1 ? 'it stays' : 'they stay'} on: ${on.join(', ')}.`);
    return lines;
}
