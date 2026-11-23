#!/usr/bin/env node
/*
 * Refresh tests/fixtures/privacy-schema-columns.json: table and column NAMES only (no data) of the database in .env,
 * for the DB-free privacy map test (tests/privacy-map.test.js). Read-only.
 *   node scripts/privacy/schema-snapshot.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSON_COLUMN } from '../../core/privacy-map.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pool = (await import('../../utils/db.js')).default;
try {
    const [rows] = await pool.query(
        `SELECT c.TABLE_NAME AS t, c.COLUMN_NAME AS c FROM information_schema.COLUMNS c
           JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
          WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
            AND c.DATA_TYPE IN ('varchar', 'char', 'bigint', 'int', 'text', 'tinytext')
          ORDER BY c.TABLE_NAME, c.COLUMN_NAME`);
    const tables = {};
    for (const { t, c } of rows) if (PERSON_COLUMN.test(c)) (tables[t] ||= []).push(c);
    const out = path.join(root, 'tests/fixtures/privacy-schema-columns.json');
    fs.writeFileSync(out, JSON.stringify({ generated: `${new Date().toISOString().slice(0, 10)} by scripts/privacy/schema-snapshot.mjs (names only)`, tables }, null, 1) + '\n');
    console.log(`${Object.keys(tables).length} tables written to ${path.relative(root, out)}`);
} finally {
    await pool.end().catch(() => {});
}
