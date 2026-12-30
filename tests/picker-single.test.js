/*
 * Long lists with one choice are searchable (dashboard/public/js/cf-picker.js, 29 December 2026): typing "bot" in a plain list did not find
 * #bot-commands, and 38 of 53 servers have more than 25 channels. The first test goes through all pages of the settings.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseHTML } from 'linkedom';
import { teachSelects } from './fixtures/page-dom.js';

process.env.NODE_ENV = 'test';
const root = path.join(import.meta.dirname, '..');
register(pathToFileURL(path.join(root, 'scripts/site-shots/stubs/hooks.mjs')).href, { data: { root } });   // no database
const { buildPages } = await import('../scripts/theme-audit/pages.mjs');
const source = fs.readFileSync(path.join(root, 'dashboard/public/js/cf-picker.js'), 'utf8');

function open(body) {
    const dom = parseHTML(`<html><body>${body}</body></html>`), { document } = dom;
    teachSelects(document);
    const proto = Object.getPrototypeOf(document.createElement('select')), option = Object.getPrototypeOf(document.createElement('option'));
    Object.defineProperty(proto, 'options', { configurable: true, get() { return [...this.querySelectorAll('option')]; } });
    Object.defineProperty(proto, 'multiple', { configurable: true, get() { return this.hasAttribute('multiple'); } });
    const several = Object.getOwnPropertyDescriptor(proto, 'selectedOptions').get;   // a list with one choice has always one: the first
    Object.defineProperty(proto, 'selectedOptions', { configurable: true, get() { const all = several.call(this); return all.length || this.multiple ? all : this.options.slice(0, 1); } });
    for (const p of [proto, Object.getPrototypeOf(document.createElement('input'))]) Object.defineProperty(p, 'form', { configurable: true, get() { return this.closest('form'); } });
    let active = null;
    dom.HTMLElement.prototype.focus = function () { active = this; this.dispatchEvent(new dom.Event('focus')); };
    dom.HTMLElement.prototype.select = function () {};
    dom.HTMLElement.prototype.scrollIntoView = function () {};
    dom.HTMLElement.prototype.getBoundingClientRect = () => ({ top: 100, bottom: 140 });
    const window = { innerHeight: 900 };
    vm.runInNewContext(source, { window, document, CSS: { escape: String }, Event: dom.Event, CustomEvent: dom.CustomEvent, MutationObserver: dom.MutationObserver, HTMLSelectElement: { prototype: proto }, HTMLOptionElement: { prototype: option }, setTimeout, WeakMap, Set });
    const $ = (s) => document.querySelector(s), said = [];
    document.addEventListener('change', (e) => said.push(e.target.id));
    document.addEventListener('cf:dirty', () => said.push('unsaved'));
    const box = () => $('cf-picker')?.shadowRoot;
    const field = () => box().querySelector('.cf-pk-input'), shown = () => [...box().querySelectorAll('.cf-pk-opt')].map((n) => n.textContent);
    const key = (k) => { const e = Object.assign(new dom.Event('keydown', { bubbles: true, cancelable: true }), { key: k }); field().dispatchEvent(e); return e; };
    return { document, $, said, field, shown, key, picker: window.CFPicker, active: () => active, list: () => box().querySelector('.cf-pk-list'), box,
        type: (t) => { field().value = t; field().dispatchEvent(new dom.Event('input', { bubbles: true })); },
        settle: () => new Promise((r) => setTimeout(r, 5)) };
}
const ids = Array.from({ length: 20 }, (_, i) => `1000000000000000${String(i).padStart(2, '0')}`);
const channel = (id, i) => `<option value="${id}">#${i === 7 ? 'bot-commands' : `room-${i}`}</option>`;
const list = (n = 20, more = '') => `<form><label for="ch">Log channel</label><select id="ch" ${more}><option value="">Nowhere</option>${ids.slice(0, n).map(channel).join('')}</select></form>`;

test('every single list of channels, categories or roles on the settings pages can be searched once it is long', async () => {
    const { pages } = await buildPages({ root, menus: 'new' });
    const { picker } = open('');
    const NAMES = /^[#@]|^(🔊|🔈|📁)/u, ID = /^\d{17,20}$/, wrong = [];
    let lists = 0;
    for (const p of pages.filter((x) => /^manage-/.test(x.id))) {
        for (const [, attributes, inside] of p.html('dark').replace(/<script\b[\s\S]*?<\/script>/g, '').matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
            if (/\smultiple\b/.test(attributes)) continue;
            const options = [...inside.matchAll(/<option\b([^>]*)>([^<]*)/g)].map(([, a, text]) => ({ value: a.match(/value="([^"]*)"/)?.[1] ?? '', text: text.trim() }));
            const plain = options.filter((o) => ID.test(o.value)), entries = plain.length ? plain : options.filter((o) => o.value && NAMES.test(o.text));
            if (!entries.length) continue;
            lists++;
            const long = Array.from({ length: 13 }, (_, i) => entries[i % entries.length]);
            if (/data-no-picker/.test(attributes) || !picker.longList({ options: long, hasAttribute: () => false })) wrong.push(`${p.id}: ${attributes.match(/(?:id|name)="([^"]*)"/)?.[1]} (values like "${entries[0].value}")`);
        }
    }
    assert.deepEqual(wrong, [], 'these lists cannot be searched: give them data-picker, or ids as values');
    assert.ok(lists > 250, `${lists} lists looked at`);
});

test('short lists stay plain; long ones of channels and time zones get a search; data-picker and data-no-picker decide otherwise', () => {
    const boxes = (html) => open(html).document.querySelectorAll('cf-picker').length;
    assert.deepEqual([boxes(list(12)), boxes(list(13)), boxes(list(20, 'data-no-picker')), boxes(list(2, 'data-picker'))], [0, 1, 0, 1]);
    const zones = Array.from({ length: 15 }, (_, i) => `<option value="Europe/City_${i}">City ${i}</option>`).join('');
    assert.equal(boxes(`<select>${zones}</select>`), 1);
    assert.equal(boxes(`<select>${Array.from({ length: 30 }, (_, i) => `<option value="${i}">${i} days</option>`).join('')}</select>`), 0);
});

test('it shows the choice, finds a word anywhere in a name, writes back to the select, closes, and says so once', () => {
    const p = open(list());
    assert.deepEqual([p.field().value, p.field().getAttribute('aria-label'), p.list().hidden, p.$('#ch').classList.contains('cf-pk-native')], ['Nowhere', 'Log channel', true, true]);
    p.field().focus();
    assert.equal(p.shown().length, 21, 'all of them, "Nowhere" too');
    p.type('bot');
    assert.deepEqual(p.shown(), ['#bot-commands']);
    p.key('Enter');
    assert.deepEqual([p.$('#ch').value, p.field().value, p.list().hidden, p.said], [ids[7], '#bot-commands', true, ['ch', 'unsaved']]);
    assert.equal(p.key('Enter').defaultPrevented, true, 'Enter opens the list, it does not send the form');
    const chosen = p.box().querySelector('.cf-pk-opt[aria-selected="true"]');
    assert.equal(chosen.textContent, '#bot-commands');
    chosen.dispatchEvent(new p.document.defaultView.Event('click', { bubbles: true }));
    assert.deepEqual([p.said.length, p.list().hidden], [2, true], 'the same again is no change');
});

test('Escape gives the choice back and closes only the list; arrows go through it; "none" can be chosen', () => {
    const p = open(list());
    let outside = 0;
    p.document.addEventListener('keydown', (e) => { if (e.key === 'Escape') outside++; });
    p.field().focus(); p.type('zzz');
    assert.equal(p.list().textContent, 'No matches');
    p.key('Escape');
    assert.deepEqual([p.field().value, p.list().hidden, outside], ['Nowhere', true, 0]);
    p.key('ArrowDown'); p.key('ArrowDown'); p.key('Enter');
    assert.equal(p.$('#ch').value !== '', true);
    p.key('Enter'); p.type('nowh'); p.key('Enter');
    assert.equal(p.$('#ch').value, '');
});

test('the list opens upwards when there is no room below, and a phone\'s menu bar takes some of it', () => {
    const up = (bottom, bar) => {
        const p = open(`${list()}<div class="${bar ? 'cfs-menubar' : 'x'}"></div>`);
        Object.defineProperty(p.$('div'), 'offsetHeight', { value: 53 });
        p.box().querySelector('.cf-pk').getBoundingClientRect = () => ({ top: bottom - 44, bottom });
        p.field().focus();
        return p.box().querySelector('.cf-pk').classList.contains('is-up');
    };
    assert.deepEqual([up(560, true), up(600, true), up(600, false), up(640, false), up(200, true)], [false, true, false, true, false], 'the window is 900 high');
});

test('what a script does shows up: a value set, a list filled later, a required message, focus, a copied row', async () => {
    const p = open(`${list(20, 'required')}<select id="late"></select>`);
    p.$('#ch').value = ids[3];
    assert.equal(p.field().value, '#room-3');
    p.$('#ch').setAttribute('aria-invalid', 'true');
    for (const id of ids) { const o = p.document.createElement('option'); o.setAttribute('value', id); o.textContent = `#${id}`; p.$('#late').append(o); }
    await p.settle();
    p.picker.scan(p.document);   // a browser's observer sees the new entries itself; linkedom's does not
    assert.equal(p.field().getAttribute('aria-invalid'), 'true');
    assert.equal(p.$('#late').nextElementSibling?.localName, 'cf-picker');
    p.$('#ch').focus();
    assert.equal(p.active(), p.field());
    const copy = p.$('form').cloneNode(true);
    p.document.body.append(copy);
    await p.settle();
    p.picker.scan(copy);
    assert.equal(copy.querySelectorAll('cf-picker').length, 1, 'its own box, not a dead picture beside it');
});

/** Every selector the scripts of the settings pages look something up with. */
function selectors() {
    const found = new Set(), dirs = ['dashboard/views/partials/manage', 'dashboard/public/js'];
    for (const dir of dirs) for (const f of fs.readdirSync(path.join(root, dir)).filter((n) => /\.(ejs|js)$/.test(n))) {
        for (const [, , s] of fs.readFileSync(path.join(root, dir, f), 'utf8').matchAll(/(?:querySelector(?:All)?|matches|closest)\(\s*(['"`])((?:(?!\1).)+)\1/g)) if (!/\$\{|<%/.test(s)) found.add(s.replace(/\\(['"])/g, '$1'));
    }
    return [...found];
}

test('no script of a page can meet the picker among the fields of a row (29 December 2026: "#general" would have been saved as every description)', () => {
    const row = (n) => `<form class="row"><div class="dn-feat rr-tpl-row"><input value="A"><select id="one"><option value="">None</option>${ids.slice(0, n).map(channel).join('')}</select><input type="text" value="Say hello here">
        <select class="rr-tpl-style"><option value="primary">Blue</option><option value="danger" selected>Red</option></select><select multiple id="many">${channel(ids[1], 1)}</select><textarea></textarea><button type="button">Remove</button></div></form>`;
    const plain = parseHTML(`<html><body>${row(20)}</body></html>`).document, p = open(row(20));
    assert.equal(p.document.querySelectorAll('cf-picker').length, 2, 'one choice and several');
    const at = (doc, s) => { try { return [...doc.querySelectorAll(s)].map((n) => `${n.localName}#${n.id}.${n.value ?? ''}`); } catch { return null; } };
    const all = selectors();
    assert.ok(all.length > 500, `${all.length} selectors`);
    const different = all.filter((s) => at(plain, s) !== null && JSON.stringify(at(plain, s)) !== JSON.stringify(at(p.document, s)));
    assert.deepEqual(different, []);
    const fields = p.$('.rr-tpl-row').querySelectorAll('input, select');   // by their order, as in reaction-roles.ejs
    assert.deepEqual([fields.length, fields[3].value, p.$('.rr-tpl-row').children[2].localName], [5, 'danger', 'cf-picker']);
});
