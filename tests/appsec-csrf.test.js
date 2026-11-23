// CSRF on /manage, /api/guilds, /api/status, /card(s), /supporters (audit 2026-11-22 M1).
// Server middleware (utils/csrf-protection.js) and the browser helper (dashboard/public/js/csrf.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { csrfProtection, pathIsExempt, originAllowed } from '../utils/csrf-protection.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'a'.repeat(64);

const mw = csrfProtection({
    ignorePaths: ['/webhooks/kofi', '/stream/bot/overlay/alerts/', '/owner'],
    ambientCookies: ['certifried.sid', 'cf_my_cards'],
    allowedOrigins: ['https://certifriedmultitool.com'],
});

function run({ method = 'POST', path: p = '/manage/123/save', headers = {}, body = {}, query = {}, session = { csrfToken: TOKEN } } = {}) {
    const req = { method, path: p, headers: { host: 'certifriedmultitool.com', cookie: 'certifried.sid=s%3Aabc', ...headers }, body, query, session, ip: '192.0.2.4' };
    let status = null, nextCalled = false;
    const res = { locals: {}, status(c) { status = c; return this; }, json() { return this; } };
    mw(req, res, () => { nextCalled = true; });
    return { status, next: nextCalled };
}

test('formerly exempt admin paths now need the token', () => {
    for (const p of ['/manage/123/save', '/api/guilds/123/automod', '/api/status/actions/restart', '/card/abc/edit', '/cards/create', '/supporters/123/rename-streamer']) {
        assert.equal(run({ path: p }).status, 403, p);
        assert.equal(run({ path: p, headers: { 'x-csrf-token': TOKEN } }).next, true, p);
    }
    assert.equal(run({ body: { _csrf: TOKEN } }).next, true, 'form field');
    assert.equal(run({ query: { _csrf: TOKEN } }).next, true, 'multipart forms put it in the query');
    assert.equal(run({ headers: { 'x-csrf-token': 'b'.repeat(64) } }).status, 403, 'wrong token');
    assert.equal(run({ headers: { 'x-csrf-token': TOKEN }, session: {} }).status, 403, 'no session token');
});

test('a request carrying no ambient credential cookie is not checked (embedded cards in third-party iframes)', () => {
    assert.equal(run({ path: '/card/abc/sign', headers: { cookie: '' } }).next, true);
    assert.equal(run({ path: '/card/abc/edit', headers: { cookie: 'cf_my_cards=1~x' } }).status, 403, 'owner cookie counts');
    assert.equal(run({ path: '/card/abc/edit', headers: { cookie: 'ui-theme=dark' } }).next, true);
});

test('Origin from another subdomain or site is refused; same host, null and missing go to the token check', () => {
    assert.equal(run({ headers: { origin: 'https://mail.certifriedmultitool.com', 'x-csrf-token': TOKEN } }).status, 403);
    assert.equal(run({ headers: { origin: 'https://evil.example', 'x-csrf-token': TOKEN } }).status, 403);
    assert.equal(run({ headers: { origin: 'https://certifriedmultitool.com', 'x-csrf-token': TOKEN } }).next, true);
    assert.equal(run({ headers: { origin: 'null', 'x-csrf-token': TOKEN } }).next, true);
    assert.equal(originAllowed({ headers: { host: 'staging.example', origin: 'https://staging.example' } }), true);
    assert.equal(originAllowed({ headers: { host: '127.0.0.1:3001', origin: 'https://certifriedmultitool.com' } }, ['https://certifriedmultitool.com']), true);
    assert.equal(originAllowed({ headers: { host: '127.0.0.1:3001', origin: 'https://x.certifriedmultitool.com' } }, ['https://certifriedmultitool.com']), false);
});

test('exempt paths match whole segments only; safe methods pass and expose the token', () => {
    assert.equal(pathIsExempt('/webhooks/kofi/abc', ['/webhooks/kofi']), true);
    assert.equal(pathIsExempt('/webhooks/kofi', ['/webhooks/kofi']), true);
    assert.equal(pathIsExempt('/webhooks/kofiX', ['/webhooks/kofi']), false);
    assert.equal(pathIsExempt('/cards/create', ['/card']), false);
    assert.equal(pathIsExempt('/stream/bot/overlay/alerts/key', ['/stream/bot/overlay/alerts/']), true);
    assert.equal(run({ path: '/webhooks/kofi/tok', headers: { cookie: 'certifried.sid=x' } }).next, true);
    assert.equal(run({ path: '/owner/tok/save' }).next, true);
    assert.equal(run({ method: 'GET' }).next, true);
});

// ---------------------------------------------------------------- browser helper

function loadHelper({ href = 'https://certifriedmultitool.com/manage/1' } = {}) {
    const calls = [];
    const listeners = {};
    class Headers { constructor() { this.m = new Map(); } has(k) { return this.m.has(k.toLowerCase()); } set(k, v) { this.m.set(k.toLowerCase(), v); } }
    class HTMLFormElement { submit() { calls.push(['submit', this]); } }
    const xhrSent = [];
    class XMLHttpRequest { open() {} send() { xhrSent.push(this.h || null); } setRequestHeader(k, v) { this.h = [k, v]; } }
    const win = {
        fetch: (input, options) => { calls.push(['fetch', input, options]); return Promise.resolve(); },
        location: new URL(href),
    };
    const document = {
        querySelector: (sel) => (sel === 'meta[name="csrf-token"]' ? { getAttribute: () => TOKEN } : null),
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        createElement: () => ({}),
    };
    const ctx = { window: win, document, location: win.location, URL, Headers, HTMLFormElement, XMLHttpRequest };
    win.XMLHttpRequest = XMLHttpRequest;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'dashboard/public/js/csrf.js'), 'utf8'), ctx);
    return { win, calls, listeners, HTMLFormElement, XMLHttpRequest, xhrSent };
}

test('csrf.js: same-origin state-changing fetch/XHR get the header; GETs and other origins do not', async () => {
    const h = loadHelper();
    await h.win.fetch('/manage/1/save', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    await h.win.fetch('/api/guilds/1/x', { method: 'DELETE' });
    await h.win.fetch('/manage/1', {});
    await h.win.fetch('https://api.example.com/x', { method: 'POST' });
    const [a, b, c, d] = h.calls;
    assert.equal(a[2].headers['X-CSRF-Token'], TOKEN);
    assert.equal(a[2].headers['Content-Type'], 'application/json');
    assert.equal(b[2].headers['X-CSRF-Token'], TOKEN);
    assert.equal(c[2].headers?.['X-CSRF-Token'], undefined);
    assert.equal(d[2].headers?.['X-CSRF-Token'], undefined, 'token never leaves the site');

    const x = new h.XMLHttpRequest(); x.open('POST', '/card/abc/sign'); x.send();
    const y = new h.XMLHttpRequest(); y.open('GET', '/card/abc'); y.send();
    assert.deepEqual(h.xhrSent, [['X-CSRF-Token', TOKEN], null]);
});

test('csrf.js: POST forms get a _csrf field; multipart forms also get ?_csrf=; form.submit() is covered', () => {
    const h = loadHelper();
    function form(attrs) {
        const children = [];
        const f = Object.assign(new h.HTMLFormElement(), {
            tagName: 'FORM',
            getAttribute: (k) => attrs[k] ?? null,
            setAttribute: (k, v) => { attrs[k] = v; },
            querySelector: () => children.find(c => c.name === '_csrf') || null,
            appendChild: (c) => children.push(c),
        });
        return { f, children, attrs };
    }
    const plain = form({ method: 'post', action: '/manage/1/save' });
    h.listeners.submit({ target: plain.f });
    assert.equal(plain.children[0].value, TOKEN);

    const upload = form({ method: 'POST', action: '/manage/1/update-welcome?x=1', enctype: 'multipart/form-data' });
    upload.f.submit();
    assert.equal(upload.children[0].value, TOKEN);
    assert.match(upload.attrs.action, /^\/manage\/1\/update-welcome\?x=1&_csrf=a{64}$/);
    assert.equal(h.calls.at(-1)[0], 'submit', 'native submit still runs');

    const get = form({ method: 'get', action: '/search' });
    h.listeners.submit({ target: get.f });
    assert.equal(get.children.length, 0);
    const offsite = form({ method: 'post', action: 'https://other.example/x' });
    h.listeners.submit({ target: offsite.f });
    assert.equal(offsite.children.length, 0);
});

test('every page that posts to a newly protected path loads the CSRF helper', () => {
    const VIEWS = path.join(ROOT, 'dashboard', 'views');
    const missing = [];
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (!p.includes(`${path.sep}partials`)) walk(p); return; }
        if (!p.endsWith('.ejs')) return;
        const s = fs.readFileSync(p, 'utf8');
        const targets = /(\/manage\/|\/api\/guilds|\/api\/status|['"`]\/cards?\/|\/supporters\/)/.test(s);
        const writes = /method\s*[:=]\s*['"]?(post|put|patch|delete)/i.test(s);
        if (targets && writes && !/js\/csrf\.js|partials\/site-head|X-CSRF-Token/i.test(s)) missing.push(path.relative(ROOT, p));
    });
    walk(VIEWS);
    assert.deepEqual(missing, []);
    assert.match(fs.readFileSync(path.join(VIEWS, 'partials', 'site-head.ejs'), 'utf8'), /<script src="\/js\/csrf\.js"><\/script>/);
});

test('server.js no longer exempts the admin surface', () => {
    const server = fs.readFileSync(path.join(ROOT, 'dashboard', 'server.js'), 'utf8');
    const block = server.slice(server.indexOf('app.use(csrfProtection({'), server.indexOf('app.use(csrfToken);'));
    for (const p of ["'/manage'", "'/api/guilds'", "'/api/status'", "'/card'", "'/cards'", "'/supporters'"]) {
        assert.ok(!block.includes(`${p},`), p);
    }
});
