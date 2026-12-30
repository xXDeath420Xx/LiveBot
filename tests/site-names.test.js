/* The website is "CertiFried MultiTool", the bot in Discord "CertiFried Utility", and both names come from core/names.js (owner, 29 December 2026). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOT_NAME, SITE_NAME, siteTitle } from '../core/names.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { buildPages } from '../scripts/theme-audit/pages.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const list = (dir, ext) => fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && ext.test(e.name))
    .map((e) => path.relative(root, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/')).filter((f) => !/node_modules|\/public\/vendor\/|\/public\/ebook\//.test(f));
const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1];

test('a page gives its own name, the site\'s name comes after it, once', () => {
    assert.deepEqual([SITE_NAME, BOT_NAME], ['CertiFried MultiTool', 'CertiFried Utility']);
    assert.equal(siteTitle('Settings'), 'Settings · CertiFried MultiTool');
    assert.equal(siteTitle('Settings · CertiFried'), 'Settings · CertiFried MultiTool', 'written the old way');
    assert.equal(siteTitle(siteTitle('Settings')), 'Settings · CertiFried MultiTool');
    assert.equal(siteTitle('CertiFried Studio'), 'CertiFried Studio · CertiFried MultiTool', 'the app is not the site');
    assert.equal(siteTitle('Manage Friends of CertiFried'), 'Manage Friends of CertiFried · CertiFried MultiTool', 'a server may have our name in its own');
    assert.equal(siteTitle('CertiFried MultiTool: bots'), 'CertiFried MultiTool: bots');
    for (const none of ['', null, undefined, 'CertiFried']) assert.equal(siteTitle(none), SITE_NAME);
});

test('every page of the site has a title with the name in it, and says so to link previews', async () => {
    const { pages } = await buildPages({ root });
    const looked = pages.filter((p) => p.group !== 'manage' || /moderation|overview/.test(p.id));
    assert.ok(looked.length > 80, `${looked.length} pages`);
    const wrong = [];
    for (const p of looked) {
        const html = p.html('dark'), title = titleOf(html);
        if (!title || !/^(?:\S.* · CertiFried MultiTool|CertiFried MultiTool: \S.*)$/.test(title)) wrong.push(`${p.id}: ${title}`);
        const site = (html.match(/<meta property="og:site_name" content="([^"]*)">/) || [])[1];
        if (site !== undefined && site !== SITE_NAME) wrong.push(`${p.id}: og:site_name ${site}`);
    }
    assert.deepEqual(wrong, []);
    const engine = createViewEngine({ viewsDir: views, cache: true });
    const head = engine.renderFile(path.join(views, 'partials/site-head.ejs'), { title: 'Vault · CertiFried' });
    assert.equal(titleOf(head), 'Vault · CertiFried MultiTool');
    assert.match(head, /<meta property="og:title" content="Vault · CertiFried MultiTool">/);
});

// Pages nobody sees the title of: sources in OBS, and the activity inside Discord.
const NO_TITLE_SEEN = ['activity', 'fourtwenty-overlay', 'twitch-analytics-obs', 'stream-bot/mediashare-overlay', 'stream-bot/music-overlay', 'stream-bot/overlay', 'stream-bot/tts-status-overlay'].map((v) => `dashboard/views/${v}.ejs`);

test('no page writes its title itself: the shared head, the title partial or siteTitle() does', () => {
    const own = [];
    for (const f of list('dashboard/views', /\.ejs$/)) {
        const src = read(f);
        if (/\/(partials|components)\//.test(f) || !/<head>/.test(src) || NO_TITLE_SEEN.includes(f)) continue;
        if (!/partials\/site-(head|title)'/.test(src) || /<title>/.test(src.replace(/<svg[\s\S]*?<\/svg>/g, ''))) own.push(f);
    }
    for (const f of ['dashboard/server.js', ...list('dashboard/routes', /\.js$/), ...list('dashboard/services', /\.js$/), ...list('core', /\.js$/)]) {
        for (const [, title] of read(f).matchAll(/<title>((?:\$\{(?:[^{}]|\{[^}]*\})*\}|[^<$])*)<\/title>/g)) if (!/siteTitle\(|SITE_NAME|^Greenhouse Tycoon$/.test(title)) own.push(`${f}: ${title}`);
    }
    assert.deepEqual(own, []);
    for (const f of list('dashboard/public/js', /\.js$/)) assert.doesNotMatch(read(f), /document\.title\s*=[^;]*CertiFried/, f);
});

test('the files served as they are carry the same name', () => {
    const app = JSON.parse(read('dashboard/public/manifest.webmanifest'));
    assert.equal(app.name, SITE_NAME);
    assert.equal(app.short_name, 'CertiFried', 'the label under the icon: phones cut a longer one off');
    for (const f of ['dashboard/public/offline.html', 'services/edge/back-in-a-moment.html']) assert.match(titleOf(read(f)), / · CertiFried MultiTool$/, f);
});

test('the site\'s name is spelled one way, and no title, preview or footer calls the site "CertiFried Utility"', () => {
    const files = [...list('dashboard/views', /\.ejs$/), ...list('dashboard/content', /\.js$/), ...list('dashboard/routes', /\.js$/), ...list('dashboard/services', /\.js$/), ...list('dashboard/public/js', /\.js$/)];
    const odd = files.flatMap((f) => [...read(f).matchAll(/CertiFried[ -]?Multi[- ]?tool\b/gi)].map((m) => m[0]).filter((n) => n !== SITE_NAME && n.toLowerCase() !== 'certifriedmultitool').map((n) => `${f}: ${n}`));
    assert.deepEqual(odd, []);
    // The bot in Discord is called that (adding it, its permissions, moving to or from a bot of one's own); a page about it may say so in its text.
    const asSite = files.filter((f) => /<title>[^<]*CertiFried Utility|partials\/site-(?:head|title)'[^}]*CertiFried Utility|<meta [^>]*CertiFried Utility|&copy;[^\n]*CertiFried Utility|(?:website|dashboard) CertiFried Utility/.test(read(f)));
    assert.deepEqual(asSite, []);
});
