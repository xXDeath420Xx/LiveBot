// dashboard/public/js/cf-user.js turns placeholders with a user id into the person's name and picture. The Ko-fi page carried such an id on its
// outer element and was replaced as a whole, so from 19 November to 29 December 2026 it showed nothing but the visitor's own name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import { parseHTML } from 'linkedom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ID = '300000000000000001';

/** A page with the script on it. The window is a plain object: the one of linkedom is shared by all documents. */
function open(body, fetch) {
    const { document } = parseHTML(`<html><body><script type="application/json" id="cfNavData">{"guildId":"100000000000000001"}</script>${body}</body></html>`);
    const window = { document };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/cf-user.js'), 'utf8'), { window, document, fetch, setTimeout, clearTimeout, Promise, console });
    window.CFUser.hydrate(document);
    return { document };
}

test('only empty placeholders become people; anything with content of its own stays', () => {
    const { document } = open(`<div id="page" data-user-id="${ID}"><h1>Ko-fi</h1><input></div>
        <p><span class="who" data-user-id="${ID}">Ann</span></p>`, async () => ({ ok: false, json: async () => ({}) }));
    assert.equal(document.querySelector('#page h1')?.textContent, 'Ko-fi');
    assert.equal(document.querySelector('span.who'), null, 'the placeholder was replaced');
});

test('somebody a page only knows by id gets the name: the placeholder of _user-cell.ejs, which about 20 pages use', async () => {
    const partial = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/_user-cell.ejs'), 'utf8');
    const OTHER = '300000000000000002';
    const asked = [];
    const { document } = open(`<p id="a">${ejs.render(partial, { cfUser: null, cfUserId: ID })}</p><p id="b">${ejs.render(partial, { cfUser: null, cfUserId: OTHER, cfUserName: 'old name', cfUserSize: 'sm' })}</p>`,
        async (url) => { asked.push(url); return { ok: true, json: async () => ({ users: { [ID]: { id: ID, username: 'ann', displayName: 'Ann' }, [OTHER]: { id: OTHER, username: 'ben', displayName: 'Ben' } } }) }; });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(asked.length, 1, 'one question for both');
    assert.match(document.querySelector('#a').textContent, /Ann/);
    assert.match(document.querySelector('#b').textContent, /Ben/);
    assert.doesNotMatch(document.querySelector('#a').textContent, /\d{15}/, 'no bare id');
});

test('no page puts a user id on an element that holds other elements', () => {
    const dir = path.join(root, 'dashboard/views/partials/manage');
    const bad = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ejs'))) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        for (const m of src.matchAll(/<(div|section|main|article|ul|table|form)\b[^>]*\bdata-user-id=/g)) bad.push(`${f}: <${m[1]}>`);
    }
    assert.deepEqual(bad, []);
});
