import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';
import { createPrivacyMeRouter } from '../dashboard/routes/privacy-me.js';

/*
 * /privacy/me: the website twin of /privacy for someone signed in with Discord (dashboard/routes/privacy-me.js). A fake
 * core/privacy-manager.js; the real one is covered by tests/privacy-manager*.test.js. Covered: signed out, status,
 * saving the two switches (only what changed is written), the once-a-day download and once-an-hour delete, DELETE typed
 * to confirm, and the page itself (CSRF on every form, no script).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USER = '100000000000000549';

function fakeManager({ settings = { opt_out_message_logging: 0, opt_out_leaderboards: 0 }, lastExport = null, lastDelete = null } = {}) {
    const calls = { optOut: [], exported: [], deleted: [] };
    const state = { ...settings };
    const manager = {
        KEPT_CATEGORIES: ['Moderation records'],
        EXPORT_COOLDOWN_SECONDS: 86400,
        DELETE_COOLDOWN_SECONDS: 3600,
        getStatus: async () => ({ settings: { ...state }, lastExport, lastDelete }),
        secondsSinceLast: async (id, action) => (action === 'export' ? lastExport : lastDelete),
        setOptOut: async (id, what, out) => {
            calls.optOut.push([id, what, out]);
            state[what === 'message-logging' ? 'opt_out_message_logging' : 'opt_out_leaderboards'] = out ? 1 : 0;
            return { purgedMessages: what === 'message-logging' && out ? 7 : 0 };
        },
        buildExport: async (id) => { calls.exported.push(id); return { buffer: Buffer.from(JSON.stringify({ user: id })), summary: { tables: 1, rows: 1 } }; },
        deleteUserData: async (id) => { calls.deleted.push(id); return { deleted: { a: 3 }, anonymised: {}, failed: [], rows: 3 }; },
    };
    return { manager, calls };
}

async function app(opts = {}) {
    const { manager, calls } = fakeManager(opts);
    const session = {};
    const a = express();
    a.use((req, res, next) => { req.session = session; if (req.headers['x-user']) req.user = { id: req.headers['x-user'] }; next(); });
    a.set('view engine', 'ejs');
    a.engine('ejs', (file, locals, cb) => cb(null, JSON.stringify({ view: path.basename(file), signedIn: locals.signedIn, status: locals.status, message: locals.message, error: locals.error, deletedRows: locals.deletedRows })));
    a.set('views', path.join(root, 'dashboard/views'));
    a.use(createPrivacyMeRouter({ manager, limits: false }));
    const server = http.createServer(a);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const go = async (p, { method = 'GET', body = null, user = USER } = {}) => {
        const headers = { ...(user ? { 'x-user': user } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) };
        const res = await fetch(base + p, { method, redirect: 'manual', headers, body });
        const text = await res.text();
        let page = null;
        try { page = JSON.parse(text); } catch { /* not the page */ }
        return { status: res.status, location: res.headers.get('location'), headers: res.headers, text, page };
    };
    return { go, calls, close: () => new Promise((r) => server.close(r)) };
}

test('signed out: the sign-in prompt, and every action sends you back to the page', async () => {
    const t = await app();
    try {
        const r = await t.go('/privacy/me', { user: null });
        assert.equal(r.page.view, 'privacy-me.ejs');
        assert.equal(r.page.signedIn, false);
        assert.equal(r.page.status, null);
        assert.equal((await t.go('/privacy/me/export', { user: null })).location, '/privacy/me');
        assert.equal((await t.go('/privacy/me/delete', { user: null, method: 'POST', body: 'confirm=DELETE' })).location, '/privacy/me');
        assert.equal((await t.go('/privacy/me', { user: 'not-a-snowflake' })).page.signedIn, false);
        assert.deepEqual(t.calls.deleted, []);
    } finally { await t.close(); }
});

test('signed in: the two switches, and saving writes only what changed', async () => {
    const t = await app();
    try {
        const r = await t.go('/privacy/me');
        assert.deepEqual([r.page.status.messageLogging, r.page.status.leaderboards], ['keep', 'show']);
        let s = await t.go('/privacy/me/settings', { method: 'POST', body: 'message_logging=stop&leaderboards=show' });
        assert.equal(s.status, 303);
        assert.deepEqual(t.calls.optOut, [[USER, 'message-logging', true]]);
        const after = await t.go('/privacy/me');
        assert.match(after.page.message, /no longer keeps copies of your messages, and the 7 it had are deleted/);
        assert.equal(after.page.status.messageLogging, 'stop');
        s = await t.go('/privacy/me/settings', { method: 'POST', body: 'message_logging=stop&leaderboards=show' });
        assert.equal(t.calls.optOut.length, 1, 'nothing changed: nothing written');
        assert.equal((await t.go('/privacy/me')).page.message, 'Nothing changed.');
        await t.go('/privacy/me/settings', { method: 'POST', body: 'message_logging=bogus&leaderboards=hide' });
        assert.equal(t.calls.optOut.length, 1, 'an unknown value changes nothing');
    } finally { await t.close(); }
});

test('download: a JSON attachment, at most once a day', async () => {
    const t = await app();
    try {
        const r = await t.go('/privacy/me/export');
        assert.equal(r.status, 200);
        assert.match(r.headers.get('content-disposition'), /attachment; filename="certifried-discord-data-\d{4}-\d{2}-\d{2}\.json"/);
        assert.equal(r.headers.get('cache-control'), 'no-store');
        assert.deepEqual(JSON.parse(r.text), { user: USER });
    } finally { await t.close(); }
    const t2 = await app({ lastExport: 600 });
    try {
        const r = await t2.go('/privacy/me/export');
        assert.equal(r.status, 303);
        assert.deepEqual(t2.calls.exported, []);
        assert.match((await t2.go('/privacy/me')).page.error, /once a day\. Try again in 23 h/);
    } finally { await t2.close(); }
});

test('delete: only with DELETE typed, and not twice within the hour', async () => {
    const t = await app();
    try {
        await t.go('/privacy/me/delete', { method: 'POST', body: 'confirm=delete' });
        assert.deepEqual(t.calls.deleted, []);
        assert.match((await t.go('/privacy/me')).page.error, /Type DELETE/);
        const r = await t.go('/privacy/me/delete', { method: 'POST', body: 'confirm=DELETE' });
        assert.equal(r.status, 303);
        assert.deepEqual(t.calls.deleted, [USER]);
        const p = (await t.go('/privacy/me')).page;
        assert.equal(p.message, 'Done. Your data is deleted.');
        assert.equal(p.deletedRows, 3);
    } finally { await t.close(); }
    const t2 = await app({ lastDelete: 120 });
    try {
        await t2.go('/privacy/me/delete', { method: 'POST', body: 'confirm=DELETE' });
        assert.deepEqual(t2.calls.deleted, []);
    } finally { await t2.close(); }
});

test('the page renders signed out and signed in, with CSRF on every form and no script', () => {
    const file = path.join(root, 'dashboard/views/privacy-me.ejs');
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /<script/i);
    const opts = { views: [path.join(root, 'dashboard/views')] };
    const out = ejs.render(src, { signedIn: false, status: null, kept: [], csrfToken: 'tok' }, { ...opts, filename: file });
    assert.match(out, /Sign in with Discord/);
    const inn = ejs.render(src, { signedIn: true, status: { messageLogging: 'stop', leaderboards: 'show', lastExport: null, lastDelete: 7200 }, kept: ['Moderation records'], csrfToken: 'tok', message: 'Done. Your data is deleted.', deletedRows: 0 }, { ...opts, filename: file });
    const forms = inn.match(/<form[^>]*method="post"/g) || [];
    assert.equal(forms.length, 2);
    assert.equal((inn.match(/name="_csrf" value="tok"/g) || []).length, 2);
    assert.match(inn, /value="stop" checked/);
    assert.match(inn, /There was nothing to delete\./);
    assert.match(inn, /2 h ago/);
});

test('the footer links both privacy pages, and the opt-out reaches the bot processes', () => {
    const footer = fs.readFileSync(path.join(root, 'dashboard/views/partials/site-footer.ejs'), 'utf8');
    assert.match(footer, /href="\/privacy\/me"/);
    assert.match(footer, /href="\/privacy\/viewer"/);
    const settings = fs.readFileSync(path.join(root, 'core/privacy-settings.js'), 'utf8');
    assert.match(settings, /publishInvalidate\(MESSAGE_LOGGING_BUS, \[String\(userId\), !!patch\.opt_out_message_logging\]\)/);
    const cache = fs.readFileSync(path.join(root, 'utils/message-cache.js'), 'utf8');
    assert.match(cache, /registerInvalidator\(MESSAGE_LOGGING_BUS,/);
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    assert.match(server, /import\('\.\/routes\/privacy-me\.js'\)/);
});
