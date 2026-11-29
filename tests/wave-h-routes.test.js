import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { prizeDb } from './fixtures/wave-h-prize-db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'cd'.repeat(32);
const { createWaveHRouter } = await import('../dashboard/routes/studio-web-wave-h.js');
const { EncryptionService } = await import('../utils/encryption.js');
const { createPrizeStore } = await import('../services/certifried-bot/giveaway-prizes.js');

/*
 * Studio Web Wave H routes (dashboard/routes/studio-web-wave-h.js): sessions, rendering in every theme, no inline script or style,
 * and the prize page's one-time reveal to the signed-in winner. A fake stream bot and in-memory tables: no database, no chat.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const enc = new EncryptionService({ BOT_ENCRYPTION_KEY: 'ef'.repeat(32) });

function app({ user = { id: '100000000000000999', username: 'juniper' }, theme = 'dark', session = {}, db = null } = {}) {
    const box = { store: { ensureProfile: async () => ({ id: 7 }), listChannels: async () => [] }, helix: { call: async () => { throw Object.assign(new Error('x'), { code: 'missing_scope' }); } } };
    const pdb = db || prizeDb();
    const fakeQuery = async (sql, p) => {
        if (/tokes_giveaway_prize_keys/.test(sql)) return pdb.query(sql, p);
        if (/JOIN tokes_channels/.test(sql)) return [[{ id: 4, platform: 'twitch', channel_id: '900', channel_name: 'maple' }]];
        if (/^SELECT 1/.test(sql)) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
        return [[]];
    };
    const a = express();
    a.use(express.json());
    a.use(express.urlencoded({ extended: false }));
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = session; res.locals.uiTheme = theme; next(); });
    a.use('/', createWaveHRouter({ getSb: async () => box, db: { query: fakeQuery }, encryption: enc, limits: { read: 1000, save: 1000, prize: 1000 } }));
    return { a, pdb };
}
function req(a, method, url, body, form = false) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : (form ? new URLSearchParams(body).toString() : JSON.stringify(body));
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url,
                headers: data ? { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('every API route needs a session; pages send a signed-out visitor to sign in', async () => {
    const { a } = app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/commands'], ['POST', '/stream/bot/api/commands/4'], ['PUT', '/stream/bot/api/commands/4/hug'], ['DELETE', '/stream/bot/api/commands/4/hug'],
        ['PUT', '/stream/bot/api/commands/4/chat-edit'], ['PUT', '/stream/bot/api/commands/4/builtin/uptime'], ['GET', '/stream/bot/api/activity'], ['GET', '/stream/bot/api/editors'],
        ['POST', '/stream/bot/api/editors'], ['POST', '/stream/bot/api/editors/work'], ['POST', '/stream/bot/api/editors/accept'], ['PUT', '/stream/bot/api/editors/1'],
        ['POST', '/stream/bot/api/editors/1/revoke'], ['GET', '/stream/bot/api/giveaway-prizes'], ['POST', '/stream/bot/api/giveaway-prizes/4/keys'],
        ['DELETE', '/stream/bot/api/giveaway-prizes/4/keys/1'], ['POST', '/stream/bot/api/giveaway-prizes/4/give'], ['POST', '/stream/bot/api/giveaway-prizes/4/schedules']]) {
        assert.equal((await req(a, m, u, ['GET', 'DELETE'].includes(m) ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of ['/studio/web/editors', '/studio/web/editors/accept/' + 'a'.repeat(30)]) {
        const r = await req(a, 'GET', p);
        assert.equal(r.status, 302);
        assert.match(r.headers.location, /^\/auth\/discord\?returnTo=/);
    }
});

test('the pages render in Dark, Light and Sand with no inline script or style', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = app({ theme });
        const r = await req(a, 'GET', '/studio/web/editors');
        assert.equal(r.status, 200, theme);
        assert.match(r.text, new RegExp(`data-theme="${theme}"`));
        assert.match(r.text, /Editors and activity/);
        const p = await req(a, 'GET', '/prize/' + 'Z'.repeat(30));
        assert.equal(p.status, 200);
        assert.match(p.text, /This link does not work/);
        assert.equal(p.headers['cache-control'], 'no-store');
    }
    for (const f of ['dashboard/views/studio-web-editors.ejs', 'dashboard/views/studio-web-editor-accept.ejs', 'dashboard/views/prize-reveal.ejs']) {
        const v = read(f);
        assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(v), `${f}: inline script`);
        assert.ok(!/<style|(?<![-\w])style="/i.test(v), `${f}: inline style`);
    }
    for (const f of ['dashboard/public/js/studio-web/editors.js', 'dashboard/public/js/studio-web/commands-own.js', 'dashboard/public/js/studio-web/giveaway-prizes.js']) {
        assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read(f)), `${f}: writes HTML`);
    }
    const css = read('dashboard/public/css/studio-web-wave-h.css');
    assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(css), 'tokens only');
});

test('the prize page shows the key once, only to the winning account signed in', async () => {
    const pdb = prizeDb();
    const store = createPrizeStore({ db: pdb, encryption: enc });
    await store.addKeys(4, 'default', 'Lantern Hollow | FAKE-PRIZE-9');
    const { token } = await store.assign(4, 'default', { giveawayId: 3, platform: 'twitch', userId: '4242', name: 'ann' });
    const url = `/prize/${token}`;
    // Not signed in as anyone: the sign-in link comes back to this page.
    let r = await req(app({ user: null, session: {}, db: pdb }).a, 'GET', url);
    assert.match(r.text, /ann won Lantern Hollow/);
    assert.ok(r.text.includes(`/privacy/viewer/twitch?return=${encodeURIComponent(url)}`));
    assert.ok(!r.text.includes('FAKE-PRIZE'));
    assert.ok(!/Show my prize/.test(r.text));
    // Someone else signed in: no key.
    const other = { privacyViewer: { accounts: [{ platform: 'twitch', id: '1', login: 'bo', name: 'bo', at: Date.now() }] } };
    r = await req(app({ user: null, session: other, db: pdb }).a, 'POST', url, {}, true);
    assert.match(r.text, /not as the account that won/);
    assert.ok(!r.text.includes('FAKE-PRIZE'));
    // The winner: once.
    const mine = { privacyViewer: { accounts: [{ platform: 'twitch', id: '4242', login: 'ann', name: 'ann', at: Date.now() }] } };
    r = await req(app({ user: null, session: mine, db: pdb }).a, 'GET', url);
    assert.match(r.text, /Show my prize/);
    r = await req(app({ user: null, session: mine, db: pdb }).a, 'POST', url, {}, true);
    assert.match(r.text, /value="FAKE-PRIZE-9"/);
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    r = await req(app({ user: null, session: mine, db: pdb }).a, 'POST', url, {}, true);
    assert.ok(!r.text.includes('FAKE-PRIZE'));
    assert.match(r.text, /Already shown/);
});

test('the viewer sign-in only returns to a prize page', () => {
    const src = read('dashboard/routes/privacy-viewer.js');
    assert.match(src, /\^\\\/prize\\\/\[A-Za-z0-9_-\]\{20,64\}\$/);
});

test('owner-only routes refuse while working as an editor', async () => {
    const a = express();
    a.use(express.json());
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; req.cfEditor = { by: { id: '9' } }; req.session = {}; next(); });
    a.use('/', createWaveHRouter({ getSb: async () => ({ store: { ensureProfile: async () => ({ id: 7 }) } }), db: { query: async () => [[]] }, encryption: enc }));
    for (const [m, u] of [['GET', '/stream/bot/api/activity'], ['GET', '/stream/bot/api/editors'], ['POST', '/stream/bot/api/editors']]) {
        assert.equal((await req(a, m, u, m === 'GET' ? undefined : {})).status, 403, u);
    }
});
