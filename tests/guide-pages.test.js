import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { buildManageNav, manageAreas, PAGE_ALIASES } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { noteServer, parseUiOptions, nextUiOptions, DEFAULTS } from '../core/user-preferences.js';
import { pageHelp } from '../core/page-help.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { createOpenPageRouter, serverToOpen } from '../dashboard/routes/open-page.js';
import { GUIDES, AREAS, getGuide, guideImage, inline, pagesOf, pageNamesOf, channelPagesOf, guidesForPage, guidesForChannelPage } from '../dashboard/content/guides/index.js';
import { GUIDE_PAGES, CHANNEL_PAGES } from '../dashboard/content/guides/pages.js';
import { CHANNEL_MENU } from '../core/site-places.js';

/*
 * Guides and dashboard pages know each other (dashboard/content/guides/pages.js):
 *   - every guide and page in the list exists, and a page a guide names in bold is in the list
 *   - /open/<page> opens the server managed last or the only one, asks when it cannot know, and keeps the page over a sign-in
 *   - a guide has a button per page and links page names in its steps; a dashboard page links its guides
 *   - the same for the pages about your channels, which have addresses of their own (core/site-places.js)
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });
const siteGuides = { GUIDES, AREAS, getGuide, guideImage, inline, guidesForPage, guidesForChannelPage };
const render = (template, locals) => engine.renderFile(path.join(views, `${template}.ejs`), { user: null, clientId: '100900000000000001', uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', siteGuides, ...locals });
const guidePage = (g) => render('docs-guides', { guide: g, guides: GUIDES, areas: AREAS, guideImage, inline, pages: pagesOf(g.slug), pageNames: pageNamesOf(g.slug), channelPages: channelPagesOf(g.slug) });
const nav = new Map(buildManageNav(FEATURE_SPECS).flatMap((s) => s.items).map((i) => [i.page, i.title]));
const A = '100000000000000001', B = '100000000000000002', USER = '100000000000000009';

test('the list names only guides and pages that exist', () => {
    for (const [slug, e] of Object.entries(GUIDE_PAGES)) {
        assert.ok(getGuide(slug), `guide ${slug}`);
        assert.ok(e.pages.length, `${slug} explains a page`);
        for (const p of [...e.pages, ...e.also]) assert.ok(nav.has(p), `${slug}: page ${p}`);
        assert.equal(new Set([...e.pages, ...e.also]).size, e.pages.length + e.also.length, `${slug}: a page twice`);
    }
});

test('a page that a guide names in bold is in the list, so it is linked', () => {
    // Bold words that are a page's title but mean something else in that guide.
    const other = { 'twitch-tools': ['Roles'], community: ['Tags'], 'server-stats': ['Messages', 'Commands'], 'stream-bot': ['Music'], 'switch-chat-bots': ['Commands'], 'reaction-roles': ['Roles'], 'twitch-analytics': ['Analytics'] };
    const byTitle = new Map([...nav].map(([page, title]) => [title.toLowerCase(), page]));
    const missing = [];
    for (const g of GUIDES) {
        const listed = new Set([...(GUIDE_PAGES[g.slug]?.pages || []), ...(GUIDE_PAGES[g.slug]?.also || [])]);
        for (const [, word] of [...(g.before || []), ...g.steps.flatMap((s) => s.text), ...g.notes].join('\n').matchAll(/\*\*([^*]+)\*\*/g)) {
            const page = byTitle.get(word.toLowerCase());
            if (page && !listed.has(page) && !(other[g.slug] || []).includes(word)) missing.push(`${g.slug}: ${word} (${page})`);
        }
    }
    assert.deepEqual([...new Set(missing)], []);
});

test('a guide says where a page is by the areas of the menu', () => {
    const sections = buildManageNav(FEATURE_SPECS);
    const areas = manageAreas(sections);
    const pagesIn = new Map(areas.map((a) => [a.label, a.groups.flatMap((g) => g.items.map((i) => i.title.toLowerCase()))]));
    const titles = new Set([...nav.values()].map((t) => t.toLowerCase()));
    // Names of the old menu sections. "Roles" is also a page, and "Games" too short to be sure of.
    const old = sections.map((s) => s.label).filter((l) => !pagesIn.has(l) && !titles.has(l.toLowerCase()) && l !== 'Games');
    const wrong = [];
    for (const g of GUIDES) {
        for (const text of [...(g.before || []), ...g.steps.flatMap((s) => s.text), ...g.notes]) {
            for (const l of old) if (text.includes(`**${l}**`)) wrong.push(`${g.slug}: ${l}`);
            for (const [, area, page] of text.matchAll(/\*\*([^*]+)\*\*, then \*\*([^*]+)\*\*/g)) {
                if (pagesIn.has(area) && titles.has(page.toLowerCase()) && !pagesIn.get(area).includes(page.toLowerCase())) wrong.push(`${g.slug}: ${page} is not under ${area}`);
            }
        }
    }
    assert.ok(old.length >= 12, `${old.length} old names`);
    assert.deepEqual(wrong, []);
});

test('inline links a page name once per block, and never inside another link or by accident', () => {
    const pages = new Map([['raid lockdown', 'advanced-protection'], ['colour roles & afk', 'colorroles']]);
    const seen = new Set();
    assert.equal(inline('Open **Raid lockdown**.', { pages, seen }), 'Open <a href="/open/advanced-protection"><strong>Raid lockdown</strong></a>.');
    assert.equal(inline('On **Raid lockdown**.', { pages, seen }), 'On <strong>Raid lockdown</strong>.');
    assert.equal(inline('**Colour Roles & AFK**', { pages }), '<a href="/open/colorroles"><strong>Colour Roles &amp; AFK</strong></a>');
    assert.equal(inline('**Save**', { pages }), '<strong>Save</strong>');
    assert.equal(inline('[the **Raid lockdown** page](/docs)', { pages }), '<a href="/docs">the <strong>Raid lockdown</strong> page</a>');
    assert.equal(inline('**Raid lockdown**'), '<strong>Raid lockdown</strong>', 'without a list nothing changes');
});

test('a guide opens its pages: a button for each, and links in the steps', () => {
    const html = guidePage(getGuide('raid-protection'));
    const box = html.match(/<section class="gd-open"[\s\S]*?<\/section>/)[0];
    assert.ok(box.includes('href="/open/advanced-protection"') && box.includes('href="/open/advanced-protection?choose=1"'));
    assert.ok(/id="before">[\s\S]*<a href="\/open\/advanced-protection"><strong>Raid lockdown<\/strong><\/a>/.test(html), 'linked where the text names it');
    assert.ok(/<ol class="gd-steps">[\s\S]*<a href="\/open\/reaction-roles"><strong>Reaction roles<\/strong><\/a>/.test(guidePage(getGuide('reaction-roles'))), 'in a step');
    assert.equal(guidePage(getGuide('privacy')).includes('class="gd-open"'), false, 'no box for a guide without a page');
    for (const g of GUIDES) assert.equal(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<a\b/.test(guidePage(g).match(/<main[\s\S]*<\/main>/)[0]), false, `${g.slug}: a link inside a link`);
});

test('a dashboard page links its guides, the main one first', () => {
    assert.deepEqual(guidesForPage('advanced-protection').map((g) => g.slug), ['raid-protection', 'spam-filters']);
    assert.equal(guidesForPage('utilities')[0].slug, 'voice-channels');
    assert.deepEqual(guidesForPage('streaming').map((g) => g.slug), guidesForPage(PAGE_ALIASES.streaming).map((g) => g.slug), 'an old page name works too');
    assert.deepEqual(guidesForPage('no-such-page'), []);
    const card = (page) => render('partials/kit/_help', { help: pageHelp(page), commands: null });
    const html = card('advanced-protection');
    assert.ok(/Step by step: <a href="\/docs\/guides\/raid-protection" target="_blank" rel="noopener">/.test(html));
    assert.equal(card('catalog').includes('Step by step'), false, 'nothing where there is no guide');
});

test('pages about your channels: every address is in the menu, its text links the pages it explains, and both sides are linked', () => {
    const menu = new Map(CHANNEL_MENU.flatMap((s) => s.pages).map((p) => [p.href, p.label]));
    for (const [slug, hrefs] of Object.entries(CHANNEL_PAGES)) {
        assert.ok(getGuide(slug), slug);
        for (const h of hrefs) assert.ok(menu.has(h), `${slug}: ${h}`);
        assert.equal(new Set(hrefs).size, hrefs.length, `${slug}: a page twice`);
    }
    // The five guides of Studio Web lead to every page they explain, except the overview of Community.
    for (const slug of ['stream-moderation', 'stream-text-to-speech', 'stream-rewards-effects', 'stream-points', 'stream-editors']) {
        const text = getGuide(slug).steps.flatMap((s) => s.text).join('\n');
        for (const h of CHANNEL_PAGES[slug]) if (h !== '/stream/bot/community') assert.ok(text.includes(`](${h})`), `${slug} links ${h}`);
    }
    const box = guidePage(getGuide('stream-rewards-effects')).match(/<section class="gd-open"[\s\S]*?<\/section>/)[0];
    assert.ok(box.includes('href="/studio/web/rewards" rel="nofollow">Channel point rewards<') && box.includes('href="/studio/web/effects"'));
    assert.equal(box.includes('Choose another server'), false, 'there is no server to choose');
});

test('a page about your channels says which guide explains it, on both kinds of pages', () => {
    assert.deepEqual(guidesForChannelPage('/studio/web/filters?x=1').map((g) => g.slug), ['stream-moderation']);
    assert.deepEqual(guidesForChannelPage('/stream/bot/automations/12').map((g) => g.slug), ['stream-bot'], 'a page under it too');
    assert.equal(guidesForChannelPage('/stream/bot/devices')[0].slug, 'studio');
    for (const none of ['/studio/web/labels', '/manage/1', '', null, undefined]) assert.deepEqual(guidesForChannelPage(none), [], String(none));
    const line = /<p class="cf-page-guides">Step by step: <a href="\/docs\/guides\/([a-z-]+)" target="_blank" rel="noopener">/;
    const head = (sitePath) => render('partials/studio-web-page-open', { current: 'filters', swTitle: 'x', swSub: 'y', sitePath });
    assert.equal(head('/studio/web/filters').match(line)?.[1], 'stream-moderation');
    assert.equal(line.test(head('/studio/web/labels')), false);
    assert.equal(line.test(head(undefined)), false);
    for (const newLayout of [false, true]) assert.equal(render('stream-bot/_tabs', { active: 'community', sitePath: '/stream/bot/community/store', newLayout }).match(line)?.[1], 'stream-points');
});

// ── /open/<page> ──
test('which server to open: the last one, the only one, or ask', () => {
    assert.equal(serverToOpen([{ id: A }, { id: B }], B), B);
    assert.equal(serverToOpen([{ id: A }, { id: B }], null), null);
    assert.equal(serverToOpen([{ id: A }], null), A);
    assert.equal(serverToOpen([{ id: A }, { id: B }], '100000000000000003'), null, 'a server you no longer manage is not opened');
    assert.equal(serverToOpen([], B), B, 'an empty list right after a restart: the manage page explains');
    assert.equal(serverToOpen([], null), null);
});

async function open(url, { user = { id: USER, guilds: [{ id: B, owner: true }] }, servers = [], last = null } = {}) {
    const app = express();
    app.engine('ejs', (file, data, cb) => cb(null, JSON.stringify({ page: data.page.page, servers: data.servers })));
    app.set('views', views); app.set('view engine', 'ejs');
    app.use((req, res, next) => { req.user = user; req.isAuthenticated = () => !!user; next(); });
    app.use(createOpenPageRouter({ guildsFor: async () => servers, preferencesOf: async () => ({ lastServer: last }) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { redirect: 'manual' });
        return { status: res.status, to: res.headers.get('location'), body: res.status === 200 ? await res.json() : null };
    } finally { server.close(); }
}

test('/open/<page> goes to the page of the last server, asks otherwise, and survives a sign-in', async () => {
    const two = [{ id: A, name: 'Alpha' }, { id: B, name: 'Beta' }];
    assert.equal((await open('/open/tickets', { servers: two, last: A })).to, `/manage/${A}?page=tickets`);
    assert.equal((await open('/open/tickets', { servers: [two[0]] })).to, `/manage/${A}?page=tickets`);
    const asked = await open('/open/tickets', { servers: two });
    assert.deepEqual(asked.body.servers.map((s) => [s.name, s.href]), [['Beta', `/manage/${B}?page=tickets`], ['Alpha', `/manage/${A}?page=tickets`]], 'your own server first');
    assert.equal((await open('/open/tickets?choose=1', { servers: two, last: A })).status, 200, 'choose=1 always asks');
    assert.equal((await open('/open/tickets', { user: null })).to, '/auth/discord?returnTo=%2Fopen%2Ftickets');
    assert.equal((await open('/open/streaming', { servers: [two[0]] })).to, `/manage/${A}?page=streamers`, 'an old page name');
    for (const bad of ['no-such-page', '__proto__', 'constructor', '..%2Fadmin']) assert.equal((await open(`/open/${bad}`, { servers: two, last: A })).status, 404, bad);
});

test('the chooser lists the servers, and says what to do without one', () => {
    const page = { page: 'tickets', title: 'Tickets', desc: '', sectionLabel: 'Support' };
    const html = render('open-page', { user: { id: USER, username: 'x' }, page, servers: [{ id: A, name: 'Alpha <b>', icon: null, own: true, last: true, href: `/manage/${A}?page=tickets` }] });
    assert.ok(html.includes(`href="/manage/${A}?page=tickets"`) && html.includes('Alpha &lt;b&gt;') && html.includes('Yours, opened last'));
    const none = render('open-page', { user: { id: USER, username: 'x' }, page, servers: [] });
    assert.ok(none.includes('No server to open yet') && none.includes('href="/invite"'));
});

test('the last server is remembered per account, only written when it changes', async () => {
    const calls = [];
    const db = { execute: async (sql, params) => { calls.push([sql, params]); return [{}]; } };
    assert.equal(await noteServer(USER, A, { db, preferencesOf: async () => ({ lastServer: B }) }), true);
    assert.deepEqual(calls[0][1], [USER, A, A]);
    assert.match(calls[0][0], /JSON_SET\(COALESCE\(ui_options, JSON_OBJECT\(\)\), '\$\.lastServer', \?\)/, 'only its own key, so no other option is lost');
    assert.equal(await noteServer(USER, A, { db, preferencesOf: async () => ({ lastServer: A }) }), false);
    assert.equal(await noteServer(USER, 'x', { db, preferencesOf: async () => ({}) }), false);
    assert.equal(calls.length, 1);
    assert.equal(await noteServer(USER, A, { db: { execute: async () => { throw new Error('down'); } }, preferencesOf: async () => ({}) }), false, 'a failed write is not a failed page');
    assert.equal(parseUiOptions(JSON.stringify({ lastServer: A })).lastServer, A);
    assert.equal(parseUiOptions('{"lastServer":"<script>"}').lastServer, null);
    // Saving another option writes the whole object: the server, and every other option, must still be in it.
    const saved = { ...DEFAULTS, lastServer: A, oldLayout: true, menusNoteClosed: true, signInMessages: false };
    assert.deepEqual(nextUiOptions(saved, { serverAccent: true }), { serverAccent: true, signInMessages: false, restreamMessages: true, newLayout: false, oldLayout: true, menusNoteClosed: true, lastServer: A, hiddenChecklists: [] });
});
