/*
 * The bot's own settings in a server backup: reading them, pointing them at roles and channels that were made again, and
 * writing them back. Which tables, and what is special about each, is in core/backup-tables.js. What a restore never undoes
 * (deletions, blocks) is in core/backup-guards.js. The database is passed in.
 */
import { SETTINGS, isLive, isNever } from './backup-tables.js';
import { addToGuard, deletedSince, ownColumns, namesMembers, withoutNames } from './backup-guards.js';

export const SETTINGS_TABLES = Object.freeze(Object.keys(SETTINGS));

const SNOWFLAKE = /\b\d{17,20}\b/g;
const q = (name) => `\`${name}\``;
const equals = (columns) => columns.map((c) => `${q(c)} = ?`);

/** Exact ids inside a string (also in JSON): the old id becomes the one of the role or channel that was made again. */
export function remapValue(v, remap) {
    return typeof v === 'string' && remap.size ? v.replace(SNOWFLAKE, (m) => remap.get(m) ?? m) : v;
}

const ISO = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(\.\d+)?Z$/;
export function sqlValue(v) {
    if (v === undefined) return null;
    if (v !== null && typeof v === 'object') return JSON.stringify(v);
    if (typeof v === 'string' && ISO.test(v)) { const m = v.match(ISO); return `${m[1]} ${m[2]}`; }
    return v;
}

/** This server's rows of one table, without the columns that belong in no backup. */
export async function readSettings(db, guildId, table) {
    const s = SETTINGS[table] || {};
    const [parent, id] = s.of?.split('.') || [];
    const [rows] = parent
        ? await db.query(`SELECT c.* FROM ${q(table)} c JOIN ${q(parent)} p ON p.${q(id)} = c.${q(s.by)} WHERE p.guild_id = ?`, [String(guildId)])
        : await db.query(`SELECT * FROM ${q(table)} WHERE guild_id = ?${s.where ? ` AND ${s.where}` : ''}`, [String(guildId)]);
    return s.never ? rows.map((row) => Object.fromEntries(Object.entries(row).filter(([c]) => !isNever(table, c)))) : rows;
}

/** The rows of everything that protects the server (`guard`), as they are now: { table: rows }. */
export async function readGuards(db, guildId) {
    const out = {};
    for (const table of SETTINGS_TABLES.filter((t) => SETTINGS[t].guard)) {
        out[table] = await readSettings(db, guildId, table).catch((err) => { if (err.code === 'ER_NO_SUCH_TABLE') return []; throw err; });
    }
    return out;
}

/** A table's columns and primary key in this database; null when the table is not there. */
async function shapeOf(db, table) {
    const [rows] = await db.query('SELECT COLUMN_NAME, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    const key = rows.filter((r) => r.COLUMN_KEY === 'PRI').map((r) => r.COLUMN_NAME);
    return key.length ? { columns: new Set(rows.map((r) => r.COLUMN_NAME)), key } : null;
}

/**
 * Point the server's rows of one table at the roles and channels that were made again, in every column, also in rows
 * that are newer than the backup.
 * @param {Map<string, string>} remap  old id -> new id
 * @returns {Promise<{ changed: number, stuck: number }>} stuck: rows that still name the old id
 */
export async function followIds(db, guildId, table, remap) {
    const out = { changed: 0, stuck: 0 };
    const shape = remap.size ? await shapeOf(db, table) : null;
    if (!shape) return out;
    for (const row of await readSettings(db, guildId, table)) {
        const set = Object.keys(row).filter((c) => c !== 'guild_id' && remapValue(row[c], remap) !== row[c]);
        if (!set.length) continue;
        try {
            await db.query(`UPDATE ${q(table)} SET ${equals(set).join(', ')} WHERE ${equals(shape.key).join(' AND ')}`,
                [...set.map((c) => remapValue(row[c], remap)), ...shape.key.map((c) => row[c])]);
            out.changed++;
        } catch (err) {
            // The new id has a row of its own already, or records hang on this one (the history of a question channel).
            if (!['ER_DUP_ENTRY', 'ER_ROW_IS_REFERENCED_2'].includes(err.code)) throw err;
            out.stuck++;
        }
    }
    return out;
}

/**
 * Write a backup's rows of one table back, in one transaction. Rows are added or changed, and rows the backup does not
 * have stay; with `replace` those are removed. What the bot keeps up to date itself stays as it is on a row that is still
 * there, and a row id that now belongs to another server is never touched.
 * @param {{ replace?: boolean, remap?: Map<string, string>, now?: Date, backupId?: number, broughtBack?: number, exists?: (id: string) => boolean }} [opts]
 *        backupId, broughtBack: for the members' own rows, which backup this is and when they were last brought back (ms).
 *        exists: is this role or channel on the server?
 * @returns {Promise<{ rows: number, ignored: string[], orphans: number, own?: 'left'|'back' } | { skipped: string }>}
 *          ignored: columns this database does not have. orphans: rows whose panel, form or deck is not there. own: whether
 *          the members' own rows were left as they are or brought back.
 */
export async function restoreSettings(pool, guildId, table, rows, { replace = false, remap = new Map(), now = new Date(), backupId = null, broughtBack = 0, exists } = {}) {
    const s = SETTINGS[table];
    if (!s) return { skipped: `unknown table ${String(table).slice(0, 64)}` };
    const shape = await shapeOf(pool, table);
    const owner = s.by || 'guild_id';
    if (!shape?.columns.has(owner)) return { skipped: `${table} is not in this database` };
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const own = ownColumns(table);
        if (own.length || namesMembers(table)) {
            const { purgedAt, gone } = await deletedSince(conn, guildId, backupId);
            if (own.length && purgedAt <= broughtBack) { await conn.commit(); return { rows: 0, ignored: [], orphans: 0, own: 'left' }; }
            rows = rows.filter((row) => !own.some((c) => gone.has(String(row[c])))).map((row) => withoutNames(table, row, gone));
        }
        let parents = null;
        if (s.of) {
            const [parent, id] = s.of.split('.');
            const [ids] = await conn.query(`SELECT ${q(id)} AS id FROM ${q(parent)} WHERE guild_id = ?`, [String(guildId)]);
            parents = new Set(ids.map((r) => String(r.id)));
        }
        const ignored = new Set();
        let wanted = [];
        let orphans = 0;
        for (const row of rows) {
            if (s.notPast && !(new Date(row[s.notPast]) > now)) continue;
            if (parents && !parents.has(String(row[owner]))) { orphans++; continue; }
            const out = {};
            for (const [c, v] of Object.entries(row)) {
                if (isNever(table, c)) continue;
                if (shape.columns.has(c)) out[c] = sqlValue(remapValue(v, remap));
                else ignored.add(String(c).slice(0, 64));
            }
            if (!s.of) out.guild_id = String(guildId);
            wanted.push(out);
        }

        if (s.guard || own.length) {
            wanted = addToGuard(table, await readSettings(conn, guildId, table), wanted, exists).rows;
        } else if (replace && !s.update) {
            const idOf = (row) => shape.key.map((c) => String(row[c])).join('\n');
            const keep = new Set(wanted.map(idOf));
            for (const row of await readSettings(conn, guildId, table)) {
                if (!keep.has(idOf(row))) await conn.query(`DELETE FROM ${q(table)} WHERE ${equals(shape.key).join(' AND ')}`, shape.key.map((c) => row[c]));
            }
        }

        for (const row of wanted) {
            const cols = Object.keys(row);
            const set = cols.filter((c) => c !== owner && !shape.key.includes(c) && !isLive(table, c));
            if (s.update) {
                if (set.length) await conn.query(`UPDATE ${q(table)} SET ${equals(set).join(', ')} WHERE ${equals(shape.key).join(' AND ')} AND guild_id = ?`,
                    [...set.map((c) => row[c]), ...shape.key.map((c) => row[c]), String(guildId)]);
                continue;
            }
            const added = { ...row };
            if (s.now && row[s.now]) added[s.now] = sqlValue(now.toISOString());
            if (s.off) added[s.off] = 0;
            const update = set.map((c) => `${q(c)} = IF(${q(owner)} = VALUES(${q(owner)}), VALUES(${q(c)}), ${q(c)})`);
            await conn.query(`INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
                + ` ON DUPLICATE KEY UPDATE ${update.join(', ') || `${q(owner)} = ${q(owner)}`}`, cols.map((c) => added[c]));
        }
        await conn.commit();
        return { rows: wanted.length, ignored: [...ignored], orphans, ...(own.length ? { own: 'back' } : {}) };
    } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
    } finally { conn.release(); }
}

/** The server's role panels that hand out one of these roles or stand in one of these channels: [{ id, name }]. */
export async function panelsNaming(db, guildId, ids) {
    if (!ids.length) return [];
    const some = ids.map(() => '?').join(', ');
    const [rows] = await db.query(
        `SELECT DISTINCT p.id, p.panel_name AS name FROM reaction_role_panels p JOIN reaction_role_mappings m ON m.panel_id = p.id
          WHERE p.guild_id = ? AND (m.role_id IN (${some}) OR p.channel_id IN (${some})) ORDER BY p.id`, [String(guildId), ...ids, ...ids]);
    return rows;
}
