import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import pool from '../utils/db.js';
import linkTwitch, { completeTwitchLink } from '../dashboard/routes/link-twitch.js';
import authTwitch from '../dashboard/routes/auth-twitch.js';
import { deriveMetadata, _schema } from '../core/discord-linked-roles.js';
import { linkedRolePage } from '../dashboard/services/linked-role-pages.js';

/*
 * One page links a member's Twitch account (/link/twitch), and everything that asks "which Twitch account is yours" is
 * answered by it: /creator analytics, /redeems and Discord Linked Roles read twitch_oauth_accounts, which only the
 * other, never working page wrote.
 */
const ANN = '300000000000000001';

async function withPool(fn, run) {
    const real = { execute: pool.execute, fetch: globalThis.fetch };
    pool.execute = fn;
    try { return await run(); } finally { pool.execute = real.execute; globalThis.fetch = real.fetch; }
}

test('a sign-in is remembered as the member\'s own account, without its token, also with no shared server', async () => {
    const wrote = [];
    let went;
    const req = { query: { code: 'c', state: 's' }, session: { twitchLinkFlow: true, twitchLinkState: 's' }, isAuthenticated: () => true, user: { id: ANN, username: 'ann', guilds: [] } };
    await withPool(async (sql, params) => { wrote.push([sql, params]); return [{ affectedRows: 1 }]; }, async () => {
        globalThis.fetch = async (url) => ({ ok: true, json: async () => (String(url).includes('token') ? { access_token: 'secret-token', refresh_token: 'secret-refresh' } : { data: [{ id: '555', login: 'ann_tv' }] }) });
        await completeTwitchLink(req, { redirect: (to) => { went = to; } });
    });
    assert.match(wrote[0][0], /INSERT INTO twitch_oauth_accounts/);
    assert.deepEqual(wrote[0][1], [ANN, '555', 'ann_tv']);
    assert.doesNotMatch(JSON.stringify(wrote), /secret/);
    assert.equal(went, '/link/twitch?success=1&count=0');
});

test('the old address leads to the one page; unlinking forgets the account everywhere', async () => {
    const gone = [];
    const app = express();
    app.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: ANN }; next(); });
    app.use(authTwitch, linkTwitch);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const at = `http://127.0.0.1:${server.address().port}`;
    const realFetch = globalThis.fetch;
    try {
        const old = await realFetch(`${at}/auth/twitch/link?guildId=1`, { redirect: 'manual' });
        assert.equal(old.headers.get('location'), '/link/twitch');
        await withPool(async (sql, params) => { gone.push([/FROM (\w+)/.exec(sql)[1], params[0]]); return [{ affectedRows: 1 }]; }, () => realFetch(`${at}/link/twitch/unlink`, { method: 'POST', redirect: 'manual' }));
        assert.deepEqual(gone, [['community_twitch_links', ANN], ['twitch_oauth_accounts', ANN]]);
    } finally { server.close(); }
});

test('Linked Roles offer only what is known, and Partner is looked up', async () => {
    assert.deepEqual(_schema.map((f) => f.key), ['is_partner', 'is_vip', 'is_mod']);
    const db = async (sql) => (/twitch_oauth_accounts/.test(sql) ? [[{ twitch_user_id: '555', twitch_username: 'old_name' }]] : [[{ vip_flag: 1, mod_flag: 0 }]]);
    const derive = (user) => withPool(db, () => deriveMetadata(ANN, { twitchUser: async () => user }));
    assert.deepEqual(await derive({ login: 'ann_tv', broadcaster_type: 'partner' }), { platform_username: 'ann_tv', is_partner: true, is_vip: true, is_mod: false });
    assert.equal((await derive({ login: 'ann_tv', broadcaster_type: 'affiliate' })).is_partner, false);
    assert.equal(await derive(null), null, 'Twitch not answering takes nothing away');
    assert.equal(await withPool(async () => [[]], () => deriveMetadata(ANN, { twitchUser: async () => ({}) })), null);
    assert.match(linkedRolePage({ fieldCount: 0 }).bodyHtml, /href="\/link\/twitch"/);
});
