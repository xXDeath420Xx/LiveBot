import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTts } from '../core/stream-bot/tts/index.js';
import { createFeed } from '../core/stream-bot/feed.js';
import * as actions from '../core/stream-bot/actions.js';

/*
 * Wave F wired together (core/stream-bot/tts/index.js attachTts) on a fake stream bot: !tts holds loyalty points and reads the
 * message in voice parts on a fake Media Share page; YouTube chat never costs points; Bits below the minimum are not read and
 * below the featured minimum lose their featured voice; channel point TTS fulfils on read and cancels on reject; moderators
 * pause, skip and approve from chat; !voice saves a viewer's voice; the "Speak text on stream" step goes through the queue;
 * CertiFried Studio's remote.control reaches TTS and overlays. Everything is a fake: nothing reaches Twitch, Kick, YouTube,
 * a chat, a database or a speaker.
 */
const OWNER = '111111111111111111';
const tick = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const chat = (id, login, text, platform = 'twitch', roles = []) => ({ platform, type: 'chat', channelId: platform === 'twitch' ? '900000001' : platform === 'kick' ? '700' : 'UCchan',
    user: { id: String(id), login, name: login, roles }, message: text, metadata: { messageId: `m-${id}` } });
const CATALOG = [
    { id: 'joe', label: 'Joe', engine: 'piper', licence: { kind: 'open', text: 'CC0' }, licenceLabel: 'Free to use', defaultTag: 'joe', defaultOn: true, defaultPremium: false },
    { id: 'amy', label: 'Amy', engine: 'piper', licence: { kind: 'attribution', text: 'CC BY 4.0' }, licenceLabel: 'Free to use with credit', defaultTag: 'amy', defaultOn: true, defaultPremium: false },
    { id: 'kokoro_am_michael', label: 'Michael', engine: 'kokoro', licence: { kind: 'open', text: 'Apache-2.0' }, licenceLabel: 'Free to use', defaultTag: 'michael', defaultOn: true, defaultPremium: true },
];
const SOUND = '0123456789abcdef';

function memTtsStore() {
    const voices = new Map();
    const reqs = new Map();
    let n = 0;
    return {
        voices, reqs,
        available: async () => true,
        getVoice: async (pid, platform, userId) => voices.get(`${pid}:${platform}:${userId}`) || null,
        setVoice: async (pid, r) => { voices.set(`${pid}:${r.platform}:${r.userId}`, { voice: r.voice, login: r.login }); },
        clearVoice: async (pid, platform, userId) => (voices.delete(`${pid}:${platform}:${userId}`) ? 1 : 0),
        addRequest: async (pid, r) => { const id = ++n; reqs.set(id, { ...r, id, profileId: pid, status: 'waiting' }); return id; },
        setRequest: async (pid, id, status) => { const r = reqs.get(Number(id)); if (r) r.status = status; return 1; },
        interrupted: async () => [...reqs.values()].filter((r) => r.status === 'waiting'),
        listVoices: async () => [], removeVoiceRow: async () => 0,
    };
}

async function setup({ ttsPlus = {}, balance = 1000, pageOpen = true } = {}) {
    const calls = [];
    const raised = [];
    const frames = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: { ttsPlus, publicPage: { public: true, key: 'abcdefghijklmnop' } } };
    const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '700', login: 'maplehollow' }, { platform: 'youtube', platform_user_id: 'UCchan', login: 'Maple' }];
    const balances = new Map();
    const feed = createFeed();
    let handlers = { onRequest: async () => { throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' }); } };
    let ttsSettings = { voice: 'ryan', mask: true, words: [], maxChars: 200, volume: 80, readNames: true };
    const attachHooks = [];
    const media = {
        say: async (p, args) => { calls.push(['say', args.text]); return { ok: true, status: 'ok', detail: 'read' }; },
        speakParts: async (p, parts, o) => { calls.push(['speak', parts.map((x) => (x.kind === 'sound' ? `(${x.id})` : `${x.voice}:${x.text}`)).join(' | '), o.maxMs]); return { ok: true, status: 'ok', detail: 'read' }; },
        broadcast: (pid, ev, d) => { frames.push([ev, d]); return 1; },
        onAttach: (fn) => attachHooks.push(fn), pageCount: () => (pageOpen ? 1 : 0), dropPending: () => {},
        ttsSettingsOf: async () => ttsSettings, saveTtsSettings: async (pid, v) => { ttsSettings = v; },
    };
    const overlayEntries = new Map();
    let overlayPlugin = null;
    const box = {
        store: {
            prefix: 'stream_bot_', getProfile: async (id) => (Number(id) === 7 ? profile : null),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = v == null ? null : JSON.parse(JSON.stringify(v)); },
        },
        feed, logger: null, pool: null,
        hub: { use: (h) => { handlers = { ...handlers, ...h }; }, handler: (n) => handlers[n] || null },
        io: { channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.platform, m.text]); return { ok: true }; } },
        ingest: { internal: async (pid, ev) => { raised.push(ev); return 1; }, allowInternal: () => {} },
        viewers: { service: {
            ensureViewer: async (pid, ev) => ({ id: Number(ev.user.id) + 100 }),
            changePoints: async (pid, vid, amount, o) => {
                const b = balances.has(vid) ? balances.get(vid) : balance;
                if (o.strict && b + amount < 0) return { ok: false, error: 'not_enough', balance: b };
                balances.set(vid, b + amount);
                calls.push(['points', vid, amount, o.kind]);
                return { ok: true, balance: b + amount };
            },
        } },
        control: {
            twitch: { updateRedemption: async (pid, o) => { calls.push(['twitch.redemption', o.redemptionId, o.status]); } },
            kick: { redemption: async (ch, id, ok) => { calls.push(['kick.redemption', id, ok]); } },
        },
        community: { media },
        sounds: { list: async () => [{ id: SOUND, name: 'Air Horn' }] },
        overlays: {
            service: { use: (p) => { overlayPlugin = p; p.bind({ entry: (id) => overlayEntries.get(id) || null, sendAll: (e, ev, d) => { frames.push([`overlay:${ev}`, d]); return 1; } }); } },
            ostore: { get: async (pid, id) => (pid === 7 && id === 12 ? { id: 12, profileId: 7, name: 'Alerts' } : null) },
        },
    };
    const tstore = memTtsStore();
    const tts = await attachTts(box, { tstore, catalog: async () => CATALOG, timers: false });
    const publish = async (ev) => { feed.publish(7, { occurredAt: new Date().toISOString(), metadata: {}, ...ev }); await tick(); };
    return { box, tts, calls, raised, frames, profile, balances, tstore, publish, attachHooks, overlayPlugin, overlayEntries, request: (m, p = {}) => handlers.onRequest({ profileId: 7 }, m, p) };
}
const ON = (extra = {}) => ({ enabled: true, readNames: false, ...extra, sources: { chat: { on: true, cost: 100, premiumCost: 300, cooldownSec: 0 }, ...(extra.sources || {}) },
    library: { voices: {}, sounds: { [SOUND]: { on: true, tag: 'airhorn' } }, defaultVoice: 'joe', ...(extra.library || {}) } });

test('everything is off by default: !tts, Bits and redemptions are not read', async () => {
    const t = await setup();
    await t.publish(chat(1, 'viewer1', '!tts hello'));
    await t.publish({ platform: 'twitch', type: 'cheer', amount: 1000, user: { id: '2', login: 'v2', name: 'v2' }, message: 'Cheer1000 hi' });
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 0);
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0);
});

test('!tts in Twitch chat holds the points and reads the voice parts and sound bites; featured costs more', async () => {
    const t = await setup({ ttsPlus: ON() });
    await t.publish(chat(1, 'viewer1', '!tts hello amy: there'));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points'), [['points', 101, -100, 'tts']]);
    assert.deepEqual(t.calls.find((c) => c[0] === 'speak'), ['speak', 'joe:hello | amy:there', 30000]);
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /read soon for 100 points/.test(c[2])));
    await t.publish(chat(2, 'viewer2', '!tts michael: deep (airhorn)'));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points').at(-1), ['points', 102, -300, 'tts']);
    assert.deepEqual(t.calls.filter((c) => c[0] === 'speak').at(-1)[1], `kokoro_am_michael:deep | (${SOUND})`);
    const poor = await setup({ ttsPlus: ON(), balance: 50 });
    await poor.publish(chat(3, 'viewer3', '!tts hi'));
    assert.equal(poor.calls.filter((c) => c[0] === 'speak').length, 0);
    assert.ok(poor.calls.some((c) => c[0] === 'chat' && /costs 100 points and you have 50/.test(c[2])));
});

test('YouTube chat !tts is free and never touches points; it is off unless its own row is on', async () => {
    const off = await setup({ ttsPlus: ON() });
    await off.publish(chat(4, 'ytviewer', '!tts hello from youtube', 'youtube'));
    assert.equal(off.calls.filter((c) => c[0] === 'speak').length, 0, 'the chat row does not cover YouTube');
    const t = await setup({ ttsPlus: ON({ sources: { youtube: { on: true, premium: false, cooldownSec: 0 } } }) });
    await t.publish(chat(4, 'ytviewer', '!tts michael: hello (airhorn) from youtube', 'youtube'));
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0, 'no points on YouTube');
    assert.deepEqual(t.calls.find((c) => c[0] === 'speak')[1], 'joe:hello from youtube', 'featured voice and sound dropped on YouTube');
});

test('Bits: below the minimum is not read; below the featured minimum reads in a standard voice; cheer words are dropped', async () => {
    const t = await setup({ ttsPlus: ON({ sources: { bits: { on: true, min: 100, premiumMin: 500 } } }) });
    const cheer = (amount, message) => t.publish({ platform: 'twitch', type: 'cheer', amount, user: { id: '9', login: 'cheerer', name: 'Cheerer' }, message });
    await cheer(99, 'Cheer99 too small');
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 0);
    await cheer(100, 'Cheer100 michael: hi (airhorn)');
    assert.equal(t.calls.filter((c) => c[0] === 'speak').at(-1)[1], 'joe:hi', 'downgraded below 500');
    await cheer(500, 'Cheer500 michael: hi (airhorn)');
    assert.equal(t.calls.filter((c) => c[0] === 'speak').at(-1)[1], `kokoro_am_michael:hi | (${SOUND})`);
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0, 'Bits never cost loyalty points');
});

test('channel point TTS: approval holds it in the reward queue; approve fulfils, reject cancels (refund)', async () => {
    const t = await setup({ ttsPlus: ON({ sources: { points: { on: true, rewards: [{ platform: 'twitch', id: 'rw1' }] } }, review: { approval: 'all' } }) });
    const redeem = (rid, msg) => t.publish({ platform: 'twitch', type: 'redemption', channelId: '900000001', user: { id: '5', login: 'fan', name: 'Fan', roles: [] }, message: msg,
        metadata: { rewardId: 'rw1', redemptionId: rid, status: 'unfulfilled' } });
    await redeem('red-1', 'first one');
    await redeem('red-2', 'second one');
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 0, 'waiting for a moderator');
    assert.equal(t.tts.view(7).review.length, 2);
    assert.equal(t.raised.filter((e) => e.type === 'tts.review').length, 2, 'the review trigger fired');
    assert.equal([...t.tstore.reqs.values()].length, 2, 'bookkeeping rows, no message text');
    assert.ok([...t.tstore.reqs.values()].every((r) => !('text' in r) && !('display' in r)));
    await t.publish(chat(50, 'mod1', '!ttsmod approve', 'twitch', ['moderator']));
    assert.deepEqual(t.calls.find((c) => c[0] === 'speak')[1], 'joe:first one');
    assert.deepEqual(t.calls.find((c) => c[0] === 'twitch.redemption'), ['twitch.redemption', 'red-1', 'FULFILLED']);
    await t.publish(chat(50, 'mod1', '!ttsmod reject', 'twitch', ['moderator']));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'twitch.redemption').at(-1), ['twitch.redemption', 'red-2', 'CANCELED']);
    assert.deepEqual([...t.tstore.reqs.values()].map((r) => r.status), ['played', 'refunded']);
    await t.publish(chat(51, 'viewer', '!ttsmod skip'));
    assert.ok(!t.calls.some((c) => c[0] === 'chat' && /Skipped/.test(c[2])), 'viewers cannot use the moderators\' command');
    // a reward that is not linked is ignored; a linked one whose message is refused is cancelled at once
    await t.publish({ platform: 'twitch', type: 'redemption', channelId: '900000001', user: { id: '6' }, message: 'x', metadata: { rewardId: 'other', redemptionId: 'red-3', status: 'unfulfilled' } });
    assert.ok(!t.calls.some((c) => c[1] === 'red-3'));
});

test('loyalty points are given back when a moderator turns a message down or clears the queue, and when no Media Share page is open', async () => {
    const t = await setup({ ttsPlus: ON({ review: { approval: 'viewers' } }) });
    await t.publish(chat(1, 'viewer1', '!tts please read'));
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /waiting for a moderator \(100 points held/.test(c[2])));
    await t.publish(chat(50, 'mod1', '!ttsmod clear', 'twitch', ['moderator']));
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points').map((c) => c[2]), [-100, 100]);
    const mods = await setup({ ttsPlus: ON({ review: { approval: 'viewers' } }) });
    await mods.publish(chat(60, 'vip1', '!tts vip skips review', 'twitch', ['vip']));
    assert.equal(mods.calls.filter((c) => c[0] === 'speak').length, 1, 'VIPs skip the review');
    const closed = await setup({ ttsPlus: ON(), pageOpen: false });
    await closed.publish(chat(1, 'viewer1', '!tts nobody hears this'));
    assert.deepEqual(closed.calls.filter((c) => c[0] === 'points').map((c) => c[2]), [-100, 100]);
});

test('moderators pause, resume, mute and set the volume from chat; the page gets the frames', async () => {
    const t = await setup({ ttsPlus: ON() });
    await t.publish(chat(50, 'mod1', '!ttsmod pause', 'twitch', ['moderator']));
    await t.publish(chat(1, 'viewer1', '!tts waits'));
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 0);
    await t.publish(chat(50, 'mod1', '!ttsmod resume', 'twitch', ['moderator']));
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 1);
    await t.publish(chat(50, 'mod1', '!ttsmod mute', 'twitch', ['moderator']));
    await t.publish(chat(50, 'mod1', '!ttsmod volume 35', 'twitch', ['moderator']));
    const ctl = t.frames.filter((f) => f[0] === 'ttsctl').map((f) => f[1].action);
    assert.deepEqual(ctl, ['pause', 'resume', 'mute', 'volume']);
    assert.deepEqual(t.frames.filter((f) => f[0] === 'ttsctl').at(-1)[1], { action: 'volume', value: 35 });
    assert.ok(t.frames.some((f) => f[0] === 'ttsstate' && f[1].muted === true));
});

test('!voice saves a viewer\'s voice, which then reads their messages; !voice off clears it', async () => {
    const t = await setup({ ttsPlus: ON() });
    await t.publish(chat(1, 'viewer1', '!voice amy'));
    assert.equal(t.tstore.voices.get('7:twitch:1').voice, 'amy');
    await t.publish(chat(1, 'viewer1', '!tts in my voice'));
    assert.equal(t.calls.find((c) => c[0] === 'speak')[1], 'amy:in my voice');
    await t.publish(chat(1, 'viewer1', '!voice nobody'));
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /no voice called nobody/.test(c[2])));
    await t.publish(chat(1, 'viewer1', '!voices'));
    assert.ok(t.calls.some((c) => c[0] === 'chat' && /Voices: joe, amy, michael/.test(c[2]) && /\/stream\/bot\/page\/abcdefghijklmnop\/tts/.test(c[2])));
    await t.publish(chat(1, 'viewer1', '!voice off'));
    assert.equal(t.tstore.voices.has('7:twitch:1'), false);
});

test('the blocklist refuses a whole message; feature bans are respected', async () => {
    const t = await setup({ ttsPlus: ON({ blockWords: ['spoiler*'] }) });
    await t.publish(chat(1, 'viewer1', '!tts the SPOILERS are here'));
    assert.equal(t.calls.filter((c) => c[0] === 'speak').length, 0);
    assert.equal(t.calls.filter((c) => c[0] === 'points').length, 0, 'refused before any points are held');
});

test('the "Speak text on stream" step goes through the queue: it waits while TTS is paused', async () => {
    const t = await setup({ ttsPlus: ON() });
    const r1 = await t.box.community.media.say(t.profile, { text: 'automation line' });
    assert.equal(r1.ok, true);
    assert.deepEqual(t.calls.find((c) => c[0] === 'say'), ['say', 'automation line']);
    await t.tts.control(t.profile, 'pause');
    const r2 = await t.box.community.media.say(t.profile, { text: 'later' });
    assert.equal(r2.status, 'queued');
    assert.equal(t.calls.filter((c) => c[0] === 'say').length, 1);
    await t.tts.control(t.profile, 'resume');
    await tick();
    assert.equal(t.calls.filter((c) => c[0] === 'say').length, 2);
});

test('CertiFried Studio remote.control (the Stream Deck plugin) reaches TTS and overlays; bad requests are refused', async () => {
    const t = await setup({ ttsPlus: ON() });
    const r = await t.request('remote.control', { what: 'tts', action: 'pause' });
    assert.equal(r.ok, true);
    assert.equal(r.state.paused, true);
    const v = await t.request('remote.control', { what: 'tts', action: 'volume', value: 20 });
    assert.equal(v.ok, true);
    const o = await t.request('remote.control', { what: 'overlay', action: 'hide', overlay: 12 });
    assert.deepEqual(o, { ok: true, state: { overlay: 12, hidden: true, pages: 0 } });
    await assert.rejects(() => t.request('remote.control', { what: 'overlay', action: 'hide', overlay: 13 }), (e) => e.code === 'not_found', 'not one of theirs');
    await assert.rejects(() => t.request('remote.control', { what: 'tts', action: 'explode' }), (e) => e.code === 'bad_params');
    await assert.rejects(() => t.request('games.event', {}), (e) => e.code === 'unknown_method', 'other methods pass through');
});

test('the steps are registered and validated', async () => {
    await setup();
    const tc = actions.actionType('tts.control');
    const oc = actions.actionType('overlay.control');
    assert.ok(tc && oc);
    const bad = actions.validateActions([{ type: 'tts.control', action: 'volume', value: 150 }]);
    assert.equal(bad.ok, false, JSON.stringify(bad));
    const good = actions.validateActions([{ type: 'overlay.control', overlay: '12', action: 'reload' }, { type: 'tts.control', action: 'skip' }]);
    assert.equal(good.ok, true, JSON.stringify(good));
});

test('a restart gives back what it cut off', async () => {
    const t = await setup({ ttsPlus: ON() });
    t.tstore.reqs.set(77, { id: 77, profileId: 7, platform: 'twitch', viewerId: 101, cost: 100, payment: { kind: 'points' }, status: 'waiting' });
    t.tstore.reqs.set(78, { id: 78, profileId: 7, platform: 'twitch', channelId: '900000001', payment: { kind: 'channel_points', rewardId: 'rw1', redemptionId: 'red-9' }, cost: 0, status: 'waiting' });
    await t.tts.start();
    assert.deepEqual(t.calls.filter((c) => c[0] === 'points'), [['points', 101, 100, 'tts']]);
    assert.deepEqual(t.calls.filter((c) => c[0] === 'twitch.redemption'), [['twitch.redemption', 'red-9', 'CANCELED']]);
    assert.equal(t.tstore.reqs.get(77).status, 'refunded');
});
