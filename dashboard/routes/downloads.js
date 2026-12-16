/*
 * Downloads: CertiFried Studio (the stream bot's Windows app, docs/superpowers/specs/2026-11-19-stream-bot-design.md §5).
 *
 *   GET /downloads/studio          the download page (public, site frame, Dark/Light/Sand). Since 2026-12-15 it offers both
 *                                  apps: the CertiFried Studio App (OBS built in; builds on GitHub Releases, see appRelease)
 *                                  and CertiFried Studio (the Electron app for your own OBS; builds served from here)
 *   GET /downloads/studio/:file    the files themselves, and the auto-update feed electron-updater reads
 *                                  (generic provider, https://certifriedmultitool.com/downloads/studio/latest.yml)
 *
 * Files live outside git in STUDIO_DOWNLOADS_DIR (default /home/death/certifried-downloads/studio). Only names on
 * the whitelist below are served: latest.yml, SHA256SUMS.txt, CertiFried-Studio-Setup-<semver>.exe (+ .blockmap)
 * CertiFried-Studio-Portable-<semver>.exe and the Stream Deck plugin CertiFried-StreamDeck-<semver>.streamDeckPlugin (Phase 5;
 * shown on the page when one with Studio's version is there), the Loupedeck plugin CertiFried-Loupedeck-<semver>.lplug4 (Studio
 * 0.2.23; shown the same way), and (Studio 0.2.12) CertiFried-Studio-Voice-CUDA-<tag>.zip: the
 * graphics card part of Studio's Whisper voice recognition (ggml-cuda.dll, 88 MB, too big for the installer), which Studio
 * downloads on first use and checks against the SHA-256 built into it. Not listed on the page. Nothing from the request reaches
 * the file system except a name that matched the whitelist.
 *
 * The page reads the version and release date from latest.yml and the SHA-256 of each build from SHA256SUMS.txt
 * (`<sha256>  <file name>` per line); when that file is missing it hashes the builds itself, cached by size and
 * modification time.
 *
 * Tested in tests/stream-bot-studio-downloads.test.js.
 */
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import logger from '../../utils/logger.js';

const router = express.Router();
export const DEFAULT_DOWNLOADS_DIR = '/home/death/certifried-downloads/studio';
export const downloadsDir = () => path.resolve(process.env.STUDIO_DOWNLOADS_DIR || DEFAULT_DOWNLOADS_DIR);

const SEMVER = '\\d{1,4}\\.\\d{1,4}\\.\\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?';
const FILES = [
    { re: /^latest\.yml$/, type: 'text/yaml; charset=utf-8', noCache: true },
    { re: /^SHA256SUMS\.txt$/, type: 'text/plain; charset=utf-8', noCache: true },
    { re: new RegExp(`^CertiFried-Studio-Setup-${SEMVER}\\.exe$`), type: 'application/vnd.microsoft.portable-executable', download: true },
    { re: new RegExp(`^CertiFried-Studio-Setup-${SEMVER}\\.exe\\.blockmap$`), type: 'application/octet-stream' },
    { re: new RegExp(`^CertiFried-Studio-Portable-${SEMVER}\\.exe$`), type: 'application/vnd.microsoft.portable-executable', download: true },
    { re: new RegExp(`^CertiFried-StreamDeck-${SEMVER}\\.streamDeckPlugin$`), type: 'application/octet-stream', download: true },
    { re: new RegExp(`^CertiFried-Loupedeck-${SEMVER}\\.lplug4$`), type: 'application/octet-stream', download: true },
    { re: /^CertiFried-Studio-Voice-CUDA-\d{1,4}\.\d{1,4}\.\d{1,6}-[0-9A-Za-z.]{1,30}-b\d{1,4}\.zip$/, type: 'application/zip' },
];

/** The whitelist entry for a requested name, or null. */
export function allowedFile(name) {
    if (typeof name !== 'string' || name.length > 120) return null;
    return FILES.find((f) => f.re.test(name)) || null;
}

/** version and releaseDate from electron-builder's latest.yml (top-level keys only; no YAML library needed). */
export function parseLatestYml(text) {
    const out = { version: null, releaseDate: null, path: null };
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/^(version|releaseDate|path):\s*['"]?([^'"]*)['"]?\s*$/);
        if (m) out[m[1]] = m[2].trim();
    }
    if (out.version && !new RegExp(`^${SEMVER}$`).test(out.version)) out.version = null;
    return out;
}

/** `<sha256>  <name>` lines → Map(name → sha256). */
export function parseSums(text) {
    const map = new Map();
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(\S+)$/);
        if (m) map.set(m[2], m[1].toLowerCase());
    }
    return map;
}

const hashCache = new Map();   // file path -> { key, sha256 }
async function sha256Of(file, st) {
    const key = `${st.size}:${st.mtimeMs}`;
    const hit = hashCache.get(file);
    if (hit && hit.key === key) return hit.sha256;
    const sha256 = await new Promise((resolve, reject) => {
        const h = crypto.createHash('sha256');
        fs.createReadStream(file).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
    });
    hashCache.set(file, { key, sha256 });
    return sha256;
}

/** What the page shows: { version, releaseDate, builds: [{ kind, label, file, size, sha256 }], sums } or null when nothing is published. */
export async function release(dir = downloadsDir()) {
    let latest;
    try { latest = parseLatestYml(await fsp.readFile(path.join(dir, 'latest.yml'), 'utf8')); } catch { return null; }
    if (!latest.version) return null;
    let sums = new Map();
    let hasSums = false;
    try { sums = parseSums(await fsp.readFile(path.join(dir, 'SHA256SUMS.txt'), 'utf8')); hasSums = true; } catch { /* hash the files instead */ }
    const builds = [];
    for (const [kind, label, name] of [
        ['setup', 'Installer', `CertiFried-Studio-Setup-${latest.version}.exe`],
        ['portable', 'Portable (no install)', `CertiFried-Studio-Portable-${latest.version}.exe`],
    ]) {
        const file = path.join(dir, name);
        let st;
        try { st = await fsp.stat(file); } catch { continue; }
        if (!st.isFile()) continue;
        let sha256 = sums.get(name) || null;
        if (!sha256) { try { sha256 = await sha256Of(file, st); } catch { sha256 = null; } }
        builds.push({ kind, label, file: name, size: st.size, sha256 });
    }
    if (!builds.length) return null;
    // The Stream Deck plugin (Phase 5) that goes with this Studio version, when it was published.
    let streamdeck = null;
    {
        const name = `CertiFried-StreamDeck-${latest.version}.streamDeckPlugin`;
        const file = path.join(dir, name);
        try {
            const st = await fsp.stat(file);
            if (st.isFile()) streamdeck = { file: name, size: st.size, sha256: sums.get(name) || await sha256Of(file, st).catch(() => null) };
        } catch { /* not published with this version */ }
    }
    // The Loupedeck plugin (Studio 0.2.23) that goes with this Studio version, when it was published.
    let loupedeck = null;
    {
        const name = `CertiFried-Loupedeck-${latest.version}.lplug4`;
        const file = path.join(dir, name);
        try {
            const st = await fsp.stat(file);
            if (st.isFile()) loupedeck = { file: name, size: st.size, sha256: sums.get(name) || await sha256Of(file, st).catch(() => null) };
        } catch { /* not published with this version */ }
    }
    return { version: latest.version, releaseDate: latest.releaseDate ? new Date(latest.releaseDate).toISOString() : null, builds, sums: hasSums, streamdeck, loupedeck };
}

/*
 * The CertiFried Studio App (2026-12-15, owner: both apps are offered and maintained). It is the OBS-based app
 * (github.com/xXDeath420Xx/certifried-studio-app). Its builds stay on GitHub Releases and are not copied here: the page
 * links the release that is marked Latest, which is the last build the owner promoted to stable (betas are prereleases
 * and never Latest). Name, size and SHA-256 come from the GitHub API (each asset's `digest`).
 * STUDIO_APP_RELEASE_URL overrides the API URL (tests); set it to an empty string to switch the lookup off.
 */
export const APP_REPO = 'xXDeath420Xx/certifried-studio-app';
export const APP_RELEASES_PAGE = `https://github.com/${APP_REPO}/releases`;
const APP_API_DEFAULT = `https://api.github.com/repos/${APP_REPO}/releases/latest`;
const appApiUrl = () => (process.env.STUDIO_APP_RELEASE_URL ?? APP_API_DEFAULT);
const APP_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}-cf\.\d{1,6}$/;
export const APP_FRESH_MS = 10 * 60 * 1000;    // a good answer is used for 10 minutes
export const APP_RETRY_MS = 2 * 60 * 1000;     // after a failed lookup, the next try waits 2 minutes
export const APP_WAIT_MS = 1500;               // the page waits at most this long for a first answer

/**
 * GitHub's "latest release" JSON → { version, tag, releaseDate, setup, portable, sumsUrl, pageUrl }, or null when it is not a
 * usable stable release. setup/portable: { file, size, sha256, url } (portable may be null). Only download URLs inside this
 * release of APP_REPO are accepted, so the page can never be made to link anywhere else.
 */
export function parseAppRelease(json) {
    if (!json || typeof json !== 'object' || json.draft || json.prerelease) return null;
    const tag = typeof json.tag_name === 'string' ? json.tag_name : '';
    const version = tag.startsWith('v') ? tag.slice(1) : '';
    if (!APP_VERSION.test(version)) return null;
    const prefix = `https://github.com/${APP_REPO}/releases/download/${tag}/`;
    const asset = (name) => {
        const a = (Array.isArray(json.assets) ? json.assets : []).find((x) => x && x.name === name);
        if (!a || a.browser_download_url !== prefix + name) return null;
        const size = Number.isSafeInteger(a.size) && a.size > 0 ? a.size : null;
        const m = typeof a.digest === 'string' ? a.digest.match(/^sha256:([0-9a-f]{64})$/i) : null;
        return { file: name, size, sha256: m ? m[1].toLowerCase() : null, url: a.browser_download_url };
    };
    const setup = asset(`CertiFried-Studio-${version}-Setup.exe`);
    if (!setup) return null;
    const sums = asset('SHA256SUMS.txt');
    const published = Date.parse(json.published_at || '');
    return {
        version, tag,
        releaseDate: Number.isFinite(published) ? new Date(published).toISOString() : null,
        setup, portable: asset(`CertiFried-Studio-${version}-Portable.zip`),
        sumsUrl: sums ? sums.url : null,
        pageUrl: `${APP_RELEASES_PAGE}/tag/${encodeURIComponent(tag)}`,
    };
}

const appCache = { value: null, at: 0, failedAt: 0, pending: null };
/** Test hook: forget what was looked up. */
export function resetAppReleaseCache() { Object.assign(appCache, { value: null, at: 0, failedAt: 0, pending: null }); }

async function lookUpAppRelease(fetchImpl) {
    const url = appApiUrl();
    if (!url) return null;
    const res = await fetchImpl(url, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CertiFried-site', 'X-GitHub-Api-Version': '2022-11-28' },
        signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    const rel = parseAppRelease(await res.json());
    if (!rel) throw new Error('the latest release has no usable installer');
    return rel;
}

/**
 * The App release for the page. A fresh answer comes from the cache; a stale one is shown while a new lookup runs in
 * the background; a failed lookup keeps the last good answer and is not retried for APP_RETRY_MS. Only when nothing was
 * ever found does the page wait, and then for at most APP_WAIT_MS. Never throws.
 */
export async function appRelease({ fetchImpl = fetch, now = Date.now(), waitMs = APP_WAIT_MS } = {}) {
    const fresh = appCache.value && now - appCache.at < APP_FRESH_MS;
    const mayTry = !appCache.failedAt || now - appCache.failedAt >= APP_RETRY_MS;
    if (!fresh && mayTry && !appCache.pending) {
        appCache.pending = lookUpAppRelease(fetchImpl)
            .then((rel) => { appCache.value = rel; appCache.at = now; appCache.failedAt = 0; return rel; })
            .catch((err) => {
                appCache.failedAt = now;
                logger.warn('[Downloads] could not read the Studio App release from GitHub', { error: err?.message });
                return appCache.value;
            })
            .finally(() => { appCache.pending = null; });
    }
    if (appCache.value || !appCache.pending) return appCache.value;
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    try { return await Promise.race([appCache.pending, timeout]); } finally { clearTimeout(timer); }
}

router.get('/downloads/studio', async (req, res) => {
    let rel = null;
    try { rel = await release(); } catch (err) { logger.warn('[Downloads] could not read the Studio release', { error: err?.message }); }
    const app = await appRelease();
    res.render('studio-download', { user: req.user || null, release: rel, appRelease: app, appReleasesPage: APP_RELEASES_PAGE });
});

router.get('/downloads/studio/:file', (req, res) => {
    const name = String(req.params.file || '');
    const entry = allowedFile(name);
    if (!entry) return res.status(404).type('text/plain').send('Not found');
    const dir = downloadsDir();
    const file = path.join(dir, name);
    if (path.dirname(file) !== dir) return res.status(404).type('text/plain').send('Not found');
    // No session for a file: express-session skips its Set-Cookie when req.session is gone, and Cloudflare
    // will not cache a response that sets a cookie (every update was a cache BYPASS before 2026-11-21).
    req.session = null;
    fs.stat(file, (err, st) => {
        if (err || !st.isFile()) { res.status(404).type('text/plain').send('Not found'); return; }
        sendFile(req, res, file, st, entry, name);
    });
    return undefined;
});

/*
 * Byte ranges, ETag and Last-Modified (2026-11-21). electron-updater's differential update reads the old and new
 * .blockmap and then asks only for the changed blocks of the new installer: one request with many ranges
 * (multipart/byteranges, Studio up to 0.2.16) or one single-range request per changed run (useMultipleRangeRequest
 * false in the build config from 0.2.17). Without 206 it downloaded the whole ~135 MB installer on every update.
 */
export const MAX_RANGES = 1000;   // electron-updater sends at most 1000 ranges per request

/**
 * The ranges asked for in a Range header, for a file of `size` bytes. RFC 9110 §14:
 *   null  no Range header, or one we ignore (not bytes=, malformed, more than MAX_RANGES, or overlapping ranges that
 *         add up to more than the file): send the whole file with 200
 *   -1    no range overlaps the file: 416
 *   [{ start, end }]  end inclusive, in the order asked (multipart parts must follow the request order)
 */
export function parseRanges(header, size) {
    if (typeof header !== 'string' || !header) return null;
    const m = header.match(/^\s*bytes\s*=\s*(.+)$/i);
    if (!m) return null;
    const parts = m[1].split(',');
    if (parts.length > MAX_RANGES) return null;
    const out = [];
    let total = 0;
    for (const raw of parts) {
        const r = raw.match(/^\s*(\d{0,16})\s*-\s*(\d{0,16})\s*$/);
        if (!r || (r[1] === '' && r[2] === '')) return null;
        let start;
        let end;
        if (r[1] === '') {                         // suffix: the last N bytes
            const n = Number(r[2]);
            if (n === 0 || size === 0) continue;
            start = Math.max(0, size - n);
            end = size - 1;
        } else {
            start = Number(r[1]);
            if (r[2] !== '' && Number(r[2]) < start) return null;
            if (start >= size) continue;           // this part is unsatisfiable; others may not be
            end = r[2] === '' ? size - 1 : Math.min(Number(r[2]), size - 1);
        }
        total += end - start + 1;
        out.push({ start, end });
    }
    if (!out.length) return -1;
    if (total > size) return null;                 // overlapping ranges would multiply the bytes sent
    return out;
}

/** A strong validator from size and modification time (a republished file gets a new one). */
export function etagFor(st) {
    return `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

function etagMatches(header, etag) {
    if (typeof header !== 'string') return false;
    if (header.trim() === '*') return true;
    return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/** Cache-Control per file: the feed is never stored anywhere; versioned builds are cached for a day (edge and browser). */
export function cacheControlFor(entry) {
    return entry.noCache ? 'no-store, max-age=0' : 'public, max-age=86400';
}

function sendFile(req, res, file, st, entry, name) {
    const etag = etagFor(st);
    const lastModified = new Date(Math.floor(st.mtimeMs / 1000) * 1000);
    res.set({
        'Content-Type': entry.type, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControlFor(entry), ETag: etag, 'Last-Modified': lastModified.toUTCString(),
        ...(entry.download ? { 'Content-Disposition': `attachment; filename="${name}"` } : {}),
    });

    // Conditional GET: If-None-Match wins over If-Modified-Since.
    const inm = req.headers['if-none-match'];
    const ims = Date.parse(req.headers['if-modified-since'] || '');
    if ((inm && etagMatches(inm, etag)) || (!inm && Number.isFinite(ims) && lastModified.getTime() <= ims)) {
        res.removeHeader('Content-Type');
        res.status(304).end();
        return;
    }

    let ranges = parseRanges(req.headers.range, st.size);
    // If-Range: only answer the range when the client's copy is still this file.
    const ifRange = req.headers['if-range'];
    if (ranges && ifRange) {
        const asDate = Date.parse(ifRange);
        const same = ifRange.trim().startsWith('"') ? ifRange.trim() === etag : (Number.isFinite(asDate) && asDate === lastModified.getTime());
        if (!same) ranges = null;
    }

    if (ranges === -1) {
        res.status(416).set({ 'Content-Range': `bytes */${st.size}`, 'Content-Type': 'text/plain' }).end();
        return;
    }
    const pipeRange = (start, end, onEnd) => {
        const stream = fs.createReadStream(file, { start, end });
        stream.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
        if (onEnd) { stream.on('end', onEnd); stream.pipe(res, { end: false }); } else stream.pipe(res);
    };

    if (!ranges) {
        res.status(200).set('Content-Length', String(st.size));
        if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
        pipeRange(0, st.size - 1);
        return;
    }
    if (ranges.length === 1) {
        const { start, end } = ranges[0];
        res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) });
        if (req.method === 'HEAD') { res.end(); return; }
        pipeRange(start, end);
        return;
    }

    // multipart/byteranges (RFC 9110 §14.6): --B CRLF headers CRLF CRLF data, CRLF before every later boundary.
    const boundary = crypto.randomBytes(16).toString('hex');
    const heads = ranges.map((r, i) => Buffer.from(`${i ? '\r\n' : ''}--${boundary}\r\nContent-Type: ${entry.type}\r\nContent-Range: bytes ${r.start}-${r.end}/${st.size}\r\n\r\n`));
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    const length = heads.reduce((n, h, i) => n + h.length + (ranges[i].end - ranges[i].start + 1), tail.length);
    res.status(206).set({ 'Content-Type': `multipart/byteranges; boundary=${boundary}`, 'Content-Length': String(length) });
    if (req.method === 'HEAD') { res.end(); return; }
    let i = 0;
    const next = () => {
        if (i >= ranges.length) { res.end(tail); return; }
        const r = ranges[i];
        res.write(heads[i++]);
        pipeRange(r.start, r.end, next);
    };
    next();
}

export default router;
