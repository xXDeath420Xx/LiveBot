import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ACTOR_COLUMN, GREENHOUSE_TABLE, NOT_PERSON_COLUMNS, PERSON_COLUMN, PLAN_TABLE_NOTES, TABLE_MAP } from '../core/privacy-map.js';
import { CATEGORIES } from '../dashboard/content/legal/data-inventory.js';
import { GREENHOUSE_ROW, LISTED, NOT_LISTED, STAFF_ROW, listedTables } from '../dashboard/content/legal/data-tables.js';

/*
 * "Data we collect" (/legal/data) leaves nothing out: every table with a user id is described by a row of the list, or
 * dashboard/content/legal/data-tables.js says why it needs none. Checked against the names-only snapshot of the production schema
 * (tests/fixtures/privacy-schema-columns.json, scripts/privacy/schema-snapshot.mjs) and every table core/privacy-map.js classifies,
 * so a table that comes with a new migration is seen as soon as it is classified there.
 */
const snapshot = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/privacy-schema-columns.json'), 'utf8')).tables;
const rows = CATEGORIES.flatMap((c) => c.rows.map((r) => r.data));
const rowsLike = (start) => rows.filter((d) => d.startsWith(start));

/** The columns of a table that hold the id of the person the row is about (not who did something for a server, not a count). */
function subjectColumns(table, columns) {
    const entry = TABLE_MAP[table];
    if (entry?.action === 'none') return [];
    const others = new Set([...(entry?.other || []), ...(PLAN_TABLE_NOTES[table]?.columns || [])]);
    return columns.filter((c) => PERSON_COLUMN.test(c) && !ACTOR_COLUMN.test(c) && !NOT_PERSON_COLUMNS.has(c) && !others.has(c));
}

/** Every known table that is about people: { table: [columns] }. */
function personalTables() {
    const out = new Map();
    for (const [t, columns] of Object.entries(snapshot)) { const c = subjectColumns(t, columns); if (c.length) out.set(t, c); }
    for (const [t, e] of Object.entries(TABLE_MAP)) {
        const c = e.action === 'none' ? [] : e.columns.filter((x) => !ACTOR_COLUMN.test(x));
        if (c.length && !out.has(t)) out.set(t, c);
    }
    return out;
}

function missing(tables, listed, notListed) {
    return [...tables.keys()].filter((t) => !GREENHOUSE_TABLE.test(t) && !listed.has(t) && !Object.hasOwn(notListed, t)).sort();
}

test('every table with a user id is in the data list, or is an explained exception', () => {
    const tables = personalTables();
    assert.ok(tables.size > 400, `${tables.size} tables about people`);
    assert.deepEqual(missing(tables, listedTables(), NOT_LISTED), [],
        'describe these in dashboard/content/legal/data-inventory.js and name the row in data-tables.js, or say under NOT_LISTED why not');
});

test('a new table with a user id fails until it is listed or explained', () => {
    const fresh = new Map([['brand_new_feature', subjectColumns('brand_new_feature', ['id', 'guild_id', 'user_id', 'created_by'])]]);
    assert.deepEqual(fresh.get('brand_new_feature'), ['user_id']);
    assert.deepEqual(missing(fresh, listedTables(), NOT_LISTED), ['brand_new_feature']);
    assert.deepEqual(missing(fresh, listedTables([['Commands you ran', 'brand_new_feature']]), {}), []);
    assert.deepEqual(missing(fresh, new Map(), { brand_new_feature: 'why' }), []);
    assert.deepEqual(subjectColumns('brand_new_feature', ['created_by', 'moderator_id']), [], 'who did something for a server: one row for all of them');
});

test('every row that covers a table exists, once', () => {
    const wrong = [];
    for (const [names, tables] of LISTED) {
        const found = [].concat(names).find((n) => rowsLike(n).length);
        if (!found) wrong.push(`no row starts with "${[].concat(names).join('" or "')}" (${tables.trim().split(/\s+/)[0]} ...)`);
        else if (rowsLike(found).length > 1) wrong.push(`${rowsLike(found).length} rows start with "${found}"`);
    }
    assert.deepEqual(wrong, []);
    for (const name of [STAFF_ROW, GREENHOUSE_ROW]) assert.equal(rowsLike(name).length, 1, name);
});

test('no table is both listed and an exception, and every exception says why', () => {
    const listed = listedTables();
    for (const [t, why] of Object.entries(NOT_LISTED)) {
        assert.ok(!listed.has(t), `${t} is listed too`);
        assert.ok(typeof why === 'string' && why.length > 20, `${t}: say why`);
    }
});

test('/privacy names the kinds of data it used to leave out', () => {
    const policy = fs.readFileSync(path.join(import.meta.dirname, '../dashboard/views/privacy-tailwind.ejs'), 'utf8');
    for (const [what, re] of [['shared ban list', /<h3 id="global-ban-list">/], ['proxy members', /<code>\/proxy<\/code>, for plural systems/], ['time zone', /your time zone, clock and language/],
        ['mood', /your mood with the note you add/], ['who added the bot', /Who added CertiFried to a server/], ['Ko-fi', /Ko-fi payments to the owner of a server/],
        ['dashboard changes', /id="dashboard-changes"/]]) assert.ok(re.test(policy), what);
    assert.ok(policy.includes('href="#global-ban-list"'), 'in the page\'s own contents');
});
