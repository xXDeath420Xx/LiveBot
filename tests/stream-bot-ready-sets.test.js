/*
 * The ready-made sets (SBOT-46, and the "end of stream" one of SBOT-45): what is in them, seen before adding; added switched off and like
 * any pack; a post in Discord only where the streamer said and may post; the pages that offer them.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { registerEventType } from '../core/stream-bot/events.js';
import { CONTROL_EVENT_TYPES } from '../core/stream-bot/control/events.js';
import { STREAM_ENDED, SESSION_VARS } from '../core/stream-bot/stream-numbers.js';
import { createRenderer, registerTemplateVars, templateWarnings } from '../core/stream-bot/render.js';
import { checkConditions, createLimiter } from '../core/stream-bot/conditions.js';
import { checkAutomation } from '../core/stream-bot/import/mapper.js';
import { validateConfig, isOverlayType } from '../core/stream-bot/overlays/config.js';
import { createPackService, mapSteps } from '../core/stream-bot/packs/service.js';
import { registerActionType } from '../core/stream-bot/actions.js';
import { blueskySteps } from '../core/stream-bot/bluesky/index.js';
import { buildPack, packKeys } from '../core/stream-bot/packs/format.js';
import { READY_SETS } from '../core/stream-bot/packs/library.js';
import { createPacksRouter } from '../dashboard/routes/studio-web-packs.js';
import { studioPage } from './fixtures/studio-page.js';

for (const t of [...CONTROL_EVENT_TYPES, STREAM_ENDED]) registerEventType(t);
for (const s of blueskySteps({})) registerActionType(s);
registerTemplateVars({ names: SESSION_VARS.map(([n]) => `session.${n}`), values: () => ({}) });
const KEYS = packKeys('ab'.repeat(32));
const HERE = { guildId: '100000000000000001', channelId: '100000000000000002' };
const steps = (a) => { const out = []; mapSteps(a.actions, (s) => { out.push(s); return s; }); return out; };

/** An empty channel, and the pack service over it. */
function channel() {
    const s = { automations: [], overlays: [] };
    let n = 0;
    const none = async () => [];
    const sources = { isOverlayType, channelBots: none, listTimers: none, listCommands: none, savedRewards: none,
        listAutomations: async () => s.automations, createAutomation: async (p, a) => { s.automations.push({ ...a, id: ++n }); return n; }, updateAutomation: async (p, id, a) => { Object.assign(s.automations.find((x) => x.id === id), a); },
        listOverlays: async () => s.overlays, createOverlay: async (p, o) => { s.overlays.push({ ...o, id: ++n }); return { ok: true, id: n }; } };
    return { ...s, profile: { id: 7 }, svc: createPackService({ sources, keys: KEYS, activity: async () => true, render: createRenderer({}) }) };
}

test('every set: passes the same check as an import, knows every value it uses, answers on each platform, brings no picture or sound', () => {
    assert.deepEqual(READY_SETS.map((s) => s.key), ['thanks', 'raid', 'break', 'ending', 'bluesky']);
    for (const { content, name, description } of READY_SETS) {
        for (const a of content.automations) {
            const chk = checkAutomation({ ...a, actions: mapSteps(a.actions, (s) => (s.type === 'discord.post' ? { ...s, ...HERE } : s)) });
            assert.deepEqual([a.name, chk.errors], [a.name, []]);
            for (const s of steps(a)) {
                assert.deepEqual([...templateWarnings(s.text || ''), ...templateWarnings(s.target || '')], [], a.name);
                if (s.type === 'chat.send' || s.type.startsWith('bluesky.')) assert.ok(['event', 'all'].includes(s.platform), `${a.name} is not tied to one platform`);
            }
        }
        for (const o of content.overlays || []) {
            const v = validateConfig(o.type, o.config);
            assert.deepEqual([v.ok, /"(?:media|sound|background|image)":"[^"]/.test(JSON.stringify(v.value))], [true, false], o.name);
        }
        const words = [name, description, ...content.automations.flatMap((a) => [a.name, a.note, ...steps(a).map((s) => s.text)]), ...(content.overlays || []).flatMap((o) => [o.name, o.note, ...Object.values(o.config)])].filter(Boolean).join('\n');
        assert.doesNotMatch(words, /[!]\s|[!]$|\p{Extended_Pictographic}/u, 'calm words');
    }
});

test('commands are for the streamer and moderators; a gifted sub is not thanked twice; a wave of follows does not fill the chat', () => {
    const find = (set, ref) => READY_SETS.find((s) => s.key === set).content.automations.find((a) => a.ref === ref);
    const may = (a, ev, limiter = createLimiter({})) => checkConditions(a.conditions, ev, { automationId: 1, limiter }).ok;
    for (const [set, ref] of [['raid', 'welcome'], ['break', 'brb'], ['break', 'back']]) {
        assert.deepEqual([[], ['subscriber'], ['moderator'], ['broadcaster']].map((roles) => may(find(set, ref), { type: 'chat', user: { roles } })), [false, false, true, true], ref);
    }
    assert.deepEqual([true, false].map((isGift) => may(find('thanks', 'sub'), { type: 'sub', metadata: { isGift } })), [false, true]);
    assert.equal(may(find('thanks', 'member'), { type: 'membership', metadata: {} }), true);
    const limiter = createLimiter({}); let said = 0;
    for (let i = 0; i < 20; i++) if (may(find('thanks', 'follow'), { type: 'follow' }, limiter)) { said++; limiter.record(1, find('thanks', 'follow').conditions, { type: 'follow' }); }
    assert.equal(said, 5);
});

test('look inside: when it starts and what it says, with example names; the streamer\'s own numbers are not needed', async () => {
    const sets = await channel().svc.readySets();
    const line = (key, name) => { const it = sets.find((s) => s.key === key).items.find((i) => i.name === name); return [it.when, ...(it.does || [])]; };
    assert.deepEqual(line('thanks', 'Thank a new follower'), ['Follow', 'Send a chat message: “Welcome, MapleFan_88. Thank you for the follow.”']);
    assert.deepEqual(line('thanks', 'Thank for gifted subs').slice(1), ['Send a chat message: “MapleFan_88 gifted 5 subs. Thank you.”', 'Send a chat message: “Somebody gifted 5 subs. Thank you.”']);
    assert.deepEqual(line('raid', 'Welcome a raid'), ['Raid', 'Send a chat message: “BrambleByte_Live brings 42 viewers. Welcome, everyone.”', 'Shout out a channel: “bramblebyte_live”']);
    assert.equal(line('break', 'Be right back')[0], 'Chat message “!brb”');
    assert.deepEqual(line('ending', 'Thank everyone after the stream')[1], 'Post in Discord: “That was the stream: 3h 20m long, with 12 new followers, 3 subs and 2 raids. Thank you for watching.”');
    assert.deepEqual(line('bluesky', 'Tell Bluesky that I am live'), ['Stream went live', 'Set my Bluesky live badge', 'Post on Bluesky with title and picture: “I am live: Cozy farming with the chat”']);
    assert.deepEqual(sets.map((s) => s.discord), [false, false, false, true, false]);
    assert.doesNotMatch(JSON.stringify(sets), /[{}]session|undefined|\{user/);
});

test('adding: everything switched off; a second time nothing is doubled; the steps are the ones shown', async () => {
    const c = channel();
    const r = await c.svc.addReady(c.profile, 'thanks');
    assert.deepEqual([r.ok, r.counts, c.automations.length, c.overlays.map((o) => o.name)], [true, { created: 9 }, 8, ['Alerts']]);
    assert.ok(c.automations.every((a) => a.enabled === false && a.actions.length));
    const again = await c.svc.addReady(c.profile, 'thanks');
    assert.deepEqual([again.counts, c.automations.length, again.results[0].detail], [{ skipped: 9 }, 8, 'You already have one with this name, so it was left out']);
    assert.equal((await c.svc.addReady(c.profile, 'nope')).code, 'unknown_set');
});

test('a post in Discord: only with a channel chosen here; a pack that names its own server is not listened to', async () => {
    const c = channel();
    assert.equal((await c.svc.addReady(c.profile, 'ending')).code, 'discord');
    await c.svc.addReady(c.profile, 'ending', { discord: HERE });
    assert.deepEqual(c.automations[0].actions.map(({ guildId, channelId }) => ({ guildId, channelId })), [HERE]);
    const pack = buildPack({ name: 'P', keys: KEYS, content: { automations: [{ ref: 'a1', name: 'Post', trigger_type: 'stream.online', actions: [{ type: 'discord.post', guildId: '9'.repeat(18), channelId: '9'.repeat(18), text: 'Live' }] }] } });
    const p = await c.svc.preview(c.profile, JSON.stringify(pack));
    assert.deepEqual([p.items[0].problem, p.items[0].discord, p.items[0].does], [null, true, ['Post in Discord: “Live”']]);
    const left = await c.svc.apply(c.profile, {});
    assert.match(left.results[0].detail, /choose the server and channel/); assert.equal(c.automations.length, 1);
    await c.svc.preview(c.profile, JSON.stringify(pack));
    await c.svc.apply(c.profile, {}, { discord: HERE });
    assert.equal(c.automations[1].actions[0].guildId, HERE.guildId);
});

test('steps inside "Repeat" and the "otherwise" of a switch are part of a pack too', () => {
    const run = { type: 'automation.run', automationId: 3 };
    const tree = [{ type: 'loop', do: [run] }, { type: 'switch', cases: [{ actions: [run] }], otherwise: [run, { type: 'delay' }] }, { type: 'if', then: [], else: [run] }];
    const text = JSON.stringify(mapSteps(tree, (s) => (s.type === 'automation.run' ? null : s)));
    assert.equal(text, JSON.stringify([{ type: 'loop', do: [] }, { type: 'switch', cases: [{ actions: [] }], otherwise: [{ type: 'delay' }] }, { type: 'if', then: [], else: [] }]));
});

test('routes: signed in only; a server or channel the streamer may not post in is refused', async () => {
    const c = channel(); let user = { id: '100000000000000999' };
    const x = express(); x.use(express.json());
    x.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; next(); });
    x.use(createPacksRouter({ getSb: async () => ({ store: { ensureProfile: async () => c.profile } }), makeService: () => c.svc }));
    x.use('/ok', createPacksRouter({ getSb: async () => ({ store: { ensureProfile: async () => c.profile } }), makeService: () => c.svc, discordTarget: (req) => req.body.discord }));
    const srv = x.listen(0, '127.0.0.1'); await new Promise((r) => srv.once('listening', r));
    const ask = (method, path, body) => new Promise((resolve, reject) => { const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => { let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) })); }); r.on('error', reject); r.end(body ? JSON.stringify(body) : undefined); });
    const API = '/stream/bot/api/packs/ready';
    try {
        assert.equal((await ask('GET', API)).body.sets.length, 5);
        const no = await ask('POST', API, { key: 'ending', discord: HERE });   // no such server among those the user manages
        assert.deepEqual([no.status, no.body.message, c.automations.length], [403, 'You do not manage that server, or CertiFried cannot post in that channel. Choose another one.', 0]);
        assert.equal((await ask('POST', '/stream/bot/api/packs/apply', { choices: {}, discord: HERE })).status, 403);
        assert.equal((await ask('POST', API, { key: 'ending' })).body.message, 'Choose the Discord server and channel first.');
        assert.equal((await ask('POST', `/ok${API}`, { key: 'ending', discord: HERE })).body.counts.created, 1);
        user = null; assert.deepEqual([(await ask('GET', API)).status, (await ask('POST', API, { key: 'thanks' })).status], [401, 401]);
    } finally { srv.close(); }
});

const sets = await channel().svc.readySets();
const scripts = ['studio-web/common.js', 'studio-web/ready-sets.js'];
const automations = (locals) => ({ automations: [], max: 200, profile: { id: 7 }, ...locals });
const one = { id: 1, name: 'Mine', enabled: true, triggerLabel: 'Follow', platforms: [], needs: [], actionsCount: 1, conditionsCount: 0 };

test('the empty Automations page offers them; a filled one links to them; an editor of somebody else\'s channel sees neither', async () => {
    const p = await studioPage('stream-bot/automations', { scripts, locals: automations(), api: { 'GET /stream/bot/api/packs/ready': { sets },
        'POST /stream/bot/api/packs/ready': (url, body) => ({ results: [{ kind: 'automation', name: 'Be right back', result: 'created' }, { kind: 'automation', name: 'Back again', result: 'skipped', detail: `You already have one with this name (${body.key})` }, { kind: 'overlay', name: 'Be right back', result: 'created' }] }) } });
    const brb = p.$('swr-in-break');
    assert.equal(brb.hidden, true);
    await p.click(p.all('[aria-controls="swr-in-break"]')[0]);
    assert.deepEqual([brb.hidden, p.all('[aria-controls="swr-in-break"]')[0].getAttribute('aria-expanded')], [false, 'true']);
    assert.match(brb.textContent, /When: Chat message “!brb”.*“Be right back\. Grab a drink, we go on in a few minutes\.”.*Only you and your moderators can use it\./s);
    await p.click(p.all('#swr-in-break .btn-primary')[0]);
    assert.deepEqual(p.calls.at(-1).body, { key: 'break', discord: null });
    assert.match(brb.textContent, /Added 1 automation, switched off\. Turn on what you want under Automations\.Added 1 overlay\. Get the address for OBS under Overlays\.Back again: You already have one with this name \(break\)\./);
    assert.doesNotMatch(p.$('swr').textContent, /undefined|null|\{/);
    const filled = await studioPage('stream-bot/automations', { scripts, locals: automations({ automations: [one] }) });
    assert.deepEqual([filled.$('swr'), filled.all('a[href="/studio/web/packs"]').some((a) => a.textContent === 'Ready-made sets')], [null, true]);
    for (const list of [[], [one]]) {
        const editor = await studioPage('stream-bot/automations', { scripts, locals: automations({ automations: list, cfEditing: { ownerName: 'Maple', areas: ['Automations'], inArea: true } }) });
        assert.doesNotMatch(editor.document.body.textContent, /Ready-made sets/);
    }
});

test('the Discord set asks for server and channel, each with a label', async () => {
    const p = await studioPage('stream-bot/automations', { scripts, locals: automations(), api: { 'GET /stream/bot/api/packs/ready': { sets }, 'GET /stream/bot/api/guilds': { guilds: [{ id: HERE.guildId, name: 'Maple Hollow' }] },
        'GET /stream/bot/api/guilds/*': { channels: [{ id: HERE.channelId, name: 'announcements' }] }, 'POST /stream/bot/api/packs/ready': { status: 400, message: 'Choose the Discord server and channel first.' } } });
    await p.click(p.all('[aria-controls="swr-in-ending"]')[0]);
    for (const s of p.all('#swr-in-ending select')) assert.ok(p.document.querySelector(`label[for="${s.id}"]`), s.id);
    await p.click(p.all('#swr-in-ending .btn-primary')[0]);
    assert.equal(p.text('swr-st-ending'), 'Choose the Discord server and channel first.');
    await p.set('swr-ending-guild', HERE.guildId);
    assert.match(p.text('swr-ending-channel'), /Choose a channel#announcements/);
    await p.set('swr-ending-channel', HERE.channelId);
    await p.click(p.all('#swr-in-ending .btn-primary')[0]);
    assert.deepEqual(p.calls.at(-1).body, { key: 'ending', discord: HERE });
});

test('the Alerts page offers them only while there is no alert box; the Packs page always, and shows what an uploaded pack does', async () => {
    const alerts = (overlays) => studioPage('studio-web-list', { scripts: [...scripts, 'studio-web/lists.js'], locals: { kind: 'alerts' }, api: { 'GET /stream/bot/api/packs/ready': { sets }, 'GET /stream/bot/api/overlays': { overlays } } });
    const empty = await alerts([]);
    assert.deepEqual([empty.$('swr').hidden, empty.all('#swr-list [aria-controls]').length], [false, 5]);
    const has = await alerts([{ id: 1, type: 'alerts', name: 'Alerts', summary: 'x' }]);
    assert.deepEqual([has.$('swr').hidden, has.calls.length], [true, 1], 'and does not ask for them');
    const item = { key: 'automation:a1', kind: 'automation', name: 'Post', conflict: false, problem: null, when: 'Stream went live', does: ['Post in Discord: “Live”'], discord: true };
    const p = await studioPage('studio-web-packs', { scripts: [...scripts, 'studio-web/packs.js'], api: { 'GET /stream/bot/api/packs/ready': { sets }, 'GET /stream/bot/api/guilds': { guilds: [{ id: HERE.guildId, name: 'Maple Hollow' }] },
        'GET /stream/bot/api/guilds/*': { channels: [{ id: HERE.channelId, name: 'news' }] }, 'POST /stream/bot/api/packs/apply': { results: [] }, 'GET /stream/bot/api/packs': { catalog: {}, preview: { pack: { name: 'P' }, signature: 'missing', items: [item] } } } });
    assert.equal(p.all('#swr-list [aria-controls]').length, 5);
    assert.match(p.text('swp-pv-rows'), /When: Stream went livePost in Discord: “Live”/);
    await p.set('swp-guild', HERE.guildId); await p.set('swp-channel', HERE.channelId); await p.click('swp-apply');
    assert.deepEqual(p.calls.find((c) => c.url.endsWith('/apply')).body, { choices: {}, discord: HERE });
});
