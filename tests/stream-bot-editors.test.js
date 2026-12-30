/*
 * Helpers a streamer lets into parts of their stream bot (core/stream-bot/activity/editors.js). While someone works on another
 * streamer's channel, an address about a channel is that streamer's or it is refused: nothing they do can land in their own.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
process.env.BOT_ENCRYPTION_KEY ||= 'cd'.repeat(32);
const { EDITOR_AREAS, AREA_KEYS, areaOfPath, channelAddress, cleanAreas, editorMiddleware } = await import('../core/stream-bot/activity/editors.js');
const { actorFromRequest } = await import('../core/stream-bot/activity/log.js');
const { CHANNEL_MENU } = await import('../core/site-places.js');
const { createWaveHRouter } = await import('../dashboard/routes/studio-web-wave-h.js');
const { serversFor } = await import('../dashboard/routes/stream-bot.js');
const { forEditor, fromEditor, notForEditor } = await import('../core/stream-bot/activity/editor-view.js');
const { createAutomationToolsRouter } = await import('../dashboard/routes/stream-bot-automation-tools.js');
const { studioPage, renderView } = await import('./fixtures/studio-page.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const js = (f) => read(`dashboard/public/js/${f}`);
const between = (s, a, b) => { const i = s.indexOf(a); const j = s.indexOf(b, i); assert.ok(i > 0 && j > i, `${a} … ${b}`); return s.slice(i, j); };

/** Every page that can be shared, and the scripts that run on it. */
const SCRIPTS = {
    '/studio/web/commands': () => js('studio-web/commands.js') + js('studio-web/commands-own.js'),
    '/stream/bot/commands': () => '',   // leads to Studio Web > Commands
    '/stream/bot/timers': () => js('stream-bot-timers.js') + js('studio-web/timers.js'),
    '/studio/web/timers': () => '',   // leads to the Timers page
    '/studio/web/filters': () => js('studio-web/filters.js'),
    '/studio/web/moderation': () => js('studio-web/moderation.js'),
    '/studio/web/mod-settings': () => js('studio-web/mod-settings.js'),
    '/studio/web/chat-history': () => js('studio-web/chat-history.js'),
    '/studio/web/tester': () => js('studio-web/tester.js'),
    '/studio/web/rewards': () => js('studio-web/rewards.js'),
    '/stream/bot/automations': () => between(js('stream-bot.js'), '// ── automations list', '// ── connections'),
    '/stream/bot/runs': () => '',   // rendered whole by the server
    '/studio/web/giveaways': () => js('studio-web/giveaways.js') + js('studio-web/giveaway-prizes.js'),
};

test('every address a shared page asks for belongs to the part that shares the page', () => {
    const pages = AREA_KEYS.flatMap((k) => EDITOR_AREAS[k].pages);
    assert.deepEqual([...pages].sort(), Object.keys(SCRIPTS).sort(), 'a page added to a part needs its scripts listed here');
    let asked = 0;
    for (const k of AREA_KEYS) {
        for (const page of EDITOR_AREAS[k].pages) {
            assert.equal(areaOfPath(page), k, page);
            const urls = new Set([...SCRIPTS[page]().matchAll(/['"`](\/stream\/bot\/api\/[^'"`?\s]+)/g)].map((m) => m[1]));
            for (const u of urls) { asked++; assert.equal(areaOfPath(u), k, `${page} asks for ${u}`); }
        }
    }
    assert.ok(asked > 40, `${asked} addresses checked`);
    assert.deepEqual(cleanAreas(['commands', 'nope', 'timers', 'commands']), ['commands', 'timers']);
});

function visit(p, { areas = ['commands'], method = 'GET', session = { cfEditFor: { profileId: 7 }, csrfToken: 'old' }, store = null, query = {} } = {}) {
    const grant = areas && { areas, ownerId: '1', ownerName: 'Maple' };
    const mw = editorMiddleware({ storeP: async () => store || { grantFor: async (pid, uid) => (pid === 7 && uid === '9' ? grant : null) } });
    const req = { path: p, method, query, session, user: { id: '9', username: 'rowan', guilds: [{ id: '100000000000000001', name: 'Rowan\'s own server', owner: true }] } };
    return new Promise((resolve) => {
        const out = { req, passed: false, status: 200, body: null, view: null, session };
        const res = { locals: {}, setHeader() {}, status(s) { out.status = s; return res; }, json(b) { out.body = b; resolve(out); }, render(v, l) { out.view = v; out.locals = l; resolve(out); } };
        out.res = res;
        mw(req, res, () => { out.passed = true; resolve(out); });
    });
}

test('a shared part runs as the streamer, signed with the helper\'s name, and without the helper\'s own servers', async () => {
    for (const p of ['/studio/web/commands', '/stream/bot/api/basics/public-page', '/stream/bot/api/basics/shoutouts', '/stream/bot/api/basics/commands/twitch/900000001/responders', '/Stream/Bot/API/Commands/4/hug/']) {
        const r = await visit(p, { method: p.includes('switch') ? 'POST' : 'GET' });
        assert.ok(r.passed, p);
        assert.equal(r.req.user.id, '1', `${p} runs as the streamer`);
        assert.deepEqual([r.req.user.username, r.req.user.guilds, r.req.cfEditor.by], ['rowan', [], { id: '9', name: 'rowan' }]);
        assert.equal(actorFromRequest(r.req).kind, 'editor');
        assert.equal(r.res.locals.cfEditing.inArea, true);
    }
    const mod = await visit('/stream/bot/api/chat/moderate', { areas: ['moderation'], method: 'POST' });
    assert.equal(mod.req.user.id, '1', 'Time out in the chat history acts on the streamer\'s chat');
});

test('anything else about a channel is refused, never done in the helper\'s own channel', async () => {
    const elsewhere = ['/stream/bot/api/timers', '/stream/bot/api/overlays/choices', '/stream/bot/api/settings', '/stream/bot/api/devices/token', '/stream/bot/api/basics/ads', '/stream/bot/api/permissions', '/STREAM/bot/api/timers/', '/stream/api/destinations'];
    for (const p of elsewhere) {
        for (const method of ['GET', 'PUT']) {
            const r = await visit(p, { method });
            assert.deepEqual([r.passed, r.status, r.req.user.id], [false, 403, '9'], `${method} ${p}`);
            assert.match(r.body.message, /^Maple has not shared this part with you, so nothing was done\./); assert.equal(r.body.error, r.body.message);
        }
    }
    for (const p of ['/stream/bot', '/stream/bot/connections', '/stream/bot/devices/link', '/studio/web', '/studio/web/live', '/stream', '/auth/twitch/streambot', '/auth/twitch/streambot/bot', '/auth/kick/streambot/bot', '/stream/bot/music/spotify/connect', '/stream/connect/youtube']) {
        const r = await visit(p);
        assert.deepEqual([r.passed, r.status, r.view], [false, 403, 'studio-web-not-shared'], p);
    }
    const html = renderView('studio-web-not-shared', (await visit('/stream/bot/connections')).locals);
    assert.match(html, /<h1[^>]*>This page is not shared with you<\/h1>/); assert.match(html, /href="\/studio\/web\/commands">Open</); assert.match(html, /href="\/studio\/web\/editors">Open Editors to switch back</);
});

test('addresses with their own key, the Editors page and the rest of the site work as always', async () => {
    for (const p of ['/stream/bot/overlay/alerts/KEY', '/stream/bot/overlay/alerts/KEY/events', '/stream/bot/page/KEY', '/stream/bot/tips/KEY', '/stream/bot/dock/chat', '/stream/bot/hook/KEY', '/stream/bot/api/dev/v1/me', '/stream/bot/api/device/sounds/4', '/studio/web/developer/docs',
        '/dashboard', '/manage/100000000000000001', '/streamers', '/api/guilds/100000000000000001/x', '/studio', '/auth/discord']) {
        const r = await visit(p);
        assert.deepEqual([r.passed, r.req.user.id, r.res.locals.cfEditing], [true, '9', undefined], p);
        assert.equal(channelAddress(p), false, p);
    }
    for (const p of ['/studio/web/editors', '/studio/web/editors/accept/CODE', '/stream/bot/api/editors/work', '/stream/bot/api/activity']) {
        const r = await visit(p, { method: p.endsWith('work') ? 'POST' : 'GET' });
        assert.deepEqual([r.passed, r.req.user.id, r.res.locals.cfEditing.inArea], [true, '9', false], p);
    }
    const nobody = await visit('/stream/bot/api/timers', { session: {} });
    assert.deepEqual([nobody.passed, nobody.req.user.id], [true, '9'], 'not working on anyone: everything is their own');
});

test('access taken away, or not readable: the save in hand is refused and pages opened for that channel cannot save again', async () => {
    const gone = await visit('/stream/bot/api/commands/4/hug', { areas: null, method: 'PUT' });
    assert.deepEqual([gone.passed, gone.status, gone.session.cfEditFor], [false, 403, undefined]);
    assert.match(gone.body.message, /no longer have access/);
    assert.ok(gone.session.csrfToken && gone.session.csrfToken !== 'old', 'the token of the open page has ended');
    const editors = await visit('/studio/web/editors', { areas: null });
    assert.deepEqual([editors.passed, editors.res.locals.csrfToken], [true, editors.session.csrfToken], 'the Editors page opens, with the new token');
    const down = await visit('/stream/bot/api/commands/4/hug', { method: 'PUT', store: { grantFor: async () => { throw new Error('db'); } } });
    assert.deepEqual([down.passed, down.status, down.session.cfEditFor], [false, 503, { profileId: 7 }]);
});

test('switching to or from a channel ends the page token; a helper cannot connect or remove the streamer\'s bot account', async () => {
    const session = { csrfToken: 'old' };
    const db = { query: async (sql) => (/SELECT e\.areas/.test(sql) ? [[{ areas: 'commands', owner_discord_id: '1', display_name: 'Maple' }]] : [[]]) };
    const a = express();
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '9' }; req.session = session; next(); }, createWaveHRouter({ getSb: async () => ({ store: { ensureProfile: async () => ({ id: 3 }) } }), db }));
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const work = async (profileId) => (await fetch(`http://127.0.0.1:${s.address().port}/stream/bot/api/editors/work`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId }) })).status;
    assert.equal(await work(7), 200); assert.deepEqual(session.cfEditFor, { profileId: 7 });
    const during = session.csrfToken; assert.ok(during && during !== 'old');
    assert.equal(await work(null), 200); assert.equal(session.cfEditFor, undefined); assert.notEqual(session.csrfToken, during);
    s.closeAllConnections?.(); s.close();
    const bots = { twitch: { login: 'maple_bot', status: 'active' }, kick: null, signIn: { twitch: '/auth/twitch/streambot/bot', kick: null } };
    const page = async (locked) => (await studioPage('studio-web-commands', { scripts: ['studio-web/common.js', 'studio-web/commands.js'], api: { 'GET /stream/bot/api/basics/bots': { ...bots, locked } } })).$('swc-bots');
    assert.ok((await page(false)).querySelector('a[href="/auth/twitch/streambot/bot"]'));
    const theirs = await page(true);
    assert.equal(theirs.querySelector('a, button'), null); assert.match(theirs.textContent, /Posting as maple_bot.*Only the streamer can change this/s);
});

test('the Editors page names every page of the site\'s channel menu: what a part opens, and what stays the streamer\'s', () => {
    const menu = CHANNEL_MENU.flatMap((x) => x.pages);
    const areas = AREA_KEYS.map((k) => ({ key: k, label: EDITOR_AREAS[k].label, pages: menu.filter((p) => areaOfPath(p.href) === k).map((p) => p.label) }));
    const kept = menu.filter((p) => !areaOfPath(p.href)).map((p) => p.label);
    assert.equal(areas.flatMap((a) => a.pages).length + kept.length, menu.length);
    assert.ok(areas.every((a) => a.pages.length), 'a part without a page would share nothing');
    for (const l of ['Connections', 'Devices', 'Overlays and widgets', 'Song requests', 'Destinations and stream key', 'Developer API']) assert.ok(kept.includes(l), l);
    const html = renderView('studio-web-editors', { areas, kept, inviteDays: 7, logAreas: [], kinds: [] });
    for (const l of [...areas.flatMap((a) => a.pages), ...kept]) assert.ok(html.includes(l), l);
});

test('the editor offers a helper the servers the streamer\'s automations post in, not the helper\'s own', () => {
    const before = globalThis.botManager;
    const S = '100000000000000005';
    globalThis.botManager = { getClientForGuild: (id) => ({ guilds: { cache: new Map([[id, { id, name: `Server ${id.slice(-1)}` }]]) } }) };
    try {
        const automations = [{ actions: [{ type: 'if', then: [{ type: 'discord.post', guildId: S, channelId: '1' }] }] }, { actions: [{ type: 'chat.send' }] }];
        const user = { id: '9', guilds: [{ id: '100000000000000001', name: 'Mine', owner: true }] };
        assert.deepEqual(serversFor({ user }, automations).map((g) => g.id), ['100000000000000001'], 'the streamer: the servers they manage');
        assert.deepEqual(serversFor({ user, cfEditor: { profileId: 7 } }, automations), [{ id: S, name: 'Server 5' }]);
    } finally { globalThis.botManager = before; }
    const server = read('dashboard/server.js');
    assert.match(server, /const me = req\.cfEditor\?\.by\.id \|\| req\.user\.id;/); assert.match(server, /isSuperAdmin = isSuperAdmin\(me\)/, 'a helper of the bot owner is not the bot owner');
});

const post = (url, more = {}) => ({ type: 'webhook.post', url, body: '', ...more });
const HOOKED = {
    id: 3, name: 'From my till', enabled: true, trigger_type: 'webhook.in', trigger_config: { platforms: ['studio'], hook: { key: 'k'.repeat(32), secret: 's'.repeat(32) } }, conditions: [],
    actions: [
        post('https://discord.com/api/webhooks/1/made-up-one'),
        { type: 'if', check: {}, then: [post('https://example.test/hook?token=made-up-two')], else: [{ type: 'random', branches: [{ weight: 1, actions: [post('https://discord.com/api/webhooks/2/made-up-three')] }] }] },
    ],
};
const urls = (actions) => JSON.stringify(actions).match(/https:[^"]+/g);

test('an editor sees where a webhook goes, not the address, and nothing of the one that comes in', () => {
    const seen = forEditor(HOOKED);
    assert.deepEqual(urls(seen.actions), ['https://discord.com/hidden-from-editors/0', 'https://example.test/hidden-from-editors/1', 'https://discord.com/hidden-from-editors/2']);
    assert.deepEqual(seen.trigger_config, { platforms: ['studio'] });
    assert.doesNotMatch(JSON.stringify(seen), /made-up|kkkk|ssss/);
    assert.match(JSON.stringify(HOOKED), /made-up-one.*made-up-two.*made-up-three/, 'the saved one is left alone');
    assert.equal(forEditor({ trigger_type: 'chat', trigger_config: { match: { text: '!hi' } }, actions: [] }).trigger_config.match.text, '!hi');
});

test('what an editor saves keeps the real addresses, also when steps were moved, and hands none of them to another host', () => {
    const seen = forEditor(HOOKED);
    assert.deepEqual(fromEditor(seen, HOOKED), HOOKED);
    const [first, branch] = seen.actions;
    const moved = fromEditor({ ...seen, actions: [branch, post('https://example.test/mine'), first] }, HOOKED);
    assert.deepEqual(urls(moved.actions), ['https://example.test/hook?token=made-up-two', 'https://discord.com/api/webhooks/2/made-up-three', 'https://example.test/mine', 'https://discord.com/api/webhooks/1/made-up-one']);
    // Another host, a number that is not there, or an automation that is not saved yet: the step has no address, and saving says so.
    for (const [url, saved] of [['https://evil.example.test/hidden-from-editors/0', HOOKED], ['https://discord.com/hidden-from-editors/9', HOOKED], ['https://discord.com/hidden-from-editors/0', null]]) {
        assert.equal(fromEditor({ ...seen, actions: [post(url)] }, saved).actions[0].url, '', url);
    }
});

test('the address a webhook comes in on is made here, not by an editor', () => {
    const sent = { trigger_type: 'webhook.in', trigger_config: { hook: { key: 'known-to-the-editor-0123456789' } }, actions: [] };
    assert.deepEqual(fromEditor(sent, HOOKED).trigger_config.hook, HOOKED.trigger_config.hook);
    for (const before of [null, { trigger_type: 'chat', trigger_config: {} }]) {
        const { hook } = fromEditor(sent, before).trigger_config;
        assert.match(hook.key, /^[A-Za-z0-9_-]{32}$/);
        assert.notEqual(hook.key, sent.trigger_config.hook.key);
    }
    for (const nothing of [null, undefined, 'x']) assert.deepEqual(fromEditor(nothing, HOOKED), {});
    // A trigger that is no text is none, and a hook that was sent never counts.
    for (const type of [['webhook.in'], [['webhook.in']], { toString: 'webhook.in' }, 1, 'chat', undefined]) {
        const b = fromEditor({ ...sent, trigger_type: type }, HOOKED);
        assert.equal(b.trigger_type, type === 'chat' ? 'chat' : undefined, JSON.stringify(type));
        assert.equal(b.trigger_config.hook, undefined, JSON.stringify(type));
    }
    const route = read('dashboard/routes/stream-bot.js');
    assert.match(route, /const triggerType = typeof b\.trigger_type === 'string' \? b\.trigger_type : '';/);
    assert.doesNotMatch(route, /String\(b\.trigger_type/);
});

test('an editor cannot be the first to post on the Bluesky account of the streamer', () => {
    const bluesky = { type: 'bluesky.post', text: 'hello' }, inside = [{ type: 'if', check: {}, then: [bluesky], else: [] }];
    assert.match(notForEditor(inside, [HOOKED]).join(), /Only the streamer/);
    assert.deepEqual(notForEditor(inside, [HOOKED, { actions: [bluesky] }]), [], 'the streamer has an automation that does');
    assert.deepEqual(notForEditor([{ type: 'chat.send', text: 'hi' }], []), []);
    assert.match(read('dashboard/routes/stream-bot.js'), /\(req\.cfEditor \? notForEditor\(actions\.value, list\) : \[\]\)/);
});

test('every route that hands out or saves an automation keeps to it', () => {
    const src = read('dashboard/routes/stream-bot.js');
    assert.match(src, /const shownTo = \(req, automation\) => \(automation && req\.cfEditor \? forEditor\(automation\) : automation\);/);
    assert.match(src, /listAutomations\(profile\.id\)\)\.map\(\(a\) => shownTo\(req, a\)\) \}\);/);
    assert.match(src, /res\.json\(\{ ok: true, automation: shownTo\(req, a\) \}\);/);
    assert.match(src, /async function renderEditor\(req, res, saved\) \{\s+const automation = shownTo\(req, saved\);/);
    assert.match(src, /const b = req\.cfEditor \? fromEditor\(body, existing\) :/);
    assert.match(src, /checkAutomation\(req, sb, profile, req\.body, id, existing\)/);
    for (const [, sent] of src.matchAll(/res\.(?:json|render)\(([^\n]*automations?: [^\n]*)/g)) assert.doesNotMatch(sent, /automations?: (?:a|list|automation|await sb\.store\.listAutomations\(profile\.id\))\b(?!\.|\))/, sent.slice(0, 120));
    assert.match(js('stream-bot.js'), /if \(S\.trigger === 'webhook\.in' && D\.hookHidden\) \{/);
    assert.match(read('core/stream-bot/engine.js'), /would POST \$\{[^}]*\}\)? bytes to \$\{URL\.canParse\(step\.url\) \? new URL\(step\.url\)\.host/, 'the run history names the host only');
});

test('a copy of an automation listens on an address of its own', async () => {
    const made = [];
    const store = { ensureProfile: async () => ({ id: 7 }), getAutomation: async () => HOOKED, listAutomations: async () => [HOOKED], createAutomation: async (_p, a) => { made.push(a); return 4; } };
    const app = express();
    app.use((req, _res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; next(); }, createAutomationToolsRouter({ getSb: async () => ({ store, hub: { notify() {} } }) }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((ok) => srv.once('listening', ok));
    try { assert.equal((await fetch(`http://127.0.0.1:${srv.address().port}/stream/bot/api/automations/3/copy`, { method: 'POST' })).status, 200); } finally { srv.close(); srv.closeAllConnections?.(); }
    const { platforms, hook } = made[0].trigger_config;
    assert.deepEqual(platforms, ['studio']);
    assert.ok(hook.key.length >= 32 && hook.key !== HOOKED.trigger_config.hook.key && hook.secret.length >= 32 && hook.secret !== HOOKED.trigger_config.hook.secret);
});

test('an editor sees where a browser source step leads, not the address, and saving keeps it', () => {
    const url = `https://example.test/overlay/sbo_${'A'.repeat(32)}?by={user.name}`;
    const steps = [{ type: 'webhook.post', url: 'https://example.test/a' }, { type: 'if', check: {}, then: [{ type: 'obs.browser_url', source: 'Card', url }], else: [] }];
    const saved = { trigger_type: 'manual', trigger_config: {}, actions: steps };
    const seen = forEditor(saved);
    assert.equal(seen.actions[1].then[0].url, 'https://example.test/hidden-from-editors/0');
    assert.deepEqual(fromEditor(seen, saved).actions, steps, 'each kind of step gets its own back');
});
