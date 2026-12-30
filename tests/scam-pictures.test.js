import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import sharp from 'sharp';
import { G, MANAGER, MOD, OWNER, close, db, world } from './fixtures/moderation-world.js';
import { openPage, viaApp } from './fixtures/page-dom.js';
import pool from '../utils/db.js';
import { changeLogMiddleware } from '../core/dashboard-changes.js';
import { handleAdd, handleList, handleRemove } from '../commands/admin/admin-blocklist-handler.js';

/* The list of scam pictures on the Phishing links page, which only /admin blocklist showed (audit of 29 December 2026, MOD-19). */
let pictures = [];
const rest = pool.execute;
pool.execute = pool.query = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    const m = /^INSERT INTO blocked_images \((.+?)\)/.exec(q);
    if (m) {
        const row = Object.fromEntries(m[1].split(', ').map((c, i) => [c, params[i]]));
        if (pictures.some((p) => p.guild_id === row.guild_id && p.dhash === row.dhash)) throw Object.assign(new Error('Duplicate'), { code: 'ER_DUP_ENTRY' });
        pictures.push({ id: 10 + pictures.length, created_at: new Date(), ...row });
        return [{ insertId: pictures.at(-1).id }, []];
    }
    if (/^SELECT .+ FROM blocked_images/.test(q)) return [pictures.filter((p) => ['0', params[0]].includes(p.guild_id)), []];
    if (/^DELETE FROM blocked_images/.test(q)) { const n = pictures.length; pictures = pictures.filter((p) => !(p.id === params[0] && p.guild_id === params[1])); return [{ affectedRows: n - pictures.length }, []]; }
    if (/FROM phishing_config/.test(q)) return [[{ guild_id: G, enabled: 1 }], []];
    return rest(sql, params);
};
/** A picture with something to see in it; another seed, another picture. */
const picture = async (seed) => {
    const size = 72, raw = Buffer.alloc(size * size * 3);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const on = ((x >> 3) * 7 + (y >> 3) * 13 + seed * ((x >> 3) + 1) * ((y >> 3) + 3)) % 5; raw.fill(on * 60, (y * size + x) * 3, (y * size + x) * 3 + 3); }
    return sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
};
const [first, second] = [await picture(1), await picture(2)];
const flat = await sharp({ create: { width: 50, height: 50, channels: 3, background: '#888888' } }).png().toBuffer();

let w = world();
const app = express();
app.get('/pic/:n', (req, res) => res.type('png').send(req.params.n === '1' ? first : flat));
app.use(express.json(), (req, _res, next) => { req.guildObject = w.guild; req.user = { id: req.get('x-as') || OWNER, username: 'session-name' }; next(); });
app.use(changeLogMiddleware());
app.use('/api/guilds/:guildId/scam-pictures', (await import('../dashboard/routes/api/features/scam-pictures.js')).default);
const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
after(async () => { server.closeAllConnections?.(); server.close(); await close(); });
const origin = `http://127.0.0.1:${server.address().port}`;
const ask = async (method, path, body, as = OWNER) => { const r = await viaApp(origin, as)(method, `/api/guilds/${G}/scam-pictures${path}`, body instanceof FormData ? body : body && JSON.stringify(body)); return [r.status, r.body]; };
const LINK = `https://discord.com/channels/${G}/200000000000000005/500000000000000001`;
/** A server where one message has two pictures: one that can be recognised and one that is too flat. */
function fresh() {
    w = world();
    pictures = [{ id: 1, guild_id: '0', label: 'Fake casino', added_by: 'seed', dhash: 'x', created_at: new Date() }, { id: 2, guild_id: G, label: 'auto: image scam', added_by: 'auto', dhash: 'y', created_at: new Date() }];
    const shots = new Map([['a', { name: 'win.png', contentType: 'image/png', url: `${origin}/pic/1` }], ['b', { name: 'grey.png', contentType: 'image/png', url: `${origin}/pic/2` }], ['c', { name: 'notes.txt', contentType: 'text/plain', url: '' }]]);
    w.guild.channels.fetch = async (id) => (id === '200000000000000005' ? { messages: { fetch: async (m) => { if (m !== '500000000000000001') throw new Error('Unknown Message'); return { attachments: shots }; } } } : null);
}

test('by the link of a message: what can be recognised is blocked, what cannot is said; only by an administrator', async () => {
    fresh();
    for (const as of [MOD, MANAGER]) assert.deepEqual(await ask('POST', '/', { message: LINK }, as), [403, { error: 'You need the Administrator permission in this server to change this list.' }]);
    assert.equal((await ask('GET', '/', null, MANAGER))[1].canChange, false);
    const [status, d] = await ask('POST', '/', { message: LINK, label: 'Fake casino, blue' });
    assert.equal(status, 200, JSON.stringify(d));
    assert.match(d.message, /^The picture is on the list\. 1 left out: that image is too flat to fingerprint safely.+Copies of these pictures are deleted\./);
    assert.deepEqual([pictures.at(-1).guild_id, pictures.at(-1).label, pictures.at(-1).added_by], [G, 'Fake casino, blue', OWNER]);
    assert.match((await ask('POST', '/', { message: LINK }))[1].error, /^Not added: that image is already on the blocklist; that image is too flat/);
    assert.match((await ask('POST', '/', { message: 'hello' }))[1].error, /does not look like a message link/);
    assert.match((await ask('POST', '/', { message: LINK.replace(G, '100000000000000009') }))[1].error, /different server/);
    assert.match((await ask('POST', '/', { message: LINK.replace(/1$/, '2') }))[1].error, /could not read that message/);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(db.changes.map((c) => c.summary), ['Put a picture on the list of scam pictures: Fake casino, blue']);
});

test('an upload, and taking one off: only this server\'s own', async () => {
    fresh();
    const form = (data, type, name, label = '') => { const f = new FormData(); f.append('label', label); f.append('picture', new Blob([data], { type }), name); return f; };
    assert.equal((await ask('POST', '/', form(second, 'image/png', 'dm.png')))[0], 200);
    assert.equal(pictures.at(-1).label, 'dm.png');
    assert.match((await ask('POST', '/', form(Buffer.from('hi'), 'text/plain', 'a.txt')))[1].error, /that is not a picture/);
    assert.match((await ask('POST', '/', form(Buffer.from('hi'), 'image/png', 'a.png')))[1].error, /could not read that as an image/);
    assert.match((await ask('POST', '/', form(Buffer.alloc(9 * 1024 * 1024), 'image/png', 'big.png')))[1].error, /over 8 MB/);
    assert.equal((await ask('DELETE', '/1'))[0], 404, 'every server has that one');
    assert.equal((await ask('DELETE', '/x'))[0], 404);
    assert.equal((await ask('DELETE', '/2', null, MANAGER))[0], 403);
    assert.equal((await ask('DELETE', '/2'))[0], 200);
    assert.deepEqual(pictures.map((p) => p.id), [1, 12]);
});

test('the page shows whose each picture is, adds one and removes one', async () => {
    fresh();
    const p = await openPage('_scam-pictures', { locals: { guild: { id: G } }, answer: viaApp(origin, OWNER) });
    assert.match(p.text('cfk-scampic-rows'), /Fake casinoOn the list in every server, .+auto: image scamFound by the bot, .+Remove$/);
    p.$('cfk-scampic-form').reset = () => { p.$('cfk-scampic-message').value = ''; };
    await p.submit(p.$('cfk-scampic-form'));
    assert.match(p.text('cfk-scampic-form'), /Paste the link of a message or choose a picture first/);
    p.$('cfk-scampic-message').value = LINK;
    await p.submit(p.$('cfk-scampic-form'));
    assert.match(p.text('cfk-scampic-rows'), /win\.png \(via session-name\)Added by owner/);
    await p.click(p.all('#cfk-scampic-rows button')[0]);
    assert.doesNotMatch(p.text('cfk-scampic-rows'), /auto: image scam/);
    assert.match(p.text('cfk-scampic-form'), /It is off the list\./);
    assert.deepEqual(p.unnamed(), []);
    const other = await openPage('_scam-pictures', { locals: { guild: { id: G } }, answer: viaApp(origin, MANAGER) });
    assert.deepEqual([other.$('cfk-scampic-form').hidden, other.all('#cfk-scampic-rows button').length], [true, 0]);
    assert.match(other.text('cfk-scampic-desc'), /not the picture\. Copies .+ You need the Administrator permission/);
});

test('/admin blocklist does the same', async () => {
    fresh();
    const run = async (handler, options) => {
        let said;
        await handler({ guild: w.guild, guildId: G, user: { id: OWNER, tag: 'owner' }, member: { permissions: { has: () => true } }, options: { getString: (n) => options[n] ?? null, getInteger: (n) => options[n] ?? null }, deferReply: async () => {}, reply: async (m) => { said = m; }, editReply: async (m) => { said = m; } });
        return typeof said === 'string' ? said : said.embeds.map((e) => [e.data.title, e.data.description, ...(e.data.fields ?? []).map((f) => `${f.name}: ${f.value}`)].join(' | ')).join();
    };
    assert.match(await run(handleAdd, { message: LINK }), /Added to the scam-image blocklist.+Blocked \(1\): `win\.png` — \d+\/64 bits of detail.+Skipped \(1\): `grey\.png` — that image is too flat/);
    assert.match(await run(handleAdd, { message: 'x' }), /does not look like a message link/);
    assert.match(await run(handleList, {}), /3 entries.+\[global\] Fake casino/s);
    assert.match(await run(handleRemove, { id: 1 }), /No entry `1` belonging to this server/);
});
