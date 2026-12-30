/*
 * "Discord features" (partials/manage/discord-native.ejs) is a page of the dashboard like the others, and what a server does not have
 * yet (Community, a permission of the bot) is a note that says where to switch it on, not a red error.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { featureChannels } from '../dashboard/services/discord-features.js';
import { managePathTarget } from '../dashboard/middleware/not-found.js';
import { buildManageNav } from '../core/manage-nav.js';
import welcomeScreen from '../dashboard/routes/api/features/welcome-screen.js';
import onboarding from '../dashboard/routes/api/features/onboarding.js';

const root = path.join(import.meta.dirname, '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views });
const G = '100000000000000001';
const channels = [{ id: '100000000000000011', name: 'general', kind: 'text', parent: 'Town' }, { id: '100000000000000012', name: 'help', kind: 'forum', parent: null }, { id: '100000000000000013', name: 'Lounge', kind: 'voice', parent: null }];
const render = (locals = {}) => engine.renderFile(path.join(views, 'partials/manage/discord-native.ejs'), { guild: { id: G, name: 'Maple Hollow', features: [] }, channels, user: { isSuperAdmin: false }, pageTitle: 'Discord features', ...locals });

/** The page in a small DOM, its script running, with answers: { 'welcome-screen': [status, body] }. */
async function open(answers, { query = '', ...locals } = {}) {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML(`<html><body>${render(locals)}</body></html>`);
    const asked = [], toasts = [];
    let href = `https://example.test/manage/${G}?page=discord-native${query}`;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const context = {
        document, URL, URLSearchParams, FormData, Set, Object, Array, Number, String, Date, Math, JSON, Promise, Error, console, setTimeout,
        window: { get location() { return new URL(href); }, showToast: (text, type) => toasts.push([type, text]), CFFields: null, CFPicker: null },
        history: { replaceState: (_s, _t, url) => { href = String(url); } },
        fetch: async (url, opts) => {
            asked.push([opts.method, url]);
            const [status, body] = answers[url.split('/').pop()] || [500, { error: 'nothing here' }];
            return { ok: status < 300, status, json: async () => body };
        },
    };
    context.HTMLSelectElement = window.HTMLSelectElement;
    vm.runInNewContext(document.querySelector('script').textContent, context);
    await tick(); await tick();
    return { document, asked, toasts, href: () => href, click: async (sel) => { document.querySelector(sel).dispatchEvent(new window.Event('click', { bubbles: true })); await tick(); await tick(); } };
}
/** What somebody reads, with a space between neighbouring elements. */
const text = (el) => { const parts = []; const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 3) parts.push(c.textContent); else walk(c); } }; walk(el); return parts.map((t) => t.trim()).filter(Boolean).join(' '); };

test('it is in the menu under its own name, and the old address opens it with the tab', () => {
    const setup = buildManageNav({}).find((s) => s.key === 'setup');
    assert.equal(setup.items.find((i) => i.page === 'discord-native').title, 'Discord features');
    assert.equal(managePathTarget(`/manage/${G}/discord-native`, '?tab=events', new Set(['discord-native'])), `/manage/${G}?page=discord-native&tab=events`);
    assert.ok(!fs.existsSync(path.join(views, 'discord-native.ejs')), 'no page of its own outside the dashboard');
    for (const v of ['manage-tailwind']) assert.match(fs.readFileSync(path.join(views, `${v}.ejs`), 'utf8'), /'discord-native': \{ partial: 'discord-native', data: \{ guild, channels: locals\.discordFeatureChannels \|\| \[\] \} \}/, v);
});

test('title, tabs and labels; app emojis for super admins only', () => {
    const html = render();
    assert.match(html, /<h1>Discord features<\/h1>/);
    assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/g, ''), /undefined|<html|app-emojis/);
    assert.deepEqual([...html.matchAll(/role="tab" id="tab-([\w-]+)"/g)].map((m) => m[1]), ['welcome-screen', 'onboarding', 'soundboard', 'events']);
    assert.match(render({ user: { isSuperAdmin: true } }), /role="tab" id="tab-app-emojis"/);
    for (const [, id] of html.matchAll(/<(?:input|select|textarea)[^>]* id="([\w-]+)"/g)) assert.ok(new RegExp(`for="${id}"|id="${id}"[^>]*aria-label=`).test(html), `${id} has a label`);
    for (const form of html.match(/<form[^>]*>/g)) assert.match(form, /data-no-savebar/, 'each has its own button');
});

test('without Community: a note with the way to it, on both tabs', async () => {
    const no = [409, { needs: 'community', error: 'x' }];
    const page = await open({ 'welcome-screen': no, onboarding: no });
    const ws = page.document.getElementById('ws-body');
    assert.match(text(ws), /^Discord has a welcome screen only in Community servers\. To switch Community on, open Server Settings in Discord and choose Enable Community\./);
    assert.ok(ws.querySelector('.cf-notice.is-info') && !ws.querySelector('.cf-state--error'));
    await page.click('#tab-onboarding');
    assert.match(text(page.document.getElementById('ob-body')), /^Discord has onboarding only in Community servers\./);
    assert.equal(page.document.getElementById('panel-welcome-screen').hasAttribute('hidden'), true);
    assert.equal(page.href(), `https://example.test/manage/${G}?page=discord-native&tab=onboarding`, 'a reload opens the same tab of the same page');
});

test('?tab= opens that tab and asks only for it; a missing permission is a note, a failure an error', async () => {
    const page = await open({ 'scheduled-events': [403, { error: 'The bot cannot make events: its role needs Create Events.' }], 'discord-soundboard': [500, { error: 'Discord did not answer' }] }, { query: '&tab=events' });
    assert.deepEqual(page.asked, [['GET', `/api/guilds/${G}/scheduled-events`]]);
    const ev = page.document.getElementById('ev-body');
    assert.equal(text(ev), 'The bot cannot make events: its role needs Create Events.');
    assert.ok(ev.querySelector('.cf-notice.is-warn'));
    await page.click('#tab-soundboard');
    assert.match(text(page.document.getElementById('sb-body')), /^Could not load the soundboard Discord did not answer$/);
    assert.ok(page.document.querySelector('#sb-body .cf-state--error'));
});

test('a list that can be read but not changed shows both', async () => {
    const page = await open({ 'discord-soundboard': [200, { missing: 'The bot cannot add sounds.', sounds: [{ id: '5', name: 'airhorn', volume: 1 }] }] }, { query: '&tab=soundboard' });
    assert.equal(text(page.document.getElementById('sb-permission-hint')), 'The bot cannot add sounds.');
    assert.equal(page.document.getElementById('sb-permission-hint').hidden, false);
    assert.match(text(page.document.getElementById('sb-body')), /airhorn · volume 100%/);
});

test('with Community the welcome screen can be edited, with the channels in their order', async () => {
    const page = await open({ 'welcome-screen': [200, { welcomeScreen: { enabled: true, description: 'Hello', channels: [{ channelId: channels[1].id, description: 'Ask here' }] } }] }, { guild: { id: G, name: 'Maple Hollow', features: ['COMMUNITY'] } });
    const ws = page.document.getElementById('ws-body');
    assert.equal(ws.querySelector('#ws-desc').value, 'Hello');
    assert.deepEqual([...ws.querySelectorAll('.dn-feat option')].map(text), ['Choose a channel', '#general · Town', '#help']);
});

test('the channel list: Discord\'s order, only the kinds the page uses', async () => {
    const parent = { name: 'Town', rawPosition: 4 };
    const list = [{ id: '3', type: 2, name: 'Lounge', rawPosition: 0, parent }, { id: '1', type: 0, name: 'rules', rawPosition: 9 }, { id: '4', type: 4, name: 'Town', rawPosition: 4 }, { id: '2', type: 15, name: 'help', rawPosition: 1, parent }, { id: '5', type: 13, name: 'Stage', rawPosition: 2, parent }];
    assert.deepEqual((await featureChannels({ channels: { cache: new Map(list.map((c) => [c.id, c])) } })).map((c) => [c.id, c.kind, c.parent]), [['1', 'text', null], ['3', 'voice', 'Town'], ['2', 'forum', 'Town'], ['5', 'stage', 'Town']]);
    assert.deepEqual(await featureChannels(null), []);
});

test('the addresses: no Community is 409 with needs, for reading and for saving; nothing is asked of Discord', async (t) => {
    const calls = [];
    const guild = { features: [], members: { me: { permissions: new PermissionsBitField([P.ManageGuild]) } },
        fetchWelcomeScreen: async () => { calls.push('ws'); return { description: 'Hi', welcomeChannels: [] }; }, fetchOnboarding: async () => { calls.push('ob'); return { enabled: false, mode: 0, prompts: [], defaultChannels: [] }; } };
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.guildObject = guild; next(); });
    app.use('/ws', welcomeScreen); app.use('/ob', onboarding);
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
    const ask = async (p, method = 'GET') => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{"enabled":true}' }); return [r.status, await r.json()]; };
    for (const p of ['/ws', '/ob']) for (const m of ['GET', 'PATCH']) { const [code, body] = await ask(p, m); assert.deepEqual([code, body.needs], [409, 'community'], `${m} ${p}`); }
    assert.deepEqual(calls, []);
    guild.features = ['COMMUNITY'];
    assert.equal((await ask('/ws'))[1].welcomeScreen.description, 'Hi');
    assert.equal((await ask('/ob'))[1].onboarding.enabled, false);
    guild.members.me.permissions = new PermissionsBitField([]);
    assert.match((await ask('/ob'))[1].error, /its role needs Manage Server/);
});
