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

const pool = (await import('../utils/db.js')).default;
test.after(async () => { await pool.end().catch(() => {}); });

async function schema() {
    const [rows] = await pool.query(
        `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
            AND c.DATA_TYPE IN ('varchar', 'char', 'bigint', 'int', 'text', 'tinytext')`);
    const out = {};
    for (const { t, c } of rows) (out[t] ||= []).push(c);
    return out;
}

test('every person column in the database is classified for /privacy', async () => {
    const s = await schema();
    assert.ok(Object.keys(s).length > 50, 'a migrated database');
    assert.deepEqual(unclassifiedColumns(s), [], 'classify these in core/privacy-map.js');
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
