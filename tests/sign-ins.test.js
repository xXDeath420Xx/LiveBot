/* Your sign-ins: coming back to the page a sign-in started from, the page itself, signing browsers out, and the message about a new one. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import passport from 'passport';

process.env.NODE_ENV = 'test';
const db = (await import('../utils/db.js')).default;
const devices = [];
db.execute = async (sql, params) => {
    if (/SELECT device_hash = \?/.test(sql)) return [devices.filter((d) => d.user === params[1]).map((d) => ({ same: d.hash === params[0] ? 1 : 0 }))];
    if (/INSERT INTO dashboard_devices/.test(sql)) { if (!devices.some((d) => d.user === params[0] && d.hash === params[1])) devices.push({ user: params[0], hash: params[1], name: params[2] }); return [{}]; }
    if (/FROM user_preferences/.test(sql)) return [[prefsRow].filter(Boolean)];
    return [[]];
};
let prefsRow = null;
const { finishSignIn } = await import('../dashboard/config/sign-in.js');
const { createSignInsRouter } = await import('../dashboard/routes/sign-ins.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const S = await import('../core/sign-ins.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const person = { id: '100000000000000001', username: 'someone', guilds: [] };
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const listen = (app) => new Promise((resolve) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${s.address().port}`, close: () => s.close() })); });

test('signing in returns to the page it started from, in a new session, with a cookie that marks the browser', async () => {
    const pp = new passport.Passport();
    pp.serializeUser((u, d) => d(null, u)); pp.deserializeUser((u, d) => d(null, u));
    const noted = [];
    const app = express();
    app.use(session({ secret: 'x', resave: false, saveUninitialized: false }), pp.initialize(), pp.session());
    app.get('/start', (req, res) => { Object.assign(req.session, { returnTo: req.query.to, epicAccountId: 'epic1', twitchUser: 'left behind' }); res.end(); });
    app.get('/callback', (req, res) => finishSignIn(req, res, person, { onError: (e) => res.status(500).end(e.message), note: (n) => noted.push(n) }));
    app.get('/whoami', (req, res) => res.json({ user: req.user?.id, epic: req.session.epicAccountId ?? null, twitch: req.session.twitchUser ?? null, browser: req.session.userAgent, returnTo: req.session.returnTo ?? null }));
    const s = await listen(app);
    const signIn = async (to) => {
        const a = await fetch(`${s.base}/start${to ? `?to=${encodeURIComponent(to)}` : ''}`); const cookie = a.headers.get('set-cookie').split(';')[0];
        const r = await fetch(`${s.base}/callback`, { headers: { cookie, 'user-agent': CHROME }, redirect: 'manual' });
        const set = r.headers.getSetCookie(); const sid = set.find((c) => c.startsWith('connect.sid')).split(';')[0];
        assert.notEqual(sid, cookie, 'the session id changes at sign-in');
        return { to: r.headers.get('location'), device: set.find((c) => c.startsWith('cf_device=')), me: await (await fetch(`${s.base}/whoami`, { headers: { cookie: sid } })).json() };
    };
    const a = await signIn('/manage/1/music?tab=voice');
    assert.equal(a.to, '/manage/1/music?tab=voice');
    assert.deepEqual(a.me, { user: person.id, epic: null, twitch: null, browser: CHROME, returnTo: null }, 'nothing else crosses over');
    assert.match(a.device, /^cf_device=[A-Za-z0-9_-]{43}; Max-Age=34560000; .*HttpOnly; SameSite=Lax/);
    assert.equal((await signIn(null)).to, '/home');
    assert.equal(noted.length, 2); assert.equal(noted[0].userAgent, CHROME);
    s.close();
});

test('a message goes out for a browser the person has not used before, never for their first, and not when it is off', async () => {
    devices.length = 0; const sent = [];
    const note = (device, user = person) => S.noteSignIn({ user, device, userAgent: CHROME, send: async (u, text) => { sent.push(text); return true; } });
    const [one, two, three] = [1, 2, 3].map(() => S.deviceId(null));
    assert.deepEqual(await note(one), { isNew: false, sent: false }, 'the first browser is only recorded');
    assert.deepEqual(await note(one), { isNew: false, sent: false }, 'the same browser again');
    assert.deepEqual(await note(two), { isNew: true, sent: true });
    assert.deepEqual(await note(two, { id: '100000000000000002' }), { isNew: false, sent: false }, "someone else's first, on the same computer");
    prefsRow = { discord_user_id: person.id, ui_options: JSON.stringify({ signInMessages: false }) };
    const { default: configCache } = await import('../utils/configCache.js'); configCache.invalidate('user_preferences', person.id);
    assert.deepEqual(await note(three), { isNew: true, sent: false });
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Chrome on Windows, <t:\d+:f>/); assert.match(sent[0], /\/settings\/sign-ins/);
    assert.ok(devices.every((d) => /^[0-9a-f]{64}$/.test(d.hash) && ![one, two, three].includes(d.hash)), 'only the hash is kept');
    prefsRow = null; configCache.invalidate('user_preferences', person.id);
});

test('a broken database does not stop a sign-in', async () => {
    const real = db.execute; db.execute = async () => { throw new Error('down'); };
    assert.deepEqual(await S.noteSignIn({ user: person, device: S.deviceId(null), userAgent: CHROME }), { isNew: false, sent: false });
    db.execute = real;
});

test('a device cookie that is not one of ours is replaced', () => {
    const mine = S.deviceId(null);
    assert.equal(S.deviceId(mine), mine);
    for (const bad of ['', 'short', `${mine}x`, '../../etc', ['a']]) assert.match(S.deviceId(bad), /^[A-Za-z0-9_-]{43}$/);
});

function fakeStore() {
    const rows = [
        { session_id: 'secret-a', user: person.id, user_agent: CHROME, created_at: '2026-12-20T10:00:00Z', last_activity: '2026-12-29T09:00:00Z' },
        { session_id: 'secret-b', user: person.id, user_agent: null, created_at: '2026-12-22T10:00:00Z', last_activity: '2026-12-29T10:00:00Z' },
        { session_id: 'secret-other', user: '100000000000000002', user_agent: CHROME, created_at: '2026-12-22T10:00:00Z', last_activity: '2026-12-29T10:00:00Z' },
    ];
    return { rows, signInsOf: async (u) => rows.filter((r) => r.user === u), endSignIns: async (u, ids) => { for (const id of ids) rows.splice(rows.findIndex((r) => r.session_id === id), 1); return ids.length; } };
}

test('the page lists the browsers without giving a session id away; only your own can be signed out, and not the one in use', async () => {
    const store = fakeStore();
    const app = express();
    app.engine('ejs', createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), publicDir: path.join(root, 'dashboard/public') }).engine);
    app.set('view engine', 'ejs'); app.set('views', path.join(root, 'dashboard/views'));
    app.use(express.json(), (req, _res, next) => { const on = req.headers['x-user']; req.user = on ? { ...person, id: on } : null; req.isAuthenticated = () => !!on; req.sessionID = 'secret-a'; next(); });
    app.use(createSignInsRouter({ store, preferences: async () => ({ signInMessages: true }) }));
    const s = await listen(app);
    const get = await fetch(`${s.base}/settings/sign-ins`, { headers: { 'x-user': person.id } });
    const html = await get.text();
    assert.equal(get.status, 200); assert.equal(get.headers.get('cache-control'), 'no-store');
    assert.ok(!/secret-/.test(html), 'no session id on the page');
    assert.match(html, /Chrome on Windows/); assert.match(html, /Unknown browser/); assert.match(html, /This browser/);
    assert.equal((html.match(/data-sign-out=/g) || []).length, 1); assert.match(html, /id="si-messages"[^>]* checked/);
    assert.ok(html.indexOf('This browser') < html.indexOf('Unknown browser'), 'the browser in use comes first');

    const post = async (url, body, user = person.id) => { const r = await fetch(s.base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) }, body: JSON.stringify(body || {}) }); return [r.status, await r.json()]; };
    assert.equal((await post('/api/me/sign-ins/sign-out', { id: S.handleOf('secret-b') }, null))[0], 401);
    assert.deepEqual(await post('/api/me/sign-ins/sign-out', { id: S.handleOf('secret-other') }), [200, { ok: true, ended: 0 }], "someone else's is not found");
    assert.equal((await post('/api/me/sign-ins/sign-out', { id: S.handleOf('secret-a') }))[0], 400, 'the browser in use');
    assert.deepEqual(await post('/api/me/sign-ins/sign-out', { id: S.handleOf('secret-b') }), [200, { ok: true, ended: 1 }]);
    assert.deepEqual(store.rows.map((r) => r.session_id), ['secret-a', 'secret-other']);
    store.rows.push({ session_id: 'secret-c', user: person.id }, { session_id: 'secret-d', user: person.id });
    assert.deepEqual(await post('/api/me/sign-ins/sign-out-others'), [200, { ok: true, ended: 2 }]);
    assert.deepEqual(store.rows.map((r) => r.session_id), ['secret-a', 'secret-other'], 'this browser and other people stay');
    const out = await fetch(`${s.base}/settings/sign-ins`, { redirect: 'manual' });
    assert.equal(out.headers.get('location'), '/auth/discord?returnTo=%2Fsettings%2Fsign-ins');
    s.close();
});
