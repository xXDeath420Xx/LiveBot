import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFixed, openedIn, programsIn } from './fixtures/opened-addresses.js';
import { GIVEN, PROGRAMS, TYPED } from './fixtures/opened-addresses-list.js';
import { pictureOf } from '../core/backup-restore.js';
import { resolveYouTubeChannelId } from '../utils/platforms/youtube-resolve.js';

/*
 * An address that somebody can type is only opened by the shared check (utils/safe-fetch.js): it could lead to a service on our own
 * machine, or, where discord.js or a picture library opens it, to a file of ours. The whole code is looked through here, and every place
 * that opens an address the code does not name itself has to be in tests/fixtures/opened-addresses-list.js, with who gives the address.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FOLDERS = ['cf-jellyfin', 'cinema', 'commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'stream-relay', 'utils', 'windrose-agent'];
const files = fs.readdirSync(root).filter((f) => /\.[cm]?js$/.test(f));
const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
        const f = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (!['node_modules', 'public', 'test', 'tests', 'vendor', 'data', 'dist'].includes(e.name)) walk(f); } else if (/\.[cm]?js$/.test(e.name)) files.push(f);
    }
};
FOLDERS.filter((f) => fs.existsSync(path.join(root, f))).forEach(walk);
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const HELP = '\nCan a person give this address? Then open it with safeFetch, publicFetch or openPublic (utils/safe-fetch.js).\nIf nobody can: write it into tests/fixtures/opened-addresses-list.js, under the reason why.';

const listed = new Map(Object.entries(TYPED).map(([f, [, , ...opened]]) => [f, [...opened]]));
for (const places of Object.values(GIVEN)) for (const [f, opened] of Object.entries(places)) listed.set(f, [...(listed.get(f) ?? []), ...opened]);
const found = new Map(files.map((f) => [f, openedIn(read(f))]).filter(([, places]) => places.length));

test('every address the code opens is fixed in the code, or somebody wrote down who gives it', () => {
    assert.ok(files.length > 1500 && found.size > 80, `the code is found (${files.length} files, ${found.size} with an address)`);
    const unknown = [...found].flatMap(([f, places]) => places.filter((p) => !listed.get(f)?.includes(p.address)).map((p) => `${f}:${p.line} opens ${p.address}`));
    assert.deepEqual(unknown, [], HELP);
    const gone = [...listed].flatMap(([f, opened]) => opened.filter((a) => !found.get(f)?.some((p) => p.address === a)).map((a) => `${f}: ${a}`));
    assert.deepEqual(gone, [], 'the list names places that are no longer there: take these lines out');
});

test('where a person gives the address, the check stands in that file', () => {
    for (const [f, [who, check]] of Object.entries(TYPED)) {
        assert.ok(who.length > 10, f);
        const uses = read(f).replace(/^import [^\n]*$/gm, '').split(check).length - 1;
        assert.ok(uses >= 1, `${f} no longer uses ${check}: ${who}`);
    }
});

test('a file that starts yt-dlp, ffmpeg or a browser says which addresses they get', () => {
    const starts = files.filter((f) => programsIn(read(f)).length);
    assert.deepEqual(starts.filter((f) => !PROGRAMS[f]), [], 'these programs open addresses by themselves: say which ones in PROGRAMS, tests/fixtures/opened-addresses-list.js');
    assert.deepEqual(Object.keys(PROGRAMS).filter((f) => !starts.includes(f)), [], 'take these lines out');
});

test('the search finds what it is there for', () => {
    const seen = (code) => openedIn(code).map((p) => p.address).sort();
    // An address out of a request, a command, a column or a parameter
    assert.deepEqual(seen('const r = await fetch(req.body.url);'), ['req.body.url']);
    assert.deepEqual(seen("const { url } = req.query;\nawait axios.get(url, { timeout: 1 });"), ['url']);
    assert.deepEqual(seen('async function get(address) { return fetch(address); }'), ['address']);
    assert.deepEqual(seen('await fetch(`https://${host}/x`);'), ['`https://${host}/x`'], 'the host is what counts');
    assert.deepEqual(seen("let u = 'https://example.test/a';\nif (row.link) u = row.link;\nawait fetch(u);"), ['u']);
    assert.deepEqual(seen("const u = row.link || 'https://example.test/a';\nawait fetch(u);"), ['u']);
    const other = "function a() { const url = 'https://example.test/a'; return url; }\n";   // the same name, fixed, somewhere above
    for (const code of ['async function get(url) { return fetch(url); }', 'const get = (url, { ms = later() } = {}) => fetch(url);', 'const get = url => fetch(url);', 'const { url } = req.body; fetch(url);',
        'for (const url of row.links) await fetch(url);']) assert.deepEqual(seen(other + code), ['url'], code);
    assert.deepEqual(seen('new WebSocket(settings.server); await loadImage(settings.banner); await page.goto(link); http.get(link);'), ['link', 'link', 'settings.banner', 'settings.server']);
    // discord.js opens a text
    assert.deepEqual(seen("await guild.emojis.create({ name, attachment: options.getString('link') });"), ["options.getString('link')"]);
    assert.deepEqual(seen('const file = body.link; await guild.stickers.create({ name, file });'), ['file']);
    assert.deepEqual(seen('await guild.scheduledEvents.edit(id, { name, image: body.image }); await guild.roles.edit(id, optionsOf(body));'), ['body.image', 'optionsOf(body)']);
    assert.deepEqual(seen('const o = { name };\nif (body.image) o.image = body.image;\nawait guild.scheduledEvents.create(o);'), ['body.image']);
    assert.deepEqual(seen('await channel.createWebhook({ name, avatar: body.avatar }); await client.user.setAvatar(link); new AttachmentBuilder(file);'), ['body.avatar', 'file', 'link']);
    assert.deepEqual(programsIn("spawn('ffmpeg', ['-i', url]);"), ['ffmpeg']);
    assert.deepEqual(programsIn("spawn('/usr/bin/yt-dlp', [url]);"), ['yt-dlp']);
    assert.deepEqual(programsIn('const b = await puppeteer.launch({});'), ['browser']);
    // What the code names itself, what it holds already, and the shared check
    for (const fine of [
        "fetch('https://example.test/a');", 'fetch(`https://example.test/${name}`);', 'fetch(`${API}/x/${id}`);', "const API = 'https://example.test'; const url = `${API}/x`; fetch(url);",
        "const url = new URL('/x', API_BASE); fetch(url.toString());", 'fetch(process.env.SOME_URL);', "const u = beta ? 'https://a.test/x' : 'https://b.test/x'; fetch(u);",
        '// fetch(req.body.url)', '/* fetch(req.body.url) */', "safeFetch(req.body.url); await publicFetch(link); openPublic(link);",
        "const buf = Buffer.from('x'); await guild.emojis.create({ attachment: buf, name }); new AttachmentBuilder(Buffer.from(text), { name });", 'async function fetch(url) {}',
        "this.baseUrl = 'https://example.test'; fetch(`${this.baseUrl}/x`);", "for (const url of ['https://a.test/x', `https://b.test/${name}`]) await fetch(url);", 'for (const url of SOME_SOURCES) await fetch(url);',
    ]) assert.deepEqual(seen(fine), [], fine);
    assert.equal(isFixed('', "'http://' + host", 0), false);
});

test('the link of a YouTube channel leads to YouTube only, also after a redirect', async (t) => {
    const asked = [];
    let to = 'http://127.0.0.1:1/inside';
    t.mock.method(globalThis, 'fetch', async (url) => { asked.push(url); return new Response('', { status: 302, headers: { location: to } }); });
    for (const no of ['https://127.0.0.1/channel', 'https://youtube.com.example.test/@a', ['http://user', 'example.test/@a'].join('@')]) await assert.rejects(resolveYouTubeChannelId(no), /Only youtube\.com/, no);
    assert.deepEqual(asked, []);
    for (to of ['http://127.0.0.1:1/inside', 'https://example.test/', 'http://www.youtube.com/']) await assert.rejects(resolveYouTubeChannelId('https://www.youtube.com/@a'), /Only youtube\.com/, to);
    assert.deepEqual([...new Set(asked)], ['https://www.youtube.com/@a'], 'where it leads to is never opened');
});

test('the pictures of a backup are fetched by the shared check, never by discord.js', async () => {
    const seen = [];
    const get = async (url, options) => { seen.push([url, options.maxBytes <= 1024 * 1024]); return url.endsWith('gone.png') ? new Response('', { status: 404 }) : new Response('picture'); };
    assert.equal((await pictureOf('https://example.test/a.png', { get })).toString(), 'picture');
    await assert.rejects(pictureOf('https://example.test/gone.png', { get }), /no longer there \(HTTP 404\)/);
    assert.deepEqual(seen, [['https://example.test/a.png', true], ['https://example.test/gone.png', true]]);
    for (const no of ['http://127.0.0.1:1/x', path.join(root, 'package.json'), 'file:///etc/hostname']) await assert.rejects(pictureOf(no), no);
});
