// GlitchTip error tracking (utils/error-tracking.js): what leaves the process is scrubbed and rate-limited.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { redactText, scrubPath, scrubEvent, createRateLimiter } from '../utils/error-tracking-scrub.js';

const FAKE_TOKEN = ['MTQwOTkwNDQ0MzEyNTY2NTg3NQ', 'Gabcde', 'abcdefghijklmnopqrstuvwxyz0123456789AB'].join('.');

test('tokens, emails, IPs, webhooks and query strings are redacted', () => {
    const s = redactText(`login failed for someone@example.com from 203.0.113.7 with ${FAKE_TOKEN} `
        + 'Authorization: Bearer abcdefghijklmnop https://discord.com/api/webhooks/1/abc?wait=true '
        + 'https://id.twitch.tv/oauth2/token?client_secret=shh&code=123 password=hunter2 oauth:abcdefghijklmnopqrst '
        + 'redis://user:pw@127.0.0.1:6379 ::ffff:10.0.0.1 2001:db8:85a3:0:0:8a2e:370:7334', 2000);
    for (const leak of ['someone@example.com', '203.0.113.7', FAKE_TOKEN, 'abcdefghijklmnop', 'webhooks/1/abc', 'client_secret=shh', 'hunter2', 'oauth:abcdefghijklmnopqrst', 'user:pw', '10.0.0.1', '2001:db8']) {
        assert.ok(!s.includes(leak), `leaked ${leak}: ${s}`);
    }
    assert.match(s, /\[email\]/);
    assert.match(s, /\[ip\]/);
    assert.match(s, /\[token\]/);
});

test('ordinary error text survives, and long text is cut', () => {
    assert.equal(redactText("Duplicate entry 'x' for key 'PRIMARY'"), "Duplicate entry 'x' for key 'PRIMARY'");
    assert.equal(redactText('Cannot read properties of undefined (reading \'id\')'), 'Cannot read properties of undefined (reading \'id\')');
    assert.equal(redactText('word '.repeat(200)).length, 300);
});

test('paths lose ids and query strings', () => {
    assert.equal(scrubPath('/manage/1260412009644691558/feeds?page=2'), '/manage/:id/feeds');
    assert.equal(scrubPath('/api/guilds/1260412009644691558'), '/api/guilds/:id');
});

test('an event keeps the exception and frames and loses request data, user, breadcrumbs and extra', () => {
    const e = scrubEvent({
        message: 'msg to user@example.com',
        user: { id: '1', email: 'a@example.com', ip_address: '192.0.2.4' },
        request: { method: 'POST', url: 'https://certifriedmultitool.com/manage/1260412009644691558/x?code=1', headers: { cookie: 'sid=1' }, data: { content: 'hello' }, cookies: { sid: '1' } },
        breadcrumbs: [{ message: 'user said hi' }],
        extra: { content: 'a message', route: '/manage/1260412009644691558', status: 500 },
        tags: { app: 'certifried-bot', guild: '1260412009644691558', handler: 'express' },
        contexts: { runtime: { name: 'node', version: 'v22' }, trace: { trace_id: 'x' } },
        server_name: 'host.example',
        exception: { values: [{ type: 'Error', value: `bad ${FAKE_TOKEN}`, stacktrace: { frames: [
            { filename: '/home/death/CertiFriedUtility/core/x.js', function: 'f', lineno: 3, vars: { token: 'secret' }, context_line: 'const t = "secret"', pre_context: ['a'] },
        ] } }] },
    }, { appRoot: '/home/death/CertiFriedUtility' });
    assert.equal(e.user, undefined);
    assert.equal(e.breadcrumbs, undefined);
    assert.equal(e.server_name, undefined);
    assert.deepEqual(e.request, { method: 'POST', url: '/manage/:id/x' });
    assert.deepEqual(e.extra, { route: '/manage/:id', status: 500 });
    assert.deepEqual(e.tags, { app: 'certifried-bot', handler: 'express' });
    assert.deepEqual(Object.keys(e.contexts), ['runtime']);
    assert.equal(e.message, 'msg to [email]');
    const v = e.exception.values[0];
    assert.equal(v.value, 'bad [token]');
    assert.deepEqual(v.stacktrace.frames[0], { function: 'f', lineno: 3, filename: 'app:///core/x.js', in_app: true });
});

test('the rate limit drops repeats and floods', () => {
    let t = 0;
    const allow = createRateLimiter({ perMinute: 3, repeatMs: 10_000, now: () => t });
    const ev = (msg) => ({ exception: { values: [{ type: 'Error', value: msg }] } });
    assert.equal(allow(ev('a')), true);
    assert.equal(allow(ev('a')), false);
    assert.equal(allow(ev('b')), true);
    assert.equal(allow(ev('c')), true);
    assert.equal(allow(ev('d')), false);   // 3 a minute
    t = 61_000;
    assert.equal(allow(ev('d')), true);
    assert.equal(allow(ev('a')), true);    // past repeatMs
});

test('without a DSN nothing is loaded or sent', async () => {
    const mod = await import('../utils/error-tracking.js');
    assert.equal(mod.errorTrackingConfigured('bot', {}), false);
    assert.equal(mod.errorTrackingConfigured('bot', { SENTRY_DSN: 'http://k@127.0.0.1:1/1', CF_OFFLINE_MODE: '1' }), false);
    assert.equal(mod.errorTrackingConfigured('dashboard', { SENTRY_DASHBOARD_DSN: 'http://k@127.0.0.1:1/2' }), true);
});

test('a captured error reaches the ingest endpoint scrubbed', async () => {
    const bodies = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            let buf = Buffer.concat(chunks);
            if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
            bodies.push({ url: req.url, body: buf.toString('utf8') });
            res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    process.env.SENTRY_DASHBOARD_DSN = `http://publickey@127.0.0.1:${port}/2`;
    try {
        const mod = await import(`../utils/error-tracking.js?e2e=${Date.now()}`);
        mod.captureError('dashboard', new Error(`boom for someone@example.com ${FAKE_TOKEN}`), { tags: { handler: 'express', guild: '1260412009644691558' }, extra: { route: '/manage/1260412009644691558/x', content: 'secret words' } });
        for (let i = 0; i < 50 && !bodies.length; i++) await new Promise((r) => setTimeout(r, 100));
        await mod.flushErrorTracking(2000);
        assert.ok(bodies.length >= 1, 'nothing arrived');
        const all = bodies.map((b) => b.body).join('\n');
        assert.match(bodies[0].url, /\/api\/2\/envelope\//);
        assert.match(all, /boom for \[email\] \[token\]/);
        for (const leak of ['someone@example.com', FAKE_TOKEN, 'secret words', '1260412009644691558']) assert.ok(!all.includes(leak), `leaked ${leak}`);
        assert.match(all, /"app":"certifried-dashboard"/);
    } finally {
        delete process.env.SENTRY_DASHBOARD_DSN;
        server.close();
    }
});
