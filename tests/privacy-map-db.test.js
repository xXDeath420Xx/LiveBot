/*
 * The privacy table map against the real (migrated) schema: every column that may name a person in every base table
 * is classified for /privacy (core/privacy-map.js). In CI this database is built from scratch by every migration, so a
 * migration that adds a member column fails here until the table is classified. DB test (tests/ci-db-list.txt).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unclassifiedColumns, MODULE_TABLES } from '../core/privacy-tables.js';
import { TABLE_MAP } from '../core/privacy-map.js';
import { CHILD_TABLES, unlistedChildren } from '../core/child-tables.js';
import { TABLES as SPRITE_TABLES } from '../migrations/by-hand/781_drop_sprites.js';
import { COLUMNS as LEFTOVER_COLUMNS } from '../migrations/by-hand/704_drop_leftover_settings.js';

const pool = (await import('../utils/db.js')).default;
test.after(async () => { await pool.end().catch(() => {}); });

/** Production dropped these tables and columns by hand, so /privacy has nothing to do with them; this database, built by every migration, still has them. */
const GONE = new Set([...SPRITE_TABLES, ...Object.entries(LEFTOVER_COLUMNS).flatMap(([t, columns]) => columns.map((c) => `${t}.${c}`))]);

async function schema() {
    const [rows] = await pool.query(
        `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
            AND c.DATA_TYPE IN ('varchar', 'char', 'bigint', 'int', 'text', 'tinytext')`);
    const out = {};
    for (const { t, c } of rows) if (!GONE.has(t) && !GONE.has(`${t}.${c}`)) (out[t] ||= []).push(c);
    return out;
}

test('every person column in the database is classified for /privacy', async () => {
    const s = await schema();
    assert.ok(Object.keys(s).length > 50, 'a migrated database');
    assert.deepEqual(unclassifiedColumns(s), [], 'classify these in core/privacy-map.js');
});

test('tables without a server id that belong to a row of a server are listed in core/child-tables.js', async () => {
    const [cols] = await pool.query(
        `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME AND tb.TABLE_TYPE = 'BASE TABLE'
          WHERE c.TABLE_SCHEMA = DATABASE() ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`);
    const [keys] = await pool.query("SELECT DISTINCT TABLE_NAME AS t FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND DELETE_RULE = 'CASCADE'");
    const columns = {};
    for (const { t, c } of cols) (columns[t] ||= []).push(c);
    assert.deepEqual(unlistedChildren({ columns, cascades: new Set(keys.map((k) => k.t)) }), [], 'see core/child-tables.js');
    for (const [child, [key, parent, parentKey]] of Object.entries(CHILD_TABLES)) {
        if (!columns[child] || !columns[parent]) continue;
        assert.ok(columns[child].includes(key) && columns[parent].includes(parentKey) && columns[parent].includes('guild_id'), `${child} -> ${parent}`);
    }
});

test('module and delete entries that exist in this database name real columns', async () => {
    const s = await schema();
    const stale = [];
    for (const [t, e] of Object.entries(TABLE_MAP)) {
        if (!s[t]) continue;
        for (const c of e.columns) if (!s[t].includes(c)) stale.push(`${t}.${c}`);
    }
    assert.deepEqual(stale, []);
    assert.ok(MODULE_TABLES.size > 0);
});
