/*
 * What is changed on a server's page and not saved yet (dashboard/public/js/cf-unsaved.js with cf-forms.js and cf-dialog.js, 29 December
 * 2026): the bar said "Save each section with its own button"; now it saves them, says which one did not work and why, and leaving asks once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { realDialog } from './fixtures/dialog.js';

const read = (f) => fs.readFileSync(path.join(import.meta.dirname, '..', f), 'utf8');
const form = (action, heading, button = 'Save', more = '') => `<section class="cf-section"><h2>${heading}</h2><form method="post" action="/manage/1/${action}" ${more}><input name="${action}" id="${action}"><button type="submit">${button}</button></form></section>`;

/** answers: { action: { error } or a sentence it answers with }; missing ones say "Saved". */
async function open(body, answers = {}) {
    const dom = parseHTML(`<html><body class="cf-manage"><a id="menu" href="/manage/1?page=music">Music</a><div class="page-content"><h1 class="page-section-title">Protection</h1>${body}</div></body></html>`);
    // A window of its own: linkedom's is the process's.
    const { document } = dom, window = Object.fromEntries(['document', 'HTMLElement', 'HTMLSelectElement', 'Event', 'CustomEvent'].map((k) => [k, dom[k]]));
    const seen = { sent: [], toasts: [], reloads: 0, stored: {} };
    const location = { href: 'https://example.test/manage/1?page=security', pathname: '/manage/1', search: '?page=security', reload: () => { seen.reloads++; } };
    window.location = location;
    window.showToast = (text, type) => seen.toasts.push([type, text]);
    window.sessionStorage = { getItem: () => null, setItem: (k, v) => { seen.stored[k] = v; }, removeItem() {} };
    const leaving = [];
    window.addEventListener = (type, fn) => { if (type === 'beforeunload') leaving.push(fn); };
    // What a browser has and linkedom does not.
    const proto = window.HTMLElement.prototype;
    const fields = (f) => [...f.querySelectorAll('input, select, textarea')];
    Object.defineProperty(proto, 'elements', { configurable: true, get() { return fields(this); } });
    proto.checkValidity = function () { return fields(this).every((i) => !i.hasAttribute('required') || i.value); };
    const context = vm.createContext({
        window, document, location, URL, URLSearchParams, console, setTimeout, Event: window.Event, CustomEvent: window.CustomEvent, Date, Promise,
        FormData: class { constructor(f) { this.f = f; } *[Symbol.iterator]() { for (const i of fields(this.f)) yield [i.name, i.value]; } },
        fetch: async (url) => {
            const action = url.split('/').pop(), answer = answers[action];
            seen.sent.push(action);
            return { status: answer?.error ? 400 : 200, url, headers: new Headers({ 'content-type': 'application/json' }), json: async () => answer?.error ? answer : { success: true, message: answer ?? 'Saved' } };
        },
    });
    const d = realDialog(window, context);
    for (const f of ['cf-forms', 'cf-unsaved']) vm.runInContext(read(`dashboard/public/js/${f}.js`), context);
    for (const i of document.querySelectorAll('input')) Object.defineProperties(i, {
        form: { configurable: true, get() { return this.closest('form'); } }, willValidate: { value: true },
        validity: { get() { return { valid: !i.hasAttribute('required') || !!i.value }; } }, validationMessage: { value: 'Fill in this field.' }, labels: { value: [] },
    });
    const $ = (s) => document.querySelector(s);
    const settle = async () => { for (let i = 0; i < 4; i++) { await d.settle(); await new Promise((r) => setTimeout(r, 1)); } };
    const edit = (id, value = 'x') => { const i = $(`#${id}`), e = new window.Event('input', { bubbles: true }); i.value = value; Object.defineProperty(e, 'isTrusted', { value: true }); i.dispatchEvent(e); };
    const click = async (node) => { const e = new window.Event('click', { bubbles: true, cancelable: true }); node.dispatchEvent(e); await settle(); return e.defaultPrevented; };
    return {
        window, document, d, seen, location, $, edit, settle, click,
        text: () => ($('.cf-savebar').hidden ? null : $('.cf-savebar').textContent), button: () => $('.cf-savebar > button'),
        names: () => [...window.cfUnsaved.names()],
        closing: () => { const e = { stopped: false, preventDefault() { this.stopped = true; } }; leaving.forEach((fn) => fn(e)); return e.stopped; },
        save: () => click($('.cf-savebar > button')),
    };
}
const THREE = form('raid', 'Raid protection') + form('spam', 'Spam 2') + form('gate', 'Account age gate');

test('one changed section: named, saved as before', async () => {
    const p = await open(THREE);
    assert.equal(p.text(), null);
    p.edit('spam');
    assert.equal(p.text(), 'Unsaved changes in SpamSave changes', 'without the count in the heading');
    await p.save();
    assert.deepEqual([p.seen.sent, p.seen.toasts, p.text(), p.names()], [['spam'], [['success', 'Saved']], null, []]);
});

test('several: one button, one section after the other in the order of the page', async () => {
    const p = await open(THREE);
    p.edit('gate'); p.edit('raid');
    assert.equal(p.text(), 'Unsaved changes in Raid protection and Account age gateSave all');
    await p.save();
    assert.deepEqual([p.seen.sent, p.seen.toasts, p.text()], [['raid', 'gate'], [['success', 'Saved: Raid protection and Account age gate']], null]);
});

test('one that does not work is named with the reason and stays unsaved; the others are saved', async () => {
    const answers = { raid: { error: 'Choose a channel first.' } };
    const p = await open(THREE + form('need', 'Verification', 'Save').replace('<input', '<input required'), answers);
    p.edit('raid'); p.edit('spam'); p.edit('need', '');
    await p.save();
    assert.deepEqual([p.seen.sent, p.seen.toasts, p.names()], [['raid', 'spam'], [], ['Raid protection', 'Verification']]);
    assert.match(p.text(), /Unsaved changes in Raid protection and VerificationSaved: Spam\.Not saved: Raid protection\. Choose a channel first\.Not saved: Verification\. Fill in this field\.Save all/);
    delete answers.raid;
    p.edit('need', 'x');
    await p.save();
    assert.deepEqual([p.seen.sent.slice(2), p.text()], [['raid', 'need'], null]);
});

test('its own button, and it did not work: the change counts as unsaved again', async () => {
    const p = await open(THREE, { raid: { error: 'Choose a channel first.' } });
    p.edit('raid');
    p.$('form').requestSubmit(p.$('form button'));
    await p.settle();
    assert.deepEqual([p.seen.toasts, p.names()], [[['error', 'Choose a channel first.']], ['Raid protection']]);
});

test('"Add" keeps its word and is saved with the others; what acts at once, looks something up or asked not to be is not in the bar', async () => {
    const p = await open(form('add-rule', 'Rules', 'Add rule') + form('kick', 'Kick members', 'Kick them') + form('find', 'Find', 'Search') + form('songs', 'Songs', 'Add', 'data-no-savebar') + form('raid', 'Raid protection'));
    p.edit('kick'); p.edit('find'); p.edit('songs');
    assert.deepEqual([p.text(), p.names()], [null, ['Kick members', 'Songs']], 'but leaving asks about the typed list');
    p.edit('add-rule');
    assert.equal(p.button().textContent, 'Add rule');
    p.edit('raid');
    await p.save();
    assert.deepEqual([p.seen.sent, p.seen.reloads], [['add-rule', 'raid'], 0], 'the list is out of date, but Kick members is still open: it asks');
    assert.equal(p.d.title(), 'Load the page again now?');
    assert.match(p.d.text(), /Not saved yet, and lost with that: Kick members, Songs\./);
    await p.d.press('Stay here');
    assert.equal(p.seen.reloads, 0);
});

test('after "Add" the page is loaded again when nothing is open, with the message on it, and nobody is asked', async () => {
    const p = await open(form('add-rule', 'Rules', 'Add rule') + form('raid', 'Raid protection'));
    p.edit('add-rule'); p.edit('raid');
    await p.save();
    assert.deepEqual([p.seen.reloads, p.seen.stored['cf-toast'], p.closing()], [1, 'Saved: Rules and Raid protection', false]);
});

test('a form with a question before it: "no" leaves it unsaved, and the others go on', async () => {
    const p = await open(form('rule', 'Purge rules', 'Create rule', 'data-ask="Create it?" data-ask-go="Create it"') + form('raid', 'Raid protection'));
    p.edit('rule'); p.edit('raid');
    await p.save();
    await p.d.press('Not now'); await p.settle();
    assert.deepEqual([p.seen.sent, p.names()], [['raid'], ['Purge rules']]);
    assert.match(p.text(), /You chose to leave it for now/);
});

test('leaving by a link asks once: stay, leave, or save first', async () => {
    const p = await open(THREE, { spam: { error: 'No.' } }), menu = p.$('#menu');
    assert.equal(await p.click(menu), false, 'nothing changed: no question');
    p.edit('raid');
    assert.equal(p.closing(), true, 'the browser asks when the tab is closed');
    assert.equal(await p.click(menu), true);
    assert.deepEqual([p.d.title(), p.d.text(), p.d.buttons(), p.d.active().textContent], ['Leave without saving?', 'Not saved yet: Raid protection.', ['Stay here', 'Leave without saving', 'Save and leave'], 'Stay here']);
    await p.d.press('Stay here');
    assert.match(p.location.href, /page=security/);
    p.edit('spam');
    await p.click(menu); await p.d.press('Save and leave'); await p.settle();
    assert.deepEqual([p.seen.sent, /page=security/.test(p.location.href)], [['raid', 'spam'], true], 'one did not work: still here');
    await p.click(menu); await p.d.press('Leave without saving');
    assert.deepEqual([p.location.href, p.closing()], ['https://example.test/manage/1?page=music', false], 'and the browser does not ask a second time');
});

test('changes that are not in a form, and what a script filled in or put back', async () => {
    const p = await open(THREE);
    let moved = '';
    p.window.cfUnsavedWatch.push(() => moved);
    moved = 'The new order of the roles';
    await p.click(p.$('#menu'));
    assert.deepEqual([p.d.text(), p.d.buttons()], ['Not saved yet: The new order of the roles.', ['Stay here', 'Leave without saving']], 'the bar cannot save that');
    await p.d.press('Stay here');
    moved = '';
    const tell = (type) => p.$('form').dispatchEvent(new p.window.CustomEvent(type, { bubbles: true }));
    tell('cf:dirty'); assert.deepEqual(p.names(), ['Raid protection']);
    tell('cf:clean'); assert.deepEqual(p.names(), []);
    const quiet = new p.window.Event('input', { bubbles: true });
    p.$('#raid').dispatchEvent(quiet);
    assert.deepEqual(p.names(), [], 'a value a script changes is no edit');
});

test('the pages with changes outside of a form say so, and none asks by itself', () => {
    for (const f of ['feature-config', 'commands', 'role-manager', 'announce']) assert.match(read(`dashboard/views/partials/manage/${f}.ejs`), /cfUnsavedWatch/, f);
    for (const f of fs.readdirSync(path.join(import.meta.dirname, '../dashboard/views/partials/manage'))) assert.doesNotMatch(read(`dashboard/views/partials/manage/${f}`), /beforeunload'[\s\S]{0,120}returnValue/, f);
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /src="\/js\/cf-unsaved\.js" defer/);
});

test('what is typed while a save is under way is a new change; a refused save comes back into the bar', async () => {
    const answers = {}, p = await open(THREE, answers);
    p.edit('raid', 'first');
    const going = p.save();
    p.edit('raid', 'second');   // the request with "first" is on its way
    await going;
    assert.deepEqual([p.seen.sent, p.names()], [['raid'], ['Raid protection']]);
    assert.match(p.text(), /Unsaved changes in Raid protection/);
    answers.raid = { error: 'Choose a channel first.' };
    p.$('form').requestSubmit(p.$('form button'));
    await p.settle();
    assert.match(p.text() ?? '', /Unsaved changes in Raid protection/, 'its button has its own words again when the bar looks');
});

test('a form the page sends itself: "Save and leave" is not offered, and a refusal makes it unsaved again', async () => {
    const p = await open(form('language', 'Language', 'Save', 'data-own-save'));
    p.$('form').addEventListener('submit', (e) => e.preventDefault());
    p.edit('language');
    await p.click(p.$('#menu'));
    assert.deepEqual(p.d.buttons(), ['Stay here', 'Leave without saving']);
    await p.d.press('Stay here');
    await p.save();
    assert.deepEqual([p.seen.sent, p.names()], [[], []]);
    p.$('form').dispatchEvent(new p.window.CustomEvent('cf:result', { bubbles: true, detail: { ok: false } }));
    assert.deepEqual(p.names(), ['Language']);
    // Every form of the settings that a page sends itself is marked.
    for (const f of fs.readdirSync(path.join(import.meta.dirname, '../dashboard/views/partials/manage'))) {
        const text = read(`dashboard/views/partials/manage/${f}`);
        for (const [tag, id] of text.matchAll(/<form\b[^>]*\bid="([\w-]+)"[^>]*>/g)) {
            if (!/method="post"/i.test(tag)) continue;
            const by = text.match(new RegExp(`(\\w+) = (?:document\\.getElementById|\\$)\\('${id}'\\)`))?.[1];
            if (by && new RegExp(`${by}\\.addEventListener\\('submit', (?:async )?(?:function ?)?\\((\\w+)\\)(?: =>)? \\{\\s*\\1\\.preventDefault\\(\\)`).test(text)) assert.match(tag, /data-own-save/, `${f}: #${id}`);
        }
    }
});

test('a page that found something wrong and did not send the form: said in the bar, still unsaved', async () => {
    const p = await open(THREE);
    p.$('form').addEventListener('submit', (e) => e.preventDefault());
    p.edit('raid'); p.edit('spam');
    await p.save();
    assert.deepEqual([p.seen.sent, p.names()], [['spam'], ['Raid protection']]);
    assert.match(p.text(), /The page did not send it/);
});
