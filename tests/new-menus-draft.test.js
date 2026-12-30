/*
 * The note about the new menus (migration 750) is a draft: two sentences that name what the site really has, added once, and never
 * published by the migration. Only the owner publishes updates (core/cf-updates.js).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { up, down, TITLE, BODY } from '../migrations/750_new_menus_update_draft.js';
import { AREAS } from '../core/manage-nav.js';
import { oldLayoutEndsText } from '../core/site-places.js';

test('two plain sentences: the eight areas by name, your channels, the old addresses and names, and until when one can go back', () => {
    assert.equal(BODY.split(/\.(?:\s|$)/).filter(Boolean).length, 2);
    for (const a of AREAS) assert.ok(BODY.includes(a.label), a.label);
    assert.match(BODY, /eight areas/); assert.equal(AREAS.length, 8);
    for (const part of ['stream bot', 'Studio Web', 'Restream', '"Your channels"', 'saved address', '"Find a page"', oldLayoutEndsText()]) assert.ok(BODY.includes(part), part);
    assert.doesNotMatch(TITLE + BODY, /!|\p{Extended_Pictographic}/u);
    assert.ok(TITLE.length <= 256 && BODY.length < 2000, 'fits the table and a Discord post');
});

test('it is added as a draft, once, whatever became of it, and nothing is posted', async () => {
    const rows = [], asked = [];
    const pool = { query: async (sql, args) => {
        asked.push(sql);
        if (/^\s*INSERT/.test(sql) && !rows.some((r) => r.title === args[2])) rows.push({ title: args[0], body: args[1], status: 'draft' });
        if (/^\s*DELETE/.test(sql)) for (const r of rows.filter((x) => x.title === args[0] && x.status === 'draft')) rows.splice(rows.indexOf(r), 1);
        return [[]];
    } };
    await up(pool); await up(pool);
    assert.deepEqual(rows, [{ title: TITLE, body: BODY, status: 'draft' }]);
    assert.match(asked[0], /INSERT INTO cf_updates \(kind, title, body, body_edited\)\s+SELECT 'major', \?, \?, 1 FROM DUAL WHERE NOT EXISTS \(SELECT 1 FROM cf_updates WHERE title = \?\)/, 'the status is left at the default of the table: draft');
    rows[0].status = 'published';
    await up(pool); await down(pool);
    assert.deepEqual(rows.map((r) => r.status), ['published'], 'a published note is neither added again nor taken away');
});
