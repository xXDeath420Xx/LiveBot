import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { gamesWithDefaults, HEIST_TARGETS, HEIST_LABEL, LIMITS } from '../core/stream-bot/community/settings.js';
import { dialogStandIn } from './fixtures/dialog.js';

/*
 * The line-up part of the Chat games page (dashboard/public/js/stream-bot-community.js) run against the rendered page in a
 * small DOM (linkedom, imported inside each test), with fetch and the timers stubbed. DB-free. What has to stay true:
 *   - the playing group and the waiting list show name, then (Kick) or (YouTube), then the note; labelled up / down / play / take out buttons
 *   - every action names people by key (never a list position); up and down are the current spot plus or minus one
 *   - next and rotate carry the playing token the page saw; a stale answer (409) shows the fresh line-up and a plain note
 *   - buttons are off while a request runs, so a double click sends one request
 *   - the page polls /live every 10 seconds, only while the tab is visible, and never over a running request
 *   - the Discord panel picker: servers on first open, channels on a server change, post, remove, the status text and link
 *   - saving the settings sends the group size and the note switch
 *   - viewer text is text, never markup
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const SCRIPT = fs.readFileSync(path.join(root, 'dashboard/public/js/stream-bot-community.js'), 'utf8');
const API = '/stream/bot/api/community';
const AT = '2026-11-20T19:30:00.000Z';

const who = (name, platform = 'twitch', o = {}) => ({ key: `${platform}:${name.toLowerCase()}`, name, platform, sub: false, note: '', at: AT, ...o });
const mkLive = (o = {}) => {
    const playing = o.playing ?? [who('Maple', 'twitch', { sub: true, note: 'Maple#1' })];
    return {
        lineup: { open: true, liveSize: 2, requireNote: false, token: playing.map((e) => e.key).join(','), playing, list: o.list ?? [who('Pip', 'kick')] },
        panel: o.panel === undefined ? null : o.panel, raffle: null, heist: null,
    };
};

const common = { user: demo.user, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme: 'dark', dashboardLayout: 'grid', density: 'comfortable' }, csrfToken: 't', clientId: demo.BOT_ID };
async function pageHtml(live) {
    return engine.renderFile(path.join(views, 'stream-bot/community-games.ejs'), {
        ...common, active: 'community', section: 'games', ready: true, pointsReady: true, settings: gamesWithDefaults({}), tablesReady: true,
        heistTargets: HEIST_TARGETS.map((k) => ({ value: k, label: HEIST_LABEL[k] })), limits: LIMITS, currency: 'leaves', commands: [], live, _locals: {},
    });
}

/** Render the page, run the script in it. `routes` maps "METHOD /url-prefix" to a JSON answer (or a function returning one). */
async function boot(routes = {}, live = mkLive()) {
    const { parseHTML } = await import('linkedom');
    const html = (await pageHtml(live)).replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, '');
    const { window, document } = parseHTML(html);
    let visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
    const fetched = [];
    const fetchStub = async (url, init = {}) => {
        const method = init.method || 'GET';
        fetched.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
        const key = Object.keys(routes).find((k) => `${method} ${url}`.startsWith(k));
        if (!key) return { ok: false, status: 404, json: async () => ({ ok: false, error: 'no route in the test' }) };
        const out = await (typeof routes[key] === 'function' ? routes[key](url, init) : routes[key]);
        const { status = 200, ...body } = out;
        return { ok: status < 400, status, json: async () => body };
    };
    const intervals = [];
    const timeouts = [];
    const CFDialog = dialogStandIn(), confirms = CFDialog.asked;
    const context = vm.createContext({
        window, document, CFDialog, fetch: fetchStub, location: { reload() {} },
        setInterval: (fn, ms) => { const t = { fn, ms, live: true }; intervals.push(t); return t; },
        clearInterval: (t) => { if (t) t.live = false; },
        setTimeout: (fn) => { timeouts.push(fn); return timeouts.length; },
        clearTimeout: () => {},
    });
    new vm.Script(SCRIPT, { filename: 'stream-bot-community.js' }).runInContext(context);
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
    await settle();
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => [...document.querySelectorAll(s)];
    const byLabel = (label) => $$('button').find((b) => b.getAttribute('aria-label') === label) || null;
    const byText = (text) => $$('button').find((b) => b.textContent.trim() === text) || null;
    const click = (el) => el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    const submit = (el) => el.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    const change = (el) => el.dispatchEvent(new window.Event('change', { bubbles: true }));
    const setVisible = (v) => { visibility = v; document.dispatchEvent(new window.Event('visibilitychange')); };
    const tick = async () => { for (const t of intervals.filter((x) => x.live)) t.fn(); await settle(); };
    return { window, document, fetched, intervals, timeouts, confirms, settle, $, $$, byLabel, byText, click, submit, change, setVisible, tick };
}
const posts = (t) => t.fetched.filter((f) => f.method === 'POST' && f.url === `${API}/lineup`);
const ok = (live, extra = {}) => ({ ok: true, note: '', ...live, ...extra });
const names = (t, sel) => t.$$(`${sel} li`).map((li) => li.querySelector('.sbc-person-name')?.textContent);

test('lists: playing now and waiting, name then (Kick) then the note, every button labelled', async () => {
    const t = await boot({}, mkLive({ list: [who('Pip', 'kick', { note: 'Pip#2' }), who('Ann', 'youtube'), who('Bo')] }));
    assert.deepEqual(names(t, '#sbc-lineup-playing'), ['Maple']);
    assert.deepEqual(names(t, '#sbc-lineup-list'), ['Pip', 'Ann', 'Bo']);
    const [pip, ann] = t.$$('#sbc-lineup-list li');
    assert.match(pip.textContent, /^Pip \(Kick\)/);
    assert.equal(pip.querySelector('.sbc-note').textContent, 'Pip#2');
    assert.match(ann.textContent, /^Ann \(YouTube\)/);
    assert.match(t.$('#sbc-lineup-playing li').textContent, /^Maple, subscriber/);
    assert.equal(t.$('#sbc-lineup-playing li .sbc-note').textContent, 'Maple#1');
    assert.ok(!/\(Twitch\)/.test(t.$('#sbc-lineup-playing').textContent), 'Twitch is the default and is not spelled out');
    for (const l of ['Move Pip up', 'Move Pip down', 'Move Ann up', 'Move Ann down', 'Play now: Ann', 'Take out: Ann', 'Take out: Maple']) assert.ok(t.byLabel(l), l);
    assert.equal(t.byLabel('Move Pip up').disabled, true, 'the first cannot go up');
    assert.equal(t.byLabel('Move Bo down').disabled, true, 'the last cannot go down');
    assert.equal(t.byLabel('Move Ann up').disabled, false);
    assert.match(t.$('#sbc-lineup-state').textContent, /^Open, 1 playing, 3 waiting/);
    assert.equal(t.$('[data-lineup="open"]').hidden, true);
    assert.equal(t.$('[data-lineup="close"]').hidden, false);
});

test('up and down send the key and the current spot plus or minus one', async () => {
    const live = mkLive({ list: [who('A'), who('B'), who('C')] });
    const t = await boot({ [`POST ${API}/lineup`]: () => ok(live) }, live);
    t.click(t.byLabel('Move C up')); await t.settle();
    t.click(t.byLabel('Move A down')); await t.settle();
    t.click(t.byLabel('Move B up')); await t.settle();
    assert.deepEqual(posts(t).map((p) => p.body), [
        { action: 'move', key: 'twitch:c', spot: 2 },
        { action: 'move', key: 'twitch:a', spot: 2 },
        { action: 'move', key: 'twitch:b', spot: 1 },
    ]);
});

test('play now, take out, add by name: keys and text, never a list position', async () => {
    const live = mkLive({ list: [who('A'), who('B')] });
    const t = await boot({ [`POST ${API}/lineup`]: () => ok(live, { note: 'Done.' }) }, live);
    t.click(t.byLabel('Play now: B')); await t.settle();
    t.click(t.byLabel('Take out: A')); await t.settle();
    t.click(t.byLabel('Take out: Maple')); await t.settle();
    t.$('#sbc-add-name').value = '  Wren ';
    t.$('#sbc-add-note').value = 'Wren#7';
    t.submit(t.$('#sbc-add-form')); await t.settle();
    assert.deepEqual(posts(t).map((p) => p.body), [
        { action: 'play', key: 'twitch:b' },
        { action: 'remove', key: 'twitch:a' },
        { action: 'remove', key: 'twitch:maple' },
        { action: 'add', name: 'Wren', note: 'Wren#7' },
    ]);
    assert.ok(posts(t).every((p) => !('index' in p.body)));
    assert.equal(t.$('#sbc-add-name').value, '', 'the form is cleared after an add');
    assert.equal(t.$('#sbc-add-note').value, '');
});

test('add: nothing is sent without a name, and a refusal keeps what was typed', async () => {
    const t = await boot({ [`POST ${API}/lineup`]: () => ({ status: 400, ok: false, error: 'Type a name of 1 to 25 letters, numbers, spaces, _ . or -.', ...mkLive() }) });
    t.submit(t.$('#sbc-add-form')); await t.settle();
    assert.equal(posts(t).length, 0);
    t.$('#sbc-add-name').value = '???';
    t.submit(t.$('#sbc-add-form')); await t.settle();
    assert.equal(posts(t).length, 1);
    assert.equal(t.$('#sbc-add-name').value, '???');
    assert.match(t.$('#sbc-live-status').textContent, /Type a name of 1 to 25/);
});

test('next and rotate carry the playing token; a stale answer shows the fresh line-up with a plain note', async () => {
    const first = mkLive();
    const fresh = mkLive({ playing: [who('Zed')], list: [who('Pip', 'kick'), who('Yan')] });
    let n = 0;
    const t = await boot({ [`POST ${API}/lineup`]: () => (++n === 3 ? { status: 409, ok: false, error: 'The line-up changed. Here is the new one.', ...fresh } : ok(first, { note: 'Next group.' })) }, first);
    t.click(t.$('[data-lineup="next"]')); await t.settle();
    t.click(t.$('[data-lineup="rotate"]')); await t.settle();
    assert.deepEqual(posts(t).map((p) => p.body), [{ action: 'next', expect: 'twitch:maple' }, { action: 'rotate', expect: 'twitch:maple' }]);
    assert.equal(t.$('#sbc-live-status').textContent, 'Next group.');
    t.click(t.$('[data-lineup="next"]')); await t.settle();
    assert.deepEqual(posts(t)[2].body, { action: 'next', expect: 'twitch:maple' });
    assert.deepEqual(names(t, '#sbc-lineup-playing'), ['Zed'], 'the fresh state is shown');
    assert.deepEqual(names(t, '#sbc-lineup-list'), ['Pip', 'Yan']);
    assert.match(t.$('#sbc-live-status').textContent, /^The line-up changed, here it is again\./);
    t.click(t.$('[data-lineup="next"]')); await t.settle();
    assert.equal(posts(t)[3].body.expect, 'twitch:zed', 'after the refresh the new token is sent');
});

test('open, close and empty it keep working; empty it asks first', async () => {
    const t = await boot({ [`POST ${API}/lineup`]: () => ok(mkLive()) });
    t.click(t.$('[data-lineup="close"]')); await t.settle();
    t.click(t.$('[data-lineup="clear"]')); await t.settle();
    assert.deepEqual(posts(t).map((p) => p.body), [{ action: 'close' }, { action: 'clear' }]);
    assert.equal(t.confirms.length, 1);
});

test('buttons are off while a request runs, so a double click sends one request', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const t = await boot({ [`POST ${API}/lineup`]: async () => { await gate; return ok(mkLive({ list: [who('A'), who('B')] })); } }, mkLive({ list: [who('A'), who('B')] }));
    const play = t.byLabel('Play now: A');
    t.click(play); t.click(play); t.click(t.byLabel('Take out: B'));
    await t.settle();
    assert.equal(posts(t).length, 1, 'one request');
    assert.equal(t.byLabel('Play now: A').disabled, true);
    assert.equal(t.$('[data-lineup="next"]').disabled, true);
    assert.equal(t.$('#sbc-add-go').disabled, true);
    release(); await t.settle();
    assert.equal(t.byLabel('Play now: A').disabled, false);
    assert.equal(t.$('[data-lineup="next"]').disabled, false);
});

test('polling: /live every 10 seconds, only while the tab is visible, never over a running request', async () => {
    let live = mkLive();
    const t = await boot({ [`GET ${API}/live`]: () => ok(live) }, live);
    const polls = () => t.fetched.filter((f) => f.url === `${API}/live`).length;
    assert.equal(t.intervals.length, 1);
    assert.equal(t.intervals[0].ms, 10000);
    await t.tick();
    assert.equal(polls(), 1);
    live = mkLive({ list: [who('Pip', 'kick'), who('Late')] });
    await t.tick();
    assert.deepEqual(names(t, '#sbc-lineup-list'), ['Pip', 'Late'], 'a poll shows what changed in chat');
    t.setVisible('hidden');
    assert.equal(t.intervals.filter((i) => i.live).length, 0, 'the timer is stopped while the tab is hidden');
    await t.tick();
    assert.equal(polls(), 2, 'nothing fetched while hidden');
    t.setVisible('visible'); await t.settle();
    assert.equal(polls(), 3, 'one catch-up poll when the tab comes back');
    assert.equal(t.intervals.filter((i) => i.live).length, 1);
});

test('polling skips while an action runs, and a late poll never overwrites a newer answer', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const after = mkLive({ list: [who('A'), who('B')] });
    const t = await boot({
        [`POST ${API}/lineup`]: async () => { await gate; return ok(after); },
        [`GET ${API}/live`]: () => ok(mkLive({ list: [who('Old')] })),
    }, mkLive({ list: [who('A')] }));
    t.click(t.byLabel('Play now: A')); await t.settle();
    await t.tick();
    assert.equal(t.fetched.filter((f) => f.url === `${API}/live`).length, 0, 'no poll while the action runs');
    release(); await t.settle();
    assert.deepEqual(names(t, '#sbc-lineup-list'), ['A', 'B']);
});

test('the keyboard keeps its place: after a move the same person has the focus again', async () => {
    const t = await boot({ [`POST ${API}/lineup`]: () => ok(mkLive({ list: [who('A'), who('C'), who('B'), who('D')] })) }, mkLive({ list: [who('A'), who('B'), who('C'), who('D')] }));
    const focused = [];
    t.window.HTMLElement.prototype.focus = function focus() { focused.push(this.getAttribute('aria-label')); };
    t.click(t.byLabel('Move C up')); await t.settle();
    assert.deepEqual(names(t, '#sbc-lineup-list'), ['A', 'C', 'B', 'D'], 'the list was drawn again');
    assert.deepEqual(focused, ['Move C up'], 'back on the same button of the same person');
});

test('a person who reaches the top gets the focus on their next enabled button', async () => {
    const t = await boot({ [`POST ${API}/lineup`]: () => ok(mkLive({ list: [who('A'), who('B')] })) }, mkLive({ list: [who('B'), who('A')] }));
    const focused = [];
    t.window.HTMLElement.prototype.focus = function focus() { focused.push(this.getAttribute('aria-label')); };
    t.click(t.byLabel('Move A up')); await t.settle();
    assert.equal(t.byLabel('Move A up').disabled, true, 'first place: nowhere to go up');
    assert.deepEqual(focused, ['Move A down']);
});

test('the settings form sends the group size and the note switch with the line-up settings', async () => {
    const t = await boot({ [`POST ${API}/games`]: () => ({ ok: true, settings: {} }) });
    t.$('#sbc-lineup-size').value = '6';
    t.$('#sbc-lineup-note').checked = true;
    t.submit(t.$('#sbc-games')); await t.settle();
    const saved = t.fetched.find((f) => f.url === `${API}/games`);
    assert.equal(saved.body.lineup.liveSize, 6);
    assert.equal(saved.body.lineup.requireNote, true);
    assert.equal(typeof saved.body.lineup.max, 'number');
    assert.equal(typeof saved.body.lineup.subsFirst, 'boolean');
});

test('viewer names and notes are text, never markup', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const t = await boot({}, mkLive({ playing: [who(evil, 'twitch', { note: '<b>hi</b>' })], list: [] }));
    assert.equal(t.$$('#sbc-lineup-playing img').length, 0);
    assert.equal(t.$$('#sbc-lineup-playing b').length, 0);
    assert.equal(t.$('#sbc-lineup-playing .sbc-person-name').textContent, evil);
    assert.equal(t.$('#sbc-lineup-playing .sbc-note').textContent, '<b>hi</b>');
});

test('empty lists say so', async () => {
    const t = await boot({}, mkLive({ playing: [], list: [] }));
    assert.equal(t.$$('#sbc-lineup-playing li').length, 0);
    assert.equal(t.$('#sbc-playing-empty').hidden, false);
    assert.equal(t.$('#sbc-list-empty').hidden, false);
});

// ── the Discord panel ──
const G1 = '111111111111111111';
const C1 = '222222222222222222';
const C2 = '333333333333333333';
const guildsRoute = { [`GET /stream/bot/api/guilds/${G1}/channels`]: () => ({ ok: true, channels: [{ id: C1, name: 'general' }, { id: C2, name: 'line-up' }] }), 'GET /stream/bot/api/guilds': { ok: true, guilds: [{ id: G1, name: 'Maple Hollow' }] } };
const optionValues = (sel) => [...sel.querySelectorAll('option')].map((o) => o.getAttribute('value'));
const choose = (t, sel, value) => { for (const o of sel.querySelectorAll('option')) if (o.getAttribute('value') === value) o.selected = true; t.change(sel); };
const openPicker = async (t) => { const d = t.$('#sbc-panel-pick'); d.open = true; d.setAttribute('open', ''); d.dispatchEvent(new t.window.Event('toggle')); await t.settle(); };

test('panel: servers load on first open only, channels on a server change; post sends both ids', async () => {
    const posted = { guildId: G1, channelId: C2, status: 'ok', error: null, messageUrl: `https://discord.com/channels/${G1}/${C2}/444444444444444444`, editedAt: AT };
    const t = await boot({ ...guildsRoute, [`POST ${API}/lineup/panel`]: () => ({ ok: true, panel: posted }) });
    assert.equal(t.fetched.filter((f) => f.url.startsWith('/stream/bot/api/guilds')).length, 0, 'nothing loaded before the section is opened');
    assert.equal(t.$('#sbc-panel-post').disabled, true, 'post needs a server and a channel');
    await openPicker(t);
    await openPicker(t);
    assert.equal(t.fetched.filter((f) => f.url === '/stream/bot/api/guilds').length, 1, 'once');
    assert.deepEqual(optionValues(t.$('#sbc-panel-guild')), ['', G1]);
    choose(t, t.$('#sbc-panel-guild'), G1); await t.settle();
    assert.ok(t.fetched.some((f) => f.url === `/stream/bot/api/guilds/${G1}/channels`));
    assert.deepEqual(optionValues(t.$('#sbc-panel-channel')), ['', C1, C2]);
    choose(t, t.$('#sbc-panel-channel'), C2);
    assert.equal(t.$('#sbc-panel-post').disabled, false);
    t.click(t.$('#sbc-panel-post')); await t.settle();
    assert.deepEqual(t.fetched.find((f) => f.method === 'POST' && f.url === `${API}/lineup/panel`).body, { guildId: G1, channelId: C2 });
    assert.match(t.$('#sbc-panel-state').textContent, /The panel is posted/);
    const link = t.$('#sbc-panel-link');
    assert.equal(link.hidden, false);
    assert.equal(link.getAttribute('href'), posted.messageUrl);
    assert.equal(link.textContent, 'Open the message in Discord');
    assert.equal(t.$('#sbc-panel-remove').hidden, false);
});

test('panel: a refusal shows the API text and keeps the picker', async () => {
    const t = await boot({ ...guildsRoute, [`POST ${API}/lineup/panel`]: () => ({ status: 403, ok: false, error: 'Pick a Discord server you manage that CertiFried is in.' }) });
    await openPicker(t);
    choose(t, t.$('#sbc-panel-guild'), G1); await t.settle();
    choose(t, t.$('#sbc-panel-channel'), C1);
    t.click(t.$('#sbc-panel-post')); await t.settle();
    assert.equal(t.$('#sbc-panel-state').textContent, 'Pick a Discord server you manage that CertiFried is in.');
    assert.equal(t.$('#sbc-panel-post').disabled, false, 'it can be tried again');
});

test('panel: remove asks first, then calls DELETE and shows that there is no panel', async () => {
    const live = mkLive({ panel: { guildId: G1, channelId: C1, status: 'ok', error: null, messageUrl: null, editedAt: AT } });
    const t = await boot({ [`DELETE ${API}/lineup/panel`]: () => ({ ok: true, panel: null }) }, live);
    assert.equal(t.$('#sbc-panel-remove').hidden, false);
    assert.equal(t.$('#sbc-panel-link').hidden, true, 'no link without a message address');
    t.click(t.$('#sbc-panel-remove')); await t.settle();
    assert.equal(t.confirms.length, 1);
    assert.ok(t.fetched.some((f) => f.method === 'DELETE' && f.url === `${API}/lineup/panel`));
    assert.match(t.$('#sbc-panel-state').textContent, /No panel is posted/);
    assert.equal(t.$('#sbc-panel-remove').hidden, true);
});

test('panel: every status has plain words; the API text is shown as it is', async () => {
    const row = (status, error) => mkLive({ panel: { guildId: G1, channelId: C1, status, error, messageUrl: null, editedAt: AT } });
    const cases = [
        ['ok', null, /posted and updates itself/],
        ['gone', 'The panel message was deleted in Discord.', /^The panel message was deleted in Discord\.$/],
        ['no_access', 'CertiFried cannot see or post in that channel.', /^CertiFried cannot see or post in that channel\.$/],
        ['no_bot', 'The bot that posted the panel is not running. If that bot was removed, post the panel again.', /^The bot that posted the panel is not running/],
        ['error', 'Discord did not accept the panel. Try again in a minute.', /^Discord did not accept the panel/],
        ['gone', null, /deleted in Discord/],
    ];
    for (const [status, error, want] of cases) {
        const t = await boot({}, row(status, error));
        assert.match(t.$('#sbc-panel-state').textContent, want, status);
        assert.equal(t.$('#sbc-panel-state').getAttribute('role'), 'status');
    }
});

test('panel: the poll keeps the status up to date', async () => {
    let live = mkLive({ panel: { guildId: G1, channelId: C1, status: 'ok', error: null, messageUrl: null, editedAt: AT } });
    const t = await boot({ [`GET ${API}/live`]: () => ok(live) }, live);
    assert.match(t.$('#sbc-panel-state').textContent, /posted/);
    live = mkLive({ panel: { guildId: G1, channelId: C1, status: 'no_access', error: 'CertiFried cannot see or post in that channel.', messageUrl: null, editedAt: AT } });
    await t.tick();
    assert.match(t.$('#sbc-panel-state').textContent, /cannot see or post/);
});

test('polling: a 401 stops it for good with the signed-out words; the tab coming back does not restart it', async () => {
    const t = await boot({ [`GET ${API}/live`]: () => ({ status: 401, ok: false }) });
    await t.tick();
    assert.match(t.$('#sbc-live-status').textContent, /You are signed out/);
    assert.equal(t.intervals.filter((i) => i.live).length, 0, 'the timer is stopped');
    t.setVisible('hidden'); t.setVisible('visible'); await t.settle();
    await t.tick();
    assert.equal(t.fetched.filter((f) => f.url === `${API}/live`).length, 1, 'no further requests');
    assert.equal(t.intervals.filter((i) => i.live).length, 0);
});

test('polling: failures (network, 429, 5xx) double the wait up to a minute; a success brings it back to 10 seconds', async () => {
    let status = 503;
    const t = await boot({ [`GET ${API}/live`]: () => (status === 200 ? ok(mkLive()) : { status, ok: false, error: 'x' }) });
    const polls = () => t.fetched.filter((f) => f.url === `${API}/live`).length;
    const ticksUntilNextPoll = async () => { const before = polls(); let n = 0; while (polls() === before && n < 20) { await t.tick(); n++; } return n; };
    assert.equal(await ticksUntilNextPoll(), 1);   // fails: wait 20 s
    assert.equal(await ticksUntilNextPoll(), 2);   // fails: wait 40 s
    assert.equal(await ticksUntilNextPoll(), 4);   // fails: wait 60 s
    assert.equal(await ticksUntilNextPoll(), 6);   // capped at a minute
    status = 429;
    assert.equal(await ticksUntilNextPoll(), 6);
    status = 200;
    assert.equal(await ticksUntilNextPoll(), 6);   // this one succeeds
    assert.equal(await ticksUntilNextPoll(), 1, 'back to every 10 seconds');
    assert.equal(t.intervals.filter((i) => i.live).length, 1, 'still running');
});

test('panel: a poll never overwrites Posting… or a failed post while that flow is open', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const live = mkLive({ panel: { guildId: G1, channelId: C1, status: 'ok', error: null, messageUrl: null, editedAt: AT } });
    const t = await boot({ ...guildsRoute, [`GET ${API}/live`]: () => ok(live), [`POST ${API}/lineup/panel`]: async () => { await gate; return { status: 403, ok: false, error: 'Pick a Discord server you manage that CertiFried is in.' }; } }, live);
    await openPicker(t);
    choose(t, t.$('#sbc-panel-guild'), G1); await t.settle();
    choose(t, t.$('#sbc-panel-channel'), C2);
    t.click(t.$('#sbc-panel-post')); await t.settle();
    assert.equal(t.$('#sbc-panel-state').textContent, 'Posting…');
    await t.tick();
    assert.equal(t.$('#sbc-panel-state').textContent, 'Posting…', 'the poll leaves it alone');
    release(); await t.settle();
    assert.match(t.$('#sbc-panel-state').textContent, /^Pick a Discord server/);
    await t.tick();
    assert.match(t.$('#sbc-panel-state').textContent, /^Pick a Discord server/, 'nor the failure');
});

test('panel: a failed channel load is not overwritten by a poll', async () => {
    const live = mkLive({ panel: null });
    const t = await boot({ [`GET /stream/bot/api/guilds/${G1}/channels`]: () => ({ status: 500, ok: false, error: 'Could not read the channels.' }), 'GET /stream/bot/api/guilds': { ok: true, guilds: [{ id: G1, name: 'Maple Hollow' }] }, [`GET ${API}/live`]: () => ok(live) }, live);
    await openPicker(t);
    choose(t, t.$('#sbc-panel-guild'), G1); await t.settle();
    assert.equal(t.$('#sbc-panel-state').textContent, 'Could not read the channels.');
    await t.tick();
    assert.equal(t.$('#sbc-panel-state').textContent, 'Could not read the channels.');
});

test('panel: 429 and 503 have plain words (the server text for 503 when there is one)', async () => {
    for (const [status, body, want] of [
        [429, { error: 'Too many changes to the panel. Wait a minute.' }, 'Too many changes in a minute. Wait a moment and try again.'],
        [503, {}, 'The panel is not available right now. Try again in a minute.'],
        [503, { error: 'This starts after the next CertiFried update.' }, 'This starts after the next CertiFried update.'],
    ]) {
        const t = await boot({ ...guildsRoute, [`POST ${API}/lineup/panel`]: () => ({ status, ok: false, ...body }) });
        await openPicker(t);
        choose(t, t.$('#sbc-panel-guild'), G1); await t.settle();
        choose(t, t.$('#sbc-panel-channel'), C1);
        t.click(t.$('#sbc-panel-post')); await t.settle();
        assert.equal(t.$('#sbc-panel-state').textContent, want, String(status));
    }
});

test('the script has no way to build markup from text', () => {
    assert.doesNotMatch(SCRIPT, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});
