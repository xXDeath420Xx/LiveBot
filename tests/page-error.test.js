/* Script errors in visitors' browsers: public/js/errors.js sends them, dashboard/routes/page-error.js logs each once an hour without any content. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { default: router, normalise, record, cleanMessage, cleanPath } = await import('../dashboard/routes/page-error.js');

test('no ids, keys, addresses, names or text get into the log', () => {
    assert.equal(cleanPath('/manage/123456789012345678/tickets?page=2'), '/manage/:x/tickets');
    assert.equal(cleanPath('/stream/bot/overlay/alerts/aB3dE5fG7hJ9kL1mN3pQ5'), '/stream/bot/overlay/alerts/:x');
    assert.equal(cleanPath('/studio/web/editors/accept/K7QF2M'), '/studio/web/editors/accept/:x');
    assert.equal(cleanMessage('Cannot read properties of undefined (reading \'map\')'), 'Cannot read properties of undefined (reading \'map\')');
    assert.equal(cleanMessage('Unexpected token in "this is what somebody typed into a box" at 1234567 for me@example.com'), 'Unexpected token in (text) at # for (text)');
    assert.equal(cleanMessage('Failed https://a.example/x?token=1'), 'Failed (address)');
    assert.deepEqual(normalise({ message: 'x is not defined', file: 'https://certifriedmultitool.com/js/stream-bot.js?v=1a2b', line: 12, column: 3, page: '/stream/bot' }),
        { message: 'x is not defined', page: '/stream/bot', file: '/js/stream-bot.js', line: 12, column: 3 });
    assert.equal(normalise({ message: 'x is not defined', file: 'https://certifriedmultitool.com/manage/123456789012345678', page: '/manage/123456789012345678', line: -1 }).file, '/manage/:x');
});

test('extensions, the browser\'s blank "Script error." and odd bodies are not logged', () => {
    for (const b of [null, 'x', {}, { message: '' }, { message: 'Script error.' }, { message: 'ResizeObserver loop completed with undelivered notifications.' }, { message: 'x', file: 'chrome-extension://abc/x.js' }]) assert.equal(normalise(b), null);
});

test('the same error is logged once an hour, and one broken page cannot fill the log', () => {
    const e = { message: 'same', page: '/', file: '', line: 1, column: 1 };
    assert.deepEqual([record(e, '', 1e9), record(e, '', 1e9 + 1000), record(e, '', 1e9 + 3_700_000)], [true, false, true]);
    let n = 0; for (let i = 0; i < 500; i++) n += record({ ...e, message: `other ${i}` }, '', 2e9) ? 1 : 0;
    assert.equal(n, 60);
});

test('POST /page-error answers 204 whatever it gets', async () => {
    const app = express(); app.use(router); const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    for (const body of ['{"message":"boom","page":"/"}', 'not json', JSON.stringify({ message: 'x'.repeat(9000) })]) assert.equal((await fetch(`http://127.0.0.1:${s.address().port}/page-error`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 204);
    s.close();
});

test('the script on the page reports at most three errors, rejected promises included, and is on every page', () => {
    const sent = []; const on = {};
    const window = { addEventListener: (k, f) => { on[k] = f; } };
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/errors.js'), 'utf8'), { window, location: { pathname: '/docs' }, navigator: { sendBeacon: (u, b) => { sent.push([u, JSON.parse(b.text)]); return true; } }, Blob: function (parts) { this.text = parts[0]; } });
    on.error({ message: 'a is not defined', filename: 'https://certifriedmultitool.com/js/x.js', lineno: 4, colno: 9 });
    on.unhandledrejection({ reason: { name: 'AbortError', message: 'aborted' } });
    on.unhandledrejection({ reason: Object.assign(new Error('nope'), { stack: 'Error: nope\n    at f (https://certifriedmultitool.com/js/y.js:7:2)' }) });
    on.error({}); on.unhandledrejection({}); on.error({ message: 'c' }); on.error({ message: 'd' });
    assert.deepEqual(sent.map(([u, b]) => [u, b.message, b.file, b.line, b.page]), [['/page-error', 'a is not defined', 'https://certifriedmultitool.com/js/x.js', 4, '/docs'], ['/page-error', 'nope', 'https://certifriedmultitool.com/js/y.js', 7, '/docs'], ['/page-error', 'c', '', 0, '/docs']]);
    for (const f of ['dashboard/views/partials/site-head.ejs', 'dashboard/views/manage-tailwind.ejs']) {
        const v = fs.readFileSync(path.join(root, f), 'utf8'); assert.ok(v.includes('<script src="/js/errors.js"></script>'), f); assert.ok(v.indexOf('/js/errors.js') < v.indexOf('/js/pwa.js'), 'before the other scripts');
    }
});

test('the logo is a small picture at the size it is shown, and /favicon.ico answers', () => {
    const size = (f) => fs.statSync(path.join(root, 'dashboard/public', f)).size;
    assert.ok(size('images/logo-112.png') < 20_000 && size('icons/favicon-48.png') < 8_000 && size('icons/favicon.ico') < 20_000 && size('images/CertiFried.png') < 400_000);
    const using = fs.readdirSync(path.join(root, 'dashboard/views'), { recursive: true }).filter((f) => String(f).endsWith('.ejs') && /src="\/images\/CertiFried\.png|rel="icon"[^>]+images\/CertiFried\.png/.test(fs.readFileSync(path.join(root, 'dashboard/views', String(f)), 'utf8')));
    assert.deepEqual(using, [], 'the large picture is for link previews only');
    assert.match(fs.readFileSync(path.join(root, 'dashboard/config/site-files.js'), 'utf8'), /favicon\.ico/);
});
