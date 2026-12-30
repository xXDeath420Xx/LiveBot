import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * The Ko-fi page was empty but for the visitor's own name: /js/cf-user.js replaces every element with a data-user-id by
 * that person's name, and the page's outermost element had one.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');

test('the Ko-fi page is still there after the script that shows names has run', async () => {
    const { parseHTML } = await import('linkedom');
    const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kofi-')), 'p.ejs');
    fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/kofi'))}) %><span data-user-id="300000000000000002" data-user-name="Bea"></span>`);
    const html = engine.renderFile(file, { guild: { id: '100000000000000001', members: {} }, channels: [], roles: [], user: { id: '300000000000000001', username: 'ann' } });
    const { window, document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
    Object.assign(window, { document, location: { pathname: '/manage/100000000000000001' }, setTimeout: () => 0, fetch: async () => ({ ok: false, json: async () => ({}) }) });
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/cf-user.js'), 'utf8'), window);
    window.CFUser.hydrate(document);
    assert.match(document.body.textContent, /Bea/, 'the script did run');
    assert.ok(document.getElementById('kofiPage'), 'the page');
    assert.ok(document.getElementById('kofiToken'), 'the field for the verification token');
});

test('no other dashboard page wraps its content in an element that stands for a person', () => {
    const wrong = [];
    for (const dir of ['partials/manage', '.']) {
        for (const f of fs.readdirSync(path.join(views, dir)).filter((x) => x.endsWith('.ejs'))) {
            const src = fs.readFileSync(path.join(views, dir, f), 'utf8');
            for (const m of src.matchAll(/\sdata-user-id=/g)) {
                const tag = [...src.slice(Math.max(0, m.index - 800), m.index).matchAll(/<([a-z][a-z0-9]*)\b/g)].pop();   // the element it is written on
                const rest = src.slice(Math.max(0, m.index - 800) + (tag?.index ?? 0), m.index);
                if (['div', 'section', 'main', 'article'].includes(tag?.[1]) && !rest.includes('data-user-keep')) wrong.push(`${f}: <${tag[1]}>`);
            }
        }
    }
    assert.deepEqual(wrong, []);
});
