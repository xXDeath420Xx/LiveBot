import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

/*
 * dashboard/routes/csp-report.js (2026-11-21): CSP violation reports, both shapes (report-uri and the Reporting API),
 * reduced to directive + blocked origin + page path, logged once per hour per distinct violation, always 204.
 */
const { default: router, normalise, originOnly, record } = await import('../dashboard/routes/csp-report.js');

test('normalise: report-uri and Reporting API shapes, origins only, no query strings', () => {
    assert.deepEqual(normalise({ 'csp-report': {
        'document-uri': 'https://certifriedmultitool.com/card/abc?secret=1', 'effective-directive': 'script-src-elem',
        'blocked-uri': 'https://evil.example/x.js?token=1', 'source-file': 'https://certifriedmultitool.com/js/a.js?v=2',
    } }), { directive: 'script-src-elem', blocked: 'https://evil.example', page: '/card/abc', source: 'https://certifriedmultitool.com/js/a.js' });
    assert.deepEqual(normalise({ type: 'csp-violation', body: { documentURL: 'https://certifriedmultitool.com/', effectiveDirective: 'img-src', blockedURL: 'inline' } }),
        { directive: 'img-src', blocked: 'inline', page: '/', source: '' });
    // An address that holds a key, an id or an invitation is cut before it is logged; the kind of page stays.
    const page = (p) => normalise({ 'csp-report': { 'document-uri': `https://certifriedmultitool.com${p}`, 'source-file': `https://certifriedmultitool.com${p}`, 'effective-directive': 'script-src-elem' } });
    for (const [p, kept] of [['/stream/bot/overlay/alerts/sbo_AbCdEf1234567890AbCdEf1234567890', '/stream/bot/overlay/alerts/:x'], ['/stream/bot/page/7Qk2z', '/stream/bot/page/:x'], ['/stream/bot/tips/a1B2c3', '/stream/bot/tips/:x'],
        ['/vault/in/Zk9f-3_abc', '/vault/in/:x'], ['/studio/web/editors/accept/C0de', '/studio/web/editors/accept/:x'], ['/manage/100000000000000001/tickets', '/manage/:x/tickets']]) {
        assert.equal(page(p).page, kept); assert.equal(page(p).source, `https://certifriedmultitool.com${kept}`);
    }
    assert.equal(normalise({}), null);
    assert.equal(normalise(null), null);
    assert.equal(originOnly('data'), 'data');
    assert.equal(originOnly('chrome-extension://abc/x.js'), 'chrome-extension:');
});

test('record: one log per distinct violation per hour', () => {
    const v = { directive: 'frame-src', blocked: 'https://x.example', page: '/p', source: '' };
    assert.equal(record(v, 1_000), true);
    assert.equal(record(v, 2_000), false);
    assert.equal(record(v, 1_000 + 60 * 60 * 1000), true);
});

test('POST /csp-report answers 204 for good, odd and oversized bodies', async () => {
    const app = express();
    app.use(router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/csp-report`;
    try {
        for (const [type, body] of [
            ['application/csp-report', JSON.stringify({ 'csp-report': { 'document-uri': 'https://a.example/', 'violated-directive': 'style-src', 'blocked-uri': 'inline' } })],
            ['application/reports+json', JSON.stringify([{ type: 'csp-violation', body: { documentURL: 'https://a.example/', effectiveDirective: 'img-src', blockedURL: 'https://b.example/i.png' } }])],
            ['application/json', '{not json'],
            ['application/csp-report', JSON.stringify({ pad: 'x'.repeat(20000) })],
        ]) {
            const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body });
            assert.equal(r.status, 204, type);
        }
    } finally {
        server.closeAllConnections?.();
        server.close();
    }
});
