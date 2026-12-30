/*
 * The one dialog of the site (dashboard/public/js/cf-dialog.js), in place of the browser's own boxes: what it asks, what its buttons say,
 * the keyboard, forms that ask first, and fields with a key in them. The Restream page asked for a stream key in clear letters, with
 * prompt(), so somebody who was live while they set it up showed it to everybody (29 December 2026).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { realDialog } from './fixtures/dialog.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { FEATURE_SPECS, PART_SPECS } from '../core/feature-config-spec.js';

const ROOT = path.join(import.meta.dirname, '..');
const page = (body = '<button id="opener">x</button>') => {
    const { window, document } = parseHTML(`<!doctype html><html><head></head><body>${body}</body></html>`);
    const d = realDialog(window);
    document.getElementById('opener')?.focus();
    return { window, document, d };
};

test('a question: the title, the sentence, two buttons that say what happens; the answer is a promise', async () => {
    const { d } = page();
    let answer = d.ask('Delete the goal?', 'Delete the goal', 'Its history goes with it.');
    const box = d.open();
    assert.deepEqual([d.title(), d.text(), d.buttons()], ['Delete the goal?', 'Its history goes with it.', ['Keep it', 'Delete the goal']]);
    assert.equal(box.getAttribute('role'), 'alertdialog');
    for (const [attribute, css] of [['aria-labelledby', '.cf-modal-title'], ['aria-describedby', '.cf-dialog-text']]) assert.equal(box.querySelector(css).id, box.getAttribute(attribute), attribute);
    assert.equal(box.__modal, true, 'nothing behind it can be reached');
    await d.press('Delete the goal');
    assert.equal(await answer, true);
    assert.equal(d.open(), null, 'and it is gone');
    for (const leave of [() => d.press('Keep it'), () => d.escape(), () => d.fire(d.open(), 'click')]) {   // the button, Escape, a click beside it
        answer = d.ask('Delete the goal?', 'Delete the goal');
        await leave();
        assert.equal(await answer, false);
    }
});

test('the focus starts where Enter does no harm, and goes back to the button that opened it', async () => {
    const { d } = page();
    let answer = d.ask('Delete the goal?', 'Delete the goal');
    assert.equal(d.active().textContent, 'Keep it', 'something is taken away');
    await d.press('Keep it'); await answer;
    assert.equal(d.active().id, 'opener');
    answer = d.ask('Post it now?', 'Post it');
    assert.deepEqual([d.active().textContent, d.buttons()[1], d.open().querySelector('[type=submit]').className], ['Not now', 'Post it', 'btn btn-primary'], 'never on the button that does it');
    await d.enter();
    assert.equal(await answer, true);
    answer = d.ask('End this poll now?', 'End the poll', { keep: 'Let it run' });
    assert.deepEqual([d.active().textContent, d.open().querySelector('[type=submit]').className], ['Let it run', 'btn btn-primary'], 'also when it is not red');
    await d.press('Let it run'); await answer;
    answer = d.ask('Cancel the raffle?', 'Cancel the raffle', { keep: 'Let it run', danger: true });
    assert.deepEqual([d.buttons(), d.active().textContent, d.open().querySelector('[type=submit]').className], [['Let it run', 'Cancel the raffle'], 'Let it run', 'btn btn-danger']);
    await d.press('Let it run'); await answer;
});

test('a double click on the page\'s button and Enter held down are no answers', async () => {
    const { d } = page();
    const answer = d.ask('Post it now?', 'Post it');
    const second = await d.fire(d.open().querySelector('[type=submit]'), 'click', { detail: 2 });
    assert.equal(second.defaultPrevented, true);
    assert.equal((await d.fire(d.open(), 'mousedown', { detail: 2 })).defaultPrevented, true, 'and it does not take the focus off the button');
    await d.fire(d.open(), 'click', { detail: 2 });
    assert.ok(d.open(), 'the second click beside it does not close it either');
    assert.equal((await d.fire(d.open().querySelector('button'), 'keydown', { key: 'Enter', repeat: true })).defaultPrevented, true);
    assert.equal((await d.fire(d.open().querySelector('button'), 'keydown', { key: 'Enter', repeat: false })).defaultPrevented, false);
    await d.escape(); await answer;
});

test('what is pressed in the dialog does not reach the page under it', async () => {
    const { document, d } = page();
    const heard = [];
    for (const type of ['click', 'keydown', 'submit', 'input']) document.addEventListener(type, () => heard.push(type));
    const answer = d.askField('New form', 'Make the form', { label: 'Name' });
    await d.fire(d.field(), 'keydown', { key: 'Escape' });   // a page closes its own dialog on this
    await d.type('Applications');
    await d.press('Make the form');
    assert.equal(await answer, 'Applications');
    assert.deepEqual(heard, []);
});

test('a field: its label, its limit, and what is missing said in a sentence', async () => {
    const { d } = page();
    let answer = d.askField('New form', 'Make the form', { label: 'Name', max: 40, value: 'Staff', hint: 'Members see it.' });
    const input = d.field();
    assert.deepEqual([d.open().getAttribute('role'), d.open().querySelector('label').textContent, d.open().querySelector('label').getAttribute('for'), input.getAttribute('maxlength'), d.hint()],
        ['dialog', 'Name', input.id, '40', 'Members see it.5 of 40']);
    assert.deepEqual([d.active(), input.__selected], [input, true], 'ready to be replaced');
    await d.type('   ');
    await d.enter();
    assert.deepEqual([d.note(), input.getAttribute('aria-invalid'), !!d.open()], ['Name is empty.', 'true', true]);
    assert.match(input.getAttribute('aria-describedby'), new RegExp(d.open().querySelector('.cf-dialog-note').id));
    await d.type('  Applications ');
    assert.deepEqual([d.note(), d.hint()], ['', 'Members see it.15 of 40']);
    await d.enter();
    assert.equal(await answer, 'Applications');

    answer = d.askField('Suspend this voice?', 'Suspend it', { label: 'Reason', optional: true });
    await d.enter();
    assert.equal(await answer, '', 'may stay empty');
    answer = d.askField('Points', 'Save', { label: 'Cost', type: 'number', min: 1, check: (v) => (Number(v) % 2 ? 'Even numbers only.' : '') });
    await d.type('3'); await d.enter();
    assert.equal(d.note(), 'Even numbers only.');
    await d.press('Go back');
    assert.equal(await answer, null, 'nothing was entered');
    answer = d.askField('Which one?', 'Run it', { label: 'Choice', options: [['a', 'Red'], ['b', 'Blue']] });
    assert.deepEqual([...d.field().querySelectorAll('option')].map((o) => [o.getAttribute('value'), o.textContent]), [['a', 'Red'], ['b', 'Blue']]);
    await d.escape(); await answer;
});

test('two ways and no way: choose', async () => {
    const { d } = page();
    let answer = d.choose('Rename every entry?', [['one', 'Only this entry'], ['all', 'Rename all of them']], 'The bot edits its messages in Discord too.');
    assert.deepEqual(d.buttons(), ['Go back', 'Only this entry', 'Rename all of them']);
    await d.press('Only this entry');
    assert.equal(await answer, 'one');
    answer = d.choose('Rename every entry?', [['one', 'Only this entry'], ['all', 'Rename all of them']]);
    await d.escape();
    assert.equal(await answer, null);
    answer = d.tell('Nothing was sent', 'That channel is gone.');
    assert.deepEqual(d.buttons(), ['Close']);
    await d.press('Close');
    assert.equal(await answer, undefined);
    answer = d.tell('Copy the link yourself', { text: 'Your browser did not allow it.', copy: 'https://site.example/a' });
    assert.deepEqual([d.field().value, d.field().hasAttribute('readonly'), d.active(), d.field().__selected], ['https://site.example/a', true, d.field(), true]);
    await d.press('Close'); await answer;
});

test('a message that asks nothing: the page\'s own toast, or a dialog where a page has none', async () => {
    const { window, d } = page();
    const said = [];
    d.say('That did not work.', 'error');
    assert.deepEqual([d.title(), d.buttons()], ['That did not work.', ['Close']]);
    await d.press('Close');
    window.cfSite = { toast: (...a) => said.push(['site', ...a]) };
    d.say('That did not work.', 'error'); d.say('Saved.', 'success'); d.say('One moment');
    window.showToast = (...a) => said.push(['manage', ...a]);
    d.say('Saved.', 'success');
    delete window.cfSite; delete window.showToast;
    assert.deepEqual(said, [['site', 'That did not work.', 'bad'], ['site', 'Saved.', 'ok'], ['site', 'One moment', 'info'], ['manage', 'Saved.', 'success']]);
    assert.equal(d.open(), null);
});

test('names are text, also when they look like markup', async () => {
    const { d } = page();
    const answer = d.ask('Delete "<img src=x onerror=alert(1)>"?', 'Delete it', '<b>x</b>');
    assert.deepEqual([d.title(), d.text(), d.open().querySelectorAll('img, b').length], ['Delete "<img src=x onerror=alert(1)>"?', '<b>x</b>', 0]);
    await d.escape(); await answer;
});

test('a form with data-ask is sent after the answer, by the same button', async () => {
    const { document, d } = page(`<form id="f" data-ask="Delete {who}?" data-ask-go="Delete the reminder" data-ask-text="It is not sent any more."><select name="who"><option value="1">Ann</option><option value="2" selected>Bo</option></select><button id="del" type="submit">Delete</button>
        <button id="run" type="submit" data-ask="Send it now?" data-ask-go="Send it" data-ask-keep="Wait">Send</button></form><form id="g"><button type="submit">Save</button></form>`);
    const sent = [];
    document.addEventListener('submit', (e) => sent.push([e.target.id, e.submitter?.id ?? null]));
    const submit = (form, button) => d.fire(document.getElementById(form), 'submit', { submitter: button ? document.getElementById(button) : null });
    assert.equal((await submit('f', 'del')).defaultPrevented, true);
    assert.deepEqual([d.title(), d.text(), d.buttons(), sent], ['Delete Bo?', 'It is not sent any more.', ['Keep it', 'Delete the reminder'], []]);
    await d.press('Keep it');
    assert.deepEqual(sent, []);
    await submit('f', 'del');
    await d.press('Delete the reminder');
    assert.deepEqual(sent, [['f', 'del']]);
    await submit('f', 'run');
    assert.deepEqual([d.title(), d.text(), d.buttons()], ['Send it now?', '', ['Wait', 'Send it']], 'the button\'s own question wins');
    await d.press('Send it');
    assert.deepEqual(sent.at(-1), ['f', 'run']);
    await submit('f', 'del');
    assert.ok(d.open(), 'it asks again the next time');
    await d.escape();
    await submit('g');
    assert.deepEqual(sent.at(-1), ['g', null], 'other forms are left alone');
    let who = 0;
    document.getElementById('g').cfAsk = () => (who ? [`Kick ${who} members?`, 'Kick them', 'They can rejoin with an invite.'] : null);
    await submit('g');
    assert.equal(d.open(), null, 'nothing to ask');
    who = 3;
    await submit('g');
    assert.deepEqual([d.title(), d.text(), d.buttons(), sent.length], ['Kick 3 members?', 'They can rejoin with an invite.', ['Not now', 'Kick them'], 4]);
    await d.press('Kick them');
    assert.equal(sent.length, 5);
});

test('a key is covered, never filled in, and shown only on request', async () => {
    const { d } = page();
    const answer = d.askField('Stream key for My Twitch', 'Save the key', { label: 'Twitch stream key', secret: true, max: 500, value: 'live_old' });
    const input = d.field();
    assert.deepEqual([input.type, input.value, input.getAttribute('autocomplete'), d.hint()], ['password', '', 'new-password', '']);
    const show = [...d.open().querySelectorAll('button')].find((b) => b.textContent === 'Show');
    assert.equal(show.getAttribute('aria-label'), 'Show: Twitch stream key');
    await d.type(' live_1 ');
    await d.press('Show');
    assert.deepEqual([input.type, show.textContent], ['text', 'Hide']);
    await d.press('Hide');
    assert.equal(input.type, 'password');
    await d.enter();
    assert.equal(await answer, ' live_1 ', 'a password may start with a space');
});

test('a covered field on a page: data-secret', async () => {
    const { document, d } = page(`<form id="f"><label for="k">Webhook address</label><input id="k" type="text" readonly value="https://site.example/hook/abc" data-secret><textarea id="keys" aria-label="Prize keys" data-secret></textarea></form>`);
    const k = document.getElementById('k'), keys = document.getElementById('keys');
    const [show, showKeys] = document.querySelectorAll('.cf-secret button');
    assert.deepEqual([k.type, k.value, show.getAttribute('aria-label')], ['password', 'https://site.example/hook/abc', 'Show: Webhook address']);
    assert.deepEqual([keys.classList.contains('is-covered'), showKeys.getAttribute('aria-label')], [true, 'Show: Prize keys']);
    await d.fire(show, 'click'); await d.fire(showKeys, 'click');
    assert.deepEqual([k.type, keys.classList.contains('is-covered')], ['text', false]);
    await d.fire(document.getElementById('f'), 'reset');
    assert.deepEqual([k.type, keys.classList.contains('is-covered'), show.textContent], ['password', true, 'Show'], 'covered again for the next one');
    d.cover(k);
    assert.equal(document.querySelectorAll('.cf-secret').length, 2, 'once each');
});

test('a page that uses it gets the script, before its own scripts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialogs-'));
    const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
    const write = (name, body) => put(`views/${name}.ejs`, `<html><head><title>x</title></head><body>${body}</body></html>`);
    write('ask', '<form data-ask="Delete it?" data-ask-go="Delete it"></form>'); write('key', '<input data-secret>'); write('inline', '<script>CFDialog.ask()</script>');
    write('file', '<script src="/js/a.js" defer></script>'); write('import', '<script type="module" src="/js/deep/b.js"></script>'); write('none', '<p data-asked="x">CFDialogs</p><script src="/js/c.js"></script>');
    put('public/js/cf-dialog.js', '// CFDialog'); put('public/js/cf-time.js', '// CFTime'); put('public/js/a.js', 'CFDialog.ask(); CFTime.text(1);');
    put('public/js/deep/b.js', "import {\n    x,\n} from '../a.js';\n"); put('public/js/c.js', 'no();');
    for (const cache of [false, true]) {
        const engine = createViewEngine({ viewsDir: path.join(dir, 'views'), publicDir: path.join(dir, 'public'), cache });
        const head = (name) => engine.renderFile(path.join(dir, `views/${name}.ejs`), {}).split('</head>')[0];
        for (const name of ['ask', 'key', 'inline', 'file', 'import']) assert.equal(head(name).match(/<script src="\/js\/cf-dialog\.js\?v=[0-9a-f]{10}"><\/script>/g)?.length, 1, `${name}, cache ${cache}`);
        for (const name of ['file', 'import']) assert.match(head(name), /cf-time\.js/, name);
        assert.doesNotMatch(head('none'), /cf-/);
        assert.doesNotMatch(head('ask'), /cf-time/);
    }
});

/** Files that still use a box of the browser, how often, and why. */
const BROWSER_BOXES = {
    'dashboard/public/js/wrmanager.js': [16, 'the manager of the Windrose game server, a page for its operators alone, which is not kept in step with the rest'],
    'dashboard/services/view-engine.js': [1, 'when cf-dialog.js did not load, the browser asks before a form with data-ask is sent'],
    'dashboard/routes/studio-web-ai.js': [2, 'a function of its own with the name prompt()'],
};

test('nobody uses the browser\'s own boxes again', () => {
    const found = {};
    for (const dir of ['dashboard/views', 'dashboard/public/js', 'dashboard/routes', 'dashboard/services']) {
        for (const name of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => String(f).replaceAll('\\', '/'))) {
            if (!/\.(ejs|js)$/.test(name) || name.includes('vendor/')) continue;
            const file = `${dir}/${name}`;
            const code = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').filter((line) => !/^\s*(?:\*|\/\/|\/\*|<%#|<!--)/.test(line)).join('\n');
            const n = [...code.matchAll(/(?:^|[^\w.$-])(?:window\.)?(?:confirm|alert|prompt)\(/gm)].length;
            if (n) found[file] = n;
        }
    }
    assert.deepEqual(found, Object.fromEntries(Object.entries(BROWSER_BOXES).map(([file, [n]]) => [file, n])),
        'use CFDialog.ask(), field(), tell() or say() (dashboard/public/js/cf-dialog.js), or data-ask on a form');
});

/** The arguments of the call whose bracket opens at `from`, as written. Commas and brackets inside texts and templates do not count. */
function argumentsAt(text, from) {
    const list = [];
    let depth = 0, start = from + 1;
    for (let i = from; i < text.length; i++) {
        const c = text[i];
        if (c === '"' || c === "'" || c === '`') {
            for (i++; text[i] !== c; i++) {
                if (text[i] === '\\') i++;
                else if (c === '`' && text[i] === '$' && text[i + 1] === '{') { let d = 0; do { i++; if (text[i] === '{') d++; else if (text[i] === '}') d--; } while (d); }
            }
        } else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (!--depth) return [...list, text.slice(start, i).trim()]; } else if (c === ',' && depth === 1) { list.push(text.slice(start, i).trim()); start = i + 1; }
    }
    return list;
}
/** The texts in an expression: 'a' ? 'Delete it' : 'Stop it' → Delete it, Stop it. */
const textsIn = (code) => [...String(code ?? '').matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/** Every question of the pages, in scripts and in the markup, with the words on its buttons. */
function questions() {
    const all = [];
    for (const dir of ['dashboard/views', 'dashboard/public/js', 'dashboard/routes']) {
        for (const name of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map((f) => String(f).replaceAll('\\', '/'))) {
            if (!/\.(ejs|js)$/.test(name) || /vendor\/|cf-dialog\.js$/.test(name)) continue;
            const text = fs.readFileSync(path.join(ROOT, dir, name), 'utf8');
            for (const m of text.matchAll(/\bdata-ask="([^"]*)"([^>]*)/g)) all.push({ file: name, question: m[1], go: [/data-ask-go="([^"]*)"/.exec(m[2])?.[1] ?? ''], keep: /data-ask-keep="([^"]*)"/.exec(m[2])?.[1] ?? '' });
            // Asked with CFDialog.ask(question, go, more), or kept as such a list: ['End this game?', 'End the game', { keep: 'Play on' }]
            for (const m of text.matchAll(/CFDialog\.ask\((?!\.\.\.)|\[(?='[^'\n]*\?', '|`[^`\n]*\?`, ['`])/g)) {
                const [question, go, more] = argumentsAt(text, m.index + m[0].length - 1);
                if (/^ask\[/.test(question)) continue;   // from core/feature-config-spec.js, below
                all.push({ file: name, question, go: textsIn(go), keep: textsIn(/\bkeep: ([^\n]*)/.exec(more ?? '')?.[1])[0] ?? '' });
            }
        }
    }
    (function walk(o) {
        if (!o || typeof o !== 'object') return;
        if (o.ask) all.push({ file: 'feature-config-spec.js', question: o.ask[0], go: [o.ask[1] ?? ''], keep: o.ask[2]?.keep ?? '' });
        Object.values(o).forEach(walk);
    })([FEATURE_SPECS, PART_SPECS]);
    return all;
}

test('buttons say what happens, and there is never a second "Cancel"', () => {
    const all = questions();
    assert.ok(all.length > 180, `${all.length} questions`);
    for (const { file, question, go, keep } of all) {
        assert.ok(go.length && go[0] !== '', `${file}: a question without words on its button: ${question}`);
        for (const words of [...go, keep]) assert.doesNotMatch(words, /^(ok|okay|yes|no|confirm|continue|submit|cancel)$/i, `${file}: ${question}`);
        if (go.some((g) => /^Cancel/.test(g))) assert.ok(keep && !/cancel/i.test(keep), `${file}: say what the other button does: ${question}`);
    }
});

test('its style is in the stylesheet every page has, once', () => {
    const css = (name) => fs.readFileSync(path.join(ROOT, `dashboard/public/css/${name}.css`), 'utf8');
    for (const rule of ['.cf-modal {', '.cf-modal-dialog {', 'dialog.cf-modal-dialog::backdrop {', '.cf-modal-foot {', 'dialog.cf-dialog {', '.cf-secret {']) {
        assert.equal(css('cf-ui').split(`\n${rule}`).length, 2, rule);
        assert.equal(css('cf-settings').includes(rule), false, `${rule} only there`);
    }
});

test('a form with a question before it is never sent without one, also when cf-dialog.js did not load', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialogs-'));
    fs.writeFileSync(path.join(dir, 'a.ejs'), '<html><head></head><body><form method="post" data-ask="Delete this backup?" data-ask-go="Delete it" data-ask-text="It is gone."><button>Delete</button></form><form id="free"></form></body></html>');
    const html = createViewEngine({ viewsDir: dir, publicDir: dir, cache: false }).renderFile(path.join(dir, 'a.ejs'), {});
    const { document, Event } = parseHTML(html), asked = [], sent = [], window = { confirm: (q) => { asked.push(q); return yes; } };
    let yes = false;
    vm.runInNewContext(document.querySelector('script:not([src])').textContent, { window, document });
    document.addEventListener('submit', (e) => sent.push(e.target.id));
    const send = (f) => { const e = new Event('submit', { bubbles: true, cancelable: true }); f.dispatchEvent(e); return e.defaultPrevented; };
    const [ask, free] = document.querySelectorAll('form');
    assert.deepEqual([send(ask), sent, asked], [true, [], ['Delete this backup?\n\nIt is gone.']]);
    yes = true;
    assert.deepEqual([send(ask), send(free), sent.length, asked.length], [false, false, 2, 2]);
    window.CFDialog = {};
    assert.deepEqual([send(ask), asked.length], [false, 2], 'our own dialog takes over when it is there');
});

test('what cannot be taken back says so on its button, in red', () => {
    const ban = fs.readFileSync(path.join(ROOT, 'dashboard/views/twitch-analytics.ejs'), 'utf8').match(/data-ask="Ban or time out this user\?"[^>]*/)[0];
    assert.match(ban, /data-ask-go="Ban or time out"/);
    for (const f of ['twitch-analytics', 'partials/manage/_global-ban-cases']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, `dashboard/views/${f}.ejs`), 'utf8'), /data-ask-go="Do it"|, 'Do it'/);
});
