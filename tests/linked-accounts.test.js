import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { parseHTML } from 'linkedom';
import { dialogStandIn } from './fixtures/dialog.js';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { linkedAccounts, unlinkAccount } = await import('../core/linked-accounts.js');
const { createLinkedAccountsRouter } = await import('../dashboard/routes/linked-accounts.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { default: encryption } = await import('../utils/encryption.js');
const { default: pool } = await import('../utils/db.js');
test.after(() => pool.end().catch(() => {}));

/*
 * /settings/accounts: every account a person has linked, from the tables the features keep (core/linked-accounts.js), with Unlink.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
const ME = '100000000000000009';

/** A stand-in database: rows by table; remembers what was run. */
function fakeDb(rows = {}, broken = []) {
    const ran = [];
    return { ran, async execute(sql, params) {
        ran.push([sql.replace(/\s+/g, ' ').trim(), params]);
        const table = sql.match(/(?:FROM|UPDATE)\s+(\w+)/)[1];
        if (broken.includes(table)) throw new Error('gone');
        return [/^\s*DELETE/i.test(sql) ? { affectedRows: 1 } : rows[table] || []];
    } };
}
const get = async (rows, broken) => { const db = fakeDb(rows, broken); const r = await linkedAccounts(ME, { db }); return { ...r, db, of: (k) => r.accounts.find((a) => a.key === k) }; };

test('every account is there, linked or not, and only the person\'s own rows are read', async () => {
    const none = await get();
    assert.deepEqual(none.accounts.map((a) => a.key), ['twitch', 'discord-links', 'steam', 'destiny', 'spotify', 'throne', 'buymeacoffee'], 'Last.fm only for those who have it');
    assert.ok(none.accounts.every((a) => a.linked === null && (a.page || a.command) && a.use));
    assert.deepEqual(none.channels, []);
    assert.ok(none.db.ran.length > 8 && none.db.ran.every(([, p]) => p.length === 1 && p[0] === ME));

    const all = await get({
        community_twitch_links: [{ twitch_username: 'hazel_guess', link_source: 'guess' }, { twitch_username: 'hazelplays', link_source: 'oauth' }],
        steam_links: [{ steam_id64: '76561190000000001', linked_at: new Date('2026-11-02'), game_count: 214, sync_status: 'ok' }],
        lastfm_accounts: [{ lastfm_username: 'hazel', linked_at: null }],
        bmc_user_links: [{ linked_at: new Date('2026-10-01'), key_rejected_at: new Date('2026-12-01') }],
        stream_bot_channels: [{ platform: 'kick', display_name: null, login: 'hazelplays' }],
        stream_platform_accounts: [{ platform: 'youtube', platform_username: 'Hazel' }],
    });
    assert.deepEqual([all.of('twitch').linked.as, all.of('twitch').linked.guess], ['hazelplays', undefined], 'a sign-in counts before a guess from the name');
    assert.equal(all.of('steam').linked.note, '214 games');
    assert.equal(all.of('lastfm').linked.as, 'hazel');
    assert.equal(all.of('buymeacoffee').linked.bad, true);
    assert.deepEqual(all.channels.map((c) => [c.platform, c.name, c.manage]), [['Kick', 'hazelplays', '/stream/bot/connections'], ['YouTube', 'Hazel', '/stream']]);
    assert.equal((await get({ community_twitch_links: [{ twitch_username: 'hazel_guess', link_source: 'guess' }] })).of('twitch').linked.guess, true);
});

test('one table that cannot be read does not take the page down', async () => {
    const r = await get({ throne_user_links: [{ throne_username: 'hazel' }] }, ['steam_links', 'stream_bot_channels']);
    assert.deepEqual([r.of('steam').linked, r.of('steam').failed, r.of('throne').linked.as], [null, true, 'hazel']);
});

test('unlinking deletes the person\'s own link, and Discord is told before its sign-in is forgotten', async () => {
    for (const [key, table] of [['spotify', 'spotify_links'], ['throne', 'throne_user_links'], ['lastfm', 'lastfm_accounts']]) {
        const db = fakeDb();
        assert.equal(await unlinkAccount(ME, key, { db }), true);
        assert.deepEqual([db.ran.length, db.ran[0][0].startsWith(`DELETE FROM ${table} WHERE `), db.ran[0][1]], [1, true, [ME]], key);
    }
    for (const other of ['twitch', 'buymeacoffee', 'constructor', '', undefined]) assert.equal(await unlinkAccount(ME, other, { db: fakeDb() }), false, String(other));

    const told = [];
    const rows = { user_linked_role_tokens: [{ access_token_enc: JSON.stringify(encryption.encrypt('not-a-token')) }] };
    const roles = async () => ({ _schema: [{ key: 'is_partner' }, { key: 'is_vip' }], pushMetadata: async (token, values) => told.push([token, values]) });
    const db = fakeDb(rows);
    assert.equal(await unlinkAccount(ME, 'discord-links', { db, roles }), true);
    assert.deepEqual(told, [['not-a-token', { is_partner: false, is_vip: false }]]);
    assert.match(db.ran.at(-1)[0], /^DELETE FROM user_linked_role_tokens/);
    const down = fakeDb(rows);
    await unlinkAccount(ME, 'discord-links', { db: down, roles: async () => ({ _schema: [], pushMetadata: async () => { throw new Error('down'); } }) });
    assert.match(down.ran.at(-1)[0], /^DELETE FROM user_linked_role_tokens/, 'also when Discord does not answer');
});

test('reading the accounts needs no encryption key (the theme check and the guide pictures draw this page without one)', () => {
    const script = "const { linkedAccounts } = await import('./core/linked-accounts.js'); const { accounts } = await linkedAccounts('100000000000000009', { db: { execute: async () => [[]] } }); console.log(`read ${accounts.length}`); process.exit(0);";
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, env: { ...process.env, BOT_ENCRYPTION_KEY: '' }, encoding: 'utf8' });
    assert.match(out, /read [1-9]/);
});

const page = async (rows) => engine.renderFile(path.join(root, 'dashboard/views/settings-accounts.ejs'), { user: { id: ME, username: 'hazel' }, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', ...(await linkedAccounts(ME, { db: fakeDb(rows) })) });

test('the page offers Link for what is missing and Unlink for what is there, and only through addresses that exist', async () => {
    const { document } = parseHTML(await page({ throne_user_links: [{ throne_username: 'hazel <b>' }], community_twitch_links: [{ twitch_username: 'hazelplays', link_source: 'oauth' }] }));
    const row = (k) => document.querySelector(`[data-account="${k}"]`);
    assert.ok(row('throne').querySelector('[data-unlink]') && row('throne').textContent.includes('hazel <b>'));
    assert.equal(row('throne').querySelector('[data-when="none"]').hasAttribute('hidden'), true);
    assert.deepEqual([row('twitch').getAttribute('data-url'), row('twitch').getAttribute('data-method')], ['/link/twitch/unlink', 'POST']);
    assert.equal(row('steam').querySelector('[data-unlink]'), null);
    assert.match(row('steam').textContent, /Link it with \/steam link/);
    const source = ['dashboard/server.js', ...fs.readdirSync(path.join(root, 'dashboard/routes')).filter((f) => f.endsWith('.js')).map((f) => `dashboard/routes/${f}`)].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    for (const a of (await linkedAccounts(ME, { db: fakeDb() })).accounts) if (a.page) assert.ok(source.includes(`get('${a.page}'`), a.page);
    assert.match(fs.readFileSync(path.join(root, 'dashboard/routes/link-twitch.js'), 'utf8'), /post\('\/link\/twitch\/unlink'/);
    assert.match(fs.readFileSync(path.join(root, 'dashboard/routes/api/me/buymeacoffee.js'), 'utf8'), /delete\('\/link'/);
});

test('roles for a Twitch fact: the page, the guide and the comparison name facts that Discord can ask for', async () => {
    const { _schema } = await import('../core/discord-linked-roles.js');
    const { getGuide } = await import('../dashboard/content/guides/index.js');
    const { COMPARE } = await import('../dashboard/content/compare/bots.js');
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/streaming.ejs'), 'utf8');
    const block = page.slice(page.indexOf('id="st-links-title"'), page.indexOf("include('partials/manage/add-streamer'"));
    const step = getGuide('twitch-tools').steps.find((s) => /Twitch fact/.test(s.title)).text.join(' ');
    const known = new Set(_schema.map((f) => f.key));
    for (const text of [block, step, COMPARE.certifried.cells['soc-linkedroles'].note]) {
        for (const [word, key] of [['partner', 'is_partner'], ['VIP', 'is_vip'], ['moderator', 'is_mod']]) assert.ok(text.includes(word) && known.has(key), word);
        assert.doesNotMatch(text, /subscri|tier/i, 'who is subscribed is not known');
    }
    assert.ok(block.includes('Add requirement') && block.includes('href="/settings/accounts"'));
});

test('the settings and the profile lead there', () => {
    for (const v of ['settings-tailwind', 'profile-tailwind']) assert.ok(fs.readFileSync(path.join(root, `dashboard/views/${v}.ejs`), 'utf8').includes('href="/settings/accounts"'), v);
});

test('signed out one is sent to the sign-in; signed in one can only unlink one\'s own', async () => {
    const calls = [];
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { const id = req.get('x-test-user'); req.isAuthenticated = () => !!id; if (id) req.user = { id }; res.render = (view, locals) => res.json({ view, me: locals.user.id }); next(); });
    app.use(createLinkedAccountsRouter({ list: async () => ({ accounts: [], channels: [] }), unlink: async (id, key) => { calls.push([id, key]); if (key === 'boom') throw new Error('x'); return key === 'throne'; } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const go = (url, { user, body } = {}) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { redirect: 'manual', method: body ? 'POST' : 'GET', headers: { ...(user ? { 'x-test-user': user } : {}), 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    try {
        assert.equal((await go('/settings/accounts')).headers.get('location'), '/auth/discord?returnTo=%2Fsettings%2Faccounts');
        assert.deepEqual(await (await go('/settings/accounts', { user: ME })).json(), { view: 'settings-accounts', me: ME });
        assert.equal((await go('/api/me/accounts/unlink', { body: { account: 'throne' } })).status, 401);
        assert.equal((await go('/api/me/accounts/unlink', { user: ME, body: { account: 'throne', userId: '100000000000000001' } })).status, 200);
        assert.equal((await go('/api/me/accounts/unlink', { user: ME, body: { account: 'nothing' } })).status, 400);
        assert.equal((await go('/api/me/accounts/unlink', { user: ME, body: { account: 'boom' } })).status, 500);
        assert.deepEqual(calls.map(([id]) => id), [ME, ME, ME], 'never an id from the request');
    } finally { server.close(); }
});

test('Unlink asks first, calls the account\'s own address and turns the row round', async () => {
    const dom = parseHTML(await page({ throne_user_links: [{ throne_username: 'hazel' }], community_twitch_links: [{ twitch_username: 'hazelplays', link_source: 'oauth' }] }));
    const { document } = dom, calls = [];
    let answer = { ok: true, url: 'https://x/link/twitch?unlinked=1' };
    dom.HTMLElement.prototype.focus = function () {};
    const window = { document, fetch: async (url, o) => { calls.push([o.method, url, o.body]); return { status: 200, json: async () => ({}), ...answer }; }, CFDialog: dialogStandIn({ yes: false }) };
    window.window = window;
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/linked-accounts.js'), 'utf8'), window);
    const press = async (k) => { document.querySelector(`[data-account="${k}"] [data-unlink]`).dispatchEvent(new dom.Event('click', { bubbles: true })); await new Promise((r) => setTimeout(r, 5)); };
    const shown = (k, when) => !document.querySelector(`[data-account="${k}"] .la-do [data-when="${when}"]`).hidden;
    await press('throne');
    assert.match(window.CFDialog.asked[0], /^Unlink Throne\? The Throne commands/);
    assert.deepEqual(calls, [], 'nothing happens on Cancel');
    window.CFDialog.yes = true;
    await press('throne'); await press('twitch');
    assert.deepEqual(calls, [['POST', '/api/me/accounts/unlink', '{"account":"throne"}'], ['POST', '/link/twitch/unlink', undefined]]);
    assert.deepEqual([shown('throne', 'linked'), shown('throne', 'none')], [false, true]);
    assert.equal(document.getElementById('la-status').textContent, 'Twitch is unlinked.');
});

test('a Twitch unlink that failed says so', async () => {
    const dom = parseHTML(await page({ community_twitch_links: [{ twitch_username: 'hazelplays', link_source: 'oauth' }] }));
    const { document } = dom;
    const window = { document, fetch: async () => ({ ok: true, status: 200, url: 'https://x/link/twitch?error=server_error', json: async () => { throw new Error('html'); } }), CFDialog: dialogStandIn() };
    window.window = window;
    vm.runInNewContext(fs.readFileSync(path.join(root, 'dashboard/public/js/linked-accounts.js'), 'utf8'), window);
    document.querySelector('[data-unlink]').dispatchEvent(new dom.Event('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 5));
    assert.match(document.getElementById('la-status').textContent, /did not work/);
    assert.equal(document.querySelector('[data-unlink]').disabled, false);
});
