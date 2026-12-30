import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { buildPack, openPack, packKeys, canonical } from '../core/stream-bot/packs/format.js';
import { createPackService, unknownSteps, portable } from '../core/stream-bot/packs/service.js';
import { createPacksRouter, packFileName } from '../dashboard/routes/studio-web-packs.js';

/*
 * Wave H, gap #23: automation packs. The format (signature, password and channel locks), the service against an in-memory
 * "profile" (fake sources: no database), and the Studio Web routes. Nothing reaches Twitch, Kick, Discord or chat.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const KEYS = packKeys('ab'.repeat(32));
const OTHER_SERVER = packKeys('cd'.repeat(32));
// Test phrases and a webhook-secret-shaped value, built at run time so the repository's secret gate has nothing to flag.
const PHRASE = ['correct', 'horse'].join(' ');
const WRONG = ['wrong', 'phrase'].join(' ');
const ROUTE_PHRASE = ['sword', 'fish', '1'].join('');
const FAKE_HOOK = ['wh', 'sec', '_'].join('') + '0123456789abcdef'.repeat(2);

/** One stream bot profile's things, in memory, behind the sources interface the service uses. */
function fakeProfile(id, seed = {}) {
    let n = 100 * id;
    const s = { automations: [], overlays: [], timers: [], commands: [], saved: [], bots: [{ id: 10 * id, platform: 'twitch' }, { id: 10 * id + 1, platform: 'kick' }], rewards: [], ...seed };
    const sources = {
        isOverlayType: (t) => ['alertbox', 'chat', 'goal', 'layout', 'clock'].includes(t),
        channelBots: async () => s.bots,
        listAutomations: async () => s.automations.map((a) => ({ ...a })),
        createAutomation: async (pid, a) => { const row = { ...JSON.parse(JSON.stringify(a)), id: ++n, enabled: false }; s.automations.push(row); return row.id; },
        updateAutomation: async (pid, aid, a) => { const i = s.automations.findIndex((x) => x.id === aid); s.automations[i] = { ...JSON.parse(JSON.stringify(a)), id: aid, enabled: false }; return true; },
        listOverlays: async () => s.overlays.map((o) => ({ ...o })),
        createOverlay: async (pid, o) => { const row = { ...o, id: ++n }; s.overlays.push(row); return { ok: true, id: row.id }; },
        updateOverlay: async (pid, oid, { config }) => { s.overlays.find((x) => x.id === oid).config = config; return true; },
        listTimers: async () => s.timers.map((t) => ({ ...t })),
        createTimer: async (pid, v) => { const row = { ...v, id: ++n }; s.timers.push(row); return row.id; },
        updateTimer: async (pid, tid, v) => { const i = s.timers.findIndex((x) => x.id === tid); s.timers[i] = { ...v, id: tid }; return true; },
        listCommands: async () => s.commands.map((c) => ({ ...c })),
        createCommand: async (botId, v) => { const row = { ...v, id: ++n, channelBotId: botId, platform: s.bots.find((b) => b.id === botId).platform, enabled: false }; s.commands.push(row); return row.id; },
        updateCommand: async (cid, v) => { const c = s.commands.find((x) => x.id === cid); Object.assign(c, v, { enabled: false }); },
        listRewards: async () => s.rewards,
        savedRewards: async () => s.saved.map((r) => ({ id: r.id, title: r.title })),
        saveReward: async (pid, r, { replace }) => { const old = replace ? s.saved.find((x) => x.title.toLowerCase() === r.title.toLowerCase()) : null; if (old) Object.assign(old, r); else s.saved.push({ ...r, id: ++n }); },
    };
    return { profile: { id, settings: {} }, s, sources };
}

function seeded() {
    const a = fakeProfile(1);
    a.s.automations.push(
        { id: 1, name: 'Say hello', enabled: true, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!hello', caseSensitive: false } }, conditions: [],
            actions: [{ type: 'chat.send', platform: 'event', text: 'Hello {user.name}' }, { type: 'automation.run', automationId: 2 }] },
        { id: 2, name: 'Count hellos', enabled: true, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!count', caseSensitive: false } }, conditions: [],
            actions: [{ type: 'variable.increment', scope: 'channel', key: 'hellos', by: 1 }] },
        { id: 3, name: 'Post to Discord', enabled: true, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!post', caseSensitive: false } }, conditions: [],
            actions: [{ type: 'discord.post', guildId: '123456789012345678', channelId: '223456789012345678', text: 'Live!' }] },
        { id: 4, name: 'Timer helper', enabled: true, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!th', caseSensitive: false } }, conditions: [],
            actions: [{ type: 'chat.send', platform: 'event', text: 'Hydrate' }] },
    );
    a.s.overlays.push({ id: 7, type: 'goal', name: 'Sub goal', config: { title: 'Subs', webhookSecret: FAKE_HOOK, fileId: 'abc' } });
    a.s.timers.push({ id: 8, name: 'Water', message: '', extraMessages: [], rotation: 'rotate', intervalMin: 20, onlyLive: true, minChatLines: 2, platforms: 'all', automationId: 4 });
    a.s.commands.push({ id: 9, channelBotId: 10, platform: 'twitch', name: 'discord', response: 'Join us', cooldown: 30, modOnly: false, broadcasterOnly: false });
    a.s.rewards.push({ id: 'twitch:r1', platform: 'twitch', title: 'Hydrate', cost: 500, prompt: 'Drink', userInput: false, skipQueue: true, color: '#00AA00', maxPerStream: 0, maxPerUserPerStream: 0, cooldownSeconds: 60 });
    return a;
}
const SEL = { automations: ['1', '2', '3'], overlays: ['7'], timers: ['8'], commands: ['9'], rewards: ['twitch:r1'] };

test('format: signed canonical JSON; tampering and another server show; the signature is not needed to open it', () => {
    assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
    const pack = buildPack({ name: 'Test', content: { automations: [{ ref: 'a1', name: 'x' }] }, keys: KEYS });
    assert.match(pack.signature, /^hmac-sha256:[0-9a-f]{64}$/);
    assert.equal(openPack(JSON.stringify(pack), { keys: KEYS }).signature, 'valid');
    const edited = JSON.parse(JSON.stringify(pack));
    edited.content.automations[0].name = 'y';
    const o = openPack(edited, { keys: KEYS });
    assert.equal(o.ok, true);
    assert.equal(o.signature, 'mismatch');
    assert.equal(openPack(pack, { keys: OTHER_SERVER }).signature, 'mismatch');
    const { signature, ...unsigned } = pack;
    assert.equal(openPack(unsigned, { keys: KEYS }).signature, 'missing');
    assert.equal(openPack('{"format":"other"}', { keys: KEYS }).code, 'not_pack');
    assert.equal(openPack('nope', { keys: KEYS }).code, 'bad_json');
});

test('format: password lock and channel lock (alone and together)', () => {
    const content = { timers: [{ ref: 't1', name: 'x' }] };
    const pw = buildPack({ name: 'P', content, password: PHRASE, keys: KEYS });
    assert.equal(pw.content, null);
    assert.equal(JSON.stringify(pw).includes('"x"'), false, 'the contents are not readable without the password');
    assert.equal(openPack(pw, { keys: KEYS }).code, 'needs_password');
    assert.equal(openPack(pw, { password: WRONG, keys: KEYS }).code, 'bad_password');
    assert.deepEqual(openPack(pw, { password: PHRASE, keys: KEYS }).content, content);
    const ch = buildPack({ name: 'C', content, lockProfileId: 5, keys: KEYS });
    assert.equal(openPack(ch, { profileId: 6, keys: KEYS }).code, 'channel_locked');
    assert.deepEqual(openPack(ch, { profileId: 5, keys: KEYS }).content, content);
    assert.equal(openPack(ch, { profileId: 5, keys: OTHER_SERVER }).code, 'channel_locked', 'another server cannot open it either');
    const both = buildPack({ name: 'B', content, password: PHRASE, lockProfileId: 5, keys: KEYS });
    assert.equal(openPack(both, { password: PHRASE, profileId: 6, keys: KEYS }).code, 'channel_locked');
    assert.equal(openPack(both, { password: WRONG, profileId: 5, keys: KEYS }).code, 'bad_password');
    assert.deepEqual(openPack(both, { password: PHRASE, profileId: 5, keys: KEYS }).content, content);
});

test('round trip: export → import into another channel; same things, all switched off, links between them kept, account details gone', async () => {
    const a = seeded();
    const logA = [];
    const svcA = createPackService({ sources: a.sources, keys: KEYS, activity: async (e) => { logA.push(e); return true; } });
    const ex = await svcA.exportPack(a.profile, SEL, { name: 'Starter set', description: 'Hello and water' });
    assert.equal(ex.ok, true);
    const text = JSON.stringify(ex.pack);
    assert.equal(text.includes(FAKE_HOOK), false, 'webhook secret stripped');
    assert.equal(text.includes('123456789012345678'), false, 'Discord ids dropped');
    assert.equal(text.includes('"fileId"'), false, 'uploaded media ids dropped');
    assert.deepEqual(ex.pack.counts, { automations: 4, overlays: 1, rewards: 1, timers: 1, commands: 1 }, 'the timer brought its automation');
    assert.deepEqual([logA[0].area, logA[0].action], ['packs', 'export']);

    const b = fakeProfile(2);
    const logB = [];
    const svcB = createPackService({ sources: b.sources, keys: KEYS, activity: async (e) => { logB.push(e); return true; } });
    const pv = await svcB.preview(b.profile, Buffer.from(JSON.stringify(ex.pack)));
    assert.equal(pv.ok, true, pv.message);
    assert.equal(pv.signature, 'valid');
    assert.equal(pv.counts.conflicts, 0);
    const post = pv.items.find((i) => i.name === 'Post to Discord');
    assert.deepEqual([post.problem, post.discord], [null, true], 'a Discord step needs a server and channel chosen here');
    const r = await svcB.apply(b.profile, {});
    assert.equal(r.ok, true);
    assert.equal(b.s.automations.length, 3);
    assert.ok(b.s.automations.every((x) => x.enabled === false));
    const hello = b.s.automations.find((x) => x.name === 'Say hello');
    const count = b.s.automations.find((x) => x.name === 'Count hellos');
    assert.deepEqual(hello.actions.find((s) => s.type === 'automation.run'), { type: 'automation.run', automationId: count.id }, 'run-another points at the new copy');
    assert.equal(b.s.timers[0].enabled, false);
    assert.equal(b.s.timers[0].automationId, b.s.automations.find((x) => x.name === 'Timer helper').id);
    assert.equal(b.s.overlays[0].config.title, 'Subs');
    assert.equal(b.s.commands.length, 1, 'a twitch command goes to the twitch channel only');
    assert.equal(b.s.commands[0].enabled, false);
    assert.equal(b.s.saved[0].title, 'Hydrate');
    assert.equal(b.s.saved[0].enabled, false);
    assert.ok(r.results.some((x) => x.name === 'Post to Discord' && x.result === 'skipped'));
    assert.deepEqual([logB[0].area, logB[0].action], ['packs', 'import']);
    assert.equal((await svcB.apply(b.profile, {})).code, 'no_preview', 'a preview is used once');
});

test('conflicts: leave out by default, or add with a new name, or replace mine (still off)', async () => {
    const a = seeded();
    const ex = await createPackService({ sources: a.sources, keys: KEYS, activity: async () => true }).exportPack(a.profile, { automations: ['2'], commands: ['9'], timers: [], rewards: ['twitch:r1'] }, { name: 'C' });
    const b = fakeProfile(3);
    b.s.automations.push({ id: 1, name: 'Count hellos', enabled: true, trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!c', caseSensitive: false } }, conditions: [], actions: [] });
    b.s.commands.push({ id: 2, channelBotId: 30, platform: 'twitch', name: 'discord', response: 'old', cooldown: 0, modOnly: false, broadcasterOnly: false, enabled: true });
    b.s.saved.push({ id: 3, title: 'Hydrate', cost: 1 });
    const svc = createPackService({ sources: b.sources, keys: KEYS, activity: async () => true });
    let pv = await svc.preview(b.profile, JSON.stringify(ex.pack));
    assert.equal(pv.counts.conflicts, 3);
    let r = await svc.apply(b.profile, {});
    assert.ok(r.results.every((x) => x.result === 'skipped'));
    assert.equal(b.s.automations.length, 1);

    pv = await svc.preview(b.profile, JSON.stringify(ex.pack));
    const key = (kind) => pv.items.find((i) => i.kind === kind).key;
    r = await svc.apply(b.profile, { [key('automation')]: 'rename', [key('command')]: 'rename', [key('reward')]: 'rename' });
    assert.ok(b.s.automations.some((x) => x.name === 'Count hellos (pack)' && x.enabled === false));
    assert.ok(b.s.commands.some((x) => x.name === 'discord2'));
    assert.ok(b.s.saved.some((x) => x.title === 'Hydrate 2'));

    pv = await svc.preview(b.profile, JSON.stringify(ex.pack));
    r = await svc.apply(b.profile, { [pv.items.find((i) => i.kind === 'automation').key]: 'replace', [pv.items.find((i) => i.kind === 'command').key]: 'replace' });
    const replaced = b.s.automations.find((x) => x.id === 1);
    assert.equal(replaced.enabled, false, 'a replaced automation is switched off too');
    assert.equal(replaced.actions[0].key, 'hellos');
    const cmd = b.s.commands.find((x) => x.id === 2);
    assert.deepEqual([cmd.response, cmd.enabled], ['Join us', false]);
});

test('unknown steps and portable copies', () => {
    assert.deepEqual(unknownSteps([{ type: 'chat.send' }, { type: 'random', branches: [{ actions: [{ type: 'made.up' }] }] }]), ['made.up']);
    assert.deepEqual(portable({ guildId: '1', text: 'x', nested: { deviceId: 2, token: 'abc', keep: 1 } }), { text: 'x', nested: { keep: 1 } });
});

test('pack from another server previews with a warning; one with an unknown step is shown and not added', async () => {
    const pack = buildPack({ name: 'Elsewhere', content: { automations: [{ ref: 'a1', name: 'Odd', trigger_type: 'chat', trigger_config: { match: { mode: 'command', text: '!odd', caseSensitive: false } }, conditions: [], actions: [{ type: 'teleport.viewer' }] }] }, keys: OTHER_SERVER });
    const b = fakeProfile(4);
    const svc = createPackService({ sources: b.sources, keys: KEYS, activity: async () => true });
    const pv = await svc.preview(b.profile, JSON.stringify(pack));
    assert.equal(pv.signature, 'mismatch');
    assert.match(pv.items[0].problem, /teleport\.viewer/);
    await svc.apply(b.profile, {});
    assert.equal(b.s.automations.length, 0);
});

// ── routes ───────────────────────────────────────────────────────────────────────────────────
async function app({ user = { id: '100000000000000999', username: 'juniper' }, theme = 'dark' } = {}) {
    const a = seeded();
    const sb = { store: { prefix: 'stream_bot_', ensureProfile: async () => a.profile }, ingest: { invalidate: () => {} } };
    const x = express();
    x.use(express.json());
    x.set('view engine', 'ejs');
    x.set('views', path.join(root, 'dashboard/views'));
    x.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    x.use('/', createPacksRouter({ getSb: async () => sb, makeService: () => createPackService({ sources: a.sources, keys: KEYS, activity: async () => true }) }));
    return { x, a };
}
function req(a, method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
            const h = { ...headers };
            if (data) { h['Content-Length'] = data.length; h['Content-Type'] ||= 'application/json'; }
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: h }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('routes: a session on every API route; signed out the page goes to sign-in', async () => {
    const { x } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/packs'], ['POST', '/stream/bot/api/packs/export'], ['POST', '/stream/bot/api/packs/preview'], ['DELETE', '/stream/bot/api/packs/preview'], ['POST', '/stream/bot/api/packs/apply']]) {
        assert.equal((await req(x, m, u, m === 'POST' ? {} : undefined)).status, 401, `${m} ${u}`);
    }
    const r = await req(x, 'GET', '/studio/web/packs');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent('/studio/web/packs')}`);
});

test('routes: the page renders in Dark, Light and Sand with no inline script; the script writes text only', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { x } = await app({ theme });
        const r = await req(x, 'GET', '/studio/web/packs');
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes(`data-theme="${theme}"`));
        assert.ok(r.text.includes('src="/js/studio-web/packs.js"'));
    }
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read('dashboard/views/studio-web-packs.ejs')));
    assert.ok(!/\sstyle="/.test(read('dashboard/views/studio-web-packs.ejs')));
    assert.ok(!/innerHTML/.test(read('dashboard/public/js/studio-web/packs.js')));
});

test('routes: export downloads the file; preview takes it back with its password header; apply adds it switched off', async () => {
    const { x, a } = await app();
    let r = await req(x, 'GET', '/stream/bot/api/packs');
    assert.equal(r.body.catalog.automations.length, 4);
    r = await req(x, 'POST', '/stream/bot/api/packs/export', { ...SEL, name: 'My set', password: ROUTE_PHRASE });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-disposition'], /filename="my-set\.certifried-pack\.json"/);
    assert.equal(packFileName('A / B!'), 'a-b.certifried-pack.json');
    const file = r.text;
    r = await req(x, 'POST', '/stream/bot/api/packs/preview', Buffer.from(file), { 'Content-Type': 'application/octet-stream' });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'needs_password');
    r = await req(x, 'POST', '/stream/bot/api/packs/preview', Buffer.from(file), { 'Content-Type': 'application/octet-stream', 'X-Pack-Password': ROUTE_PHRASE });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.counts.conflicts, r.body.items.filter((i) => i.conflict).length);
    assert.ok(r.body.counts.conflicts >= 4, 'everything is already in the same channel');
    const before = a.s.automations.length;
    r = await req(x, 'POST', '/stream/bot/api/packs/apply', { choices: { 'automation:a2': 'rename', 'bogus key!': 'replace' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(a.s.automations.length, before + 1);
    assert.equal(a.s.automations.at(-1).enabled, false);
    r = await req(x, 'POST', '/stream/bot/api/packs/export', { name: 'Empty' });
    assert.equal(r.status, 400);
});
