/*
 * "Tell me next time" on the website (core/go-live-pings.js): the server's switch on the Live alert style page, a member's own list on
 * the settings page and /privacy/me, and what happens to the choices of somebody who leaves the server.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';
import express from 'express';
import { Collection } from 'discord.js';
import { parseHTML } from 'linkedom';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { _resetForTest } from '../core/go-live-pings.js';
import { DELETE_PLAN } from '../core/privacy-tables.js';
import { THEMES, LAYOUTS, STYLES } from '../core/user-preferences.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), views = path.join(root, 'dashboard/views');
const G1 = '100000000000000001', G2 = '100000000000000002', ME = '100000000000000031', OTHER = '100000000000000032';
const CHOICES = [
    { guildId: G1, guildName: 'Chess <club>', streamerId: '7', name: 'big_bad_wolf', platform: 'Twitch', on: true },
    { guildId: G2, guildName: 'Book club', streamerId: '8', name: 'zoe', platform: 'Kick', on: false },
];

const render = (view, locals) => ejs.render(fs.readFileSync(path.join(views, `${view}.ejs`), 'utf8'), locals, { filename: path.join(views, `${view}.ejs`), views: [views] });
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

/** A page with its own scripts running. `api`: { 'GET /address': answer }. */
async function open(html, api = {}) {
    const { window, document } = parseHTML(html.startsWith('<!') || html.startsWith('<html') ? html : `<html><head></head><body>${html}</body></html>`);
    const calls = [];
    const fetchStub = async (url, o = {}) => {
        const key = `${o.method || 'GET'} ${url}`;
        calls.push([key, o.body ? JSON.parse(o.body) : null]);
        const { status = key in api ? 200 : 404, ...body } = api[key] || {};
        return { ok: status < 400, status, json: async () => structuredClone(body) };
    };
    const store = { getItem: () => null, setItem() {}, removeItem() {} };
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', { configurable: true, get() { return this.hasAttribute('checked'); }, set(v) { this.toggleAttribute('checked', !!v); } });
    const context = vm.createContext({ window, document, fetch: fetchStub, localStorage: store, sessionStorage: store, console, setTimeout: () => 0, clearTimeout: () => {}, location: { reload() {} }, MutationObserver: class { observe() {} disconnect() {} }, getComputedStyle: () => ({ getPropertyValue: () => '' }), requestAnimationFrame: () => 0 });
    window.matchMedia = undefined;
    for (const s of document.querySelectorAll('script:not([src])')) if (/data-go-live|cfk-tell-me/.test(s.textContent)) vm.runInContext(s.textContent, context);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await settle();
    return { document, calls, $: (id) => document.getElementById(id),
        fire: async (node, type) => { node.dispatchEvent(new window.Event(type, { bubbles: true })); await settle(); } };
}

const settingsPage = (goLiveChoices) => render('settings-tailwind', { user: { id: ME, username: 'juniper', avatar: null }, themes: THEMES, layouts: LAYOUTS, styles: STYLES, densities: [], sections: [], uiStyle: 'compact', csrfToken: 'tok', goLiveChoices });
const section = (html) => html.match(/<section class="settings-section" id="go-live-mentions"[\s\S]*?<\/section>/)[0];

test('a member\'s settings page lists the streamers they chose, and each can be stopped there', async () => {
    const html = settingsPage(CHOICES);
    assert.doesNotMatch(section(html), /undefined|<club>/);
    const p = await open(html, { [`DELETE /api/me/go-live-pings/${G1}/7`]: { success: true }, [`DELETE /api/me/go-live-pings/${G2}/8`]: { status: 500, error: 'That could not be saved.' } });
    const rows = () => [...p.document.querySelectorAll('[data-go-live]')], text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
    assert.deepEqual(rows().map((r) => text(r.querySelector('.setting-desc'))), ['Twitch · Chess <club>', 'Kick · Book club · switched off by this server at the moment']);
    const [first, second] = [...p.document.querySelectorAll('[data-go-live-remove]')];
    assert.equal(first.getAttribute('aria-label'), 'Stop mentioning me for big_bad_wolf in Chess <club>');
    assert.ok(p.$('goLiveNone').hasAttribute('hidden'));
    await p.fire(second, 'click');
    assert.deepEqual([rows().length, second.disabled, p.$('toast').textContent], [2, false, 'Could not save: That could not be saved.']);
    await p.fire(first, 'click');
    assert.deepEqual([rows().length, p.$('toast').textContent], [1, 'You will not be mentioned for big_bad_wolf any more']);
});

test('nothing chosen, and choices that cannot be read, are said in words', () => {
    assert.match(section(settingsPage([])), /id="goLiveNone">.*You have not chosen any streamer\./s);
    assert.match(section(settingsPage(null)), /could not be loaded/);
    assert.match(section(settingsPage(undefined)), /could not be loaded/);
});

test('/privacy/me shows the same list, and /privacy delete removes it', () => {
    assert.ok(DELETE_PLAN.some((s) => s.table === 'go_live_pings' && s.column === 'user_id'));
    const page = (goLive) => render('privacy-me', { signedIn: true, user: null, status: { messageLogging: 'keep', leaderboards: 'show', lastExport: null, lastDelete: null, goLive }, kept: [], csrfToken: 't', message: null, error: null, deletedRows: null });
    assert.match(page(CHOICES), /<li><strong>big_bad_wolf<\/strong> \(Twitch\) in Chess &lt;club&gt;<\/li>/);
    assert.match(page([]), /None\. You choose them with the button/);
    assert.match(page(undefined), /None\. You choose them/);
});

// ── the switch for staff ────────────────────────────────────────────────────────────────────────

const styleCard = () => render('partials/manage/live-style', { guild: { id: G1, name: 'Chess club' }, csrfToken: 't' });
const API = `/api/guilds/${G1}/live-style`;
const answer = (tellMe) => ({ [`GET ${API}`]: { tellMe, defaultStyle: 'platform_native', styles: [{ value: 'platform_native', label: 'Platform preview' }], current: { guild: null, channel: {}, streamer: {} }, channels: [], streamers: [] } });

test('Live alert style has the switch, says how many use it, and puts it back when saving fails', async () => {
    const p = await open(styleCard(), { ...answer({ on: false, members: 12, streamers: 1 }), [`POST ${API}/tell-me`]: { success: true, on: true } });
    const box = p.$('cfk-tell-me');
    assert.ok(p.document.querySelector('label[for="cfk-tell-me"]') && !p.$('cfk-tell-me-row').hidden && !box.checked);
    assert.equal(p.$('cfk-tell-me-use').textContent, '12 members chose 1 streamer. The choices are kept while the button is off.');
    box.checked = true;
    await p.fire(box, 'change');
    assert.deepEqual([p.calls.at(-1), box.checked, p.$('cfk-tell-me-use').textContent], [[`POST ${API}/tell-me`, { on: true }], true, '12 members chose 1 streamer.']);

    const broken = await open(styleCard(), { ...answer({ on: false, members: 0, streamers: 0 }), [`POST ${API}/tell-me`]: { status: 500, error: 'That could not be saved. Try again in a minute.' } });
    broken.$('cfk-tell-me').checked = true;
    await broken.fire(broken.$('cfk-tell-me'), 'change');
    assert.deepEqual([broken.$('cfk-tell-me').checked, broken.$('cfk-tell-me-use').textContent], [false, '']);
    assert.match(broken.document.body.textContent, /That could not be saved\. Try again in a minute\./);

    const before = await open(styleCard(), answer(null));
    assert.ok(before.$('cfk-tell-me-row').hidden, 'before the migration there is nothing to switch');
});

function database() {
    const db = miniDb({
        guilds: [{ guild_id: G1, guild_name: 'Chess club', go_live_tell_me: 0 }], streamers: [{ streamer_id: 7, username: 'big_bad_wolf', platform: 'twitch' }],
        go_live_pings: [[G1, ME], [G1, OTHER], [G2, ME]].map(([guild_id, user_id]) => ({ guild_id, streamer_id: 7, user_id })), subscriptions: [], twitch_role_sync_config: [],
    }, { keys: { guilds: ['guild_id'] } });
    db.on(/COUNT\(DISTINCT user_id\)/, () => [{ members: 2, streamers: 1 }]).on(/stream_render_style|live_announcements|FROM subscriptions/, () => []);
    pool.execute = db.execute; pool.query = db.query;
    _resetForTest();
    return db;
}
async function site(mount, router) {
    const app = express();
    app.use(express.json(), (req, res, next) => { req.user = { id: ME }; next(); });
    app.use(mount, router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const go = async (method, url, body) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        return [res.status, await res.json()];
    };
    return { go, close: () => server.close() };
}

test('the switch is saved for the server, and only true or false is accepted', async () => {
    const db = database();
    const { default: router } = await import('../dashboard/routes/api/features/live-style.js');
    const s = await site('/api/guilds/:guildId/live-style', router);
    try {
        assert.deepEqual((await s.go('GET', API))[1].tellMe, { on: false, members: 2, streamers: 1 });
        assert.deepEqual(await s.go('POST', `${API}/tell-me`, { on: 'yes' }), [400, { error: 'on must be true or false.' }]);
        assert.deepEqual(await s.go('POST', `${API}/tell-me`, { on: true }), [200, { success: true, on: true }]);
        assert.equal(db.tables.guilds[0].go_live_tell_me, 1);
    } finally { s.close(); }
});

test('everybody reads and removes their own choices, nobody else\'s', async () => {
    const db = database();
    const { default: router } = await import('../dashboard/routes/api/me/go-live-pings.js');
    const s = await site('/api/me/go-live-pings', router);
    try {
        assert.deepEqual((await s.go('GET', '/api/me/go-live-pings'))[1].choices.map((c) => c.guildId), [G1, G2]);
        assert.equal((await s.go('DELETE', `/api/me/go-live-pings/${G1}/7`))[0], 200);
        assert.deepEqual(db.tables.go_live_pings.map((r) => [r.guild_id, r.user_id]), [[G1, OTHER], [G2, ME]]);
        assert.equal((await s.go('DELETE', '/api/me/go-live-pings/x/7'))[0], 400);
        assert.equal((await s.go('DELETE', `/api/me/go-live-pings/${G1}/7%20OR%201`))[0], 400);
    } finally { s.close(); }
});

test('somebody who leaves the server is not mentioned there any more', async () => {
    const db = database();
    db.on(/^(?!.*go_live_pings)/, () => []);
    const { default: event } = await import('../events/guildMemberRemove.js');
    const guild = { id: G1, name: 'Chess club', members: { cache: new Map(), me: null }, channels: { cache: new Map() }, fetchAuditLogs: async () => ({ entries: new Collection() }) };
    await event.execute({ id: ME, guild, client: { user: { id: '100000000000000901' }, guilds: { cache: new Map() } }, roles: { cache: new Map() }, user: { id: ME, username: 'juniper', tag: 'juniper', bot: false, displayAvatarURL: () => '' }, displayName: 'juniper', joinedAt: new Date(), joinedTimestamp: Date.now() });
    assert.deepEqual(db.tables.go_live_pings.map((r) => [r.guild_id, r.user_id]), [[G1, OTHER], [G2, ME]]);
});
