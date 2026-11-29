import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createMcpService, attachMcp, MCP_TOOLS, ACTOR } from '../core/stream-bot/mcp/index.js';
import { mcpSettingsOf, cleanMcpSettings, MCP_WRITE_TOOLS } from '../core/stream-bot/mcp/tools.js';
import { createMcpRouter } from '../dashboard/routes/studio-web-mcp.js';

/*
 * Wave H, gap #61: the server half of CertiFried Studio's AI tools (core/stream-bot/mcp) and the Studio Web switches
 * (dashboard/routes/studio-web-mcp.js). A fake stream bot box, fake command-edit functions and a recording activity log: no
 * database, no chat (sends are recorded only), no real points.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000777';
const DESK = Object.freeze({ profileId: 7, kind: 'studio', client: 'certifried-studio 0.2.24', deviceId: 3 });

function fakeBox(settings = {}) {
    const profile = { id: 7, settings: { ...settings } };
    const sent = [];
    const vars = new Map([['deaths', '3']]);
    const points = new Map([[11, 500], [12, 0]]);
    const changes = [];
    const quotes = [{ number: 1, text: 'hello', game: null, saidBy: 'ann', enabled: true }];
    const viewers = [
        { id: 11, login: 'ann', name: 'Ann', platform: 'twitch', firstSeenAt: null, lastSeenAt: null, watchMinutes: 60, messages: 5, rankName: null, follows: 1, followedAt: null },
        { id: 12, login: 'yt', name: 'Yt', platform: 'youtube', firstSeenAt: null, lastSeenAt: null, watchMinutes: 60, messages: 5, rankName: null, follows: 0, followedAt: null },
    ];
    const box = {
        pool: { query: async () => [[]] },
        store: {
            getSettingsKey: async (pid, k) => profile.settings[k] ?? null,
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
            ensureProfile: async () => profile, getProfile: async () => profile,
            variableStore: { get: async (p, o, k) => vars.get(k) ?? null, set: async (p, o, k, v) => { vars.set(k, String(v)); return { ok: true }; } },
            listVariables: async () => [...vars].map(([key_name, value_text]) => ({ key_name, value_text })),
        },
        io: {
            channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: '901', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UC', login: 'Maple' }],
            sendChat: async (m) => { sent.push([m.platform, m.text]); return { ok: true }; },
        },
        viewers: {
            vstore: { byLogin: async (pid, login, platform) => { const v = viewers.find((x) => x.login === login && (!platform || x.platform === platform)); return v ? { ...v, points: points.get(v.id) } : null; } },
            service: {
                changePoints: async (pid, id, delta) => {
                    const v = viewers.find((x) => x.id === id);
                    if (v.platform === 'youtube' && delta > 0) return { ok: false, error: 'youtube' };
                    const before = points.get(id); const balance = Math.max(0, before + delta);
                    points.set(id, balance); changes.push([id, delta]);
                    return { ok: true, before, balance, change: true };
                },
            },
        },
        community: { cstore: { listQuotes: async () => quotes.map((q) => ({ ...q })), addQuote: async (pid, q) => { quotes.push({ ...q, number: quotes.length + 1 }); return { ok: true, number: quotes.length }; } } },
    };
    return { box, profile, sent, vars, points, changes, quotes };
}

function fakeCommandEdit() {
    const rows = new Map([[50, [{ id: 1, name: 'discord', response: 'join us', cooldown: 5, modOnly: false, enabled: true, options: null, uses: 3 }]], [51, []]]);
    const calls = [];
    return {
        calls,
        commandChannelsForProfile: async () => [{ id: 50, platform: 'twitch', channelId: '900', name: 'maple' }, { id: 51, platform: 'kick', channelId: '901', name: 'maple' }],
        listCustomCommands: async (db, id) => rows.get(id) || [],
        addCustomCommand: async (db, id, input, ctx) => { calls.push(['add', id, input.name, ctx]); if (!input.name) return { ok: false, error: 'Give the command a name.' }; rows.get(id).push({ ...input, id: 9 }); return { ok: true, id: 9 }; },
        editCustomCommand: async (db, id, name, patch, ctx) => { calls.push(['edit', id, name, patch, ctx]); return { ok: true }; },
        deleteCustomCommand: async (db, id, name, ctx) => { calls.push(['delete', id, name, ctx]); return { ok: true }; },
        setCustomCommandEnabled: async (db, id, name, on, ctx) => { calls.push(['enabled', id, name, on, ctx]); return { ok: true }; },
    };
}

function make(settings) {
    const f = fakeBox(settings);
    const ce = fakeCommandEdit();
    const log = [];
    const svc = createMcpService({ box: f.box, commandEdit: ce, record: async (e) => { log.push(e); return true; } });
    return { ...f, ce, log, svc };
}
const allWrite = Object.fromEntries(MCP_WRITE_TOOLS.map((n) => [n, true]));

test('the tool list matches CertiFried Studio\'s (names and read/write split)', () => {
    const require = createRequire(import.meta.url);
    const desk = require('../desktop/studio/src/main/mcp-tools.js');
    assert.deepEqual(desk.MCP_TOOLS.map((t) => [t.name, t.write]), MCP_TOOLS.map((t) => [t.name, t.write]));
    for (const t of MCP_TOOLS) assert.match(t.name, /^[a-z_]{1,64}$/);
});

test('settings: off by default, write tools off by default, only known tools saved', () => {
    const s = mcpSettingsOf(null);
    assert.equal(s.enabled, false);
    for (const n of MCP_WRITE_TOOLS) assert.equal(s.write[n], false, n);
    assert.equal(cleanMcpSettings({ enabled: true, write: { points_give: true } }).value.write.points_give, true);
    assert.equal(cleanMcpSettings({ write: { commands_list: true } }).ok, false);   // a read tool is not a write switch
    assert.equal(cleanMcpSettings({ write: { nope: true } }).ok, false);
    assert.equal(cleanMcpSettings({ enabled: 'yes' }).value.enabled, false);
});

test('only the desktop app of a signed-in profile; the server switch; per-tool server gating', async () => {
    const off = make();
    await assert.rejects(off.svc.call({ kind: 'studio' }, { tool: 'commands_list' }), (e) => e.code === 'not_signed_in');
    await assert.rejects(off.svc.call({ ...DESK, kind: 'overlay' }, { tool: 'commands_list' }), (e) => e.code === 'desktop_only');
    await assert.rejects(off.svc.call({ ...DESK, client: 'certifried-studio-web 1.0.0' }, { tool: 'commands_list' }), (e) => e.code === 'desktop_only');
    await assert.rejects(off.svc.call(DESK, { tool: 'commands_list' }), (e) => e.code === 'server_off' && /Studio Web, AI tools on my PC/.test(e.message));
    await assert.rejects(off.svc.call(DESK, { tool: 'nope' }), (e) => e.code === 'unknown_tool');

    const on = make({ mcp: { enabled: true } });
    const r = await on.svc.call(DESK, { tool: 'commands_list', args: {} });
    assert.equal(r.channels.length, 2);
    assert.equal(r.channels[0].commands[0].name, 'discord');
    for (const tool of MCP_WRITE_TOOLS) {
        await assert.rejects(on.svc.call(DESK, { tool, args: {} }), (e) => e.code === 'tool_off', tool);
    }
    assert.equal(on.ce.calls.length, 0);
    assert.equal(on.sent.length, 0);
    assert.equal(on.changes.length, 0);
    const t = await on.svc.tools(DESK);
    assert.equal(t.enabled, true);
    assert.equal(t.tools.find((x) => x.name === 'commands_list').allowed, true);
    assert.equal(t.tools.find((x) => x.name === 'points_give').allowed, false);
});

test('commands go through command-edit with the MCP actor; platform filter; YouTube refused', async () => {
    const m = make({ mcp: { enabled: true, write: allWrite } });
    const add = await m.svc.call(DESK, { tool: 'commands_add', args: { name: '!Lurk', response: 'enjoy', platform: 'kick' } });
    assert.deepEqual(add.results.map((x) => [x.platform, x.ok]), [['kick', true]]);
    assert.deepEqual(m.ce.calls[0].slice(0, 3), ['add', 51, 'lurk']);
    assert.deepEqual(m.ce.calls[0][3], { profileId: 7, actor: ACTOR });
    await m.svc.call(DESK, { tool: 'commands_edit', args: { name: 'discord', response: 'new', enabled: false } });
    assert.ok(m.ce.calls.some((c) => c[0] === 'edit' && c[3].response === 'new'));
    assert.ok(m.ce.calls.some((c) => c[0] === 'enabled' && c[3] === false));
    await m.svc.call(DESK, { tool: 'commands_delete', args: { name: 'discord' } });
    assert.equal(m.ce.calls.filter((c) => c[0] === 'delete').length, 2);
    await assert.rejects(m.svc.call(DESK, { tool: 'commands_list', args: { platform: 'youtube' } }), (e) => e.code === 'youtube');
});

test('chat goes to Twitch and Kick only, never YouTube; activity recorded', async () => {
    const m = make({ mcp: { enabled: true, write: allWrite } });
    const r = await m.svc.call(DESK, { tool: 'chat_send', args: { text: 'hello chat' } });
    assert.deepEqual(m.sent, [['twitch', 'hello chat'], ['kick', 'hello chat']]);
    assert.equal(r.results.length, 2);
    await assert.rejects(m.svc.call(DESK, { tool: 'chat_send', args: { text: 'x', platform: 'youtube' } }), (e) => e.code === 'youtube');
    await assert.rejects(m.svc.call(DESK, { tool: 'chat_send', args: { text: '  ' } }), (e) => e.code === 'bad_args');
    assert.equal(m.log.length, 1);
    assert.equal(m.log[0].actor, ACTOR);
    assert.equal(m.log[0].profileId, 7);
});

test('points: read and change on Twitch/Kick; YouTube never earns or spends; activity entries', async () => {
    const m = make({ mcp: { enabled: true, write: allWrite } });
    assert.equal((await m.svc.call(DESK, { tool: 'points_get', args: { login: '@Ann' } })).points, 500);
    assert.equal((await m.svc.call(DESK, { tool: 'points_get', args: { login: 'yt' } })).points, 0);
    assert.equal((await m.svc.call(DESK, { tool: 'points_give', args: { login: 'ann', amount: 25 } })).points, 525);
    assert.equal((await m.svc.call(DESK, { tool: 'points_take', args: { login: 'ann', amount: 100 } })).points, 425);
    await assert.rejects(m.svc.call(DESK, { tool: 'points_give', args: { login: 'yt', amount: 5 } }), (e) => e.code === 'youtube');
    await assert.rejects(m.svc.call(DESK, { tool: 'points_take', args: { login: 'yt', amount: 5 } }), (e) => e.code === 'youtube');
    await assert.rejects(m.svc.call(DESK, { tool: 'points_give', args: { login: 'ann', amount: 0 } }), (e) => e.code === 'bad_args');
    await assert.rejects(m.svc.call(DESK, { tool: 'points_give', args: { login: 'ghost', amount: 1 } }), (e) => e.code === 'not_found');
    await assert.rejects(m.svc.call(DESK, { tool: 'points_get', args: { login: 'ann', platform: 'youtube' } }), (e) => e.code === 'youtube');
    assert.deepEqual(m.changes, [[11, 25], [11, -100]]);
    const looked = await m.svc.call(DESK, { tool: 'viewers_lookup', args: { login: 'ann' } });
    assert.equal(looked.viewer.watchMinutes, 60);
    assert.deepEqual(m.log.map((e) => [e.area, e.action]), [['points', 'give'], ['points', 'take']]);
    assert.deepEqual(m.log[0].after, { points: 525 });
});

test('counters and quotes; writes recorded; the rate limit', async () => {
    const m = make({ mcp: { enabled: true, write: allWrite } });
    assert.equal((await m.svc.call(DESK, { tool: 'counters_get', args: { name: 'deaths' } })).value, '3');
    assert.equal((await m.svc.call(DESK, { tool: 'counters_get', args: {} })).counters.length, 1);
    await m.svc.call(DESK, { tool: 'counters_set', args: { name: 'deaths', value: '4' } });
    assert.equal(m.vars.get('deaths'), '4');
    await assert.rejects(m.svc.call(DESK, { tool: 'counters_set', args: { name: 'bad name!', value: '1' } }), (e) => e.code === 'bad_args');
    assert.equal((await m.svc.call(DESK, { tool: 'quotes_list', args: {} })).quotes.length, 1);
    assert.equal((await m.svc.call(DESK, { tool: 'quotes_add', args: { text: 'a new one' } })).number, 2);
    assert.deepEqual(m.log.map((e) => [e.area, e.action, e.target]), [['counters', 'set', 'deaths'], ['quotes', 'add', '#2']]);
    assert.deepEqual(m.log[0].before, { value: '3' });
    const fast = make({ mcp: { enabled: true } });
    let refused = 0;
    for (let i = 0; i < 15; i++) await fast.svc.call(DESK, { tool: 'counters_get', args: {} }).catch((e) => { if (e.code === 'rate') refused++; });
    assert.ok(refused >= 4, `refused ${refused}`);
});

test('attachMcp chains into the hub: mcp.* answered here, every other method goes where it went before', async () => {
    const f = fakeBox({ mcp: { enabled: true } });
    let handlers = { onRequest: async (conn, method) => ({ before: method }) };
    f.box.hub = { use: (h) => { handlers = { ...handlers, ...h }; }, handler: (n) => handlers[n] || null };
    await attachMcp(f.box, { commandEdit: fakeCommandEdit(), record: async () => true });
    assert.deepEqual(await handlers.onRequest(DESK, 'lights.presets', {}), { before: 'lights.presets' });
    assert.equal((await handlers.onRequest(DESK, 'mcp.tools', {})).enabled, true);
    assert.equal((await handlers.onRequest(DESK, 'mcp.call', { tool: 'counters_get', args: { name: 'deaths' } })).value, '3');
});

// ── Studio Web routes ──
async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark' } = {}) {
    const f = fakeBox();
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createMcpRouter({ getSb: async () => f.box }));
    return { a, f };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('Studio Web: signed out gets 401 / sign-in; saves only known switches; off by default', async () => {
    const out = await app({ user: null });
    assert.equal((await req(out.a, 'GET', '/stream/bot/api/mcp')).status, 401);
    assert.equal((await req(out.a, 'PUT', '/stream/bot/api/mcp', {})).status, 401);
    const page = await req(out.a, 'GET', '/studio/web/mcp');
    assert.equal(page.status, 302);
    const { a, f } = await app();
    const g = await req(a, 'GET', '/stream/bot/api/mcp');
    assert.equal(g.body.settings.enabled, false);
    assert.equal(g.body.tools.length, MCP_TOOLS.length);
    const p = await req(a, 'PUT', '/stream/bot/api/mcp', { enabled: true, write: { points_give: true } });
    assert.equal(p.status, 200);
    assert.equal(f.profile.settings.mcp.enabled, true);
    assert.equal(f.profile.settings.mcp.write.points_give, true);
    assert.equal(f.profile.settings.mcp.write.chat_send, false);
    assert.equal((await req(a, 'PUT', '/stream/bot/api/mcp', { write: { nope: true } })).status, 400);
});

test('Studio Web page renders in Dark, Light and Sand; no inline script; text-only script', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        const r = await req(a, 'GET', '/studio/web/mcp');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/mcp.js"'));
        assert.match(r.text, /127\.0\.0\.1 only/);
    }
    const view = read('dashboard/views/studio-web-mcp.ejs');
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(view));
    assert.ok(!/\sstyle="/.test(view));
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/mcp.js')));
});
