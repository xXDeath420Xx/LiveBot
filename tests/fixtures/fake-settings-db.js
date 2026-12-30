/**
 * Tables in memory for core/backup-settings.js: it runs the few statements that module sends and keeps the rows as
 * MariaDB would (primary and unique keys, ON DUPLICATE KEY UPDATE, deletes that cascade, rollback).
 *
 *   const db = fakeSettingsDb({ tags: { key: ['id'], unique: [['guild_id', 'tag_name']], columns: ['use_count'], rows: [{ id: 1, ... }] } });
 *   db.rows('tags');  db.count                     // cascade: [['form_submissions', 'form_id']] on the parent
 *
 * What every restore looks at is there too, empty unless given: the role panels, and for core/backup-guards.js the backup's
 * own row, the server's row, who had their data deleted, who is in quarantine and which channels are locked.
 */
const ALSO = {
    reaction_role_panels: { key: ['id'], rows: [] }, reaction_role_mappings: { key: ['id'], rows: [] },
    server_backups: { key: ['id'], columns: ['guild_id', 'created_at'], rows: [] }, guilds: { key: ['guild_id'], columns: ['data_purged_at'], rows: [] },
    privacy_actions_log: { key: ['id'], columns: ['user_id', 'action_type', 'timestamp'], rows: [] },
    quarantined_users: { key: ['guild_id', 'user_id'], columns: ['previous_roles'], rows: [] }, lockdowns: { key: ['id'], columns: ['guild_id', 'channel_id'], rows: [] },
};
export function fakeSettingsDb(spec = {}) {
    const tables = Object.fromEntries(Object.entries({ ...ALSO, ...spec }).map(([n, t]) => [n, { unique: [], cascade: [], ...t, rows: t.rows.map(r => ({ ...r })), columns: [...new Set([...t.key, ...(t.columns || []), ...t.rows.flatMap(r => Object.keys(r))])] }]));
    const names = (sql) => [...sql.matchAll(/`(\w+)`/g)].map(m => m[1]);
    const same = (a, b, key) => key.every(c => a[c] != null && String(a[c]) === String(b[c]));
    const clash = (t, row, self) => t.rows.find(r => r !== self && [t.key, ...t.unique].some(k => same(row, r, k)));
    const need = (n) => { if (!tables[n]) throw Object.assign(new Error(`no table ${n}`), { code: 'ER_NO_SUCH_TABLE' }); return tables[n]; };
    let saved = null;

    async function query(sql, p = []) {
        db.count++;
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s.includes('information_schema.COLUMNS')) {
            const t = tables[p[0]];
            return [t ? t.columns.map(c => ({ COLUMN_NAME: c, COLUMN_KEY: t.key.includes(c) ? 'PRI' : '' })) : []];
        }
        let m;
        if (/ FROM server_backups b JOIN /.test(s)) {
            const b = need('server_backups').rows.find(r => r.id === p[0] && r.guild_id === p[1]);
            const at = (v) => new Date(v).getTime();
            if (/ JOIN privacy_actions_log l /.test(s)) return [b ? need('privacy_actions_log').rows.filter(l => l.action_type === 'delete' && at(l.timestamp) > at(b.created_at) - 600_000).map(l => ({ id: l.user_id })) : []];
            const purged = b && need('guilds').rows.find(g => g.guild_id === b.guild_id)?.data_purged_at;
            return [purged && at(purged) > at(b.created_at) ? [{ s: at(purged) / 1000 }] : []];
        }
        if (/^INSERT INTO guild_settings /.test(s)) { need('guild_settings').rows.push({ guild_id: p[0], backup_restore_data: p[1] }); return [{}]; }
        if ((m = s.match(/^SELECT guild_id, backup_restore_data AS list FROM guild_settings WHERE backup_restore_data LIKE \?$/))) {
            return [need('guild_settings').rows.filter(r => r.backup_restore_data?.includes(p[0].slice(1, -1))).map(r => ({ guild_id: r.guild_id, list: r.backup_restore_data }))];
        }
        if (/^UPDATE guild_settings SET backup_restore_data = \? WHERE guild_id = \?$/.test(s)) { need('guild_settings').rows.find(r => r.guild_id === p[1]).backup_restore_data = p[0]; return [{}]; }
        if ((m = s.match(/^SELECT DISTINCT p\.id, p\.panel_name AS name FROM reaction_role_panels p/))) {
            const [guild, ...ids] = p;
            return [need('reaction_role_panels').rows.filter(x => x.guild_id === guild && need('reaction_role_mappings').rows.some(r => r.panel_id === x.id && (ids.includes(r.role_id) || ids.includes(x.channel_id)))).map(x => ({ id: x.id, name: x.panel_name }))];
        }
        if ((m = s.match(/^SELECT c\.\* FROM `(\w+)` c JOIN `(\w+)` p ON p\.`(\w+)` = c\.`(\w+)` WHERE p\.guild_id = \?$/))) {
            const mine = need(m[2]).rows.filter(r => r.guild_id === p[0]).map(r => r[m[3]]);
            return [need(m[1]).rows.filter(r => mine.includes(r[m[4]])).map(r => ({ ...r }))];
        }
        if ((m = s.match(/^SELECT (?:\*|`?(\w+)`? AS id) FROM `?(\w+)`? WHERE guild_id = \?(?: AND (\w+) <> '(\w+)')?$/))) {
            const rows = need(m[2]).rows.filter(r => r.guild_id === p[0] && (!m[3] || r[m[3]] !== m[4]));
            return [rows.map(r => (m[1] ? { id: r[m[1]] } : { ...r }))];
        }
        if ((m = s.match(/^UPDATE `(\w+)` SET (.+) WHERE (.+?)( AND guild_id = \?)?$/))) {
            const t = need(m[1]); const set = names(m[2]); const key = names(m[3]);
            const at = Object.fromEntries(key.map((c, i) => [c, p[set.length + i]]));
            for (const r of t.rows.filter(x => same(at, x, key) && (!m[4] || x.guild_id === p.at(-1)))) {
                const next = { ...r, ...Object.fromEntries(set.map((c, i) => [c, p[i]])) };
                if (clash(t, next, r)) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
                Object.assign(r, next);
            }
            return [{}];
        }
        if ((m = s.match(/^DELETE FROM `(\w+)` WHERE (.+)$/))) {
            const t = need(m[1]); const key = names(m[2]); const at = Object.fromEntries(key.map((c, i) => [c, p[i]]));
            for (const r of t.rows.filter(x => same(at, x, key))) {
                t.rows.splice(t.rows.indexOf(r), 1);
                for (const [child, by] of t.cascade) tables[child].rows = tables[child].rows.filter(x => x[by] !== r[by]);
            }
            return [{}];
        }
        if ((m = s.match(/^INSERT INTO `(\w+)` \((.+?)\) VALUES \([?, ]+\) ON DUPLICATE KEY UPDATE (.+)$/))) {
            const t = need(m[1]); const row = Object.fromEntries(names(m[2]).map((c, i) => [c, p[i]]));
            const there = clash(t, row);
            if (!there) { t.rows.push({ ...Object.fromEntries(t.columns.map(c => [c, null])), ...row }); return [{}]; }
            for (const [, c, owner] of m[3].matchAll(/`(\w+)` = IF\(`(\w+)` = VALUES\(`\2`\), VALUES\(`\1`\), `\1`\)/g)) {
                if (String(there[owner]) === String(row[owner])) there[c] = row[c];
            }
            return [{}];
        }
        throw new Error(`the fake database does not know: ${s}`);
    }
    const db = {
        count: 0, query, execute: query,
        rows: (n) => tables[n].rows,
        getConnection: async () => ({
            query, execute: query, release() {},
            async beginTransaction() { saved = structuredClone(Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, t.rows]))); },
            async commit() { saved = null; },
            async rollback() { for (const [n, rows] of Object.entries(saved || {})) tables[n].rows = rows; },
        }),
    };
    return db;
}
