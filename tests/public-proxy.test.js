import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { createFFmpegStream } from 'discord-player';
import { createPublicProxy, publicProxy } from '../utils/public-proxy.js';
import { assertPublicUrl } from '../utils/safe-fetch.js';
import { ProcessPool, isYouTubeTarget } from '../utils/processPool.js';
import { outsideAudio } from '../core/outside-audio.js';

/*
 * yt-dlp and ffmpeg open addresses by themselves: redirects, what a page points to, the parts of a playlist. For links to other sites
 * they are started with our own proxy, and that one connects to public addresses only (utils/public-proxy.js, utils/processPool.js,
 * core/outside-audio.js). A local server stands in for the internet under the name song.example; another one stands in for a service of
 * our own, which nothing here may reach.
 */

const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => ok(s)); });
const port = (server) => server.address().port;
let site, inside, proxy, visits, seen, answers;
test.before(async () => {
    inside = await listen((req, res) => { visits.push(req.url); res.end('only for us'); });
    site = await listen((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
            const { status = 200, headers = {}, body = 'a song' } = answers[req.url] || {};
            res.writeHead(status, headers).end(body);
        });
    });
    // The real rule for everything but the one name, which has no address in a test.
    const check = async (address) => (new URL(address).hostname === 'song.example' ? { url: new URL(address), address: '127.0.0.1', family: 4 } : assertPublicUrl(address, { ports: null }));
    proxy = createPublicProxy({ check }).listen(0, '127.0.0.1');
    await new Promise((ok) => proxy.once('listening', ok));
});
test.beforeEach(() => { visits = []; seen = []; answers = {}; });
test.after(() => { for (const s of [proxy, site, inside]) { s.close(); s.closeAllConnections(); } });

/** A plain request the way yt-dlp makes it: the whole address in the first line. */
const get = (address, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
    const req = http.request({ host: '127.0.0.1', port: port(proxy), method, path: address, headers: { host: URL.canParse(address) ? new URL(address).host : 'x', ...headers }, agent: false },
        (res) => res.toArray().then((parts) => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }), no));
    req.on('error', no);
    req.end(body);
});
/** A tunnel, and what comes back after saying `text` through it. */
const tunnel = (to, text = '') => new Promise((ok) => {
    const s = net.connect(port(proxy), '127.0.0.1', () => s.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n${text}`));
    let got = '';
    s.on('data', (d) => { got += d; });
    s.on('error', () => {});
    s.on('close', () => ok(got));
});
const OURS = () => [`127.0.0.1:${port(inside)}`, `localhost:${port(inside)}`, `[::1]:${port(inside)}`, `[::ffff:127.0.0.1]:${port(inside)}`, `0.0.0.0:${port(inside)}`, '10.0.0.5:80', '169.254.169.254:80', '192.168.1.1:443'];

test('a site on the internet is reached, with what was sent and without what was meant for the proxy', async () => {
    answers['/song?a=1&b=%20'] = { headers: { 'content-type': 'audio/mpeg', 'set-cookie': ['a=1', 'b=2'], connection: 'close' } };
    const r = await get(`http://song.example:${port(site)}/song?a=1&b=%20`, { method: 'POST', headers: { 'user-agent': 'yt-dlp', 'proxy-authorization': 'Basic abc', 'proxy-connection': 'keep-alive', range: 'bytes=0-' }, body: 'hello' });
    assert.deepEqual([r.status, r.body, r.headers['content-type'], r.headers['set-cookie']], [200, 'a song', 'audio/mpeg', ['a=1', 'b=2']]);
    const [{ method, url, headers, body }] = seen;
    assert.deepEqual([method, url, body, headers['user-agent'], headers.range, headers.host], ['POST', '/song?a=1&b=%20', 'hello', 'yt-dlp', 'bytes=0-', `song.example:${port(site)}`]);
    assert.deepEqual(Object.keys(headers).filter((h) => h.startsWith('proxy')), []);
    const answer = await tunnel(`song.example:${port(site)}`, 'GET /in-a-tunnel HTTP/1.1\r\nHost: song.example\r\nConnection: close\r\n\r\n');
    assert.match(answer, /^HTTP\/1\.1 200 Connection established\r\n\r\nHTTP\/1\.1 200 OK[\s\S]*a song/);
});

test('nothing on this machine or in a private network is reached, plain or through a tunnel', async () => {
    for (const host of OURS()) {
        assert.equal((await get(`http://${host}/metrics`)).status, 403, host);
        assert.match(await tunnel(host, 'GET /metrics HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 403 /, host);
    }
    for (const odd of ['/metrics', 'file:///etc/passwd', 'ftp://8.8.8.8/x', 'http://user:pw@8.8.8.8/', 'http://', '*']) {
        assert.equal((await get(odd)).status, 403, odd);
    }
    assert.deepEqual(visits, []);
});

test('a redirect is one more request, and it is refused like the first', async () => {
    answers['/moved'] = { status: 302, headers: { location: `http://127.0.0.1:${port(inside)}/metrics` } };
    const first = await get(`http://song.example:${port(site)}/moved`);
    assert.equal(first.status, 302, 'the program gets the redirect as it is');
    assert.equal((await get(first.headers.location)).status, 403);
    assert.deepEqual(visits, []);
});

test('whatever a strange server answers ends its own connection, and the proxy goes on', async () => {
    const answersWith = async (raw) => {
        const s = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => (raw === null ? c.destroy() : c.end(raw))); }).listen(0, '127.0.0.1');
        await new Promise((ok) => s.once('listening', ok));
        try { return await get(`http://song.example:${s.address().port}/`).then((r) => r.status, () => 'cut'); } finally { s.close(); }
    };
    for (const raw of [null, 'nonsense', 'HTTP/1.1 099 Odd\r\n\r\n', 'HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\ntoo short', 'HTTP/1.1 200 OK\r\nX: a\u0001b\r\n\r\n', `HTTP/1.1 200 OK\r\nX: ${'y'.repeat(80_000)}\r\n\r\n`, 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n']) {
        assert.ok([502, 'cut'].includes(await answersWith(raw)), JSON.stringify(String(raw).slice(0, 40)));
    }
    assert.match(await tunnel('song.example:1'), /^HTTP\/1\.1 502 /);
    const gone = net.connect(port(proxy), '127.0.0.1', () => { gone.write(`CONNECT song.example:${port(site)} HTTP/1.1\r\n\r\n`); gone.destroy(); });
    await wait(50);
    assert.equal((await get(`http://song.example:${port(site)}/`)).status, 200);
});

test('yt-dlp is started with the proxy for every address that is not YouTube', { skip: process.platform === 'win32' }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-'));
    const before = { YTDLP_PATH: process.env.YTDLP_PATH, YTDLP_PROXY: process.env.YTDLP_PROXY };
    process.env.YTDLP_PATH = path.join(tmp, 'says-its-arguments');
    delete process.env.YTDLP_PROXY;
    fs.writeFileSync(process.env.YTDLP_PATH, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    try {
        const pool = new ProcessPool();
        const started = async (address) => (await pool.execute(['--dump-json', '--', address], { timeout: 10_000 })).stdout.trim().split('\n');
        const ours = await publicProxy();
        assert.match(ours, /^http:\/\/127\.0\.0\.1:\d+$/);
        for (const address of ['https://song.example/a.html', 'https://soundcloud.com/someone/song', 'https://song.example/?v=youtube.com/', 'https://youtube.com.song.example/', 'song.example/a', 'scsearch5:a song']) {
            assert.equal(isYouTubeTarget(address), false);
            assert.deepEqual((await started(address)).slice(0, 2), ['--proxy', ours], address);
        }
        for (const address of ['https://www.youtube.com/watch?v=abcdefgh001', 'https://youtu.be/abcdefgh001', 'music.youtube.com/watch?v=abcdefgh001', 'ytsearch5:a song']) {
            assert.equal((await started(address)).includes('--proxy'), false, address);
        }
        process.env.YTDLP_PROXY = 'http://192.0.2.1:8080';
        assert.deepEqual((await started('ytsearch5:a song')).slice(0, 2), ['--proxy', 'http://192.0.2.1:8080'], 'YouTube has a proxy of its own');
        assert.deepEqual((await started('https://song.example/a.html')).slice(0, 2), ['--proxy', ours]);
    } finally {
        for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('what YouTube, SoundCloud and our own resolvers serve stays an address for the player', async () => {
    const before = process.env.MUSIC_RESOLVERS;
    process.env.MUSIC_RESOLVERS = 'home=http://127.0.0.1:49999';
    const proxied = { proxy: async () => assert.fail('no proxy here') };
    try {
        for (const address of ['http://127.0.0.1:49999/audio/token', 'https://rr1---sn-x.googlevideo.com/videoplayback?a=1', 'https://cf-hls-media.sndcdn.com/playlist/a.m3u8']) assert.equal(await outsideAudio(address, proxied), address);
        const stream = new PassThrough();
        assert.equal(await outsideAudio(stream, proxied), stream);
        for (const address of ['https://googlevideo.com.song.example/a', 'http://127.0.0.1:49998/audio/token', 'https://song.example/?u=.googlevideo.com']) await assert.rejects(outsideAudio(address, proxied), /no proxy here/, address);
    } finally { if (before === undefined) delete process.env.MUSIC_RESOLVERS; else process.env.MUSIC_RESOLVERS = before; }
});

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('ffmpeg gets a song from another site through the proxy, and nothing the site points to in here', { skip: !ffmpeg && 'ffmpeg is not installed here' }, async () => {
    const tone = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', '-f', 'mp3', 'pipe:1']).stdout;
    const parts = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:a', 'aac', '-f', 'mpegts', 'pipe:1']).stdout;
    const list = (part) => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${part}\n#EXT-X-ENDLIST\n`;
    const own = `http://127.0.0.1:${port(inside)}/metrics.ts`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-'));
    const recording = path.join(tmp, 'recording.ts');
    fs.writeFileSync(recording, parts);
    answers = {
        '/a.mp3': { headers: { 'content-type': 'audio/mpeg' }, body: tone },
        '/moved.mp3': { status: 302, headers: { location: '/a.mp3' } },
        '/part.ts': { headers: { 'content-type': 'video/mp2t' }, body: parts },
        '/list.m3u8': { headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: list('part.ts') },
        '/bad.mp3': { status: 302, headers: { location: own } },
        '/bad.m3u8': { headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: list(own) },
        '/file.m3u8': { headers: { 'content-type': 'application/vnd.apple.mpegurl' }, body: list(`file://${recording}`) },
        // says: the sound comes to port 45555 of this machine, so listen there
        '/radio.sdp': { headers: { 'content-type': 'application/sdp' }, body: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=x\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 45555 RTP/AVP 0\r\n' },
    };
    const through = { proxy: async () => `http://127.0.0.1:${port(proxy)}` };
    const bytes = async (name) => {
        const sound = await outsideAudio(`http://song.example:${port(site)}${name}`, through);
        let n = 0, late = false;
        const limit = setTimeout(() => { late = true; sound.destroy(); }, 8_000);
        try { for await (const c of sound) n += c.length; } catch { /* ended early */ }
        clearTimeout(limit);
        assert.equal(late, false, `${name}: ffmpeg is still busy with it`);
        return n;
    };
    try {
        for (const name of ['/a.mp3', '/moved.mp3', '/list.m3u8']) assert.ok(await bytes(name) > 1000, name);
        for (const name of ['/bad.mp3', '/bad.m3u8', '/file.m3u8', '/radio.sdp']) assert.ok(await bytes(name) < 1000, name);
        assert.deepEqual(visits, [], 'our own service was not asked');
        // discord-player turns it into what Discord wants: two seconds of stereo at 48 kHz, 16 bits
        const heard = createFFmpegStream(await outsideAudio(`http://song.example:${port(site)}/a.mp3`, through), { fmt: 's16le', seek: 0 });
        let n = 0;
        heard.on('data', (c) => { n += c.length; });
        await new Promise((ok) => heard.once('end', ok));
        assert.ok(Math.abs(n / (48_000 * 2 * 2) - 2) < 0.2, `${n} bytes`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('ffmpeg ends when the player closes, as when a song is skipped', { skip: !ffmpeg && 'ffmpeg is not installed here' }, async () => {
    // A radio station: it never ends by itself.
    const tone = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=duration=5', '-b:a', '320k', '-f', 'mp3', 'pipe:1']).stdout;
    let listeners = 0;
    const radio = await listen((req, res) => {
        listeners++;
        res.writeHead(200, { 'content-type': 'audio/mpeg' });
        const t = setInterval(() => res.write(tone), 20);
        res.on('close', () => { clearInterval(t); listeners--; });
    });
    try {
        const sound = await outsideAudio(`http://song.example:${port(radio)}/live`, { proxy: async () => `http://127.0.0.1:${port(proxy)}` });
        const player = new PassThrough();
        player.resume();
        sound.pipe(player);
        for (let i = 0; i < 100 && !listeners; i++) await wait(50);
        assert.equal(listeners, 1);
        player.destroy();
        for (let i = 0; i < 100 && listeners; i++) await wait(50);
        assert.equal(listeners, 0, 'the site sees us leave');
    } finally { radio.close(); radio.closeAllConnections(); }
});

test('only the pages of YouTube with something to play go past the proxy', () => {
    const id = 'aaaaaaaaaaa';
    for (const u of [`https://www.youtube.com/watch?v=${id}`, `music.youtube.com/watch?v=${id}`, `https://youtu.be/${id}?t=5`, `https://m.youtube.com/shorts/${id}`, `https://www.youtube.com/live/${id}`,
        'https://www.youtube.com/playlist?list=PLx', 'https://www.youtube.com/@name/videos', 'https://www.youtube.com/channel/UCx', 'ytsearch1:a song']) assert.equal(isYouTubeTarget(u), true, u);
    for (const u of ['https://www.youtube.com/redirect?q=http%3A%2F%2Fexample.test%2F', 'm.youtube.com/redirect?q=x', 'https://www.youtube.com//redirect?q=x', 'https://www.youtube.com/watch/../redirect?q=x',
        'https://www.youtube.com/%72edirect?q=x', 'https://www.youtube.com/watching', 'https://www.youtube.com/', 'https://youtu.be/redirect', 'https://accounts.youtube.com/x']) assert.equal(isYouTubeTarget(u), false, u);
});
