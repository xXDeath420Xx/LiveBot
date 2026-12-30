/* One server's pages can never name another server's channels or roles (dashboard/middleware/same-server.js), and the posters check again before they post. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { foreignId, sameServer } from '../dashboard/middleware/same-server.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const [A, B, chA, chB, roleA, roleB, thread, member] = ['100000000000000001', '100000000000000002', '100000000000000011', '100000000000000012', '100000000000000021', '100000000000000022', '100000000000000013', '100000000000000099'];
const guild = (id, chans, roles) => ({ id, channels: { cache: new Map(chans.map((c) => [c, { id: c, guildId: id }])) }, roles: { cache: new Map([id, ...roles].map((r) => [r, {}])) } });
const gA = guild(A, [chA], [roleA]), gB = guild(B, [chB], [roleB]);
const client = (...gs) => ({ guilds: { cache: new Map(gs.map((g) => [g.id, g])) }, channels: { cache: new Map([...gs.flatMap((g) => [...g.channels.cache]), ...(gs.includes(gA) ? [[thread, { id: thread, guildId: A }]] : [])]) } });
const bm = { clients: new Map([['main', client(gA, gB)], ['own', client(gA)]]) };
const signedIn = (req, _res, next) => { if (!req.headers['x-nobody']) req.user = { id: member }; next(); };

test('the servers of bots that run in another process count too', () => {
    const here = client(gA), elsewhere = client(gB);
    assert.equal(foreignId({ channel_id: chB }, A, { clients: new Map([['main', here]]) }), null);
    assert.equal(foreignId({ channel_id: chB }, A, { clients: new Map([['main', here]]), allClientValues: () => [here, elsewhere] })?.guildId, B);
});

test('another server\'s channel or role is found wherever it is; own ones, people, servers and unknown ids are fine', () => {
    for (const v of [{ channel_id: chB }, { a: { b: [{ role: roleB }] } }, { ids: `${chA}, ${chB}` }, [chB], { n: { x: chB } }, { channel_webhooks: { [chB]: 'https://example.com/hook' } }]) assert.ok(foreignId(v, A, bm), JSON.stringify(v));
    assert.deepEqual(foreignId({ x: roleB }, A, bm), { id: roleB, kind: 'role', guildId: B });
    for (const v of [{ channel_id: chA, role: roleA }, { thread }, { [chA]: 'own', [member]: 'a person' }, { user: member }, { from: B }, { gone: '199999999999999999' }, { text: `see <#${chB}>` }, null, undefined, 'x', { n: 5 }]) assert.equal(foreignId(v, A, bm), null, JSON.stringify(v));
    assert.equal(foreignId({ channel_id: chB }, B, bm), null);
    assert.equal(foreignId({ channel_id: chB }, A, undefined), null);
});

test('the guard answers 400 for the address, the query and the body, and lets everything else through', async () => {
    let asked = 0;
    const app = express(); app.use(express.json(), express.urlencoded({ extended: true }), signedIn);
    app.use(['/manage/:guildId', '/api/guilds/:guildId'], sameServer({ getBotManager: () => { asked++; return bm; } }), (_q, r) => r.send('ok'));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const at = `http://127.0.0.1:${s.address().port}`;
    const go = async (m, p, body, headers = {}) => { const r = await fetch(at + p, { method: m, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) }); return [r.status, await r.text()]; };
    assert.deepEqual(await go('POST', `/api/guilds/${A}/free-games`, { channel_id: chB }), [400, '{"error":"That channel is not in this server."}']);
    assert.equal((await go('GET', `/api/guilds/${A}/messages/${chB}`))[0], 400);
    assert.equal((await go('GET', `/api/guilds/${A}/x?role=${roleB}`))[0], 400);
    assert.deepEqual(await go('POST', `/manage/${A}/welcome`, { role: roleB }), [400, 'That role is not in this server.']);
    for (const [m, p, b] of [['POST', `/api/guilds/${A}/free-games`, { channel_id: chA, mention_role_id: roleA }], ['GET', `/manage/${A}?page=x`], ['POST', `/api/guilds/${B}/x`, { channel_id: chB }]]) assert.deepEqual(await go(m, p, b), [200, 'ok']);
    asked = 0;
    const many = { list: Array.from({ length: 30_000 }, () => 1), channel_id: chB };
    for (const [p, body] of [[`/api/guilds/${A}/x`, { channel_id: chB }], [`/api/guilds/${A}/x`, { channel_id: chA }], [`/api/guilds/${A}/x`, many]]) assert.deepEqual(await go('POST', p, body, { 'x-nobody': '1' }), [200, 'ok']);
    assert.equal(asked, 0, 'for somebody who is not signed in nothing is looked up: the answer would tell whose the number is');
    s.close();
});

test('a request that is too large to look through is refused, so an id cannot hide behind others', async () => {
    const many = Array.from({ length: 19_000 }, (_, i) => i);
    assert.equal(foreignId({ many, channel_id: chB }, A, bm)?.id, chB, 'looked through to the end');
    assert.equal(foreignId({ many, channel_id: chA }, A, bm), null);
    assert.equal(foreignId({ list: `${`${member}, `.repeat(3000)}${chB}` }, A, bm)?.id, chB, 'a long list of ids too');
    let deep = { channel_id: chB }; for (let i = 0; i < 12; i++) deep = { deep };
    assert.equal(foreignId(deep, A, bm)?.id, chB);
    let deeper = deep; for (let i = 0; i < 12; i++) deeper = [deeper];
    const app = express(); app.use(express.json({ limit: '5mb' }), signedIn);
    app.use('/api/guilds/:guildId', sameServer({ getBotManager: () => bm }), (_q, r) => r.send('ok'));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const post = async (body) => { const r = await fetch(`http://127.0.0.1:${s.address().port}/api/guilds/${A}/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [r.status, await r.text()]; };
    const tooMuch = [400, '{"error":"This is too much for one request. Please send it in smaller parts."}'];
    assert.deepEqual(await post({ many: [...many, ...many], channel_id: chB }), tooMuch);
    assert.deepEqual(await post({ list: `${member},`.repeat(20_001), channel_id: chB }), tooMuch);
    assert.deepEqual(await post(deeper), tooMuch);
    assert.deepEqual(await post({ text: '7 plants, '.repeat(50_000), channel_id: chA }), [200, 'ok'], 'a long text is one value');
    const broken = express(); broken.use('/api/guilds/:guildId', signedIn, sameServer({ getBotManager: () => { throw new Error('not there'); } }), (_q, r) => r.send('ok'));
    const t = http.createServer(broken); await new Promise((r) => t.listen(0, '127.0.0.1', r));
    assert.equal((await fetch(`http://127.0.0.1:${t.address().port}/api/guilds/${A}/x`)).status, 400, 'no check, no way through');
    s.close(); t.close();
});

test('it stands before every server route, and the two posters check the server and ping only the chosen role', () => {
    const server = read('dashboard/server.js');
    const at = server.indexOf("app.use(['/manage/:guildId', '/api/guilds/:guildId'], sameServer()");
    assert.ok(at > 0 && at > server.indexOf('express.json()(req, res'), 'after the body is read');
    for (const [what, re] of [['route', /\bapp\.(?:get|post|put|patch|delete|all)\(\s*\[?\s*['"`]\/(?:manage|api\/guilds)\/:/], ['group of routes', /\bregister\w+\(app\b/],
        ['router', /\bapp\.use\(\s*\[?\s*['"`]\/(?:manage|api\/guilds)\b[^\n]*Rout(?:er|es)\b/]]) assert.ok(server.search(re) > at, `no ${what} for a server stands in front of it`);
    assert.match(server, /update-welcome', checkAuth, checkGuildAdmin, upload\.fields\(\[[\s\S]{0,200}?\]\), sameServer\(\),/, 'a form with files is read later, so the guard comes after the upload');
    const cat = read('core/catbot/spawn-manager.js'), free = read('core/free-games-manager.js');
    assert.match(cat, /channel\.guildId !== row\.guild_id/); assert.match(cat, /allowedMentions: \{ parse: \[\] \}/);
    assert.match(free, /fetchChannelIn\(botClient, subscription\.guild_id, /); assert.match(free, /allowedMentions: \{ parse: \[\], roles: /);
});
