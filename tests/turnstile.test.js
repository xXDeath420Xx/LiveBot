import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

/*
 * utils/turnstile.js (2026-11-21): Cloudflare Turnstile on the public forms without bot protection.
 *   off without TURNSTILE_SECRET_KEY (staging, tests): every check passes, no site key for the views
 *   siteverify: success, rejection, missing token, Cloudflare unreachable (let through)
 *   the /card guard: guest sign and unlock are checked, a signed-in signer and other routes are not
 *   the views carry the widget only when a site key is set; the CSP allows challenges.cloudflare.com
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { verifyTurnstile, turnstileCardGuard, requireTurnstile, turnstileSiteKey, DEFAULT_SITE_KEY, SITEVERIFY_URL } = await import('../utils/turnstile.js');

const okFetch = (success, codes = []) => async (url, opts) => {
    assert.equal(url, SITEVERIFY_URL);
    const body = new URLSearchParams(opts.body);
    assert.equal(body.get('secret'), 'test-secret');
    return { json: async () => ({ success, 'error-codes': codes, token: body.get('response') }) };
};

test('off without a secret: passes, and no site key for the views', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    assert.deepEqual(await verifyTurnstile('', '127.0.0.1'), { ok: true, skipped: true });
    assert.equal(turnstileSiteKey(), null);
});

test('siteverify: success, rejection, missing token, unreachable', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
    try {
        assert.equal(turnstileSiteKey(), DEFAULT_SITE_KEY);
        assert.deepEqual(await verifyTurnstile('tok', '127.0.0.1', { fetchImpl: okFetch(true) }), { ok: true });
        assert.deepEqual(await verifyTurnstile('tok', null, { fetchImpl: okFetch(false, ['invalid-input-response']) }), { ok: false, reason: 'invalid-input-response' });
        assert.deepEqual(await verifyTurnstile('', null, { fetchImpl: okFetch(true) }), { ok: false, reason: 'missing' });
        assert.deepEqual(await verifyTurnstile('x'.repeat(3000), null, { fetchImpl: okFetch(true) }), { ok: false, reason: 'missing' });
        const down = async () => { throw new Error('ECONNRESET'); };
        assert.deepEqual(await verifyTurnstile('tok', null, { fetchImpl: down }), { ok: true, skipped: true, reason: 'unreachable' });
    } finally { delete process.env.TURNSTILE_SECRET_KEY; }
});

test('the /card guard and requireTurnstile on a real server', async () => {
    const realFetch = globalThis.fetch;
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));
    app.use((req, res, next) => { if (req.headers['x-test-user']) req.user = { id: '1' }; next(); });
    app.use('/card', turnstileCardGuard);
    app.post('/card/:t/sign', (req, res) => res.json({ success: true }));
    app.post('/card/:t/unlock', (req, res) => res.redirect(`/card/${req.params.t}`));
    app.post('/card/:t/like/:id', (req, res) => res.json({ liked: true }));
    app.post('/apply', requireTurnstile, (req, res) => res.json({ ok: true }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    // siteverify is stubbed through the global fetch: a token "good" passes, anything else fails.
    globalThis.fetch = async (url, opts) => {
        if (url === SITEVERIFY_URL) return { json: async () => ({ success: new URLSearchParams(opts.body).get('response') === 'good' }) };
        return realFetch(url, opts);
    };
    const post = (p, body, headers = {}) => realFetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    process.env.TURNSTILE_SECRET_KEY = 'test-secret';
    try {
        let r = await post('/card/abc/sign', { message: 'hi', guest_name: 'G' });
        assert.equal(r.status, 403);
        assert.match((await r.json()).error, /I am human/);
        r = await post('/card/abc/sign', { message: 'hi', guest_name: 'G', 'cf-turnstile-response': 'good' });
        assert.equal(r.status, 200);
        await r.json();
        r = await post('/card/abc/sign', { message: 'hi' }, { 'x-test-user': '1' });
        assert.equal(r.status, 200, 'signed-in signers are not asked');
        await r.json();
        r = await post('/card/abc/unlock', { password: 'x', 'cf-turnstile-response': 'bad' });
        assert.equal(r.status, 302);
        assert.equal(r.headers.get('location'), '/card/abc?error=verification');
        r = await post('/card/abc/unlock', { password: 'x', 'cf-turnstile-response': 'good' });
        assert.equal(r.headers.get('location'), '/card/abc');
        r = await post('/card/abc/like/5', {});
        assert.equal(r.status, 200, 'other card actions are untouched');
        await r.json();
        r = await post('/apply', { answers: {} });
        assert.equal(r.status, 403);
        await r.json();
        r = await post('/apply', { answers: {}, 'cf-turnstile-response': 'good' });
        assert.equal(r.status, 200);
        await r.json();
        delete process.env.TURNSTILE_SECRET_KEY;
        r = await post('/card/abc/sign', { message: 'hi', guest_name: 'G' });
        assert.equal(r.status, 200, 'off: no check');
        await r.json();
    } finally {
        delete process.env.TURNSTILE_SECRET_KEY;
        globalThis.fetch = realFetch;
        server.closeAllConnections?.();
        server.close();
    }
});

test('views carry the widget behind the site key, and the CSP allows Turnstile', () => {
    const card = fs.readFileSync(path.join(root, 'dashboard/views/birthday-card.ejs'), 'utf8');
    const team = fs.readFileSync(path.join(root, 'dashboard/views/stream-team-tailwind.ejs'), 'utf8');
    for (const v of [card, team]) {
        assert.match(v, /<% if \(locals\.turnstileSiteKey\) \{ %><script src="https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js" async defer><\/script><% \} %>/);
        assert.match(v, /class="cf-turnstile"[^>]*data-sitekey="<%= locals\.turnstileSiteKey %>"/);
    }
    assert.match(card, /data-action="card-unlock"/);
    assert.match(card, /data-action="card-sign"/);
    assert.match(card, /body\['cf-turnstile-response'\]/);
    assert.match(team, /'cf-turnstile-response':/);
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const csp = server.slice(server.indexOf('contentSecurityPolicy: {'), server.indexOf('crossOriginEmbedderPolicy'));
    assert.match(csp, /scriptSrc: \[[^\]]*"https:\/\/challenges\.cloudflare\.com"/);
    assert.match(csp, /frameSrc: \[[^\]]*"https:\/\/challenges\.cloudflare\.com"/);
    assert.match(csp, /reportUri: \["\/csp-report"\]/);
    assert.match(server, /app\.use\('\/card', turnstileCardGuard\)/);
});
