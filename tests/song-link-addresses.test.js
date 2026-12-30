import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import express from 'express';

/*
 * A song may be requested by link, and a link can name any address. This server opens links itself: yt-dlp reads the page, then the audio
 * is passed on to the player. So an address on this machine or in a private network must not be opened, whether it is typed, found in a
 * page or reached by a redirect, and other sites must not be sent to the resolvers, which stand in home networks.
 * A local server stands in for a service of our own: nothing here may reach it. yt-dlp is a stand-in too; there is no network.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sla-'));
process.env.MUSIC_HEALTH_DATA_DIR = tmp;
process.env.MUSIC_RESOLVER_ATTEMPT_MIN_MS = '300';
const pool = (await import('../utils/processPool.js')).default;
const { YtDlpExtractor } = await import('../core/ytdlp-extractor.js');
const { createResolver } = await import('../core/stream-bot/music/resolve.js');
const { parseRequestInput } = await import('../core/stream-bot/music/text.js');
const { proxyAudio } = await import('../core/stream-bot/music/audio.js');
const { openPublic } = await import('../utils/safe-fetch.js');

const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => ok(s)); });
const at = (server) => `http://127.0.0.1:${server.address().port}`;
let inside, resolver, visits, resolverAsked, ytdlp, answer;
const realExecute = pool.execute;
test.before(async () => {
    inside = await listen((req, res) => { visits.push(req.url); res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end('what only we may read'); });
    resolver = await listen((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            resolverAsked.push(JSON.parse(body).target || JSON.parse(body).url);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, entries: [{ title: 'From home', webpage_url: 'https://www.youtube.com/watch?v=abcdefgh001' }], streamPath: '/audio/token' }));
        });
    });
    process.env.MUSIC_RESOLVERS = `home=${at(resolver)}`;
    process.env.MUSIC_RESOLVER_SECRET_FILE_HOME = path.join(tmp, 'secret');
    fs.writeFileSync(process.env.MUSIC_RESOLVER_SECRET_FILE_HOME, 'a made-up secret');
    pool.execute = async (args) => { ytdlp.push(args.at(-1)); return { code: 0, stderr: '', stdout: answer }; };
});
test.beforeEach(() => { visits = []; resolverAsked = []; ytdlp = []; answer = ''; });
test.after(() => { pool.execute = realExecute; inside.close(); resolver.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const extractor = () => new YtDlpExtractor({ player: null }, {});
const OURS = () => [`${at(inside)}/metrics`, `http://localhost:${inside.address().port}/`, 'http://10.0.0.5/', 'http://192.168.1.1/setup', 'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/', 'http://2130706433/', 'http://0x7f.1/song.mp3'];

test('a song request with an address of our own is refused before anything opens it', async () => {
    answer = JSON.stringify({ title: 'metrics', webpage_url: `${at(inside)}/metrics`, url: `${at(inside)}/metrics`, direct: true });
    const songs = createResolver({ pipeline: { extractor: extractor() } });
    for (const link of OURS()) {
        assert.deepEqual(await songs.lookup(parseRequestInput(`play ${link} please`)), { ok: false, error: 'link_failed' }, link);
    }
    assert.deepEqual(ytdlp, [], 'yt-dlp was not even asked');
    const found = await songs.lookup(parseRequestInput('https://8.8.8.8/song.html'));
    assert.equal(found.ok, true, 'another site still works');
    assert.deepEqual(ytdlp, ['https://8.8.8.8/song.html']);
});

test('the same for /music play, also without http:// in front and with a name in it that looks familiar', async () => {
    const host = at(inside).slice(7);
    for (const query of [...OURS(), `${host}/soundcloud.com`, `${host}/x?list=RDabcdefgh`, `${host}/youtube.com/x?list=RDabcdefgh`]) {
        const { tracks } = await extractor().handle(query, {});
        assert.deepEqual(tracks, [], query);
    }
    assert.deepEqual(ytdlp.filter((a) => !a.startsWith('ytsearch')), []);
    assert.deepEqual(resolverAsked.filter((a) => !a.startsWith('ytsearch')), []);
    assert.deepEqual(visits, []);
    await extractor().handle('8.8.8.8/soundcloud.com/song', {});
    assert.equal(ytdlp.at(-1), 'https://8.8.8.8/soundcloud.com/song', 'an address on the internet still works without http://');
});

test('the audio address that a page points to is checked as well, and so is a saved song', async () => {
    answer = `${at(inside)}/metrics\n`;
    await assert.rejects(extractor().getAudioUrlDirect('https://8.8.8.8/song.html'), /private/);
    assert.equal(ytdlp.length, 1, 'refused at once, not tried again');
    await assert.rejects(extractor().getAudioUrlDirect(`${at(inside)}/metrics`), /port|private/);
    assert.equal(ytdlp.length, 1, 'an address that was saved earlier is not opened either');
    answer = 'https://8.8.4.4:8443/a.mp3?sig=1%2F2\n';
    assert.equal(await extractor().getAudioUrlDirect('https://8.8.8.8/song.html'), 'https://8.8.4.4:8443/a.mp3?sig=1%2F2');
});

test('only YouTube itself is sent to the resolvers at home', async () => {
    answer = 'https://8.8.4.4/a.mp3\n';
    for (const link of ['https://8.8.8.8/x.html?from=.youtube.com/', 'https://8.8.8.8//youtu.be/x', 'https://youtube.com.8.8.8.8/youtube.com/']) {
        await extractor()._fetchInfoLines(link, link, false);
        await extractor().getAudioUrlDirect(link).catch(() => null);
    }
    assert.deepEqual(resolverAsked, []);
    const video = 'https://www.youtube.com/watch?v=abcdefgh001', mix = 'music.youtube.com/watch?v=abcdefgh001&list=RDabcdefgh001';
    assert.match(await extractor()._fetchInfoLines(video, video, false), /From home/);
    assert.match(await extractor()._fetchInfoLines(mix, mix, true), /From home/);
    assert.equal(await extractor().getAudioUrlDirect(video), `${at(resolver)}/audio/token`);
    assert.deepEqual(resolverAsked, [video, mix, video]);
});

/** The player's audio address, answered by the proxy; `sites` stands in for the internet. */
async function play(upstream, sites = {}) {
    const opened = [];
    const transport = async ({ url }) => {
        opened.push(url.href);
        const { status = 200, headers = {}, body = '' } = sites[url.href] || { status: 404 };
        return { status, headers, body: Readable.from([Buffer.from(body)]) };
    };
    const app = express();
    app.get('/song', (req, res) => proxyAudio(req, res, upstream, { open: (u, o) => openPublic(u, { ...o, transport }) }));
    const server = await listen(app);
    try {
        const r = await fetch(`${at(server)}/song`);
        return { status: r.status, type: r.headers.get('content-type'), text: await r.text(), opened };
    } finally { server.close(); }
}

test('the player gets no audio from an address of our own, nor from one that a redirect leads to', async () => {
    const typed = await play(`${at(inside)}/metrics`);
    assert.equal(typed.status, 502);
    const moved = await play('https://8.8.8.8/song.mp3', { 'https://8.8.8.8/song.mp3': { status: 302, headers: { location: `${at(inside)}/metrics` } } });
    assert.equal(moved.status, 502);
    assert.deepEqual(moved.opened, ['https://8.8.8.8/song.mp3']);
    assert.doesNotMatch(typed.text + moved.text, /only we may read/);
    assert.deepEqual(visits, [], 'our own service was not asked');
});

test('a song from another site plays, also after a redirect; a page is not handed on as one of ours', async () => {
    const sites = {
        'https://8.8.8.8/song.mp3': { status: 302, headers: { location: 'https://8.8.4.4:8443/a.mp3' } },
        'https://8.8.4.4:8443/a.mp3': { headers: { 'content-type': 'audio/mpeg' }, body: 'the sound' },
        'https://8.8.8.8/page.mp3': { headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<script>alert(1)</script>' },
        'https://8.8.8.8/picture': { headers: { 'content-type': 'image/svg+xml' }, body: '<svg onload="alert(1)"/>' },
    };
    const song = await play('https://8.8.8.8/song.mp3', sites);
    assert.deepEqual([song.status, song.type, song.text], [200, 'audio/mpeg', 'the sound']);
    for (const link of ['https://8.8.8.8/page.mp3', 'https://8.8.8.8/picture']) {
        const page = await play(link, sites);
        assert.equal(page.status, 502, link);
        assert.doesNotMatch(page.text, /alert/);
    }
});
