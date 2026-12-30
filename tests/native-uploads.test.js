import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PermissionsBitField } from 'discord.js';
import soundboard from '../dashboard/routes/api/features/discord-soundboard.js';
import * as appEmojis from '../core/application-emojis.js';
import sharp from 'sharp';
import { oneFile } from '../dashboard/middleware/one-file.js';
import { readBody } from '../dashboard/middleware/read-body.js';
import { AvatarError, avatarPng } from '../core/proxy/avatars.js';

/*
 * The server's own Discord soundboard and the bot's emoji ("Discord settings" page). A sound could never be added: discord.js was handed the
 * file under another name, and a file above 75 KB did not even arrive. What discord.js gets is the file that was sent, never a text: it takes
 * a text for an address, or for a file of ours, and opens it.
 *
 * And the picture of the bot for announcements (Appearance page), which was handed to a program that is not on the server: it was kept as it
 * came, whatever it was.
 */

const G = '100000000000000001';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200 * 1024, 3)]), OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(300, 2)]);

function server() {
    const asked = [];
    const me = { id: '100000000000000099', permissions: new PermissionsBitField(['CreateGuildExpressions']), roles: { highest: { name: 'Bot', position: 5 } } };
    return { id: G, asked, members: { me }, soundboardSounds: { create: async (o) => { asked.push(o); return { soundId: '300000000000000001', guildId: G, name: o.name, volume: o.volume ?? 1 }; } } };
}
async function site(router, guild, run) {
    const app = express();
    app.use((req, res, next) => { req.guildObject = guild; req.user = { id: '7' }; next(); });
    app.use(readBody(), router);   // as in dashboard/server.js
    app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((ok) => srv.once('listening', ok));
    try {
        return await run(async (body, headers, at = '/') => {
            const r = await fetch(`http://127.0.0.1:${srv.address().port}${at}`, { method: 'POST', body, headers });
            return { status: r.status, body: await r.json() };
        });
    } finally { srv.close(); srv.closeAllConnections?.(); }
}
const form = (field, bytes, more = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(more)) f.append(k, v);
    if (bytes) f.append(field, new Blob([bytes]), 'horn.bin');
    return f;
};

test('a sound reaches Discord as the file that was sent, with its kind', async () => {
    const guild = server();
    await site(soundboard, guild, async (send) => {
        const { status, body } = await send(form('sound', MP3, { name: ' Horn ' }));
        assert.deepEqual([status, body.sound?.name], [200, 'Horn'], body.error);
        const texts = { file: 'http://127.0.0.1:1/', sound: 'package.json' };   // texts next to the file change nothing
        assert.equal((await send(form('sound', OGG, { name: 'Bell', volume: '0.5', emojiId: '300000000000000009', ...texts }))).status, 200);
    });
    const [horn, bell] = guild.asked;
    assert.ok(Buffer.isBuffer(horn.file) && horn.file.equals(MP3), 'also one that is larger than 100 KB');
    assert.deepEqual([horn.contentType, horn.volume], ['audio/mpeg', undefined]);
    assert.ok(Buffer.isBuffer(bell.file) && bell.file.equals(OGG));
    assert.deepEqual([bell.contentType, bell.volume, bell.emojiId], ['audio/ogg', 0.5, '300000000000000009']);
});

test('what is no sound, too large or missing is said, and Discord is not asked', async () => {
    const guild = server();
    await site(soundboard, guild, async (send) => {
        const wrong = [
            [form('sound', Buffer.alloc(600 * 1024, 1), { name: 'Horn' }), /over 512 KB/], [form('sound', Buffer.from('just a text of ours'), { name: 'Horn' }), /not an MP3 or OGG/],
            [form('sound', null, { name: 'Horn' }), /Choose a file first/], [form('sound', OGG, { name: ' x ' }), /name is required/], [form('other', OGG, { name: 'Horn' }), /did not arrive/],
        ];
        for (const [body, why] of wrong) {
            const got = await send(body);
            assert.equal(got.status, 400);
            assert.match(got.body.error, why);
        }
        // Nor a text where the file belongs: an address, or the path of a file of ours.
        for (const text of ['http://127.0.0.1:1/', path.join(root, 'package.json')]) {
            assert.equal((await send(JSON.stringify({ name: 'Horn', sound: text, file: text }), { 'Content-Type': 'application/json' })).status, 400);
            assert.equal((await send(form('other', null, { name: 'Horn', sound: text, file: text }))).status, 400);
        }
    });
    assert.deepEqual(guild.asked, []);
});

test('the emoji of the bot takes a picture and never a text', async () => {
    const made = [];
    const client = { application: { emojis: { create: async (o) => { made.push(o); return { id: '1', name: o.name }; } } } };
    for (const text of ['https://example.test/a.png', '/etc/hostname', 'data:image/png;base64,AA==', undefined]) await assert.rejects(appEmojis.upload(client, { name: 'a', image: text }), /Buffer/);
    await appEmojis.upload(client, { name: 'live', image: OGG });
    assert.deepEqual(made, [{ attachment: OGG, name: 'live' }]);
    await site(express.Router().post('/', oneFile('image', 256 * 1024), (req, res) => res.json({ bytes: req.file.buffer.length, name: req.body.name })), server(), async (send) => {
        assert.deepEqual((await send(form('image', MP3, { name: 'live' }))).body, { bytes: MP3.length, name: 'live' });
        assert.match((await send(form('image', Buffer.alloc(300 * 1024), { name: 'live' }))).body.error, /over 256 KB/);
    });
    assert.match(fs.readFileSync(path.join(root, 'dashboard/routes/api/application-emojis.js'), 'utf8'), /router\.post\('\/', oneFile\('image', 256 \* 1024\)/);
});

test('the picture of the bot becomes a small PNG, and what is no picture is refused before anything is saved', async () => {
    const wide = await sharp({ create: { width: 900, height: 400, channels: 3, background: '#a78bfa' } }).jpeg().toBuffer();
    const { format, width, height } = await sharp(await avatarPng(wide)).metadata();
    assert.deepEqual([format, width, height], ['png', 256, 256]);
    for (const no of [Buffer.from('<html><script>1</script></html>'), Buffer.alloc(0), wide.subarray(0, 40)]) await assert.rejects(avatarPng(no), AvatarError);
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const route = server.slice(server.indexOf("app.post('/manage/:guildId/update-bot-appearance'"), server.indexOf('INSERT INTO guild_config (guild_id, bot_nickname'));
    assert.match(route, /await avatarPng\(uploadedFile\.buffer\)[\s\S]*instanceof AvatarError[\s\S]*return res\.redirect\([^\n]*error=[\s\S]*writeFile\([^\n]*, picture\)/);
});

test('nothing asks for a program that is not on the server', () => {
    // ImageMagick and poppler: pictures are made with sharp, and the pages of a PDF with core/pdf-pages.js.
    const found = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const f = `${dir}/${e.name}`;
            if (e.isDirectory()) { if (!['node_modules', 'public'].includes(e.name)) walk(f); } else if (/\.[cm]?js$/.test(e.name)) {
                if (/\b(?:exec|spawn)(?:File)?(?:Sync|Async)?\(\s*['"`](?:convert|identify|magick|mogrify|pdftoppm|pdfinfo)\b/.test(fs.readFileSync(path.join(root, f), 'utf8'))) found.push(f);
            }
        }
    };
    ['core', 'commands', 'dashboard', 'events', 'interactions', 'jobs', 'services', 'utils'].forEach(walk);
    assert.deepEqual(found, []);
});

test('a request that is too large is refused with a sentence, and a drawn emoji of 256 KB fits', async () => {
    const JSON_TYPE = { 'Content-Type': 'application/json' };
    const echo = express.Router().post('*', (req, res) => res.json({ got: req.body }));
    await site(echo, server(), async (send) => {
        const picture = JSON.stringify({ name: 'spin', gif: `data:image/gif;base64,${Buffer.alloc(256 * 1024).toString('base64')}` });
        const drawn = await send(picture, JSON_TYPE, `/api/guilds/${G}/emoji-manager/emojis/generated`);
        assert.deepEqual([drawn.status, drawn.body.got?.name], [200, 'spin']);
        assert.deepEqual(await send(picture, JSON_TYPE, `/api/guilds/${G}/settings`), { status: 413, body: { error: 'That is too large to send at once.' } });
        // Everything else is read as before.
        assert.deepEqual((await send('{"a":[1]}', JSON_TYPE)).body.got, { a: [1] });
        assert.deepEqual((await send(new URLSearchParams({ 'a[b]': '1' }))).body.got, { a: { b: '1' } });
        assert.deepEqual((await send('{broken', JSON_TYPE)).body.got, {});
    });
    const page = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    assert.ok(page.indexOf('app.use(readBody());') > 0 && page.indexOf('app.use(readBody());') < page.indexOf('app.use(csrfProtection('), 'the token of a form is in what was read');
});

test('the page sends the file itself', async () => {
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/discord-native.ejs'), 'utf8');
    const part = (from, to) => { const a = page.indexOf(from), b = page.indexOf(to, a); assert.ok(a > 0 && b > a, from); return page.slice(a, b); };
    const sent = [];
    const ctx = vm.createContext({ FormData, Blob, JSON, fetch: async (url, o) => { sent.push(o); return { ok: true, json: async () => ({}) }; } });
    vm.runInContext(`${part('async function api(', '    function channelOptions(')}\n${part('function withFile(', '\n')}`, ctx);
    await vm.runInContext("api('POST', '/x', withFile('sound', new Blob(['abc']), 'Horn'))", ctx);
    await vm.runInContext("api('PATCH', '/x', { name: 'Bell' })", ctx);
    assert.deepEqual([...sent[0].body.keys()], ['name', 'sound']);
    assert.equal(await sent[0].body.get('sound').text(), 'abc');
    assert.equal(sent[0].headers['Content-Type'], undefined, 'the browser writes it, with the boundary');
    assert.deepEqual([sent[1].headers['Content-Type'], sent[1].body], ['application/json', '{"name":"Bell"}']);
    for (const call of ["discord-soundboard', withFile('sound', file", "'/api/app-emojis', withFile('image', file"]) assert.ok(page.includes(call), call);
});
