// "Build a layout" on Server tune-up printed "[object HTMLLIElement]" instead of the channels and would have made only the roles: the page's little
// element helper opened nested lists one level deep, and the channel list is two levels deep.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
class Node { constructor(tag) { this.tag = tag; this.nodeType = 1; this.kids = []; this.style = {}; } append(...k) { this.kids.push(...k); } setAttribute() {} addEventListener() {} get text() { return this.kids.map((k) => (typeof k === 'string' ? k : k.text)).join('|'); } }
const doc = { createElement: (t) => new Node(t), createTextNode: (s) => String(s) };

test('the helper of the tune-up page opens lists inside lists', () => {
    const src = fs.readFileSync(path.join(ROOT, 'dashboard/views/partials/manage/tune-up.ejs'), 'utf8');
    const from = src.indexOf('    function h(tag, props, ...kids) {'); const fn = src.slice(from, src.indexOf('\n    }', from) + 6);
    const h = new Function('document', `${fn}\nreturn h;`)(doc);
    const li = (t) => h('li', {}, t);
    assert.equal(h('ul', {}, [['a', 'b'], ['c', 'd']].map((pair) => pair.map(li))).text, 'a|b|c|d');
    assert.equal(h('ul', {}, null, false, [li('x'), null]).text, 'x');
});

function* files(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) yield* files(p); else if (/\.(ejs|js)$/.test(e.name) && !/\.min\./.test(e.name)) yield p; } }
test('no page builds elements from lists opened only one level', () => {
    const bad = [];
    for (const top of ['dashboard/views', 'dashboard/public/js']) for (const f of files(path.join(ROOT, top))) if (/\bkids\.flat\(\)/.test(fs.readFileSync(f, 'utf8'))) bad.push(path.relative(ROOT, f));
    assert.deepEqual(bad, []);
});
