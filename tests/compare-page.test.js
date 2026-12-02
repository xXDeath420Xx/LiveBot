import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { COMPARE } from '../dashboard/content/compare/bots.js';

/*
 * /compare (dashboard/views/feature-matrix-tailwind.ejs) and its data
 * (dashboard/content/compare/bots.js): every bot is graded on every row with a known
 * mark, CertiFried has a mark for every row, links are https, and the page renders
 * one column per bot in every feature table plus one profile per bot.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const view = path.join(root, 'dashboard/views/feature-matrix-tailwind.ejs');
const rowIds = COMPARE.categories.flatMap((c) => c.rows.map((r) => r[0]));

test('row ids are unique and every category has rows', () => {
    assert.equal(new Set(rowIds).size, rowIds.length);
    for (const c of COMPARE.categories) assert.ok(c.rows.length > 0, c.id);
});

test('CertiFried has a y or partial mark, with a note for partial, on every row', () => {
    for (const id of rowIds) {
        const cell = COMPARE.certifried.cells[id];
        assert.ok(cell, `certifried missing ${id}`);
        assert.ok(['y', 'partial'].includes(cell.v), `certifried ${id}: ${cell.v}`);
        if (cell.v === 'partial') assert.ok(cell.note, `certifried ${id}: partial needs a note`);
    }
});

test('"More in CertiFried" items have text, a Font Awesome icon and a section hue', () => {
    assert.ok(COMPARE.certifried.extras.length > 0);
    for (const x of COMPARE.certifried.extras) {
        assert.ok(x.text, 'text');
        assert.match(x.icon, /^fa-(solid|brands) fa-[a-z0-9-]+$/, x.text);
        assert.match(x.hue, /^[a-z]+$/, x.text);
    }
});

test('every bot is graded on every row with a known mark', () => {
    const ids = new Set();
    for (const b of COMPARE.bots) {
        assert.match(b.id, /^[a-z0-9-]+$/);
        assert.ok(!ids.has(b.id), `duplicate bot ${b.id}`);
        ids.add(b.id);
        assert.match(b.url, /^https:\/\//, b.id);
        for (const s of b.sources) assert.match(s, /^https:\/\//, `${b.id} source ${s}`);
        for (const id of rowIds) assert.ok(['y', 'l', 'p', 'n', '?'].includes(b.cells[id]), `${b.id} ${id}: ${b.cells[id]}`);
        assert.deepEqual(Object.keys(b.cells).sort(), [...rowIds].sort(), `${b.id} has extra cells`);
        assert.ok(b.summary && b.kind && b.name, b.id);
    }
    for (const id of COMPARE.defaultCompare) assert.ok(ids.has(id), `default ${id} is not a bot`);
});

test('the page renders a column per bot in each table and a profile per bot', () => {
    const html = ejs.render(fs.readFileSync(view, 'utf8'), { user: null, compare: COMPARE }, { filename: view });
    for (const b of COMPARE.bots) {
        assert.ok(html.includes(`id="bot-${b.id}"`), `profile ${b.id}`);
        const cols = html.match(new RegExp(`<th scope="col" data-bot="${b.id}"`, 'g')) || [];
        assert.equal(cols.length, COMPARE.categories.length, `${b.id} columns`);
    }
    for (const c of COMPARE.categories) assert.ok(html.includes(`id="${c.id}"`), `section ${c.id}`);
    assert.ok(!/href="http:\/\//.test(html), 'plain-http link');
    assert.ok(!/undefined|NaN/.test(html.replace(/<script[\s\S]*?<\/script>/g, '')), 'undefined or NaN in the page');
});
