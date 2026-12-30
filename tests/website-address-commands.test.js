// WEB-1 and WEB-2 (audit of 2026-12-29): one address for page visits, a word when a sign-in did not finish, and a website that knows which commands are typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { oneAddress, siteHost } from '../dashboard/middleware/one-address.js';
import { listCommandPaths, isKnownPath } from '../core/universal-commands.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const visit = (over = {}) => {
    const out = { headers: {} };
    const req = { method: 'GET', path: '/docs', originalUrl: '/docs?q=1', headers: { host: 'www.site.example', accept: 'text/html,*/*' }, ...over };
    oneAddress({ host: 'site.example' })(req, { set: (k, v) => { out.headers[k] = v; }, redirect: (code, to) => { out.code = code; out.to = to; } }, () => { out.next = true; });
    return out;
};

test('a page visited on www goes to the same page without it', () => {
    assert.deepEqual([visit().code, visit().to], [301, 'https://site.example/docs?q=1']);
    assert.equal(visit({ path: '/auth/discord', originalUrl: '/auth/discord?returnTo=%2Fdashboard', headers: { host: 'WWW.site.example' } }).to, 'https://site.example/auth/discord?returnTo=%2Fdashboard');
});

test('everything else is answered where it is, and no other name is ever redirected to', () => {
    assert.ok(visit({ headers: { host: 'site.example', accept: 'text/html' } }).next);
    assert.ok(visit({ headers: { host: 'www.evil.example', accept: 'text/html' } }).next);
    assert.ok(visit({ method: 'POST' }).next);
    assert.ok(visit({ path: '/api/health', originalUrl: '/api/health', headers: { host: 'www.site.example', accept: '*/*' } }).next);
    assert.equal(siteHost({ DASHBOARD_CALLBACK_URL: 'https://Site.example/auth/discord/callback' }), 'site.example');
    assert.equal(siteHost({}), '');
});

test('a sign-in that did not finish says so and offers another try', () => {
    const src = read('dashboard/server.js'); const at = src.indexOf("app.get('/auth/discord/callback'"); const part = src.slice(at, at + 1600);
    assert.match(part, /signInAgain/); assert.doesNotMatch(part, /if \(!user\) \{[^}]*res\.redirect\('\/'\)/);
    assert.match(src, /app\.use\(oneAddress\(\)\)/);
});

test('without a bot session of its own the website still lists every command, typed ones included', () => {
    const cmd = (name, options) => ({ data: { name, toJSON: () => ({ name, description: name, options }) }, execute() {} });
    const before = { client: global.client, botManager: global.botManager };
    delete global.client;
    global.botManager = { sharedCommands: new Map([['music', cmd('music', [{ type: 1, name: 'play', options: [] }])], ['ping', cmd('ping', [])]]) };
    try {
        assert.ok(isKnownPath('music play'));
        assert.deepEqual(listCommandPaths().map((p) => p.path), ['music play', 'ping']);
    } finally { global.client = before.client; global.botManager = before.botManager; }
    assert.match(read('services/dashboard/run.js'), /buildIndex\(\{ commands \}\)/, 'and builds the list when it starts');
});
