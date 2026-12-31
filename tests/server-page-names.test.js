/*
 * /manage/<server>?page=<name>: every page the menu lists opens as before, an old name, a menu word or an obvious guess goes to its
 * page, and a name nobody can guess says so and offers the nearest (dashboard/services/server-page.js, core/site-places.js).
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const { serverPage, NO_SUCH_PAGE } = await import('../dashboard/services/server-page.js');
const { buildManageNav, manageAreas, PAGE_ALIASES, SECTIONS } = await import('../core/manage-nav.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
const { parsePageMap } = await import('../core/settings-index.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const nav = buildManageNav(FEATURE_SPECS);
const areas = manageAreas(nav);
const items = areas.flatMap((a) => a.groups.flatMap((g) => g.items));
const SERVER = '100000000000000001';
/** Where ?page=<name> ends: the address after the server's own, or null for "no such page". */
const ends = (name, query = {}) => { const r = serverPage(name); return r.missing ? null : r.goTo ? r.goTo(SERVER, { page: name, ...query }).slice(`/manage/${SERVER}`.length) : `?page=${r.page}`; };

test('every page of the menu, and every address the template knows, is shown as asked', () => {
    for (const it of items) assert.deepEqual(serverPage(it.page), { page: it.page });
    const template = fs.readFileSync(path.join(views, 'manage-tailwind.ejs'), 'utf8');
    const known = parsePageMap(template).map((e) => e.page);
    assert.ok(known.length > 90);
    for (const page of [...known, ...Object.keys(PAGE_ALIASES)]) assert.deepEqual(serverPage(page), { page }, `${page} is an address people have`);
    for (const none of [undefined, '', 'overview']) assert.deepEqual(serverPage(none), { page: 'overview' });
});

test('every word of the menu used as a page name opens something', () => {
    const names = new Set(areas.flatMap((a) => [a.label, ...a.groups.flatMap((g) => [g.label, ...g.items.map((it) => it.title)])]));
    for (const s of SECTIONS) names.add(s.label);          // the old menu's names too
    assert.ok(names.size > 180);
    for (const name of names) assert.ok(ends(name), `"${name}"`);
    for (const it of items) assert.equal(ends(it.title), `?page=${it.page}`, `the title "${it.title}" is its own page`);
    const small = /^(and|or|of|the|a|an|in|to|when|for|&|\d)$/i;
    for (const word of new Set([...names].flatMap((n) => n.split(/[\s,]+/)).filter((w) => w && !small.test(w)))) assert.ok(ends(word), `the word "${word}"`);
});

test('the obvious guesses go to the page that is meant', () => {
    const meant = { prefix: 'command-center', prefixes: 'command-center', aliases: 'command-center', alias: 'command-center', levels: 'leveling', level: 'leveling', xp: 'leveling', ticket: 'tickets', goodbye: 'welcome',
        logs: 'logging', roles: 'role-manager', 'reaction-role': 'reaction-roles', reactionroles: 'reaction-roles', 'auto-mod': 'automod', antinuke: 'security', raid: 'advanced-protection', ban: 'moderation',
        birthdays: 'birthday', embed: 'custom-embeds', emoji: 'emoji-manager', giveaway: 'giveaways', poll: 'polls', 'mod-mail': 'modmail', backup: 'backups', timezone: 'core', captcha: 'verification', movies: 'cinema', PREFIX: 'command-center' };
    for (const [name, page] of Object.entries(meant)) assert.equal(ends(name), `?page=${page}`, name);
    // The name of a place opens the overview where its list begins.
    assert.deepEqual(['safety', 'Members', 'settings', 'voice', 'overview'].map((n) => ends(n)), ['#cat-protection', '#cat-joining', '#cat-setup', '#cat-media', '?page=overview']);
    assert.equal(ends('prefix', { field: 'f-core-prefix' }), '?page=command-center&field=f-core-prefix', 'the rest of the address goes along');
    assert.equal(ends('prefix', { field: ['a', 'b'], x: { y: 1 } }), '?page=command-center');
});

test('links from before lead on: names we once wrote in messages and guides, and pages that have an address of their own', () => {
    assert.deepEqual(['ranks', 'protection', 'knock', 'autoroles', 'twitch-analytics', 'cah-config'].map((n) => ends(n)), ['?page=leveling', '?page=protection-settings', '?page=utilities', '?page=utilities', '/twitch-analytics', '/cah-config']);
});

test('every link to a server page in what we write names that page exactly', () => {
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) { const f = `${dir}/${e.name}`; if (e.isDirectory()) { if (!/^(vendor|img|node_modules|data)$/.test(e.name)) walk(f); } else if (/\.(js|cjs|mjs|ejs)$/.test(e.name)) files.push(f); } };
    for (const d of ['commands', 'handlers', 'core', 'events', 'services', 'jobs', 'utils', 'dashboard/content', 'dashboard/routes', 'dashboard/services', 'dashboard/views', 'dashboard/public/js']) if (fs.existsSync(path.join(root, d))) walk(d);
    const wrong = [];
    let seen = 0;
    for (const f of files) for (const [, name] of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/\/manage\/[^'"`\n]{0,60}[?&]page=([a-z][a-z0-9-]+)/g)) {
        seen++;
        const r = serverPage(name);
        if (r.page !== name || r.goTo) wrong.push(`${f}: ?page=${name}`);
    }
    assert.ok(seen > 100, `${seen} links`);
    assert.deepEqual(wrong, []);
});

test('anything else says that there is no such page, with the nearest ones and the search', () => {
    for (const odd of ['xyzzy', '<script>alert(1)</script>', '__proto__', 'constructor', 'a'.repeat(5000), '%', ['x', 'y'], '\u0000']) {
        const r = serverPage(odd);
        assert.equal(r.page, null, String(odd).slice(0, 20));
        assert.ok(r.missing.name.length <= 60 && r.missing.near.length <= 3);
    }
    const wrong = serverPage('levling').missing;
    assert.equal(wrong.near[0].page, 'leveling');
    assert.deepEqual(Object.keys(wrong.near[0]).sort(), ['desc', 'page', 'place', 'title']);

    const engine = createViewEngine({ viewsDir: views, cache: false });
    const draw = (missing) => engine.renderFile(path.join(views, 'manage-tailwind.ejs'), { user: { id: SERVER, username: 'someone', avatar: null }, guild: { id: SERVER, name: 'Owls', icon: null, memberCount: 3 }, page: NO_SUCH_PAGE, missingPage: missing, newLayout: true, manageNav: nav, manageAreas: areas,
        featureConfigKeys: [], featureConfigSpecs: {}, roles: [], channels: [], voiceChannels: [], categories: [], csrfToken: 't', prefixConfig: {}, antiRaidConfig: {}, antiNukeConfig: {}, quarantineConfig: {}, sitePlace: { kind: 'server' } });
    const html = draw(wrong);
    assert.match(html, /There is no page called &ldquo;levling&rdquo;/);
    assert.match(html, new RegExp(`href="/manage/${SERVER}\\?page=leveling"`)); assert.match(html, /onclick="openFinder\(\)"/);
    assert.doesNotMatch(html, /id="cfPinBtn"/, 'nothing to pin'); assert.doesNotMatch(html, /Recent changes/);
    const nasty = draw(serverPage('<img src=x onerror=1>').missing);
    assert.doesNotMatch(nasty, /<img src=x/);
    assert.ok(!items.some((it) => it.page === NO_SUCH_PAGE));
});

test('only what is really near is offered as near: typing mistakes, not any word of the same length', () => {
    const near = (n) => serverPage(n).missing.near.map((x) => x.page);
    for (const odd of ['qwertz', 'qwerty', 'asdf', 'hello', 'blah', 'abc123']) assert.deepEqual(near(odd), [], odd);
    for (const [typed, page] of Object.entries({ levling: 'leveling', moderatoin: 'moderation', tikets: 'tickets', givaways: 'giveaways', securty: 'security', musci: 'music', econmy: 'economy', 'reacton-roles': 'reaction-roles', birtdays: 'birthday', starbord: 'starboard' })) assert.equal(near(typed)[0], page, typed);
});

test('the start page, the server list and the overview say it in the same words', () => {
    for (const f of ['home-places.ejs', 'servers-tailwind.ejs', 'partials/manage/_perm-drift-banner.ejs']) assert.match(fs.readFileSync(path.join(views, f), 'utf8'), /eatures toggled on that currently do not work as intended/, f);
});

test('the route: a guess is a redirect, no page is a 404, and nothing else is asked for it', () => {
    const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    const at = server.indexOf("app.get('/manage/:guildId', checkAuth, checkGuildAdmin,");
    const head = server.slice(at, at + 1200);
    assert.match(head, /const asked = serverPage\(req\.query\.page\);\s+if \(asked\.goTo\) return res\.redirect\(asked\.goTo\(req\.params\.guildId, req\.query\)\);/);
    assert.ok(head.indexOf('serverPage(') < head.indexOf('noteServer('), 'before anything is read or written');
    assert.match(head, /res\.status\(404\)/);
});
