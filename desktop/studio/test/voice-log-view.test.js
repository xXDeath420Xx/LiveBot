'use strict';
/*
 * Studio 0.2.21: "What Studio heard" in pages (src/renderer/voice-log-view.js).
 *   paging      25 a page by default, 25/50/100, page X of Y, N entries, clamped pages
 *   filter      by outcome and by words in Heard; a new filter goes back to page 1
 *   live        new lines go on top of page 1; on page 2 the rows stay put and the new ones are counted for the link
 *   teach       the rows on every page are the log's own lines (the Teach buttons find them by id)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const V = require('../src/renderer/voice-log-view.js');

const OUT = ['fired', 'below', 'noise', 'cooldown', 'nowake'];
// newest first, like Studio's list: line i has t = 1000 + (n - i)
function log(n, start = 0) {
    return Array.from({ length: n }, (_, i) => ({ id: `${start + n - i}-x`, t: 1000 + start + n - i, outcome: OUT[(start + n - i) % OUT.length], heard: `line ${start + n - i}` }));
}

test('paging: 25 a page by default, page X of Y and the count', () => {
    const entries = log(60);
    const r = V.view(entries, V.DEFAULT_VIEW);
    assert.equal(r.rows.length, 25);
    assert.equal(r.page, 1);
    assert.equal(r.pages, 3);
    assert.equal(r.total, 60);
    assert.equal(V.countText(r), '60 entries');
    assert.equal(r.rows[0], entries[0]);
    const last = V.view(entries, V.goTo(V.DEFAULT_VIEW, 3, entries));
    assert.equal(last.rows.length, 10);
    assert.equal(last.rows[9], entries[59]);
    assert.equal(V.countText(V.view(log(1), V.DEFAULT_VIEW)), '1 entry');
});

test('paging: 50 and 100 a page, anything else is 25, a page past the end shows the last page', () => {
    const entries = log(120);
    assert.equal(V.view(entries, { perPage: 50 }).pages, 3);
    assert.equal(V.view(entries, { perPage: 100 }).rows.length, 100);
    assert.equal(V.view(entries, { perPage: 7 }).perPage, 25);
    const far = V.view(entries, { page: 99, perPage: 50, anchor: 2000 });
    assert.equal(far.page, 3);
    assert.equal(far.rows.length, 20);
    const empty = V.view([], V.DEFAULT_VIEW);
    assert.deepEqual([empty.page, empty.pages, empty.total, empty.rows.length], [1, 1, 0, 0]);
});

test('filter: by outcome and by words in Heard, and a new filter goes back to page 1', () => {
    const entries = log(100);
    let v = V.goTo(V.DEFAULT_VIEW, 3, entries);
    v = V.refilter(v, { outcome: 'fired' });
    assert.equal(v.page, 1);
    assert.equal(v.anchor, null);
    const r = V.view(entries, v);
    assert.equal(r.total, 20);
    assert.ok(r.rows.every((e) => e.outcome === 'fired'));
    assert.equal(V.countText(r), '20 of 100 entries');
    const q = V.view(entries, V.refilter(v, { outcome: '', q: '  LINE   7' }));
    assert.deepEqual(q.rows.map((e) => e.heard), ['line 79', 'line 78', 'line 77', 'line 76', 'line 75', 'line 74', 'line 73', 'line 72', 'line 71', 'line 70', 'line 7']);
    assert.equal(V.view([{ t: 1, outcome: 'noise', heard: null }], { q: 'x' }).total, 0, 'a line without words never matches a search');
    assert.equal(V.view(entries, V.refilter(v, { outcome: 'noise', q: 'line 9' })).total, 2, 'both filters together (92, 97)');
    assert.equal(V.refilter(V.goTo(V.DEFAULT_VIEW, 2, entries), { perPage: 50 }).page, 1, 'a new page size goes back to page 1');
});

test('live: new lines go on top of page 1', () => {
    let entries = log(30);
    const v = V.DEFAULT_VIEW;
    entries = [...log(2, 30), ...entries];
    const r = V.view(entries, v);
    assert.equal(r.rows[0].heard, 'line 32');
    assert.equal(r.newer, 0);
    assert.equal(r.total, 32);
});

test('live: on page 2 new lines do not move the rows; they are counted for "N new, back to newest"', () => {
    let entries = log(60);
    let v = V.goTo(V.DEFAULT_VIEW, 2, entries);
    assert.equal(v.anchor, 1060);
    const before = V.view(entries, v).rows.map((e) => e.id);
    // three lines arrive, and the oldest falls off the 200 cap meanwhile does not matter here
    entries = [...log(3, 60), ...entries];
    const after = V.view(entries, v);
    assert.deepEqual(after.rows.map((e) => e.id), before, 'the same rows on page 2');
    assert.equal(after.newer, 3);
    assert.equal(after.total, 60);
    assert.equal(V.newerText(after.newer), '3 new, back to newest');
    // moving on keeps the same anchor
    v = V.goTo(v, 3, entries);
    assert.equal(v.anchor, 1060);
    assert.equal(V.view(entries, v).rows[0].heard, 'line 10');
    // back to newest: page 1, live, the new lines on top
    v = V.goTo(v, 1, entries);
    const top = V.view(entries, v);
    assert.equal(v.anchor, null);
    assert.equal(top.rows[0].heard, 'line 63');
    assert.equal(top.newer, 0);
    assert.equal(V.newerText(0), '');
});

test('live: a line changed in place (a counted "not speech" line, something learned) is not new', () => {
    let entries = log(40);
    const v = V.goTo(V.DEFAULT_VIEW, 2, entries);
    entries = entries.map((e, i) => (i === 0 ? { ...e, count: 5, lastT: 5000, learned: { kind: 'alias' } } : e));
    assert.equal(V.view(entries, v).newer, 0);
});

test('live: new lines that do not match the filter are not counted', () => {
    let entries = log(200);
    const v = V.goTo(V.refilter(V.DEFAULT_VIEW, { outcome: 'fired' }), 2, entries);
    entries = [{ id: 'n1', t: 5000, outcome: 'noise', heard: 'hello' }, { id: 'n2', t: 5001, outcome: 'fired', heard: 'scene two' }, ...entries];
    const r = V.view(entries, v);
    assert.equal(r.page, 2);
    assert.equal(r.newer, 1);
});

test('live: a view pinned to page 2 that shrinks to one page is page 1 again, and live', () => {
    const entries = log(30);
    const v = V.goTo(V.DEFAULT_VIEW, 2, entries);
    const fewer = [{ id: 'n', t: 9999, outcome: 'fired', heard: 'new' }, ...entries.slice(0, 10)];
    const r = V.view(fewer, v);
    assert.deepEqual([r.page, r.pages, r.anchor, r.newer, r.total], [1, 1, null, 0, 11]);
    assert.equal(r.rows[0].id, 'n');
});

test('teach: the rows on page 2 are the log lines themselves, with their ids', () => {
    const entries = log(30);
    const r = V.view(entries, V.goTo(V.DEFAULT_VIEW, 2, entries));
    assert.equal(r.rows.length, 5);
    for (const row of r.rows) assert.equal(entries.find((e) => e.id === row.id), row);
});

test('the window loads the pager before app.js and builds the controls', () => {
    const root = path.join(__dirname, '..');
    const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
    assert.ok(html.indexOf('voice-log-view.js') > 0 && html.indexOf('voice-log-view.js') < html.indexOf('src="app.js"'));
    for (const id of ['voice-log-outcome', 'voice-log-q', 'voice-log-newest', 'voice-log-prev', 'voice-log-next', 'voice-log-page', 'voice-log-count', 'voice-log-per']) assert.ok(html.includes(`id="${id}"`), id);
    for (const o of ['fired', 'below', 'cooldown', 'disabled', 'noise', 'nowake', 'wake', 'short']) assert.ok(html.includes(`<option value="${o}">`), o);
    const app = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    assert.match(app, /VLV\.view\(voiceLog, voiceView\)/);
    assert.doesNotMatch(app, /innerHTML/);
});
