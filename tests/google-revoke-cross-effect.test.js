import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';
import { createViewerSignIn, VIEWER_PROVIDERS } from '../core/stream-bot/viewer-signin.js';
import { createPrivacyViewerRouter } from '../dashboard/routes/privacy-viewer.js';
import { youtubeAccountDelete } from '../core/stream-bot/youtube/privacy.js';

/*
 * A Google revoke (https://oauth2.googleapis.com/revoke) is not per token: it withdraws everything the Google account
 * granted CertiFried's OAuth client. The /privacy/viewer YouTube sign-in (youtube.readonly) uses the same client as the
 * stream bot's "Link YouTube" (youtube.force-ssl), so revoking the viewer token silently unlinked a streamer's own
 * stream bot channel (found recording the Google verification demo, 2026-11-21). Covered here, with no network and no
 * database: the viewer sign-in never calls Google's revoke endpoint (also when channels.list fails); Twitch and Kick
 * tokens are still revoked (per token there); the page sends a viewer whose channel is also linked to Connections, and
 * everyone else to Google's third-party connections page; and Unlink / /privacy delete (youtubeAccountDelete) skip the
 * Google revoke while another CertiFried account still has the same channel linked.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAN = 'UCabcdefghijklmnopqrstuv';

function google({ channelsOk = true } = {}) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        calls.push({ url: u, body: init.body ? String(init.body) : '' });
        if (u === VIEWER_PROVIDERS.youtube.token) return new Response(JSON.stringify({ access_token: 'VIEWER-AT', expires_in: 3599 }), { status: 200 });
        if (u.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
            return channelsOk ? new Response(JSON.stringify({ items: [{ id: FAN, snippet: { title: 'Maple Fan', customUrl: '@MapleFan88' } }] }), { status: 200 })
                : new Response('{}', { status: 403 });
        }
        if (u === VIEWER_PROVIDERS.twitch.token) return new Response(JSON.stringify({ access_token: 'tw-access' }), { status: 200 });
        if (u === VIEWER_PROVIDERS.twitch.validate) return new Response(JSON.stringify({ user_id: '555001', login: 'maplefan_88', scopes: [] }), { status: 200 });
        return new Response('{}', { status: 200 });
    };
    return { calls, fetchImpl };
}
const creds = { youtube: { clientId: 'gid', clientSecret: 'gsec' }, twitch: { clientId: 'tw', clientSecret: 'tws' } };

test('viewer sign-in: the Google token is never revoked, on success or failure; Twitch still is', async () => {
    for (const channelsOk of [true, false]) {
        const g = google({ channelsOk });
        const si = createViewerSignIn({ creds, baseUrl: 'https://example.test', fetchImpl: g.fetchImpl });
        const s = si.start('youtube');
        const saved = { provider: 'youtube', state: s.state, verifier: s.verifier, at: Date.now() };
        let reason = null;
        try { await si.finish('youtube', { code: 'abc', state: s.state }, saved); } catch (e) { reason = e.reason; }
        assert.equal(reason, channelsOk ? null : 'provider');
        assert.deepEqual(g.calls.map((c) => c.url.split('?')[0]), [VIEWER_PROVIDERS.youtube.token, 'https://www.googleapis.com/youtube/v3/channels'], `only token + channels.list (channelsOk=${channelsOk})`);
        assert.ok(!g.calls.some((c) => c.url.includes('revoke')), 'Google revoke never called');
    }
    assert.equal(VIEWER_PROVIDERS.youtube.revoke, null);
    const g = google();
    const si = createViewerSignIn({ creds, baseUrl: 'https://example.test', fetchImpl: g.fetchImpl });
    const s = si.start('twitch');
    await si.finish('twitch', { code: 'abc', state: s.state }, { provider: 'twitch', state: s.state, at: Date.now() });
    assert.ok(g.calls.some((c) => c.url === VIEWER_PROVIDERS.twitch.revoke && c.body.includes('token=tw-access')), 'Twitch revokes per token, so it stays');
    for (const f of ['core/stream-bot/viewer-signin.js', 'dashboard/routes/privacy-viewer.js']) {
        assert.ok(!fs.readFileSync(path.join(root, f), 'utf8').includes('oauth2.googleapis.com/revoke'), `${f} never names Google's revoke endpoint`);
    }
});

async function app(youtubeLinked) {
    const signIn = {
        configured: () => true,
        start: (p) => ({ url: `https://${p}.example/authorize`, state: `s-${p}`, verifier: 'v' }),
        finish: async () => ({ platform: 'youtube', id: FAN, login: 'maplefan88', name: 'Maple Fan' }),
    };
    const privacy = { exportForAccounts: async () => ({ tables: {}, note: 'n' }), deleteForAccounts: async () => ({ deleted: {} }) };
    const session = {};
    const asked = [];
    const a = express();
    a.use((req, res, next) => { req.session = session; next(); });
    a.engine('ejs', (file, locals, cb) => cb(null, JSON.stringify({ youtubeAccess: locals.youtubeAccess })));
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use(createPrivacyViewerRouter({ signIn, privacy, limits: false, youtubeLinked: youtubeLinked && (async (id) => { asked.push(id); return youtubeLinked(id); }) }));
    const server = http.createServer(a);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = async () => JSON.parse(await (await fetch(base + '/privacy/viewer')).text());
    await fetch(base + '/privacy/viewer/youtube', { redirect: 'manual' });
    await fetch(base + '/privacy/viewer/youtube/callback?code=c&state=s-youtube', { redirect: 'manual' });
    return { page, asked, close: () => new Promise((r) => server.close(r)) };
}

test('page: a channel also linked to CertiFried is sent to Connections; others to Google; a failed check says Connections', async () => {
    let t = await app(async () => true);
    try {
        assert.deepEqual((await t.page()).youtubeAccess, { linked: true });
        assert.deepEqual(t.asked, [FAN], 'checked by channel id');
    } finally { await t.close(); }
    t = await app(async () => false);
    try { assert.deepEqual((await t.page()).youtubeAccess, { linked: false }); } finally { await t.close(); }
    t = await app(async () => { throw new Error('db down'); });
    try { assert.deepEqual((await t.page()).youtubeAccess, { linked: true }, 'unsure: the advice that cannot unlink anyone'); } finally { await t.close(); }

    const file = path.join(root, 'dashboard/views/privacy-viewer.ejs');
    const r = (youtubeAccess) => ejs.render(fs.readFileSync(file, 'utf8'), { user: null, providers: { youtube: true }, accounts: [{ platform: 'youtube', login: 'maplefan88', name: 'Maple Fan' }], counts: [], message: null, error: null, deleted: null, csrfToken: 't', youtubeAccess }, { filename: file });
    const linked = r({ linked: true });
    assert.ok(linked.includes('data-youtube-access="linked"') && linked.includes('href="/stream/bot/connections"'));
    assert.ok(!linked.includes('data-youtube-access="google"'));
    const plain = r({ linked: false });
    assert.ok(plain.includes('data-youtube-access="google"') && plain.includes('https://myaccount.google.com/connections'));
    assert.ok(!r(null).includes('data-youtube-access'), 'no YouTube account: no note');
    const out = ejs.render(fs.readFileSync(file, 'utf8'), { user: null, providers: { youtube: true }, accounts: [], counts: null, message: null, error: null, deleted: null }, { filename: file });
    assert.ok(!/used once and then revoked/.test(out), 'the page no longer claims the Google sign-in is revoked');
    const policy = fs.readFileSync(path.join(root, 'dashboard/views/privacy-tailwind.ejs'), 'utf8');
    assert.ok(!/revoked at once/.test(policy) && !/the token is then revoked/.test(policy), 'the Privacy Policy no longer claims it either');
});

/** A fake pool for youtubeAccountDelete: rows of stream_platform_accounts and a destination count. */
function fakeDb(rows, destinationCount = 0) {
    const sql = [];
    return {
        sql,
        rows,
        async query(q, params = []) {
            sql.push(q);
            if (/^SELECT id, platform_user_id/.test(q)) return [rows.filter((r) => r.owner_discord_id === params[0])];
            if (/COUNT\(\*\) AS n FROM `stream_destinations`/.test(q)) return [[{ n: destinationCount }]];
            if (/COUNT\(\*\) AS n FROM `stream_platform_accounts` WHERE platform = 'youtube' AND platform_user_id = \?/.test(q)) {
                return [[{ n: rows.filter((r) => r.platform_user_id === params[0] && r.id !== params[1]).length }]];
            }
            if (/^DELETE FROM/.test(q)) {
                const i = rows.findIndex((r) => r.id === params[0]);
                if (i >= 0) rows.splice(i, 1);
                return [{ affectedRows: i >= 0 ? 1 : 0 }];
            }
            throw new Error(`unexpected query: ${q}`);
        },
    };
}
const encryption = { decrypt: (v) => v.plain };
const tok = (plain) => JSON.stringify({ plain });

test('Unlink / /privacy delete: no Google revoke while another CertiFried account has the same channel linked', async () => {
    const db = fakeDb([
        { id: 1, owner_discord_id: '555', platform_user_id: FAN, access_token: tok('AT-1'), refresh_token: tok('RT-1') },
        { id: 2, owner_discord_id: '666', platform_user_id: FAN, access_token: tok('AT-2'), refresh_token: tok('RT-2') },
    ]);
    const revoked = [];
    const fetchImpl = async (url, init) => { revoked.push(`${url} ${init.body}`); return new Response(null, { status: 200 }); };
    assert.deepEqual(await youtubeAccountDelete(db, '555', { onlyUnused: true, revoke: true, encryption, fetchImpl }), { stream_platform_accounts: 1 });
    assert.deepEqual(revoked, [], 'shared channel: only our row is deleted');
    assert.deepEqual(await youtubeAccountDelete(db, '666', { revoke: true, encryption, fetchImpl }), { stream_platform_accounts: 1 });
    assert.deepEqual(revoked, ['https://oauth2.googleapis.com/revoke token=RT-2'], 'the last link is revoked, refresh token first');
    assert.equal(db.rows.length, 0);
    const kept = fakeDb([{ id: 3, owner_discord_id: '777', platform_user_id: FAN, access_token: tok('AT-3'), refresh_token: tok('RT-3') }], 1);
    assert.deepEqual(await youtubeAccountDelete(kept, '777', { onlyUnused: true, revoke: true, encryption, fetchImpl }), {}, 'multicast still uses it');
    assert.equal(revoked.length, 1);
});
