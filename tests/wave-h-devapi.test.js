import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createKeyStore, newKey, hashKey, looksLikeKey, cleanScopes, safeEvent, createEventHub, attachDevApi, READ_ONLY, SCOPE_KEYS } from '../core/stream-bot/devapi/index.js';
import { createDeveloperRouter, DEV_BASE } from '../dashboard/routes/studio-web-developer.js';
import { setActivityLog } from '../core/stream-bot/activity/log.js';
import { createFeed } from '../core/stream-bot/feed.js';

/*
 * Wave H developer event API (core/stream-bot/devapi, dashboard/routes/studio-web-developer.js) against an in-memory key table and a fake
 * stream bot. Every key here is made by the test and is fake; no chat line or automation reaches a real channel.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';

/** The api_keys table in memory, answering the store's queries. */
function fakeDb() {
    const rows = []; let next = 1;
    const db = {
        rows,
        async query(sql, p = []) {
            if (/^SELECT 1 FROM/.test(sql)) return [[]];
            if (/SELECT COUNT\(\*\) AS n/.test(sql)) return [[{ n: rows.filter((r) => r.profile_id === p[0] && !r.revoked_at).length }]];
            if (/^INSERT INTO/.test(sql)) { const [profile_id, name, key_prefix, key_hash, scopes, created_by] = p; rows.push({ id: next, profile_id, name, key_prefix, key_hash, scopes, created_by, created_at: new Date(), last_used_at: null, revoked_at: null }); return [{ insertId: next++ }]; }
            if (/SET revoked_at/.test(sql)) { const r = rows.find((x) => x.id === p[0] && x.profile_id === p[1] && !x.revoked_at); if (r) r.revoked_at = new Date(); return [{ affectedRows: r ? 1 : 0 }]; }
            if (/SET last_used_at/.test(sql)) { const r = rows.find((x) => x.id === p[0]); if (r) r.last_used_at = new Date(); return [{ affectedRows: 1 }]; }
            if (/WHERE key_hash = \?/.test(sql)) return [rows.filter((r) => r.key_hash === p[0])];
            if (/WHERE profile_id = \? ORDER BY/.test(sql)) return [rows.filter((r) => r.profile_id === p[0])];
            if (/FROM tokes_custom_commands/.test(sql)) return [p[0] === 'twitch' ? [{ command_name: 'discord', response: 'Join us', cooldown: 5, mod_only: 0, is_enabled: 1 }] : []];
            throw new Error(`unexpected SQL ${sql}`);
        },
    };
    return db;
}

function rig({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', limits = {} } = {}) {
    const db = fakeDb();
    const activity = [];
    setActivityLog({ record: async (e) => { activity.push(e); return true; }, list: async () => [], available: async () => true });
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const vars = new Map([['deaths', '3']]);
    const sent = []; const runs = [];
    const sb = {
        pool: db,
        store: { prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async (id) => (id === 7 ? profile : null),
            listChannels: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UCx', login: 'Maple' }],
            listVariables: async () => [...vars].map(([key_name, value_text]) => ({ key_name, value_text })),
            variableStore: { get: async (p, o, k) => vars.get(k) ?? null, set: async (p, o, k, v) => { vars.set(k, v); return { ok: true }; } },
            listAutomations: async () => [{ id: 42, name: 'Boss fight', enabled: true, trigger_type: 'manual', actions: [{ type: 'chat.send', text: 'private' }] }, { id: 43, name: 'Off one', enabled: false }],
            getAutomation: async (p, id) => (id === 42 ? { id: 42, name: 'Boss fight', enabled: true, trigger_type: 'manual' } : id === 43 ? { id: 43, name: 'Off one', enabled: false } : null) },
        io: { sendChat: async (m) => { sent.push(m); return { ok: true }; } },
        engine: { runAutomation: async (p, a, ev, o) => { runs.push([a.id, o.vars, ev.metadata]); return { runId: 9, status: 'ok' }; } },
        devapi: { keys: createKeyStore({ db }), hub: createEventHub() },
    };
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createDeveloperRouter({ getSb: async () => sb, limits, keepAliveMs: 50 }));
    return { a, sb, db, activity, sent, runs, vars, profile };
}

function req(a, method, url, { body, key, raw = false } = {}) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const headers = data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {};
            if (key) headers.Authorization = `Bearer ${key}`;
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers }, (res) => {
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

async function makeKey(t, scopes = SCOPE_KEYS) {
    const r = await req(t.a, 'POST', '/stream/bot/api/developer/keys', { body: { name: 'Game mod', scopes } });
    assert.equal(r.status, 200, r.text);
    return r.body;
}

test('keys: format, only the hash is stored, scopes checked, read-only preset', async () => {
    const k = newKey();
    assert.ok(looksLikeKey(k.key));
    assert.equal(k.prefix, k.key.slice(0, 12));
    assert.equal(k.hash, hashKey(k.key));
    assert.ok(!looksLikeKey('cfk_short') && !looksLikeKey(`xyz_${'a'.repeat(43)}`));
    assert.deepEqual(READ_ONLY, ['events:read', 'commands:read', 'variables:read']);
    assert.equal(cleanScopes([]).ok, false);
    assert.equal(cleanScopes(['events:read', 'root:all']).ok, false);
    const db = fakeDb();
    const ks = createKeyStore({ db });
    const made = await ks.create(7, { name: 'Lumia', scopes: ['events:read'] });
    assert.ok(made.ok);
    const stored = JSON.stringify(db.rows);
    assert.ok(!stored.includes(made.key), 'the key itself is never stored');
    assert.ok(stored.includes(hashKey(made.key)));
    const listed = await ks.list(7);
    assert.ok(!JSON.stringify(listed).includes(made.key));
    assert.equal(listed[0].prefix, made.key.slice(0, 12));
    assert.equal((await ks.resolve(made.key)).profileId, 7);
    assert.equal(await ks.resolve(newKey().key), null, 'a forged key');
    assert.ok(await ks.revoke(7, made.id));
    assert.equal(await ks.resolve(made.key), null, 'a revoked key');
    assert.equal((await ks.create(7, { name: '', scopes: ['events:read'] })).ok, false);
});

test('events: only safe fields leave; test events and raw payloads never', () => {
    const ev = safeEvent({ id: 3, type: 'cheer', platform: 'twitch', channelId: '900', user: { id: '1', login: 'ann', name: 'Ann', roles: ['vip'], email: 'x@y' },
        amount: 100, currency: 'bits', message: 'gg', raw: { token: 'secret' }, metadata: { tier: '1000', ip: '10.0.0.1', accessToken: 'abc', nested: { a: 1 } }, occurredAt: new Date('2026-11-23T00:00:00Z') });
    assert.deepEqual(Object.keys(ev.metadata), ['tier']);
    assert.equal(ev.raw, undefined);
    assert.equal(ev.user.email, undefined);
    assert.equal(ev.occurredAt, '2026-11-23T00:00:00.000Z');
    assert.equal(safeEvent({ type: 'follow', test: true }), null);
    assert.equal(safeEvent({ type: '_closed' }), null);
    const hub = createEventHub({ maxPerKey: 1, maxPerProfile: 2 });
    const got = [];
    const off = hub.subscribe(7, 1, (e) => got.push(e.type));
    assert.equal(hub.subscribe(7, 1, () => {}), null, 'one stream per key here');
    assert.ok(hub.subscribe(7, 2, () => {}));
    assert.equal(hub.subscribe(7, 3, () => {}), null, 'two per channel here');
    hub.publish(7, { type: 'follow', platform: 'twitch', metadata: {} });
    hub.publish(8, { type: 'raid', platform: 'twitch', metadata: {} });
    off();
    hub.publish(7, { type: 'sub', platform: 'twitch', metadata: {} });
    assert.deepEqual(got, ['follow']);
    assert.deepEqual(hub.recent(7).map((e) => e.type), ['sub', 'follow']);
});

test('attachDevApi wraps feed.publish so the dashboard feed still gets every event', async () => {
    const feed = createFeed();
    const seen = [];
    feed.subscribe(7, (e) => seen.push(e.type));
    const d = await attachDevApi({ feed, store: { prefix: 'stream_bot_' }, pool: fakeDb() });
    feed.publish(7, { type: 'follow', platform: 'kick', metadata: {} });
    assert.deepEqual(seen, ['follow']);
    assert.equal(d.hub.recent(7)[0].type, 'follow');
});

test('the key API: missing, malformed, forged and revoked keys get 401; a missing scope gets 403 naming it', async () => {
    const t = rig();
    for (const key of [undefined, 'nope', `cfk_${'A'.repeat(43)}`]) assert.equal((await req(t.a, 'GET', `${DEV_BASE}/me`, { key })).status, 401);
    const ro = await makeKey(t, READ_ONLY);
    assert.ok(!t.activity.some((e) => JSON.stringify(e).includes(ro.key)), 'the key is not in the activity log');
    const me = await req(t.a, 'GET', `${DEV_BASE}/me`, { key: ro.key });
    assert.deepEqual(me.body.scopes, READ_ONLY);
    let r = await req(t.a, 'POST', `${DEV_BASE}/chat`, { key: ro.key, body: { platform: 'twitch', text: 'hi' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.scope, 'chat:send');
    r = await req(t.a, 'PUT', `${DEV_BASE}/variables/deaths`, { key: ro.key, body: { value: 4 } });
    assert.equal(r.body.scope, 'variables:write');
    assert.equal((await req(t.a, 'GET', `${DEV_BASE}/variables/deaths`, { key: ro.key })).body.value, '3');
    assert.equal((await req(t.a, 'GET', `${DEV_BASE}/commands`, { key: ro.key })).body.commands[0].name, 'discord');
    assert.equal((await req(t.a, 'POST', `/stream/bot/api/developer/keys/${ro.id}/revoke`)).status, 200);
    assert.equal((await req(t.a, 'GET', `${DEV_BASE}/me`, { key: ro.key })).status, 401);
    assert.ok(t.activity.some((e) => e.area === 'api' && e.action === 'revoke'));
});

test('the key API: chat (never YouTube), variables, automations; each write is in the activity log as the key', async () => {
    const t = rig();
    const k = await makeKey(t);
    let r = await req(t.a, 'POST', `${DEV_BASE}/chat`, { key: k.key, body: { platform: 'youtube', text: 'hi' } });
    assert.equal(r.body.error, 'youtube_refused');
    r = await req(t.a, 'POST', `${DEV_BASE}/chat`, { key: k.key, body: { platform: 'kick', text: 'hi' } });
    assert.equal(r.body.error, 'no_channel');
    r = await req(t.a, 'POST', `${DEV_BASE}/chat`, { key: k.key, body: { platform: 'twitch', text: 'hello chat' } });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(t.sent.map((m) => [m.platform, m.login, m.text]), [['twitch', 'maple', 'hello chat']]);
    r = await req(t.a, 'PUT', `${DEV_BASE}/variables/deaths`, { key: k.key, body: { value: 4 } });
    assert.equal(t.vars.get('deaths'), '4');
    assert.equal((await req(t.a, 'PUT', `${DEV_BASE}/variables/bad-name!`, { key: k.key, body: { value: 1 } })).status, 400);
    assert.equal((await req(t.a, 'POST', `${DEV_BASE}/automations/43/run`, { key: k.key, body: {} })).status, 409);
    assert.equal((await req(t.a, 'POST', `${DEV_BASE}/automations/1/run`, { key: k.key, body: {} })).status, 404);
    r = await req(t.a, 'POST', `${DEV_BASE}/automations/42/run`, { key: k.key, body: { args: { Level: '3', 'bad key!': 'x' } } });
    assert.equal(r.body.runId, 9);
    assert.deepEqual(t.runs[0][1], { 'args.level': '3' });
    // The numbers to run can be asked for (SBOT-54): names and on or off, nothing of what they do, and only with the right to run them.
    assert.deepEqual((await req(t.a, 'GET', `${DEV_BASE}/automations`, { key: k.key })).body.automations, [{ id: 42, name: 'Boss fight', enabled: true }, { id: 43, name: 'Off one', enabled: false }]);
    assert.equal((await req(t.a, 'GET', `${DEV_BASE}/automations`, { key: (await makeKey(t, ['events:read'])).key })).status, 403);
    const byKey = t.activity.filter((e) => e.actor?.kind === 'api');
    assert.deepEqual(byKey.map((e) => [e.area, e.action]), [['api', 'send'], ['counters', 'set'], ['automations', 'run']]);
    assert.equal(byKey[0].actor.id, `key:${k.id}`);
    assert.ok(!JSON.stringify(t.activity).includes(k.key));
});

test('the key API is rate limited per key', async () => {
    const t = rig({ limits: { apiWrite: 2 } });
    const k = await makeKey(t);
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await req(t.a, 'PUT', `${DEV_BASE}/variables/x`, { key: k.key, body: { value: i } })).status);
    assert.deepEqual(codes, [200, 200, 429]);
});

test('the event stream sends safe events as SSE and caps streams per key', async () => {
    const t = rig();
    const k = await makeKey(t, ['events:read']);
    const srv = t.a.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = srv.address().port;
    const open = () => new Promise((resolve) => {
        const r = http.request({ host: '127.0.0.1', port, path: `${DEV_BASE}/events`, headers: { Authorization: `Bearer ${k.key}` } }, (res) => resolve({ res, r }));
        r.end();
    });
    const one = await open();
    assert.equal(one.res.headers['content-type'], 'text/event-stream; charset=utf-8');
    let text = '';
    one.res.on('data', (c) => { text += c; });
    const two = await open();
    assert.equal(two.res.statusCode, 200);
    const three = await open();
    assert.equal(three.res.statusCode, 429);
    three.res.resume();
    await new Promise((r) => setTimeout(r, 20));
    t.sb.devapi.hub.publish(7, { type: 'raid', platform: 'twitch', amount: 12, raw: { secret: 'x' }, metadata: { viewers: 12, token: 'nope' } });
    await new Promise((r) => setTimeout(r, 120));
    one.r.destroy(); two.r.destroy();
    srv.close();
    assert.match(text, /event: raid\ndata: \{/);
    const data = JSON.parse(text.split('data: ')[1].split('\n')[0]);
    assert.deepEqual(data.metadata, { viewers: 12 });
    assert.ok(!text.includes('nope') && !text.includes('secret'));
    assert.match(text, /: keep-alive/);
    const recent = await req(t.a, 'GET', `${DEV_BASE}/events/recent`, { key: k.key });
    assert.equal(recent.body.events[0].type, 'raid');
});

test('an event stream ends with its key: revoked here, revoked in another process, or the bot switched off', async () => {
    const t = rig();
    const srv = t.a.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const { port } = srv.address();
    const open = (key) => new Promise((resolve) => {
        const r = http.request({ host: '127.0.0.1', port, path: `${DEV_BASE}/events`, headers: { Authorization: `Bearer ${key}` } }, (res) => {
            const s = { status: res.statusCode, ended: false, text: '', r };
            res.on('data', (c) => { s.text += c; });
            res.on('close', () => { s.ended = true; });
            resolve(s);
        });
        r.on('error', () => {});
        r.end();
    });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const event = { type: 'raid', platform: 'twitch', amount: 1, metadata: {} };
    try {
        const [first, second, third] = [await makeKey(t, ['events:read']), await makeKey(t, ['events:read']), await makeKey(t, ['events:read'])];
        const [a, b, c] = [await open(first.key), await open(second.key), await open(third.key)];
        assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);

        assert.equal((await req(t.a, 'POST', `/stream/bot/api/developer/keys/${first.id}/revoke`)).status, 200);
        t.sb.devapi.hub.publish(7, event);
        await wait(10);
        assert.deepEqual([a.ended, /raid/.test(a.text)], [true, false], 'at once, and nothing more is sent');
        assert.deepEqual([b.ended, /raid/.test(b.text)], [false, true], 'the other keys go on');

        // A database that does not answer ends nothing.
        const query = t.db.query;
        t.db.query = async () => { throw new Error('no database'); };
        await wait(120);
        assert.equal(b.ended, false);
        t.db.query = query;

        t.db.rows.find((r) => r.id === second.id).revoked_at = new Date();
        await wait(120);
        assert.deepEqual([b.ended, c.ended], [true, false], 'at the next sign of life');
        assert.equal(t.sb.devapi.hub.count(7), 1);

        t.profile.enabled = false;
        await wait(120);
        assert.equal(c.ended, true);
        assert.equal(t.sb.devapi.hub.count(7), 0);
    } finally { srv.close(); srv.closeAllConnections?.(); }
});

test('the page: session needed, Dark/Light/Sand, no inline script, the key shown once and never listed', async () => {
    const out = rig({ user: null });
    assert.equal((await req(out.a, 'GET', '/stream/bot/api/developer')).status, 401);
    assert.equal((await req(out.a, 'POST', '/stream/bot/api/developer/keys', { body: {} })).status, 401);
    assert.equal((await req(out.a, 'GET', '/studio/web/developer')).status, 302);
    assert.equal((await req(out.a, 'GET', '/studio/web/developer/docs')).status, 200);
    for (const theme of ['dark', 'light', 'sand']) {
        const r = await req(rig({ theme }).a, 'GET', '/studio/web/developer');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/developer.js"'));
    }
    for (const f of ['dashboard/views/studio-web-developer.ejs', 'dashboard/views/studio-web-developer-docs.ejs']) {
        assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(f)), f);
        assert.ok(!/\sstyle=/.test(read(f)), f);
    }
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/developer.js')));
    assert.ok(!/#[0-9a-f]{3,6}\b/i.test(read('dashboard/public/css/studio-web-dev.css').replace(/\/\*[\s\S]*?\*\//g, '')));
    const src = read('dashboard/routes/studio-web-developer.js');
    assert.ok(!/logger\.\w+\([^)]*(presented|bearerOf|\.key\b)/.test(src), 'the route never logs a key');
    const t = rig();
    const k = await makeKey(t, ['events:read']);
    const list = await req(t.a, 'GET', '/stream/bot/api/developer');
    assert.equal(list.body.keys.length, 1);
    assert.ok(!list.text.includes(k.key));
    assert.equal(list.body.keys[0].prefix, k.key.slice(0, 12));
});
