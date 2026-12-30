// dashboard/public/js/cf-forms.js: a failed save never reloads the page (its message was gone after 0.8 seconds), a dialog closes over a
// fresh list, and the message of a save that reloads is shown on the new page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'dashboard/public/js/cf-forms.js'), 'utf8');

function page({ stored = {} } = {}) {
    const seen = { toasts: [], reloads: 0, sent: [] };
    let handler;
    const store = { ...stored };
    const window = {
        location: { href: 'https://example.test/manage/1?page=polls', reload: () => { seen.reloads++; } },
        sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; }, removeItem: (k) => { delete store[k]; } },
        showToast: (text, type) => seen.toasts.push([type, text]),
    };
    const context = {
        window, document: { addEventListener: (name, fn) => { assert.equal(name, 'submit'); handler = fn; } }, URL, URLSearchParams, CustomEvent: class {},
        FormData: class { constructor(form) { return form.values; } },
        fetch: async (url, options) => { seen.sent.push([url, String(options.body)]); return context.answer(); },
    };
    vm.runInNewContext(source, context);
    const submit = async ({ action = '/manage/1/update-thing', attrs = {}, inDialog = false, values = [['a', '1']], submitter = null, prevented = false }, answer) => {
        context.answer = answer;
        const button = submitter || { innerHTML: '<i></i> Save', style: {}, textContent: '' };
        const all = { method: 'post', action, ...attrs };
        const form = { values, getAttribute: (n) => all[n] ?? null, hasAttribute: (n) => n in all, querySelector: () => button, closest: () => (inDialog ? {} : null), dispatchEvent() {} };
        const event = { target: form, submitter, defaultPrevented: prevented, preventDefault() { this.defaultPrevented = true; } };
        await handler(event);
        return { event, button };
    };
    return { seen, store, submit };
}
const redirect = (query) => async () => ({ status: 200, url: `https://example.test/manage/1?page=polls&${query}`, headers: new Headers({ 'content-type': 'text/html' }) });
const json = (body, status = 200) => async () => ({ status, url: 'https://example.test/x', headers: new Headers({ 'content-type': 'application/json' }), json: async () => body });

test('a failure stays readable: no reload, the button works again', async () => {
    const p = page();
    const { button } = await p.submit({ action: '/manage/1/create-poll' }, redirect('error=creation_failed'));
    assert.deepEqual(p.seen.toasts, [['error', 'That did not work. Check what you entered and try again in a minute.']]);
    assert.equal(p.seen.reloads, 0);
    assert.deepEqual([button.disabled, button.innerHTML], [false, '<i></i> Save']);
    await p.submit({ action: '/manage/1/add-x' }, json({ success: false, error: 'Pick a role first.' }, 400));
    await p.submit({ action: '/manage/1/add-x' }, async () => { throw new Error('offline'); });
    await p.submit({ action: '/manage/1/add-x' }, redirect(`error=${encodeURIComponent('That PDF asks for a password.')}`));
    assert.deepEqual(p.seen.toasts.slice(1), [['error', 'Pick a role first.'], ['error', 'Network error: offline'], ['error', 'That PDF asks for a password.']]);
    // The address is missing: nothing about a feature that is still to come (WEB-30).
    await p.submit({ action: '/manage/1/add-x' }, async () => ({ status: 404, url: 'https://example.test/x', headers: new Headers({ 'content-type': 'text/html' }) }));
    assert.match(p.seen.toasts.at(-1)[1], /^Nothing was saved: the address behind this button was not found\. Reload the page/);
    assert.equal(p.seen.reloads, 0);
});

test('what went wrong is a sentence, also for the short codes the server sends', async () => {
    const said = async (answer) => { const p = page(); await p.submit({}, answer); return p.seen.toasts[0][1]; };
    for (const [code, sentence] of [
        ['missing_fields', /^Something is missing or not right\./], ['missing_channel', /^Choose a channel/], ['not_this_server', /^That channel is not in this server\./], ['missing_poll_id', /^This page is out of date\./], ['poll_not_found', /not there any more/],
        ['streamer_not_found', /^No channel like that was found\./], ['exists', /on the list already/], ['config', /^That did not work\./], ['remove_mapping_failed', /^That did not work\./],
        ['pick_a_text_channel_in_this_server', /^Pick a text channel in this server\.$/], ['mute_role_not_found_in_this_server', /^Mute role not found in this server\.$/],
        [encodeURIComponent('Choose a role below the bot\'s own.'), /^Choose a role below the bot's own\.$/],
    ]) assert.match(await said(redirect(`error=${code}`)), sentence, code);
    assert.match(await said(json({ error: 'not_found' }, 404)), /not there any more/);
    assert.equal(await said(json({ error: 'forbidden', message: 'Only the owner can do that.' }, 403)), 'Only the owner can do that.', 'a sentence beside a code wins');
    // Every code a form of the dashboard can get today.
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const codes = new Set([...server.matchAll(/[?&'`]error=([a-z0-9_]+)[`'&]/g)].map((m) => m[1]));
    assert.ok(codes.size > 60, `${codes.size} codes`);
    for (const code of codes) assert.match(await said(redirect(`error=${code}`)), /^[A-Z][^_]+ [^_]+\.$/, code);
});

test('"Add" shows the new entry, also where the address only says that it saves (temporary voice channels, 29 December 2026)', async () => {
    const button = (text) => ({ innerHTML: text, style: {}, textContent: ` ${text} ` });
    for (const [text, reloads] of [['Add', 1], ['Create it', 1], ['Remove', 1], ['Save', 0], ['Address book', 0]]) {
        const p = page();
        await p.submit({ action: '/manage/1/temp-channels/save', submitter: button(text) }, redirect('success=saved'));
        assert.equal(p.seen.reloads, reloads, text);
    }
    const p = page();
    await p.submit({ action: '/manage/1/temp-channels/save', submitter: button('Add') }, redirect('error=missing_channel'));
    assert.equal(p.seen.reloads, 0, 'a refusal stays readable');
});

test('a changed list and a dialog load the page again, with the message on it', async () => {
    for (const form of [{ action: '/manage/1/create-poll' }, { action: '/manage/1/update-automod-rule', inDialog: true }]) {
        const p = page();
        await p.submit(form, redirect('success=created'));
        assert.equal(p.seen.reloads, 1);
        assert.deepEqual(p.seen.toasts, []);
        assert.deepEqual(page({ stored: p.store }).seen.toasts, [['success', 'Created']], 'shown once on the new page');
    }
});

test('plain settings: the message, no reload; whole sentences are shown as they are', async () => {
    const p = page();
    await p.submit({}, redirect('success=antinuke'));
    await p.submit({}, redirect(`success=${encodeURIComponent('Gave "Artist" to 2 members.')}`));
    await p.submit({}, json({ success: true, message: 'The rule is off.' }));
    assert.deepEqual(p.seen.toasts, [['success', 'Saved'], ['success', 'Gave "Artist" to 2 members.'], ['success', 'The rule is off.']]);
    assert.equal(p.seen.reloads, 0);
});

test('the pressed button is sent, and forms with their own handling are left alone', async () => {
    const p = page();
    await p.submit({ submitter: { name: 'todo', value: 'pause', innerHTML: 'Pause', style: {} } }, json({ ok: true }));
    assert.deepEqual(p.seen.sent, [['https://example.test/manage/1/update-thing', 'a=1&todo=pause']]);
    for (const form of [{ prevented: true }, { attrs: { 'data-no-ajax': '' } }, { attrs: { enctype: 'multipart/form-data' } }, { attrs: { method: 'get' } }]) await p.submit(form, json({}));
    assert.equal(p.seen.sent.length, 1);
});

test('a form with a file that asks for it is sent with the file, and the page is loaded again only when it worked', async () => {
    const form = { action: '/manage/1/update-look', attrs: { enctype: 'multipart/form-data', 'data-ajax': '' }, values: [['picture', 'the file']] };
    const p = page();
    await p.submit(form, json({ error: 'That file is too large.' }, 400));
    assert.deepEqual([p.seen.toasts, p.seen.reloads], [[['error', 'That file is too large.']], 0]);
    assert.equal(p.seen.sent[0][1], 'picture,the file', 'as it is, not as text of an address');
    await p.submit(form, redirect('success=updated'));
    assert.equal(p.seen.reloads, 1);
    assert.deepEqual(page({ stored: p.store }).seen.toasts, [['success', 'Saved']]);
});
