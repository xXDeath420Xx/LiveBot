import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { cfTime } from '../dashboard/services/time-tag.js';

/*
 * /downloads/studio (dashboard/routes/downloads.js): the CertiFried Studio download page and the files behind it,
 * including electron-updater's latest.yml. A temporary STUDIO_DOWNLOADS_DIR stands in for the real folder.
 *   whitelist   only latest.yml, SHA256SUMS.txt and the versioned installer, blockmap and portable names are served;
 *               traversal, other names and look-alikes are 404
 *   headers     content types, no-store on latest.yml and SHA256SUMS.txt, attachment on the .exe files
 *   ranges      (2026-11-21) 206 single range, multipart/byteranges for several (electron-updater's differential update),
 *               416, ETag / Last-Modified / 304, If-Range, no session cookie on files (so Cloudflare can cache them)
 *   page        not published yet (empty folder), version / date / sizes / SHA-256 from SHA256SUMS.txt or computed,
 *               the SmartScreen note, the site frame in Dark, Light and Sand
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbt-dl-'));
process.env.STUDIO_DOWNLOADS_DIR = dir;
process.env.STUDIO_APP_RELEASE_URL = '';   // no GitHub lookups in tests; the Studio App tests point it at this server
const { default: router, allowedFile, parseLatestYml, parseSums, release, parseRanges, MAX_RANGES,
    parseAppRelease, appRelease, resetAppReleaseCache, APP_FRESH_MS, APP_RETRY_MS } = await import('../dashboard/routes/downloads.js');

let server, base;
const ghAnswer = { status: 200, body: null };
const SETUP = Buffer.from('MZ fake installer bytes '.repeat(50));
const PORTABLE = Buffer.from('MZ fake portable bytes '.repeat(40));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const LATEST = `version: 0.2.0
files:
  - url: CertiFried-Studio-Setup-0.2.0.exe
    sha512: abc==
    size: ${SETUP.length}
path: CertiFried-Studio-Setup-0.2.0.exe
sha512: abc==
releaseDate: '2026-11-19T12:00:00.000Z'
`;

test.before(async () => {
    const app = express();
    app.set('views', path.join(root, 'dashboard/views'));
    app.set('view engine', 'ejs');
    app.locals.cfTime = cfTime;
    app.use((req, res, next) => { res.locals.uiTheme = String(req.query.theme || 'dark'); next(); });
    // Stands in for express-session: sets a cookie at header time unless the route dropped req.session.
    app.use((req, res, next) => {
        req.session = { id: 'x' };
        const writeHead = res.writeHead;
        res.writeHead = function (...args) { if (req.session) res.setHeader('Set-Cookie', 'certifried.sid=x'); return writeHead.apply(this, args); };
        next();
    });
    app.get('/fake-github/latest', (req, res) => {
        if (ghAnswer.status !== 200) return res.status(ghAnswer.status).json({ message: 'nope' });
        return res.json(ghAnswer.body);
    });
    app.use('/', router);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    fs.writeFileSync(path.join(dir, '..', 'sbt-dl-secret.txt'), 'outside');
});
test.after(() => {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(dir, '..', 'sbt-dl-secret.txt'), { force: true });
});

test('the whitelist: exact names only', () => {
    for (const ok of ['latest.yml', 'SHA256SUMS.txt', 'CertiFried-Studio-Setup-0.2.0.exe', 'CertiFried-Studio-Setup-0.2.0.exe.blockmap',
        'CertiFried-Studio-Portable-0.2.0.exe', 'CertiFried-Studio-Setup-1.10.300-beta.1.exe']) assert.ok(allowedFile(ok), ok);
    for (const bad of ['../latest.yml', 'latest.yml/..', 'latest.yaml', '.env', 'CertiFried-Studio-Setup-0.2.exe', 'CertiFried-Studio-Setup-0.2.0.exe.exe',
        'certifried-studio-setup-0.2.0.exe', 'CertiFried-Studio-Setup-0.2.0.msi', 'CertiFried-Studio-Setup-../../x.exe', '', null, 'a'.repeat(200)]) {
        assert.equal(allowedFile(bad), null, String(bad));
    }
    assert.deepEqual(parseLatestYml(LATEST), { version: '0.2.0', releaseDate: '2026-11-19T12:00:00.000Z', path: 'CertiFried-Studio-Setup-0.2.0.exe' });
    assert.equal(parseLatestYml('version: ../../x').version, null);
    assert.equal(parseSums(`${'a'.repeat(64)}  CertiFried-Studio-Setup-0.2.0.exe\nnot a line\n${'B'.repeat(64)} *x.exe`).get('x.exe'), 'b'.repeat(64));
});

test('Studio 0.2.12: the voice graphics card pack is served by its exact name only', () => {
    assert.equal(allowedFile('CertiFried-Studio-Voice-CUDA-1.9.5-cu12.9-b1.zip').type, 'application/zip');
    for (const bad of ['CertiFried-Studio-Voice-CUDA-1.9.5-cu12.9-b1.zip.exe', 'CertiFried-Studio-Voice-CUDA-../../x-b1.zip', 'CertiFried-Studio-Voice-CUDA-1.9.5-cu12.9.zip',
        'CertiFried-Studio-Voice-CUDA-1.9.5-cu/12.9-b1.zip', 'certifried-studio-voice-cuda-1.9.5-cu12.9-b1.zip', 'CertiFried-Studio-Voice-CUDA-1.9.5-cu12.9-b1.ZIP']) {
        assert.equal(allowedFile(bad), null, bad);
    }
});

test('Studio 0.2.23: the Loupedeck plugin is served by its exact name and listed with its version', async () => {
    assert.equal(allowedFile('CertiFried-Loupedeck-0.2.23.lplug4').download, true);
    for (const bad of ['CertiFried-Loupedeck-0.2.23.lplug4.exe', 'CertiFried-Loupedeck-../x.lplug4', 'certifried-loupedeck-0.2.23.lplug4', 'CertiFried-Loupedeck-0.2.lplug4', 'CertiFried.lplug4']) {
        assert.equal(allowedFile(bad), null, bad);
    }
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sbt-ld-'));
    fs.writeFileSync(path.join(d, 'latest.yml'), 'version: 0.2.23\npath: CertiFried-Studio-Setup-0.2.23.exe\n');
    fs.writeFileSync(path.join(d, 'CertiFried-Studio-Setup-0.2.23.exe'), 'setup');
    let rel = await release(d);
    assert.equal(rel.loupedeck, null, 'not published: not listed');
    fs.writeFileSync(path.join(d, 'CertiFried-Loupedeck-0.2.22.lplug4'), 'old');
    assert.equal((await release(d)).loupedeck, null, 'only the one with this version');
    fs.writeFileSync(path.join(d, 'CertiFried-Loupedeck-0.2.23.lplug4'), 'plugin');
    rel = await release(d);
    assert.deepEqual([rel.loupedeck.file, rel.loupedeck.size, rel.loupedeck.sha256], ['CertiFried-Loupedeck-0.2.23.lplug4', 6, crypto.createHash('sha256').update('plugin').digest('hex')]);
    fs.rmSync(d, { recursive: true, force: true });
});

test('the page tells Loupedeck owners about hotkeys, and what it says is so', async () => {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const views = path.join(root, 'dashboard/views');
    const html = await createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public') }).renderFile(path.join(views, 'studio-download.ejs'), {
        user: null, release: { version: '0.2.23', releaseDate: null, sums: false, builds: [], loupedeck: { file: 'CertiFried-Loupedeck-0.2.23.lplug4', size: 6, sha256: null } } });
    const part = html.slice(html.indexOf('id="loupedeck"'), html.indexOf('</section>', html.indexOf('id="loupedeck"')));
    const [, combination] = /a key combination such as ([\w+]+)/.exec(part);
    const { normaliseAccelerator, validateAction } = createRequire(import.meta.url)('../desktop/studio/src/main/hotkeys.js');
    assert.equal(normaliseAccelerator(combination), combination, 'Studio takes the example');
    for (const action of [{ kind: 'automation', automationId: 1 }, { kind: 'action', type: 'sound.play' }, { kind: 'action', type: 'obs.scene' }]) assert.equal(validateAction(action).ok, true);
    assert.match(fs.readFileSync(path.join(root, 'desktop/studio/src/renderer/index.html'), 'utf8'), /data-tab="hotkeys">Hotkeys</, 'the page is called that');
});

test('an empty folder: the page says the download is not published yet, files are 404', async () => {
    assert.equal(await release(dir), null);
    const r = await fetch(`${base}/downloads/studio`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /not published yet/);
    assert.match(html, /<title>Download CertiFried Studio<\/title>/);
    assert.equal((await fetch(`${base}/downloads/studio/latest.yml`)).status, 404);
});

test('published: files with the right headers; traversal and other names are 404', async () => {
    fs.writeFileSync(path.join(dir, 'latest.yml'), LATEST);
    fs.writeFileSync(path.join(dir, 'CertiFried-Studio-Setup-0.2.0.exe'), SETUP);
    fs.writeFileSync(path.join(dir, 'CertiFried-Studio-Setup-0.2.0.exe.blockmap'), 'blockmap');
    fs.writeFileSync(path.join(dir, 'CertiFried-Studio-Portable-0.2.0.exe'), PORTABLE);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not served');

    const yml = await fetch(`${base}/downloads/studio/latest.yml?noCache=1abc`);
    assert.equal(yml.status, 200);
    assert.match(yml.headers.get('content-type'), /^text\/yaml/);
    assert.equal(yml.headers.get('cache-control'), 'no-store, max-age=0');
    assert.equal(await yml.text(), LATEST);
    const exe = await fetch(`${base}/downloads/studio/CertiFried-Studio-Setup-0.2.0.exe`);
    assert.equal(exe.status, 200);
    assert.equal(exe.headers.get('content-disposition'), 'attachment; filename="CertiFried-Studio-Setup-0.2.0.exe"');
    assert.equal(exe.headers.get('content-length'), String(SETUP.length));
    assert.deepEqual(Buffer.from(await exe.arrayBuffer()), SETUP);
    assert.equal((await fetch(`${base}/downloads/studio/CertiFried-Studio-Setup-0.2.0.exe.blockmap`)).status, 200);
    for (const p of ['notes.txt', '..%2Fsbt-dl-secret.txt', '%2e%2e%2fsbt-dl-secret.txt', '..%5Csbt-dl-secret.txt', 'CertiFried-Studio-Setup-9.9.9.exe']) {
        assert.equal((await fetch(`${base}/downloads/studio/${p}`)).status, 404, p);
    }
});

test('the page: version, date, sizes and SHA-256 (computed, then from SHA256SUMS.txt), the SmartScreen note, three themes', async () => {
    let rel = await release(dir);
    assert.equal(rel.version, '0.2.0');
    assert.equal(rel.sums, false);
    assert.deepEqual(rel.builds.map((b) => [b.kind, b.file, b.size, b.sha256]), [
        ['setup', 'CertiFried-Studio-Setup-0.2.0.exe', SETUP.length, sha(SETUP)],
        ['portable', 'CertiFried-Studio-Portable-0.2.0.exe', PORTABLE.length, sha(PORTABLE)],
    ], 'hashed when SHA256SUMS.txt is missing');
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), `${'c'.repeat(64)}  CertiFried-Studio-Setup-0.2.0.exe\n${'d'.repeat(64)}  CertiFried-Studio-Portable-0.2.0.exe\n`);
    rel = await release(dir);
    assert.equal(rel.sums, true);
    assert.deepEqual(rel.builds.map((b) => b.sha256), ['c'.repeat(64), 'd'.repeat(64)], 'the published checksums are shown');
    const sums = await fetch(`${base}/downloads/studio/SHA256SUMS.txt`);
    assert.match(sums.headers.get('content-type'), /^text\/plain/);
    assert.equal(sums.headers.get('cache-control'), 'no-store, max-age=0');

    for (const theme of ['dark', 'light', 'sand']) {
        const html = await (await fetch(`${base}/downloads/studio?theme=${theme}`)).text();
        assert.match(html, new RegExp(`<html lang="en" data-theme="${theme}"`));
        assert.match(html, /Version 0\.2\.0, released <time datetime="2026-11-19T12:00:00.000Z" data-cf-time="day">19 Nov 2026<\/time>/);
        assert.ok(html.includes('href="/downloads/studio/CertiFried-Studio-Setup-0.2.0.exe"'));
        assert.ok(html.includes('href="/downloads/studio/CertiFried-Studio-Portable-0.2.0.exe"'));
        assert.ok(html.includes('href="/downloads/studio/SHA256SUMS.txt"'));
        assert.ok(html.includes('c'.repeat(64)) && html.includes('d'.repeat(64)));
        assert.match(html, /Windows protected your PC/);
        assert.match(html, /click More info, then click Run anyway/);
        assert.doesNotMatch(html, /certificate|CSC_LINK|Microsoft Store|Trusted Signing/i, 'no signing plans on the page');
        assert.match(html, /<body class="cfs-body/);
        assert.match(html, /<main[^>]*id="main-content"/);
        assert.equal((html.match(/<h1\b/g) || []).length, 1);
    }
});

// Studio's differential update (2026-11-21) -----------------------------------------------------------------------------
const BIG = crypto.randomBytes(20000);
const exeUrl = () => `${base}/downloads/studio/CertiFried-Studio-Setup-0.3.0.exe`;

/** Splits a multipart/byteranges body the way electron-updater's DataSplitter reads it. */
function splitMultipart(buf, boundary) {
    const text = buf.toString('latin1');
    const delim = `--${boundary}`;
    const closing = `\r\n${delim}--\r\n`;
    assert.ok(text.startsWith(`${delim}\r\n`), 'the body starts with the first boundary, no leading CRLF');
    assert.ok(text.endsWith(closing), 'closing boundary');
    const chunks = text.slice(delim.length, -closing.length).split(`\r\n${delim}`);
    return chunks.map((chunk) => {
        const headEnd = chunk.indexOf('\r\n\r\n');
        const head = chunk.slice(2, headEnd);
        const cr = head.match(/Content-Range: bytes (\d+)-(\d+)\/(\d+)/);
        return { range: cr.slice(1).map(Number), data: Buffer.from(chunk.slice(headEnd + 4), 'latin1') };
    });
}

test('parseRanges: RFC 9110 byte ranges, in request order, with abuse limits', () => {
    assert.equal(parseRanges(undefined, 100), null);
    assert.equal(parseRanges('items=0-1', 100), null);
    assert.equal(parseRanges('bytes=5-1', 100), null, 'end before start: ignore the header');
    assert.equal(parseRanges('bytes=-', 100), null);
    assert.equal(parseRanges('bytes=abc', 100), null);
    assert.deepEqual(parseRanges('bytes=0-9', 100), [{ start: 0, end: 9 }]);
    assert.deepEqual(parseRanges('bytes=90-', 100), [{ start: 90, end: 99 }]);
    assert.deepEqual(parseRanges('bytes=-10', 100), [{ start: 90, end: 99 }]);
    assert.deepEqual(parseRanges('bytes=95-200', 100), [{ start: 95, end: 99 }], 'end clamped to the file');
    assert.deepEqual(parseRanges('bytes=50-59, 0-9', 100), [{ start: 50, end: 59 }, { start: 0, end: 9 }], 'order kept');
    assert.deepEqual(parseRanges('bytes=0-9, 500-600', 100), [{ start: 0, end: 9 }], 'unsatisfiable parts dropped');
    assert.equal(parseRanges('bytes=100-200', 100), -1);
    assert.equal(parseRanges('bytes=0-99, 0-99', 100), null, 'overlaps adding up to more than the file: whole file instead');
    assert.equal(parseRanges(`bytes=${Array.from({ length: MAX_RANGES + 1 }, (_, i) => `${i}-${i}`).join(',')}`, 5000), null);
    assert.equal(parseRanges(`bytes=${Array.from({ length: MAX_RANGES }, (_, i) => `${i * 2}-${i * 2}`).join(',')}`, 5000).length, MAX_RANGES);
});

test('installer: Accept-Ranges, ETag, Last-Modified, a day of caching, no session cookie', async () => {
    fs.writeFileSync(path.join(dir, 'CertiFried-Studio-Setup-0.3.0.exe'), BIG);
    const r = await fetch(exeUrl());
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.match(r.headers.get('etag'), /^"[0-9a-f]+-[0-9a-f]+"$/);
    assert.ok(r.headers.get('last-modified'));
    assert.equal(r.headers.get('cache-control'), 'public, max-age=86400');
    assert.equal(r.headers.get('set-cookie'), null, 'Cloudflare does not cache a response that sets a cookie');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), BIG);
    const yml = await fetch(`${base}/downloads/studio/latest.yml`);
    assert.equal(yml.headers.get('set-cookie'), null);
    await yml.text();
    const page = await fetch(`${base}/downloads/studio`);
    assert.equal(page.headers.get('set-cookie'), 'certifried.sid=x', 'the page itself keeps its session');
    await page.text();
});

test('single range: 206 with Content-Range; suffix range; HEAD; 416 past the end', async () => {
    let r = await fetch(exeUrl(), { headers: { Range: 'bytes=100-199' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes 100-199/${BIG.length}`);
    assert.equal(r.headers.get('content-length'), '100');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), BIG.subarray(100, 200));
    r = await fetch(exeUrl(), { headers: { Range: 'bytes=-50' } });
    assert.equal(r.status, 206);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), BIG.subarray(BIG.length - 50));
    r = await fetch(exeUrl(), { method: 'HEAD', headers: { Range: 'bytes=0-0' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '1');
    r = await fetch(exeUrl(), { headers: { Range: `bytes=${BIG.length}-` } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), `bytes */${BIG.length}`);
    await r.text();
});

test('several ranges: multipart/byteranges that electron-updater can split, exact Content-Length', async () => {
    const want = [[0, 9], [4096, 8191], [19990, 19999]];
    const r = await fetch(exeUrl(), { headers: { Range: `bytes=${want.map(([a, b]) => `${a}-${b}`).join(', ')}` } });
    assert.equal(r.status, 206);
    const ct = r.headers.get('content-type');
    const m = ct.match(/^multipart\/.+?\s*;\s*boundary=(?:"([^"]+)"|([^\s";]+))\s*$/i);   // electron-updater's own check
    assert.ok(m, ct);
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(Number(r.headers.get('content-length')), body.length);
    const parts = splitMultipart(body, m[1] || m[2]);
    assert.equal(parts.length, want.length);
    parts.forEach((p, i) => {
        assert.deepEqual(p.range, [...want[i], BIG.length]);
        assert.deepEqual(p.data, BIG.subarray(want[i][0], want[i][1] + 1));
    });
});

test('conditional requests: 304 on a matching ETag or date, If-Range falls back to the whole file when it changed', async () => {
    const first = await fetch(exeUrl(), { method: 'HEAD' });
    const etag = first.headers.get('etag');
    const lm = first.headers.get('last-modified');
    assert.equal((await fetch(exeUrl(), { headers: { 'If-None-Match': etag } })).status, 304);
    assert.equal((await fetch(exeUrl(), { headers: { 'If-None-Match': `W/${etag}` } })).status, 304);
    assert.equal((await fetch(exeUrl(), { headers: { 'If-Modified-Since': lm } })).status, 304);
    let r = await fetch(exeUrl(), { headers: { 'If-None-Match': '"other"' } });
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    r = await fetch(exeUrl(), { headers: { Range: 'bytes=0-9', 'If-Range': etag } });
    assert.equal(r.status, 206);
    await r.arrayBuffer();
    r = await fetch(exeUrl(), { headers: { Range: 'bytes=0-9', 'If-Range': '"stale"' } });
    assert.equal(r.status, 200, 'a changed file is sent whole');
    assert.equal(Buffer.from(await r.arrayBuffer()).length, BIG.length);
    r = await fetch(exeUrl(), { headers: { Range: 'bytes=0-9', 'If-Range': lm } });
    assert.equal(r.status, 206);
    await r.arrayBuffer();
});

test('the feed is never cached and still honours ranges', async () => {
    const r = await fetch(`${base}/downloads/studio/latest.yml`, { headers: { Range: 'bytes=0-6' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('cache-control'), 'no-store, max-age=0');
    assert.equal(await r.text(), 'version');
});

test('Studio build config: generic feed, single-range differential requests, blockmaps not switched off', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "desktop/studio/package.json"), "utf8"));
    const pub = pkg.build.publish.find((p) => p.provider === "generic");
    assert.equal(pub.url, "https://certifriedmultitool.com/downloads/studio/");
    assert.equal(pub.useMultipleRangeRequest, false, "one request per changed run: Cloudflare can answer each from its cache");
    assert.notEqual(pkg.build.nsis?.differentialPackage, false, "the .blockmap is what makes the update differential");
    assert.notEqual(pkg.build.win?.target?.some?.((t) => t.target === "nsis"), false);
});

// The Studio App (2026-12-15): both apps on the page; the App's files are linked from its latest stable GitHub release ------
const APP_TAG = 'v33.0.3-cf.151';
const APP_DL = `https://github.com/xXDeath420Xx/certifried-studio-app/releases/download/${APP_TAG}/`;
const ghRelease = (over = {}) => ({
    tag_name: APP_TAG, draft: false, prerelease: false, published_at: '2026-12-15T05:24:04Z',
    assets: [
        { name: 'CertiFried-Studio-33.0.3-cf.151-Portable.zip', size: 297063257, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: `${APP_DL}CertiFried-Studio-33.0.3-cf.151-Portable.zip` },
        { name: 'CertiFried-Studio-33.0.3-cf.151-Setup.exe', size: 205578884, digest: `sha256:${'B'.repeat(64)}`, browser_download_url: `${APP_DL}CertiFried-Studio-33.0.3-cf.151-Setup.exe` },
        { name: 'SHA256SUMS.txt', size: 219, digest: `sha256:${'c'.repeat(64)}`, browser_download_url: `${APP_DL}SHA256SUMS.txt` },
    ],
    ...over,
});

test('parseAppRelease: a stable release with its installer, portable zip and checksums; nothing else is accepted', () => {
    const rel = parseAppRelease(ghRelease());
    assert.equal(rel.version, '33.0.3-cf.151');
    assert.equal(rel.releaseDate, '2026-12-15T05:24:04.000Z');
    assert.deepEqual(rel.setup, { file: 'CertiFried-Studio-33.0.3-cf.151-Setup.exe', size: 205578884, sha256: 'b'.repeat(64), url: `${APP_DL}CertiFried-Studio-33.0.3-cf.151-Setup.exe` });
    assert.equal(rel.portable.url, `${APP_DL}CertiFried-Studio-33.0.3-cf.151-Portable.zip`);
    assert.equal(rel.sumsUrl, `${APP_DL}SHA256SUMS.txt`);
    assert.equal(rel.pageUrl, `https://github.com/xXDeath420Xx/certifried-studio-app/releases/tag/${APP_TAG}`);

    assert.equal(parseAppRelease(ghRelease({ prerelease: true })), null, 'a beta is never offered');
    assert.equal(parseAppRelease(ghRelease({ draft: true })), null);
    assert.equal(parseAppRelease(ghRelease({ tag_name: 'v1.2.3' })), null, 'not an app version');
    assert.equal(parseAppRelease(ghRelease({ tag_name: 'v33.0.3-cf.151/../../evil' })), null);
    assert.equal(parseAppRelease(null), null);
    const elsewhere = ghRelease();
    elsewhere.assets[1].browser_download_url = 'https://evil.example/CertiFried-Studio-33.0.3-cf.151-Setup.exe';
    assert.equal(parseAppRelease(elsewhere), null, 'an installer URL outside this release is refused');
    const otherTag = ghRelease();
    otherTag.assets[1].browser_download_url = `https://github.com/xXDeath420Xx/certifried-studio-app/releases/download/v33.0.3-cf.140/CertiFried-Studio-33.0.3-cf.151-Setup.exe`;
    assert.equal(parseAppRelease(otherTag), null);
    const noZip = ghRelease({ assets: ghRelease().assets.slice(1) });
    assert.equal(parseAppRelease(noZip).portable, null, 'the portable zip is optional');
    const badDigest = ghRelease();
    badDigest.assets[1].digest = 'md5:abc';
    assert.equal(parseAppRelease(badDigest).setup.sha256, null, 'no checksum rather than a wrong one');
});

test('appRelease: cached for 10 minutes, a stale answer is shown while it refreshes, a failure keeps the last good one', async () => {
    const prev = process.env.STUDIO_APP_RELEASE_URL;
    process.env.STUDIO_APP_RELEASE_URL = 'https://api.example/latest';
    resetAppReleaseCache();
    let calls = 0;
    let answer = () => new Response(JSON.stringify(ghRelease()), { status: 200 });
    const fetchImpl = async () => { calls++; return answer(); };
    try {
        const t0 = Date.now();
        assert.equal((await appRelease({ fetchImpl, now: t0 })).version, '33.0.3-cf.151');
        assert.equal((await appRelease({ fetchImpl, now: t0 + 1000 })).version, '33.0.3-cf.151');
        assert.equal(calls, 1, 'fresh: no second lookup');

        answer = () => new Response('{"message":"rate limited"}', { status: 403 });
        const t1 = t0 + APP_FRESH_MS + 1;
        const stale = await appRelease({ fetchImpl, now: t1 });
        assert.equal(stale.version, '33.0.3-cf.151', 'the stale answer is shown at once');
        await new Promise((r) => setImmediate(r));
        assert.equal(calls, 2);
        assert.equal((await appRelease({ fetchImpl, now: t1 + 1000 })).version, '33.0.3-cf.151', 'still the last good one');
        assert.equal(calls, 2, 'no retry within APP_RETRY_MS of a failure');
        await appRelease({ fetchImpl, now: t1 + APP_RETRY_MS + 1 });
        await new Promise((r) => setImmediate(r));
        assert.equal(calls, 3, 'tried again after APP_RETRY_MS');

        // Nothing ever found and GitHub hangs: the page waits only waitMs.
        resetAppReleaseCache();
        const started = Date.now();
        const hang = () => new Promise(() => {});
        assert.equal(await appRelease({ fetchImpl: hang, waitMs: 50 }), null);
        assert.ok(Date.now() - started < 1000);
    } finally {
        process.env.STUDIO_APP_RELEASE_URL = prev;
        resetAppReleaseCache();
    }
});

test('the page offers both apps: the Studio App from GitHub, CertiFried Studio from here', async () => {
    const prev = process.env.STUDIO_APP_RELEASE_URL;
    process.env.STUDIO_APP_RELEASE_URL = `${base}/fake-github/latest`;
    try {
        resetAppReleaseCache();
        ghAnswer.status = 200;
        ghAnswer.body = ghRelease();
        let html = await (await fetch(`${base}/downloads/studio`)).text();
        assert.match(html, /id="studio-app"/);
        assert.match(html, /id="studio-classic"/);
        assert.match(html, /CertiFried Studio App: OBS built in/);
        assert.match(html, /CertiFried Studio: for your own OBS/);
        assert.ok(html.includes(`href="${APP_DL}CertiFried-Studio-33.0.3-cf.151-Setup.exe"`), 'the installer link goes to the GitHub release');
        assert.ok(html.includes(`href="${APP_DL}CertiFried-Studio-33.0.3-cf.151-Portable.zip"`));
        assert.ok(html.includes(`href="${APP_DL}SHA256SUMS.txt"`));
        assert.ok(html.includes('b'.repeat(64)), 'the installer SHA-256 from GitHub');
        assert.match(html, /Version 33\.0\.3-cf\.151, released <time datetime="2026-12-15T05:24:04.000Z" data-cf-time="day">15 Dec 2026<\/time>/);
        assert.ok(html.includes('href="/downloads/studio/CertiFried-Studio-Setup-0.2.0.exe"'), 'CertiFried Studio is still offered');
        assert.ok(html.indexOf('id="studio-app"') < html.indexOf('id="studio-classic"'));
        assert.match(html, /Get-FileHash \.\\CertiFried-Studio-33\.0\.3-cf\.151-Setup\.exe/);
        assert.match(html, /Neither app is code-signed/);
        assert.doesNotMatch(html, /\bolder\b|\bold Studio\b|retire/i, 'neither app is called old');

        // GitHub down and nothing cached: a link to the releases page instead of the files.
        resetAppReleaseCache();
        ghAnswer.status = 503;
        html = await (await fetch(`${base}/downloads/studio`)).text();
        assert.ok(html.includes('href="https://github.com/xXDeath420Xx/certifried-studio-app/releases"'));
        assert.match(html, /Get the Studio App on GitHub/);
        assert.ok(html.includes('href="/downloads/studio/CertiFried-Studio-Setup-0.2.0.exe"'));
        assert.equal((html.match(/<h1\b/g) || []).length, 1);
    } finally {
        process.env.STUDIO_APP_RELEASE_URL = prev;
        resetAppReleaseCache();
    }
});
