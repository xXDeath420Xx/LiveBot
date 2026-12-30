/*
 * The menus of the website (core/site-places.js): who has the new ones and until when the old ones can be chosen; every page of
 * the old menus is in the new ones, once; an editor of somebody else's channel sees only what they may open; and the old
 * layout draws what it always did, as long as it can be chosen.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const { CHANNEL_MENU, EDITORS_PAGE, EVERYBODY_SINCE, FOR_EVERYBODY, OLD_LAYOUT_ENDS, channelMenuFor, channelPage, placeOf, oldLayoutOpen, oldLayoutEndsText, layoutLocals, menusUpdate } = await import('../core/site-places.js');
const { buildManageNav, manageAreas, areaSections, AREAS } = await import('../core/manage-nav.js');
const { FEATURE_SPECS, FEATURE_KEYS } = await import('../core/feature-config-spec.js');
const { nextUiOptions, parseUiOptions, DEFAULTS } = await import('../core/user-preferences.js');
const { EDITOR_AREAS } = await import('../core/stream-bot/activity/editors.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const read = (f) => fs.readFileSync(path.join(views, f), 'utf8');
const engine = createViewEngine({ viewsDir: views, cache: false });
const draw = (view, locals) => engine.renderFile(path.join(views, `${view}.ejs`), locals);
const SERVER = '100000000000000001';
const user = { id: '100000000000000009', username: 'someone', global_name: 'Someone', isSuperAdmin: true, canCreateBots: true, isVaultMember: true };
const BEFORE = Date.parse('2027-01-15T12:00:00Z'), AFTER = Date.parse(`${OLD_LAYOUT_ENDS}T00:00:00Z`);
const on = (at, more = {}) => ({ user, sitePath: at, ...layoutLocals(at, { everybody: true, now: BEFORE }), ...more });
const listed = CHANNEL_MENU.flatMap((s) => s.pages.map((p) => p.href));
const nav = buildManageNav(FEATURE_SPECS), areas = manageAreas(nav);
const manage = (page, more) => draw('manage-tailwind', { user, guild: { id: SERVER, name: 'Owls', icon: null, memberCount: 3 }, page, manageNav: nav, manageAreas: areas, areaSections: areaSections(areas), featureConfigKeys: FEATURE_KEYS, featureConfigSpecs: FEATURE_SPECS,
    roles: [], channels: [], voiceChannels: [], categories: [], csrfToken: 't', prefixConfig: {}, antiRaidConfig: {}, antiNukeConfig: {}, quarantineConfig: {}, moderationConfig: {}, recentInfractions: [], escalationRules: [], ...more });
/** The addresses of the links in a page's frame: its header, menus and their foot, without the page itself. */
const linksIn = (html) => new Set([...html.matchAll(/<a\b[^>]*\shref="([^"#]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&')).filter((h) => h.startsWith('/')));

test('before the launch only a bot owner who switched them on has the new menus; everybody else sees no difference', () => {
    const at = { everybody: false, now: BEFORE };
    assert.deepEqual(layoutLocals('/dashboard', { ...at, prefs: { ...DEFAULTS } }), {}, 'nothing new for anybody');
    assert.deepEqual(layoutLocals('/dashboard', { ...at, prefs: { ...DEFAULTS, newLayout: true } }), {}, 'also not when the word is saved');
    assert.equal(layoutLocals('/dashboard', { ...at, owner: true, prefs: { ...DEFAULTS, newLayout: true } }).newLayout, true);
    assert.equal(layoutLocals('/dashboard', { ...at, owner: true, prefs: { ...DEFAULTS } }).oldLayout, true, 'an owner without them is offered the switch');
    assert.deepEqual([menusUpdate('new', { ...at, owner: true }), menusUpdate('old', { ...at, owner: true }), menusUpdate('new', at)], [{ newLayout: true }, { newLayout: false }, null]);
});

test('after the launch everybody has them, can go back until the date, and the date alone ends the old layout', () => {
    assert.equal(FOR_EVERYBODY, true, 'launched');
    assert.equal(layoutLocals('/x', { prefs: null, now: BEFORE }).newLayout, true, 'without asking for anything');
    const at = { everybody: true, now: BEFORE };
    assert.equal(layoutLocals('/x', { ...at, prefs: null }).newLayout, true, 'also when the preferences could not be read');
    const back = layoutLocals('/x', { ...at, prefs: { oldLayout: true } });
    assert.deepEqual(back, { oldLayout: true, layoutSwitchUntil: '1 February 2027' });
    assert.deepEqual([menusUpdate('old', at), menusUpdate('new', at), menusUpdate('sideways', at), menusUpdate(undefined, at)], [{ oldLayout: true }, { oldLayout: false }, null, null]);

    assert.deepEqual([oldLayoutOpen(AFTER - 1), oldLayoutOpen(AFTER)], [true, false]);
    const later = layoutLocals('/x', { everybody: true, now: AFTER, prefs: { oldLayout: true } });
    assert.deepEqual([later.newLayout, later.oldLayout, later.layoutSwitchUntil], [true, undefined, null], 'saved, but the time is over');
    assert.equal(menusUpdate('old', { everybody: true, now: AFTER }), null, 'nothing to go back to');
    assert.equal(oldLayoutEndsText(), '1 February 2027');

    // Saved with the other small switches, without touching them.
    const saved = nextUiOptions({ ...DEFAULTS, signInMessages: false }, { oldLayout: true });
    assert.deepEqual([saved.oldLayout, saved.signInMessages, parseUiOptions(JSON.stringify(saved)).oldLayout], [true, false, true]);
});

test('your channels: every page of the stream bot tabs, the community tabs and the Studio Web menu, once', () => {
    assert.equal(new Set(listed).size, listed.length, 'no page twice');
    const old = ['stream-bot/_tabs.ejs', 'stream-bot/_community-nav.ejs', 'partials/studio-web-shell-open.ejs']
        .flatMap((f) => [...read(f).matchAll(/'(\/(?:stream|studio)[a-z/-]*)'/g)].map((m) => m[1]));
    assert.ok(old.length > 60);
    // Two addresses of the old menus lead to another page now: there is one page for commands and one for timers.
    const leadsTo = { '/stream/bot/commands': '/studio/web/commands', '/studio/web/timers': '/stream/bot/timers' };
    assert.deepEqual([...new Set(old)].map((h) => leadsTo[h] || h).filter((h) => !listed.includes(h)), []);
    assert.ok(CHANNEL_MENU.length <= 10);
});

test('an address belongs to the page it is under, and to no other', () => {
    for (const [p, page] of [['/stream/bot', '/stream/bot'], ['/stream/bot/', '/stream/bot'], ['/stream/bot/automations/12?x=1', '/stream/bot/automations'], ['/stream/bot/viewers/settings', '/stream/bot/viewers/settings'],
        ['/stream/bot/viewers/99', null], ['/studio/web', '/studio/web'], ['/studio/web/developer/docs', '/studio/web/developer'], ['/stream/bot/community/store', '/stream/bot/community/store'], ['/stream/bot/unknown', null], ['/stream', '/stream']]) {
        assert.equal(channelPage(p), page, p);
    }
    assert.deepEqual(['/home', '/dashboard', '/manage/100000000000000001?page=music', '/stream/bot/timers', '/stream', '/studio/web', '/studio', '/downloads/studio', '/docs', '/streamers', ''].map((p) => placeOf(p).kind),
        ['home', 'servers', 'server', 'channel', 'channel', 'channel', 'app', 'app', null, null, null]);
});

test('a server: eight areas with every page of the seventeen sections, once, and the overview lists them in the same order', () => {
    assert.equal(areas.length, 8);
    const before = nav.flatMap((s) => s.items.map((i) => i.page)).sort();
    assert.deepEqual(areas.flatMap((a) => a.groups.flatMap((g) => g.items.map((i) => i.page))).sort(), before);
    for (const p of AREAS.flatMap((a) => a.take?.pages || [])) assert.ok(before.includes(p), `${p} still exists`);
    assert.deepEqual(manageAreas([]), []);

    const html = manage('overview', on(`/manage/${SERVER}`));
    const heads = [...html.matchAll(/<section class="modules-section" data-category="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(heads, areas.flatMap((a) => a.groups.map((g) => g.key)));
    assert.deepEqual([...html.matchAll(/class="module-card" data-page="([a-z0-9-]+)"/g)].map((m) => m[1]).sort(), before);
    for (const s of nav) assert.ok(html.includes(`id="cat-${s.key}"`), `#cat-${s.key} is an address people have`);
    assert.match(html, /<p class="section-area">Safety<\/p>\s*<h2 class="section-title" id="cat-protection-title">/);
    assert.match(html, /id="cat-media-title"><i[^>]*><\/i>Voice and music<\/h2>/, 'an area that is one group carries the area\'s name');
    // Whoever arranged the sections themselves keeps their order; nobody else gets the old one back.
    assert.match(html, /const serverOrder = \[\];/);
    assert.match(manage('overview', on(`/manage/${SERVER}`, { userPrefs: { pinnedPages: [], sectionOrder: ['games', 'logs'] } })), /const serverOrder = \["games","logs"\];/);
});

test('the search on the overview and the quick finder (Ctrl+K) know the old and the new place of every page', () => {
    const html = manage('overview', on(`/manage/${SERVER}`));
    const text = (s) => s.replace(/&amp;/g, '&').replace(/&#39;/g, "'");
    const found = new Map([...html.matchAll(/<section class="modules-section" data-category="[a-z]+"[^>]* data-find="([^"]*)"[\s\S]*?<\/section>/g)].flatMap(([block, find]) => [...block.matchAll(/class="module-card" data-page="([a-z0-9-]+)"/g)].map((m) => [m[1], text(find)])));
    const quick = JSON.parse(html.match(/id="cfNavData">([\s\S]*?)<\/script>/)[1]);
    const area = new Map(areas.flatMap((a) => a.groups.flatMap((g) => g.items.map((it) => [it.page, a.label]))));
    for (const s of nav) for (const it of s.items) {
        for (const place of [area.get(it.page), s.label]) assert.ok(found.get(it.page).includes(place), `${it.page}: ${place}`);
        const q = quick.sections.find((x) => x.key === s.key);
        assert.deepEqual([q.label, q.items.find((x) => x.page === it.page).area], [s.label, area.get(it.page)]);
    }
    assert.match(read('manage-tailwind.ejs'), /searchText: \(it\.title \+ ' ' \+ it\.desc \+ ' ' \+ sec\.label \+ ' ' \+ \(it\.area \|\| ''\)/);
});

test('the way back on a page names the area, and the menu is open at the page', () => {
    const html = manage('moderation', on(`/manage/${SERVER}?page=moderation`));
    assert.match(html, new RegExp(`<li><a href="/manage/${SERVER}#cat-protection">Safety</a></li>`));
    assert.equal((html.match(/<details class="cf-sidenav-group"[^>]* open>/g) || []).length, 1);
    assert.match(html, /data-page="moderation" aria-current="page"/);
    assert.match(html, /<span class="cfs-menubar-at">Safety<\/span>/);
    assert.equal((html.match(/<header class="cfs-header/g) || []).length, 1); assert.doesNotMatch(html, /class="navbar"/);
    assert.equal((html.match(/class="skip-to-content"/g) || []).length, 1);
});

test('no link of the old header and menus is missing: it is in the new header, the menu, the start page or the footer', () => {
    const old = { user, oldLayout: true };
    const before = new Set([...linksIn(draw('partials/site-header', { ...old, sitePath: '/docs' })), ...linksIn(manage('overview', old).split('<main id="main-content"')[0])]);
    assert.ok(before.size > 18, `${before.size} links`);
    const home = draw('home-places', { ...on('/home'), signIns: [], servers: { shown: [], total: 0, othersToFix: 0 }, channels: { list: [], studio: null }, helping: [], look: [], more: false });
    const now = new Set([...linksIn(draw('partials/site-header', on('/docs'))), ...linksIn(manage('overview', on(`/manage/${SERVER}`)))]);
    for (const l of linksIn(home)) now.add(l);
    // /servers is the old name of /dashboard; the owner's Cards Against Humanity page is a tab of the owner console.
    const elsewhere = { '/servers': '/dashboard', '/admin/cah': '/super-admin' };
    assert.deepEqual([...before].filter((h) => !now.has(elsewhere[h] || h)), []);
    assert.match(read('partials/site/_owner-nav.ejs'), /href: '\/admin\/cah'/);
});

test('nobody is shown a link that is not theirs', () => {
    const plain = { ...user, isSuperAdmin: false, canCreateBots: false, isVaultMember: false };
    const mine = linksIn(draw('partials/site-header', on('/docs', { user: plain })));
    for (const h of ['/super-admin', '/bot-management', '/vault']) assert.ok(!mine.has(h), h);
    assert.ok(linksIn(draw('partials/site-header', on('/docs'))).has('/super-admin'));

    // An editor of somebody else's channel: only the parts they were given, and the way back.
    const editing = { ownerName: 'Maple <b>', pages: EDITOR_AREAS.timers.pages.slice() };
    const locals = { user: plain, sitePath: '/stream/bot/timers', current: '', ...layoutLocals('/stream/bot/timers', { everybody: true, now: BEFORE, editing }) };
    const shell = draw('partials/studio-web-shell-open', locals);
    assert.deepEqual([...linksIn(shell)].sort(), [...EDITOR_AREAS.timers.pages.filter((h) => listed.includes(h)), EDITORS_PAGE].sort());
    assert.match(shell, /<nav [^>]*aria-label="Maple &lt;b&gt;\u2019s channel"/);
    const header = draw('partials/site-header', locals);
    assert.match(header, /Maple &lt;b&gt;\u2019s channel/); assert.match(header, /href="\/studio\/web\/editors">[\s\S]{0,400}Back to your own channel/);
    assert.ok(!linksIn(header).has('/stream/bot'), 'the owner\'s overview is not shared');
    assert.ok(channelMenuFor(null).every((s) => s.pages.every((p) => p.href === EDITORS_PAGE)));
});

test('signed out, or in the old layout: header, tabs and menus are as they were', () => {
    const signedOut = draw('partials/site-header', { ...on('/docs'), user: null });
    assert.doesNotMatch(signedOut, /cfs-place/); assert.match(signedOut, />Log in</);
    for (const locals of [{ user }, { user, oldLayout: true, layoutSwitchUntil: '1 February 2027' }]) {
        const header = draw('partials/site-header', locals);
        assert.match(header, /href="\/dashboard"[^>]*>Dashboard</); assert.doesNotMatch(header, /cfs-place/);
        const tabs = draw('stream-bot/_tabs', { ...locals, active: 'timers' });
        assert.match(tabs, /class="sb-tabs"/); assert.equal((tabs.match(/aria-current="page"/g) || []).length, 1);
        const shell = draw('partials/studio-web-shell-open', { ...locals, current: 'alerts' });
        assert.match(shell, /Studio Web menu/); assert.match(shell, /class="sw-nav-group"/); assert.doesNotMatch(shell, /sw-nav-sec|cfs-sheet/);
        const server = manage('moderation', locals);
        assert.match(server, /class="navbar"/); assert.match(server, /id="cfSwitcherBtn"/); assert.match(server, /#cat-moderation">Moderation &amp; AutoMod</); assert.doesNotMatch(server, /cfs-sheet|section-area/);
    }
    assert.doesNotMatch(draw('stream-bot/_tabs', { active: 'timers', newLayout: true }), /sb-tabs/);
});

test('in the first week the way back is one press on every page, until somebody closes the line; then it is behind their picture', () => {
    const day = 86_400_000, first = Date.parse(`${EVERYBODY_SINCE}T00:00:00Z`);
    const everywhere = (now, prefs = null, more = {}) => layoutLocals('/docs', { everybody: true, now, prefs, ...more }).layoutNoteEverywhere;
    assert.deepEqual([everywhere(first), everywhere(first + 7 * day - 1), everywhere(first + 7 * day)], [true, true, false]);
    assert.equal(everywhere(first, { menusNoteClosed: true }), false, 'closed');
    assert.ok(first + 7 * day < AFTER, 'while there is something to go back to');
    assert.equal(everywhere(first, { newLayout: true }, { everybody: false, owner: true }), false, 'not while a bot owner tries them out');

    const header = (at, now, prefs = null) => draw('partials/site-header', { user, sitePath: at, userPrefs: prefs || undefined, ...layoutLocals(at, { everybody: true, now, prefs }) });
    const lines = (html) => (html.match(/data-layout-note/g) || []).length, ways = (html) => (html.match(/data-menus="old"/g) || []).length;
    for (const at of [`/manage/${SERVER}?page=welcome`, '/stream/bot/timers', '/docs', '/vault', '/home']) {
        assert.match(header(at, first), /<\/header>\s*<aside aria-label="About the menus"[^>]*data-layout-note>[\s\S]*<button type="button"[^>]*data-menus="old">Back to the old layout<\/button>/, at);
        assert.deepEqual([lines(header(at, first)), lines(header(at, first, { menusNoteClosed: true })), lines(header(at, first + 7 * day))], [1, 0, 0], at);
        // Whoever closed it, and everybody after the first week, has the button in the account menu; after the last day nobody has it.
        assert.deepEqual([ways(header(at, first, { menusNoteClosed: true })), ways(header(at, first + 7 * day)), ways(header(at, AFTER))], [1, 1, 0], at);
    }
    assert.equal(lines(draw('home-places', { ...on('/home'), layoutNoteEverywhere: true, signIns: [], servers: { shown: [], total: 0, othersToFix: 0 }, channels: { list: [], studio: null }, helping: [], look: [], players: [], more: false })), 1, 'Home does not say it twice');
});

test('the line about the menus: on the start page until it is closed, with the way back; in the old layout the way forward', () => {
    const note = (l) => draw('partials/layout-note', l);
    assert.match(note(on('/home')), /The menus have a new order\. Everything is still there\.[\s\S]*data-menus="old">Back to the old layout</);
    assert.equal(note(on('/home', { userPrefs: { menusNoteClosed: true } })).trim(), '', 'closed');
    assert.match(note({ user, oldLayout: true, layoutSwitchUntil: '1 February 2027' }), /It goes away on 1 February 2027\.[\s\S]*data-menus="new"/);
    assert.equal(note({ user, ...layoutLocals('/home', { everybody: true, now: AFTER }) }).trim(), '', 'the choice is over');
    assert.equal(note({ user }).trim(), '');
    assert.match(read('home-places.ejs'), /include\('partials\/layout-note'\)/); assert.match(read('servers-tailwind.ejs'), /if \(locals\.oldLayout\) \{ %><%- include\('partials\/layout-note'\)/);
    const settings = (l) => draw('settings-tailwind', { user, themes: [], densities: [], layouts: [], styles: [], sections: [], ...l });
    assert.match(settings(on('/settings')), /id="oldLayoutToggle" data-menus="old" >/);
    assert.match(settings({ oldLayout: true, layoutSwitchUntil: '1 February 2027' }), /id="oldLayoutToggle" data-menus="old" checked>/);
    assert.doesNotMatch(settings(layoutLocals('/settings', { everybody: true, now: AFTER })), /oldLayoutToggle/);
});
