/* Styles, scripts, libraries and fonts come from this site (dashboard/config/site-files.js, dashboard/public/vendor and /fonts), and the sitemap lists pages it serves. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { siteFiles } from '../dashboard/config/site-files.js';
import { fileHash } from '../dashboard/services/view-engine.js';
import { PAGES, listedPaths, sitemapPaths, sitemapXml } from '../dashboard/content/sitemap.js';

const dash = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard');
const files = (dir, ext) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && ext.test(e.name)).map((e) => path.join(e.parentPath ?? e.path, e.name))
    .filter((f) => !/node_modules|[\\/]public[\\/]vendor[\\/]/.test(f));
const read = (f) => fs.readFileSync(f, 'utf8');

test('no page loads a script or a style from another site, and the security policy does not allow it', () => {
    const outside = [];
    for (const f of [...files(dash, /\.(ejs|js|html)$/)]) {
        for (const m of read(f).matchAll(/<(?:script[^>]*\bsrc|link[^>]*\brel="stylesheet"[^>]*\bhref)="(https?:)?\/\/([^"/]+)/g)) {
            if (m[2] !== 'challenges.cloudflare.com') outside.push(`${path.relative(dash, f)}: ${m[2]}`);
        }
    }
    assert.deepEqual(outside, []);
    const server = read(path.join(dash, 'server.js'));
    for (const directive of ['scriptSrc', 'styleSrc', 'fontSrc']) {
        const line = server.match(new RegExp(`${directive}: \\[[^\\]]*\\]`))[0];
        assert.doesNotMatch(line, /jsdelivr|cdnjs|unpkg|jquery/, directive);
    }
});

test('nothing asks Google for a font, and no security policy allows it', () => {
    const google = /fonts\.(googleapis|gstatic)\.com/;
    assert.deepEqual(files(dash, /\.(ejs|js|html|css)$/).filter((f) => google.test(read(f))).map((f) => path.relative(dash, f)), []);
    const outside = files(dash, /\.css$/).filter((f) => /@import\s+(?:url\()?["']?(?:https?:)?\/\/|src:[^;}]*url\(["']?(?:https?:)?\/\//.test(read(f)));
    assert.deepEqual(outside.map((f) => path.relative(dash, f)), [], 'a style sheet that loads a sheet or a font from another site');
    const server = read(path.join(dash, 'server.js'));
    assert.match(server, /styleSrc: \["'self'", "'unsafe-inline'"\],/);
    assert.match(server, /fontSrc: \["'self'"\],/);
});

const fontSheets = ['fonts', 'card-fonts', 'cf-ui'].map((n) => read(path.join(dash, `public/css/${n}.css`)));
const facesIn = (css) => [...css.matchAll(/@font-face \{([^}]*)\}/g)].map(([, body]) => ({ family: body.match(/font-family: '([^']+)'/)[1], file: body.match(/url\('(\/fonts\/[^']+\.woff2)'\)/)[1] }));

test('every font of the site is in /fonts with its licence, and no file there is left over', () => {
    const faces = fontSheets.flatMap(facesIn);
    assert.ok(faces.length > 50);
    const folder = path.join(dash, 'public/fonts');
    const named = new Set(faces.map((f) => path.basename(f.file)));
    assert.deepEqual(fs.readdirSync(folder).filter((f) => f !== 'licences').sort(), [...named].sort());
    for (const { family, file } of faces) {
        assert.equal(fs.readFileSync(path.join(dash, 'public', file)).subarray(0, 4).toString(), 'wOF2', file);
        const licence = read(path.join(folder, 'licences', `${family.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.txt`));
        assert.match(licence, /SIL Open Font License|Apache License/i, family);
    }
});

test('every font a card can be written in is there, and only the card page loads that many', () => {
    const have = new Set(fontSheets.flatMap(facesIn).map((f) => f.family));
    const onAnyComputer = ['Helvetica Neue', 'Arial', 'Georgia', 'Courier New', 'Comic Sans MS', 'Impact', 'Trebuchet MS', 'Verdana', 'Palatino', 'Garamond', 'Bookman'];
    const signatures = [...read(path.join(dash, 'server.js')).match(/const CARD_SIGNATURE_FONTS = \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    const titles = [...read(path.join(dash, 'views/partials/manage/birthday.ejs')).match(/name="title_font"[\s\S]*?<\/select>/)[0].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(signatures.length > 20 && titles.length > 5);
    assert.deepEqual([...signatures, ...titles].filter((f) => !have.has(f) && !onAnyComputer.includes(f)), []);
    const pages = files(path.join(dash, 'views'), /\.ejs$/);
    assert.deepEqual(pages.filter((f) => /\/css\/card-fonts\.css/.test(read(f))).map((f) => path.basename(f)), ['birthday-card.ejs']);
    // The pages whose text is not set by the design system name their fonts themselves.
    const missing = pages.filter((f) => /font-family:\s*'(?:JetBrains Mono|Space Grotesk)'/.test(read(f)) && !/\/css\/fonts\.css/.test(read(f)));
    assert.deepEqual(missing.map((f) => path.basename(f)), []);
});

test('every /vendor file a page names is there', () => {
    const named = new Set();
    for (const f of files(dash, /\.(ejs|js|html|css)$/)) for (const m of read(f).matchAll(/["'(](\/vendor\/[^"')?#\s]+)/g)) named.add(m[1]);
    assert.ok(named.size >= 8, `${named.size} vendor files named`);
    assert.deepEqual([...named].filter((u) => !/\/$/.test(u) && !fs.existsSync(path.join(dash, 'public', u))), []);
    const fa = read(path.join(dash, 'public/vendor/fontawesome-6.5.1/css/all.min.css'));
    for (const m of fa.matchAll(/url\(\.\.\/(webfonts\/[^)]+\.woff2)\)/g)) assert.ok(fs.existsSync(path.join(dash, 'public/vendor/fontawesome-6.5.1', m[1])), m[1]);
});

test('a file is kept for a year only under the hash of what it holds now', async () => {
    const app = express(); app.use(siteFiles(path.join(dash, 'public'))); app.use((_q, res) => res.status(404).end('next'));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const get = async (u) => { const r = await fetch(`http://127.0.0.1:${s.address().port}${u}`); return [r.status, r.headers.get('cache-control')]; };
    const v = fileHash(path.join(dash, 'public'), '/css/cf-ui.css');
    assert.deepEqual(await get(`/css/cf-ui.css?v=${v}`), [200, 'public, max-age=31536000, immutable']);
    for (const u of ['/css/cf-ui.css', '/css/cf-ui.css?v=0123456789', `/js/csrf.js?v=${v}`, '/css/cf-ui.css?v=', `/css/cf-ui.css?v=${v}&v=${v}`]) assert.deepEqual(await get(u), [200, 'private, no-cache'], u);
    assert.deepEqual(await get('/vendor/jquery-3.6.0/jquery.min.js'), [200, 'public, max-age=31536000, immutable']);
    assert.deepEqual(await get(facesIn(fontSheets[2])[0].file), [200, 'public, max-age=31536000, immutable'], 'the version is in a font\'s name');
    assert.deepEqual(await get('/js/announce-template.js'), [404, null], 'a route behind it still gets its turn');
    s.close();
});

test('the sitemap lists pages the site has, each once, and no page that asks not to be listed', () => {
    const code = [path.join(dash, 'server.js'), ...files(path.join(dash, 'routes'), /\.js$/)].map(read).join('\n');
    const missing = PAGES.filter((p) => !new RegExp(`['"\`]${p}['"\`]`).test(code));
    assert.deepEqual(missing, []);
    const all = sitemapPaths();
    assert.equal(new Set(all).size, all.length); assert.ok(all.length > 60);
    const hidden = new Set(files(path.join(dash, 'views'), /\.ejs$/).flatMap((f) => [...read(f).matchAll(/site-head', \{[^}]*path: '([^']+)'[^}]*noindex: true/g)].map((m) => m[1])));
    assert.ok(hidden.size >= 4); assert.deepEqual(all.filter((p) => hidden.has(p)), []);
    const xml = sitemapXml(['/', '/a?b=1&c=2']);
    assert.match(xml, /<loc>https:\/\/certifriedmultitool\.com\/<\/loc>/); assert.match(xml, /b=1&amp;c=2/);
    assert.equal(read(path.join(dash, 'public/robots.txt')).trim(), 'Sitemap: https://certifriedmultitool.com/sitemap.xml');
});

test('the event calendar is in the sitemap only while an event is on it', async () => {
    const asked = [];
    const db = (rows) => ({ query: async (sql) => { asked.push(sql); return [rows]; } });
    const all = sitemapPaths();
    assert.ok(all.includes('/schedule'));
    assert.deepEqual(await listedPaths(db([{ 1: 1 }])), all);
    assert.deepEqual(await listedPaths(db([])), all.filter((p) => p !== '/schedule'));
    assert.deepEqual(await listedPaths({ query: async () => { throw new Error('no connection'); } }), all.filter((p) => p !== '/schedule'), 'the rest is listed all the same');
    assert.match(asked[0], /FROM schedule_events WHERE is_active = 1 LIMIT 1/);
    assert.match(read(path.join(dash, 'server.js')), /sitemapXml\(await listedPaths\(pool\)\)/);
});
