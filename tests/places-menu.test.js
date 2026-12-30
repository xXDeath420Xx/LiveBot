/*
 * The menus in use (dashboard/public/js/places.js), on real rendered pages in a small DOM: the menu as a sheet on a phone with the
 * keyboard, "Find a page" by old and new names, the switcher, and the switch between the layouts. Also the list on a server's
 * overview (js/cf-manage.js), which starts as its headings on a phone.
 * Elements are compared with ===: assert.equal would print the whole document when it fails.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

process.env.NODE_ENV = 'test';
const { layoutLocals } = await import('../core/site-places.js');
const { buildManageNav, manageAreas, areaSections } = await import('../core/manage-nav.js');
const { FEATURE_SPECS, FEATURE_KEYS } = await import('../core/feature-config-spec.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: true });
const script = fs.readFileSync(path.join(root, 'dashboard/public/js/places.js'), 'utf8');
const overviewScript = fs.readFileSync(path.join(root, 'dashboard/public/js/cf-manage.js'), 'utf8');
const SERVER = '100000000000000001';
const user = { id: '100000000000000009', username: 'someone' };
const nav = buildManageNav(FEATURE_SPECS), areas = manageAreas(nav);
const menus = (at) => ({ user, csrfToken: 't', sitePath: at, ...layoutLocals(at, { everybody: true, now: Date.parse('2027-01-15T12:00:00Z') }) });
const serverPage = (page) => engine.renderFile(path.join(views, 'manage-tailwind.ejs'), { ...menus(`/manage/${SERVER}?page=${page}`), guild: { id: SERVER, name: 'Owls', icon: null, memberCount: 3 }, page, manageNav: nav, manageAreas: areas, areaSections: areaSections(areas),
    featureConfigKeys: FEATURE_KEYS, featureConfigSpecs: FEATURE_SPECS, roles: [], channels: [], voiceChannels: [], categories: [], prefixConfig: {}, antiRaidConfig: {}, antiNukeConfig: {}, quarantineConfig: {}, moderationConfig: {}, recentInfractions: [], escalationRules: [] });
const channelPage = (at) => `<!DOCTYPE html><html><head><meta name="csrf-token" content="t"></head><body>${engine.renderFile(path.join(views, 'partials/site-header.ejs'), menus(at))}<main id="main-content"><div class="cf-page">${engine.renderFile(path.join(views, 'partials/studio-web-shell-open.ejs'), { ...menus(at), current: '' })}<h1>Timers</h1><a href="/x" id="in-page">x</a></div></div></div></main><footer id="foot"></footer></body></html>`;

function open(html, { narrow = true, at = '/', answer = () => ({}), run = script, saved = {}, before = () => {} } = {}) {
    const dom = parseHTML(html), { document } = dom;
    before(document);
    let active = document.body;
    Object.defineProperty(document, 'activeElement', { get: () => active });
    dom.HTMLElement.prototype.focus = function () { active = this; };
    dom.HTMLElement.prototype.scrollIntoView = function () {};
    const media = { matches: narrow, on: null, addEventListener: (_e, fn) => { media.on = fn; } };
    const asked = [];
    const url = new URL(at, 'https://site.example');
    const location = { href: url.href, pathname: url.pathname, search: url.search, hash: '', reload() { this.reloaded = true; } };
    const window = { document, location, URLSearchParams, console, setTimeout, matchMedia: () => media, DOMParser: dom.DOMParser, localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = String(v); } }, cfSite: { toast: (t) => asked.push(['toast', t]) },
        fetch: async (u, o = {}) => { asked.push([o.method || 'GET', u, o.body ? JSON.parse(o.body) : null]); const a = await answer(u, o); return { ok: a !== null, status: a === null ? 500 : 200, json: async () => a, text: async () => a }; } };
    window.window = window;
    vm.runInContext(run, vm.createContext(window));
    const fire = (el, type, more = {}) => { const e = Object.assign(new dom.Event(type, { bubbles: true, cancelable: true }), more); el.dispatchEvent(e); return e; };
    return { document, location, media, asked, active: () => active, click: (el) => fire(el, 'click'), key: (el, k) => fire(el, 'keydown', { key: k }), type: (el, v) => { el.value = v; fire(el, 'input'); }, fire };
}
const settle = () => new Promise((r) => setTimeout(r, 10));
const $ = (p, s) => p.document.querySelector(s);

test('on a phone the menu opens as a dialog at the page you are on, and everything behind it is out of reach', () => {
    for (const [html, id, current] of [[serverPage('moderation'), 'cfSidenav', 'Moderation'], [channelPage('/stream/bot/timers'), 'cfs-channel-menu', 'Timers']]) {
        const p = open(html), btn = $(p, '#cfs-menubar-btn'), sheet = $(p, `#${id}`);
        assert.equal(btn.getAttribute('aria-controls'), id);
        assert.deepEqual([btn.getAttribute('aria-expanded'), sheet.getAttribute('role')], ['false', null], 'closed');
        p.click(btn);
        assert.deepEqual([btn.getAttribute('aria-expanded'), sheet.getAttribute('role'), sheet.getAttribute('aria-modal')], ['true', 'dialog', 'true']);
        assert.ok(sheet.getAttribute('aria-label'), 'the dialog has a name');
        assert.equal(p.active().textContent.trim(), current, 'the focus is on the page in the menu');
        assert.equal($(p, 'header.cfs-header').inert, true);
        assert.ok(!sheet.inert && !btn.closest('.cfs-menubar').inert, 'the menu and the button that closes it are not');
        for (let n = sheet; n !== p.document.body; n = n.parentElement) assert.ok(!n.inert, 'nor anything around them');
    }
});

test('Escape, the button, Close and a tap beside it close the menu, and the focus goes back to the button', () => {
    for (const how of [(p) => p.key($(p, '#cfSidenav a'), 'Escape'), (p) => p.click($(p, '#cfs-menubar-btn')), (p) => p.click($(p, '[data-sheet-close]')), (p) => p.click($(p, '.cfs-sheet-shade'))]) {
        const p = open(serverPage('moderation')), btn = $(p, '#cfs-menubar-btn');
        p.click(btn); assert.ok(p.active() !== btn);
        how(p);
        assert.equal(btn.getAttribute('aria-expanded'), 'false');
        assert.ok(p.active() === btn, 'back where it was opened');
        assert.equal([...p.document.querySelectorAll('*')].filter((e) => e.inert).length, 0, 'everything can be reached again');
        assert.equal($(p, '#cfSidenav').getAttribute('role'), null);
    }
});

test('on a wide screen the menu stands beside the page: the button does nothing, and widening the window closes the sheet', () => {
    const wide = open(serverPage('moderation'), { narrow: false });
    wide.click($(wide, '#cfs-menubar-btn'));
    assert.equal($(wide, '#cfSidenav').classList.contains('is-open'), false);
    const p = open(serverPage('moderation'));
    p.click($(p, '#cfs-menubar-btn')); p.media.matches = false; p.media.on();
    assert.equal($(p, '#cfs-menubar-btn').getAttribute('aria-expanded'), 'false');
});

const found = (p) => [...p.document.querySelectorAll('.cfs-menu a')].filter((a) => !(a.closest('li') || a).hidden).map((a) => a.getAttribute('href').replace(/^.*\?page=/, ''));

test('beside the page the menu starts at the page you are on, and nothing moves when that is in sight', () => {
    const at = (top, height) => () => ({ top, bottom: top + height });
    const visit = (top) => {
        let menu;
        open(serverPage('backups'), { narrow: false, before: (d) => {
            menu = d.getElementById('cfSidenav');
            Object.defineProperties(menu, { scrollHeight: { value: 1500 }, clientHeight: { value: 800 }, scrollTop: { value: 0, writable: true } });
            menu.getBoundingClientRect = at(56, 800);
            menu.querySelector('a[aria-current="page"]').getBoundingClientRect = at(top, 34);
        } });
        return menu.scrollTop;
    };
    assert.deepEqual([visit(1256), visit(300)], [800, 0]);
});

test('Find a page: every page of a server by its name, its area and the name of its old section', () => {
    const p = open(serverPage('overview')), input = $(p, '[data-menu-find]');
    const old = new Map(nav.flatMap((s) => s.items.map((it) => [it.page, s.label])));
    for (const a of areas) {
        p.type(input, a.label);
        const hits = new Set(found(p));
        for (const g of a.groups) for (const it of g.items) assert.ok(hits.has(it.page), `${it.page} by "${a.label}"`);
    }
    for (const label of new Set(old.values())) {
        p.type(input, label);
        const hits = new Set(found(p));
        for (const [page, section] of old) if (section === label) assert.ok(hits.has(page), `${page} by its old place "${label}"`);
    }
    for (const it of areas.flatMap((a) => a.groups.flatMap((g) => g.items))) { p.type(input, it.title); assert.ok(found(p).includes(it.page), it.title); }
});

test('Find a page: every page of your channels by its old name and place', () => {
    const read = (f) => fs.readFileSync(path.join(views, f), 'utf8');
    const groups = [...read('partials/studio-web-shell-open.ejs').matchAll(/^\s*\['([^']+)', \[(\[.*\])\]\],?$/gm)].flatMap(([, group, list]) => [...list.matchAll(/\['[^']+', '([^']+)', '([^']+)'\]/g)].map(([, href, label]) => ({ href, words: [group, label] })));
    const tabs = [...read('stream-bot/_tabs.ejs').matchAll(/\['[^']+', '([^']+)', '([^']+)'\]/g)].map(([, href, label]) => ({ href, words: ['Stream bot', label] }));
    const community = [...read('stream-bot/_community-nav.ejs').matchAll(/\['[^']+', '([^']+)', '([^']+)'\]/g)].map(([, href, label]) => ({ href, words: ['Community', label] }));
    assert.ok(groups.length > 35 && tabs.length > 14 && community.length === 6, `${groups.length} ${tabs.length} ${community.length}`);
    const p = open(channelPage('/stream/bot')), input = $(p, '[data-menu-find]');
    const leadsTo = { '/stream/bot/commands': '/studio/web/commands', '/studio/web/timers': '/stream/bot/timers' };   // one page for commands, one for timers
    for (const { href, words } of [...groups, ...tabs, ...community]) for (const w of words) { p.type(input, w); assert.ok(found(p).includes(leadsTo[href] || href), `${href} by "${w}"`); }
    p.type(input, 'Studio Web');
    assert.deepEqual(found(p).filter((h) => !h.startsWith('/studio/web')), []); assert.ok(found(p).length > 30, 'texts still call them Studio Web');
});

test('Find a page: groups without a hit go, the menu comes back as it was, Enter opens the best hit, and none says so', () => {
    const p = open(serverPage('moderation')), input = $(p, '[data-menu-find]'), said = $(p, '.cfs-find-none');
    const openOnes = () => [...p.document.querySelectorAll('.cfs-menu details')].filter((d) => d.hasAttribute('open') && !d.hidden).map((d) => d.querySelector('summary').textContent.trim());
    assert.deepEqual(openOnes(), ['Safety']);
    p.type(input, 'birthday');
    assert.deepEqual(openOnes(), ['Community']); assert.match(said.textContent, /^\d+ pages?$/);
    p.key(input, 'Enter');
    assert.match(p.location.href, /\?page=birthday$/);
    p.type(input, 'qqqq'); assert.equal(said.textContent, 'No page like that. Try another word.'); assert.equal(said.hidden, false);
    p.key(input, 'Escape');
    assert.deepEqual([input.value, openOnes(), found(p).length > 150], ['', ['Safety'], true]);
});

test('the switcher: fills in the servers once, keeps the page you are on, and closes with Escape', async () => {
    const p = open(serverPage('welcome'), { at: `/manage/${SERVER}?page=welcome`, answer: () => ({ servers: [{ id: SERVER, name: 'Owls', icon: null }, { id: '100000000000000002', name: '<i>Bats', icon: null }] }) });
    const sw = $(p, '#cfs-place');
    sw.open = true; p.fire(sw, 'toggle'); await settle(); p.fire(sw, 'toggle'); await settle();
    assert.equal(p.asked.filter((a) => a[1] === '/api/me/servers').length, 1);
    const rows = [...p.document.querySelectorAll('#cfs-place-servers a')];
    assert.deepEqual(rows.map((a) => a.getAttribute('href')), [`/manage/${SERVER}?page=welcome`, '/manage/100000000000000002?page=welcome']);
    assert.equal(rows[0].getAttribute('aria-current'), 'true'); assert.ok(!$(p, '#cfs-place-servers i'), 'a name is only text');
    p.key(p.document.body, 'Escape');
    assert.equal(sw.open, false); assert.ok(p.active() === sw.querySelector('summary'));
    const none = open(serverPage('welcome'), { answer: () => ({ servers: [] }) });
    $(none, '#cfs-place').open = true; none.fire($(none, '#cfs-place'), 'toggle'); await settle();
    assert.equal($(none, '#cfs-place-servers').textContent, 'None that you can manage yet.');
});

test('back to the old layout and forward again; closing the line keeps the focus on the page', async () => {
    const home = (l = {}) => engine.renderFile(path.join(views, 'home-places.ejs'), { ...menus('/home'), signIns: [], servers: { shown: [], total: 0, othersToFix: 0 }, channels: { list: [], studio: null }, helping: [], look: [], more: false, ...l });
    const p = open(home(), { at: '/home' });
    p.click($(p, '[data-menus="old"]')); await settle();
    assert.deepEqual(p.asked, [['POST', '/api/me/preferences', { menus: 'old' }]]); assert.equal(p.location.reloaded, true, 'the same page with the other menus: nobody loses their place');
    const f = open('<html><body><div data-layout-note><button data-menus="new">Use the new layout</button></div></body></html>', { at: '/dashboard' });
    f.click($(f, 'button')); await settle();
    assert.deepEqual([f.asked[0][2], f.location.href], [{ menus: 'new' }, '/home']);

    const q = open(home(), { at: '/home', answer: () => null });
    q.click($(q, '[data-menus="old"]')); await settle();
    assert.equal($(q, '.cfs-layout-note-said').textContent, 'That could not be saved. Try again.'); assert.equal($(q, '[data-menus="old"]').disabled, false);

    const c = open(home(), { at: '/home' });
    c.click($(c, '[data-note-close]')); await settle();
    assert.equal($(c, '[data-layout-note]').hidden, true); assert.ok(c.active() === $(c, 'main h1')); assert.deepEqual(c.asked, [['POST', '/api/me/preferences', { menusNoteClosed: true }]]);

    const s = open('<html><body><input type="checkbox" data-menus="old"></body></html>', { at: '/settings' });
    const box = $(s, 'input'); box.checked = true; s.fire(box, 'change'); await settle();
    assert.deepEqual([s.asked[0][2], s.location.reloaded], [{ menus: 'old' }, true]);
});

test('a server\u2019s overview starts as its headings on a phone, and only what somebody opens or closes is remembered', () => {
    const html = serverPage('overview'), saved = {};
    const visit = (narrow) => open(html, { run: overviewScript, narrow, saved });
    const state = (p) => { const all = [...p.document.querySelectorAll('.modules-section')]; return [all.length, all.filter((s) => s.classList.contains('collapsed')).length, all.filter((s) => s.querySelector('.section-collapse').getAttribute('aria-expanded') === 'false').length]; };
    const phone = visit(true), [all] = state(phone);
    assert.ok(all > 10, `${all} sections`);
    assert.deepEqual(state(phone), [all, all, all], 'all closed, and the buttons say so');
    assert.deepEqual(Object.keys(saved).filter((k) => k.startsWith('section-')), [], 'a window that was narrow once stays open when it is wide');
    assert.deepEqual(state(visit(false)), [all, 0, 0]);
    phone.type($(phone, '#overviewSearch'), 'giveaway');
    const hit = $(phone, '.module-card[data-page="giveaways"]').closest('.modules-section');
    assert.deepEqual([hit.classList.contains('collapsed'), hit.querySelector('.section-collapse').getAttribute('aria-expanded')], [false, 'true'], 'a hit is in sight');
    phone.type($(phone, '#overviewSearch'), '');
    assert.deepEqual(state(phone), [all, all, all]);
    phone.click($(phone, '.section-collapse'));
    assert.deepEqual(state(phone), [all, all - 1, all - 1]);
    assert.deepEqual(state(visit(true)), [all, all - 1, all - 1], 'what was opened is open on the next visit');
});

test('with "less motion" the links of a menu are there at once: a link that is still hidden cannot take the focus', () => {
    // cf-ui.css then gives every element a transition of 0.01 ms, visibility included. scripts/visual-check.mjs looks at it in a browser.
    const css = (f) => fs.readFileSync(path.join(root, 'dashboard/public/css', f), 'utf8').replace(/\s+/g, ' ');
    assert.match(css('cf-ui.css'), /prefers-reduced-motion: reduce\) \{ \*, [^}]*transition-duration: 0\.01ms !important/, 'the reason for the two rules below');
    assert.match(css('cf-site.css'), /prefers-reduced-motion: reduce\) \{ [^{}]*\.cfs-sheet \* \{ transition: none !important; \}/);
    assert.match(css('cf-manage.css'), /prefers-reduced-motion: reduce\) \{ \.cf-sidenav, \.cf-sidenav \* \{ transition: none !important; \}/);
});

test('what sticks to the bottom edge of a page with the menu bar stays above the bar', () => {
    const files = [...fs.readdirSync(path.join(views, 'partials/manage')).map((f) => `dashboard/views/partials/manage/${f}`), 'dashboard/views/stream.ejs', 'dashboard/public/css/cf-manage.css', 'dashboard/public/css/cf-site.css',
        ...fs.readdirSync(path.join(root, 'dashboard/public/css')).filter((f) => /^(studio-web|stream-bot)/.test(f) && !/dock|overlay|deck/.test(f)).map((f) => `dashboard/public/css/${f}`)];
    const under = [];
    let seen = 0;
    for (const f of files) {
        for (const [rule] of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/\{[^{}]*position:\s*(?:sticky|fixed)[^{}]*\}/g)) {
            const bottom = rule.match(/[;{\s]bottom:\s*([^;}]+)/);
            if (!bottom || /[;{\s](?:top|inset):/.test(rule)) continue;     // from edge to edge: a drawer or a dark layer
            seen++;
            if (!bottom[1].includes('--cfs-bar-h')) under.push(`${f}: bottom: ${bottom[1].trim()}`);
        }
    }
    assert.ok(seen >= 8, `${seen} seen`);
    assert.deepEqual(under, []);
});

test('/home fills in what it did not wait for, and starts the work on another channel', async () => {
    const empty = { signIns: [], channels: { list: [], studio: null }, look: [] };
    const draw = (l) => engine.renderFile(path.join(views, 'home-places.ejs'), { ...menus('/home'), ...empty, helping: [{ name: 'Maple', areas: ['Timers'], profileId: 12, href: '/stream/bot/timers', working: false }], ...l });
    const later = draw({ servers: { shown: [{ id: SERVER, name: 'Owls', icon: null, own: false, toFix: 0, members: null }], total: 1, othersToFix: 0 }, more: false });
    const p = open(draw({ servers: { shown: [], total: 0, othersToFix: 0, more: true }, more: true }), { at: '/home', answer: (u) => (u === '/home?wait=1' ? later : {}) });
    assert.ok($(p, '[data-home-wait]')); await settle();
    assert.ok($(p, `[data-home-part="servers"] a[href="/manage/${SERVER}"]`)); assert.ok(!$(p, '[data-home-wait]'));
    p.click($(p, '[data-work-on="12"]')); await settle();
    assert.deepEqual(p.asked.at(-1), ['POST', '/stream/bot/api/editors/work', { profileId: 12 }]); assert.equal(p.location.href, '/stream/bot/timers');
    const down = open(draw({ servers: { shown: [], total: 0, othersToFix: 0, more: true }, more: true }), { at: '/home', answer: () => null });
    await settle(); assert.ok(!$(down, '[data-home-wait]'), 'no line that waits for ever');
});
