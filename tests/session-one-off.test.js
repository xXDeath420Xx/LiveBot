/* Sessions of uptime checks, crawlers and scripts last for the request and are never written (dashboard/config/session.js). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const db = (await import('../utils/db.js')).default;
const writes = [];
db.execute = async (sql, params) => { writes.push({ sql, params }); return [[]]; };
const { isOneOffVisit, sessionActivityMiddleware, getSessionStore } = await import('../dashboard/config/session.js');

const visit = (ua, cookie) => ({ headers: { 'user-agent': ua, ...(cookie ? { cookie } : {}) }, ip: '127.0.0.1', session: { cookie: {} }, sessionID: 's1' });
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';

test('only cookie-less robots count as one-off visits', () => {
    for (const ua of ['Uptime-Kuma/2.5.12', 'Python-urllib/3.14', 'Go-http-client/1.1', 'curl/8.18.0', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
        'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0)']) {
        assert.equal(isOneOffVisit(visit(ua)), true, ua);
        assert.equal(isOneOffVisit(visit(ua, 'certifried.sid=x')), false, `${ua} with a cookie keeps its session`);
    }
    for (const ua of [BROWSER, 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 Chrome/150.0 Mobile Safari/537.36', BROWSER.replace('Chrome', 'HeadlessChrome'), '', undefined]) {
        assert.equal(isOneOffVisit(visit(ua)), false, String(ua));
    }
});

test('a robot is served but not stored; a browser is stored as before', async () => {
    const store = getSessionStore();
    const save = (req) => new Promise((resolve, reject) => {
        sessionActivityMiddleware(req, {}, () => store.set(req.sessionID, req.session, (e) => (e ? reject(e) : store.touch(req.sessionID, req.session, (e2) => (e2 ? reject(e2) : resolve())))));
    });
    writes.length = 0;
    await save(visit('Uptime-Kuma/2.5.12'));
    assert.equal(writes.length, 0);
    await save(visit(BROWSER));
    assert.equal(writes.length, 1, 'saved once; the touch a moment later has nothing to add (tests/session-writes.test.js)');
    assert.match(writes[0].sql, /INSERT INTO/);
});
