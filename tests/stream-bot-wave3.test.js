import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import * as actions from '../core/stream-bot/actions.js';
import * as events from '../core/stream-bot/events.js';
import * as conditions from '../core/stream-bot/conditions.js';
import * as render from '../core/stream-bot/render.js';
import { createEngine } from '../core/stream-bot/engine.js';
import { createTipFeeds } from '../core/stream-bot/tip-feeds.js';
import { STREAM_BOT_SCOPES, FORBIDDEN_SCOPES, TWITCH_FEATURES, reapproveNeeded } from '../core/stream-bot/scopes.js';
import { EXTRA_EVENT_TYPES, normaliseExtraTwitch, describeExtra, hookId } from '../core/stream-bot/extras/events.js';
import { createSignals, flowActions, parseList, editList, readList } from '../core/stream-bot/extras/flow.js';
import { validateHookOption, verifySignature, parseBody, hookEvent, hookVars, createHookFinder, HOOK_KEY } from '../core/stream-bot/extras/hooks.js';
import { createChatPatterns, repeated, tokens } from '../core/stream-bot/extras/chat-patterns.js';
import { createPronouns, pronounText } from '../core/stream-bot/extras/pronouns.js';
import { createEmoteWatch, diff } from '../core/stream-bot/extras/emote-watch.js';
import { parseDonorDriveRef, createDonorDrivePoller } from '../core/stream-bot/extras/tips.js';
import { createExtraGames } from '../core/stream-bot/extras/games.js';
import { extrasWithDefaults, validateExtras } from '../core/stream-bot/extras/settings.js';
import { extraActions, currencyCondition } from '../core/stream-bot/extras/register.js';
import { extraDrafts } from '../core/stream-bot/extras/seed.js';
import { bossDamage, bossHit, freshBoss, parseSponsors, createExtraWidgets } from '../core/stream-bot/overlays/extra-widgets.js';
import { applyLook, looksFor } from '../core/stream-bot/overlays/gallery.js';
import { validateConfig, defaultConfig, OVERLAY_TYPES } from '../core/stream-bot/overlays/config.js';
import { currencyDdl } from '../migrations/483_stream_bot_currencies.js';
import { createHooksRouter, patreonSignatureOk, shopifySignatureOk } from '../dashboard/routes/stream-bot-hooks.js';

/*
 * Wave 3 of the stream feature-parity backlog, server side (core/stream-bot/extras and the engine's flow steps): Repeat,
 * switch, stop and skip, signals, lists, the run log; the extra Twitch triggers; Webhook received and its routes; Tipeee,
 * Patreon, Shopify, DonorDrive and Streamlabs charity; combos and pyramids; pronouns; 7TV / BetterTTV emote changes;
 * auctions, emote bingo, vote kick and extra currencies; the Stream Boss, Sponsors and Clock overlays and ready-made looks.
 * Pure: fakes only, no database, no network.
 */

// Register once, as attachExtras does.
for (const def of EXTRA_EVENT_TYPES) events.registerEventType(def);
events.registerNormaliser('twitch', normaliseExtraTwitch);
events.registerDescriber(describeExtra);
conditions.registerTriggerOption('hook', validateHookOption);
const signals = createSignals();
for (const def of flowActions({ signals })) actions.registerActionType(def);
const gamesRef = { current: null };
for (const def of extraActions(gamesRef)) actions.registerActionType(def);
conditions.registerConditionType(currencyCondition(gamesRef));
render.registerTemplateVars(hookVars);

const profile = { id: 1, ownerDiscordId: '1', webhookAllowHosts: [] };
function memVars() {
    const m = new Map();
    return {
        m,
        async get(pid, owner, key) { return m.has(`${pid}|${owner}|${key}`) ? m.get(`${pid}|${owner}|${key}`) : null; },
        async set(pid, owner, key, value) { m.set(`${pid}|${owner}|${key}`, String(value)); return { ok: true }; },
        async incr(pid, owner, key, by) { const v = Number(m.get(`${pid}|${owner}|${key}`) || 0) + by; m.set(`${pid}|${owner}|${key}`, String(v)); return { value: v }; },
        async del() { return { deleted: true }; },
    };
}
function engineWith(store = {}) {
    const vs = memVars();
    const runs = [];
    const st = {
        variableStore: vs, enabledAutomationsFor: async () => [], getAutomation: async () => null,
        createRun: async () => runs.length + 1, finishRun: async (id, r) => { runs.push(r); }, touchAutomation: async () => {}, ...store,
    };
    const rnd = render.createRenderer({ variableStore: vs });
    const engine = createEngine({ store: st, render: rnd, io: { channelsFor: async () => [] }, sleep: async () => {} });
    return { engine, runs, vs };
}
const auto = (acts, extra = {}) => ({ id: 9, name: 'A', enabled: true, trigger_type: 'follow', trigger_config: {}, conditions: [], actions: acts, ...extra });
const ev = (o = {}) => ({ platform: 'twitch', type: 'follow', channelId: '42', user: { id: '100', login: 'maple', name: 'Maple', roles: [] }, amount: null, currency: null, message: null, metadata: {}, occurredAt: new Date(), ...o });
const v = (list) => actions.validateActions(list);

// ── W3.9 flow ──
test('Repeat runs its steps a number of times with {args.index}, and stops at the limit', async () => {
    const { engine, runs } = engineWith();
    const list = v([{ type: 'loop', mode: 'times', count: 3, do: [{ type: 'args.set', name: 'last', value: '{args.index}' }, { type: 'log', text: 'round {args.index}' }] }]);
    assert.equal(list.ok, true, list.errors.join(' '));
    const out = await engine.runAutomation(profile, auto(list.value), ev());
    assert.equal(out.status, 'ok');
    const logs = out.steps.filter((s) => s.type === 'log').map((s) => s.detail);
    assert.deepEqual(logs, ['round 1', 'round 2', 'round 3']);
    assert.match(out.steps[0].detail, /ran 3 rounds/);
    assert.ok(runs.length);
    assert.equal(v([{ type: 'loop', mode: 'times', count: 51, do: [{ type: 'log', text: 'x' }] }]).ok, false);
    assert.equal(v([{ type: 'loop', mode: 'times', count: 2, do: [] }]).ok, false, 'an empty Repeat is refused');
});

test('Repeat over a list sets {args.item}; a stored JSON list and | lists both work', async () => {
    const { engine, vs } = engineWith();
    await vs.set(1, 'server', 'queue', JSON.stringify(['ann', 'bo']));
    const list = v([{ type: 'loop', mode: 'each', items: '{sdb:get:queue}', do: [{ type: 'log', text: '{args.index}:{args.item}' }] }]);
    const out = await engine.runAutomation(profile, auto(list.value), ev());
    assert.deepEqual(out.steps.filter((s) => s.type === 'log').map((s) => s.detail), ['1:ann', '2:bo']);
    assert.deepEqual(actions.listItems('a|b| |c'), ['a', 'b', 'c']);
    assert.deepEqual(actions.listItems('x\ny'), ['x', 'y']);
    const empty = await engine.runAutomation(profile, auto(v([{ type: 'loop', mode: 'each', items: '{sdb:get:nothing}', do: [{ type: 'log', text: 'x' }] }]).value), ev());
    assert.match(empty.steps[0].detail, /list was empty/);
});

test('Repeat while a check passes; skip, stop the loop and stop the run', async () => {
    const { engine } = engineWith();
    const list = v([
        { type: 'args.set', name: 'n', value: '0' },
        { type: 'loop', mode: 'while', check: { type: 'metadata', path: 'args.n', op: 'lt', value: '4' }, do: [
            { type: 'args.set', name: 'n', value: '{math:{args.n}+1}' },
            { type: 'if', check: { type: 'metadata', path: 'args.n', op: 'eq', value: '2' }, then: [{ type: 'flow.continue' }], else: [] },
            { type: 'log', text: 'n={args.n}' },
        ] },
        { type: 'loop', mode: 'times', count: 10, do: [{ type: 'log', text: 'b{args.index}' }, { type: 'if', check: { type: 'metadata', path: 'args.index', op: 'eq', value: '2' }, then: [{ type: 'flow.break', what: 'loop' }], else: [] }] },
        { type: 'flow.break', what: 'run' },
        { type: 'log', text: 'never' },
    ]);
    assert.equal(list.ok, true, list.errors.join(' '));
    const out = await engine.runAutomation(profile, auto(list.value), ev());
    const logs = out.steps.filter((s) => s.type === 'log').map((s) => s.detail);
    assert.deepEqual(logs, ['n=1', 'n=3', 'n=4', 'b1', 'b2']);
    assert.equal(out.status, 'ok');
    assert.equal(v([{ type: 'flow.continue' }]).ok, false, 'skip only inside a Repeat');
    assert.equal(v([{ type: 'flow.break', what: 'loop' }]).ok, false, 'stop the loop only inside a Repeat');
    assert.equal(v([{ type: 'flow.break', what: 'run' }]).ok, true);
});

test('A run carries out at most 300 steps, and Repeat cannot nest past three levels', async () => {
    const { engine } = engineWith();
    const inner = { type: 'loop', mode: 'times', count: 50, do: [{ type: 'log', text: 'x' }, { type: 'log', text: 'y' }, { type: 'log', text: 'z' }, { type: 'log', text: 'w' }] };
    const list = v([{ type: 'loop', mode: 'times', count: 50, do: [inner] }]);
    assert.equal(list.ok, true, list.errors.join(' '));
    const out = await engine.runAutomation(profile, auto(list.value), ev());
    assert.ok(out.steps.some((s) => /more than 300 steps/.test(s.detail)));
    assert.equal(out.status, 'partial');
    const deep = v([{ type: 'loop', mode: 'times', count: 2, do: [{ type: 'loop', mode: 'times', count: 2, do: [{ type: 'loop', mode: 'times', count: 2, do: [{ type: 'loop', mode: 'times', count: 2, do: [{ type: 'log', text: 'x' }] }] }] }] }]);
    assert.equal(deep.ok, false);
});

test('Switch picks the case by value (any of a|b, any case) or otherwise', async () => {
    const { engine } = engineWith();
    const list = v([{ type: 'switch', value: '{arg1}', cases: [{ match: 'red|Blue', actions: [{ type: 'log', text: 'cool' }] }, { match: 'yellow', actions: [{ type: 'log', text: 'warm' }] }], otherwise: [{ type: 'log', text: 'other' }] }]);
    assert.equal(list.ok, true, list.errors.join(' '));
    const run = async (msg) => (await engine.runAutomation(profile, auto(list.value, { trigger_type: 'chat' }), ev({ type: 'chat', message: msg }))).steps.filter((s) => s.type === 'log').map((s) => s.detail);
    assert.deepEqual(await run('!c BLUE'), ['cool']);
    assert.deepEqual(await run('!c yellow'), ['warm']);
    assert.deepEqual(await run('!c green'), ['other']);
    assert.equal(v([{ type: 'switch', value: '{arg1}', cases: [] }]).ok, false);
    assert.equal(actions.countSteps(list.value), 4);
    assert.deepEqual(actions.childLists(list.value[0]).length, 3);
});

test('Signals wake a waiting run with the value; an unanswered wait is skipped', async () => {
    const { engine } = engineWith();
    const waitList = v([{ type: 'signal.wait', name: 'go', seconds: 5, arg: 'sig' }, { type: 'log', text: 'got {args.sig}' }]).value;
    const waiting = engine.runAutomation(profile, auto(waitList, { id: 10 }), ev());
    await new Promise((r) => setImmediate(r));
    assert.equal(signals.pending(1), 1);
    const sent = await engine.runAutomation(profile, auto(v([{ type: 'signal.send', name: 'go', value: 'now {user.name}' }]).value, { id: 11 }), ev());
    assert.match(sent.steps[0].detail, /1 waiting run woken/);
    const done = await waiting;
    assert.equal(done.steps[1].detail, 'got now Maple');
    const s2 = createSignals({ setTimer: (fn) => { fn(); return 1; }, clearTimer: () => {} });
    assert.deepEqual(await s2.wait(1, 'x', 10), { ok: false });
    assert.equal(v([{ type: 'signal.wait', name: 'bad name!', seconds: 5 }]).ok, false);
});

test('Lists: change and read a stored JSON list', async () => {
    const { engine, vs } = engineWith();
    const list = v([
        { type: 'array.edit', scope: 'channel', key: 'q', op: 'push', value: '{user.name}' },
        { type: 'array.edit', scope: 'channel', key: 'q', op: 'push_unique', value: 'maple' },
        { type: 'array.edit', scope: 'channel', key: 'q', op: 'push', value: 'Bo' },
        { type: 'array.read', scope: 'channel', key: 'q', op: 'count', arg: 'n' },
        { type: 'array.read', scope: 'channel', key: 'q', op: 'join', value: ' & ', arg: 'all' },
        { type: 'array.edit', scope: 'channel', key: 'q', op: 'shift', arg: 'first' },
        { type: 'log', text: '{args.n} {args.all} {args.first}' },
    ]);
    assert.equal(list.ok, true, list.errors.join(' '));
    const out = await engine.runAutomation(profile, auto(list.value), ev());
    assert.equal(out.steps.at(-1).detail, '2 Maple & Bo Maple');
    assert.equal(await vs.get(1, 'server', 'q'), '["Bo"]');
    assert.deepEqual(parseList('a\nb'), ['a', 'b']);
    assert.deepEqual(editList(['a', 'b'], 'remove_at', '', 2).items, ['a']);
    assert.equal(readList(['a', 'b'], 'index', 'B'), '2');
    assert.equal(readList(['a'], 'contains', 'z'), 'no');
    assert.equal(v([{ type: 'array.edit', scope: 'channel', key: 'q', op: 'push', value: '' }]).ok, false);
});

// ── W3.5 Twitch triggers ──
test('Chat notices, outgoing raids, automatic rewards, shoutouts, charity campaigns, shared chat and whispers become triggers', () => {
    const n = (type, extra) => events.normaliseTwitch('channel.chat.notification', { broadcaster_user_id: '42', chatter_user_id: '7', chatter_user_login: 'ann', chatter_user_name: 'Ann', message_id: 'm1', notice_type: type, message: { text: 'hi' }, ...extra });
    assert.equal(n('prime_paid_upgrade', { prime_paid_upgrade: { sub_tier: '1000' } }).type, 'sub.upgrade');
    assert.equal(n('prime_paid_upgrade', { prime_paid_upgrade: { sub_tier: '1000' } }).metadata.from, 'prime');
    assert.equal(n('gift_paid_upgrade', { gift_paid_upgrade: { gifter_user_name: 'Bo' } }).metadata.gifter, 'Bo');
    assert.equal(n('pay_it_forward', { pay_it_forward: { gifter_is_anonymous: true } }).type, 'sub.pay_forward');
    assert.equal(n('bits_badge_tier', { bits_badge_tier: { tier: 1000 } }).amount, 1000);
    assert.equal(n('announcement', { announcement: { color: 'BLUE' } }).type, 'chat.announcement');
    assert.equal(n('unraid').type, 'raid.cancelled');
    assert.equal(n('watch_streak', { watch_streak: { streak_count: 3 } }).type, 'watch_streak', 'the core notices are unchanged');
    assert.equal(n('sub'), null);
    const out = events.normaliseTwitch('channel.raid', { from_broadcaster_user_id: '42', to_broadcaster_user_id: '9', to_broadcaster_user_login: 'bo', to_broadcaster_user_name: 'Bo', viewers: 12 }, 'channel.raid:out');
    assert.equal(out.type, 'raid.sent');
    assert.equal(out.channelId, '42');
    assert.equal(out.user.name, 'Bo');
    assert.equal(events.normaliseTwitch('channel.raid', { from_broadcaster_user_id: '9', to_broadcaster_user_id: '42', viewers: 3 }).type, 'raid', 'incoming raids are unchanged');
    const auto2 = events.normaliseTwitch('channel.channel_points_automatic_reward_redemption.add', { broadcaster_user_id: '42', user_id: '7', user_login: 'ann', user_name: 'Ann', id: 'r1', reward: { type: 'send_highlighted_message', channel_points: 150 }, message: { text: 'look' } });
    assert.equal(auto2.type, 'redemption.automatic');
    assert.equal(conditions.triggerMatches({ trigger_type: 'redemption.automatic', trigger_config: { reward: 'random_sub_emote_unlock' } }, auto2), false);
    assert.equal(conditions.triggerMatches({ trigger_type: 'redemption.automatic', trigger_config: { reward: 'send_highlighted_message' } }, auto2), true);
    assert.equal(events.normaliseTwitch('channel.shoutout.receive', { broadcaster_user_id: '42', from_broadcaster_user_id: '9', from_broadcaster_user_name: 'Bo', viewer_count: 50 }).type, 'shoutout.received');
    const ch = events.normaliseTwitch('channel.charity_campaign.progress', { broadcaster_user_id: '42', id: 'c', charity_name: 'Food', current_amount: { value: 12345, decimal_places: 2, currency: 'USD' }, target_amount: { value: 100000, decimal_places: 2, currency: 'USD' } });
    assert.equal(ch.amount, 123.45);
    assert.equal(ch.metadata.target, 1000);
    assert.equal(events.normaliseTwitch('channel.shared_chat.begin', { broadcaster_user_id: '42', host_broadcaster_user_name: 'Bo', participants: [{ broadcaster_user_name: 'Bo' }, { broadcaster_user_name: 'Me' }] }).metadata.channels.length, 2);
    const w = events.normaliseTwitch('user.whisper.message', { from_user_id: '7', from_user_login: 'ann', from_user_name: 'Ann', to_user_id: '42', whisper_id: 'w1', whisper: { text: 'psst' } });
    assert.equal(w.type, 'whisper');
    assert.equal(w.channelId, '42');
    assert.equal(w.raw, null, 'a whisper keeps no raw payload');
    assert.match(events.describeEvent(out), /You raided Bo/);
});

test('The Stream bot grant adds only charity and whispers, never follows or revenue scopes', () => {
    for (const s of FORBIDDEN_SCOPES) assert.ok(!STREAM_BOT_SCOPES.includes(s), s);
    assert.ok(STREAM_BOT_SCOPES.includes('channel:read:charity'));
    assert.ok(STREAM_BOT_SCOPES.includes('user:read:whispers'));
    assert.deepEqual(reapproveNeeded(STREAM_BOT_SCOPES.filter((s) => s !== 'user:read:whispers')), ['Whisper received trigger']);
    const covered = new Set(TWITCH_FEATURES.flatMap((f) => f.events));
    for (const t of ['sub.upgrade', 'raid.sent', 'redemption.automatic', 'shoutout.sent', 'charity.start', 'shared_chat.begin', 'whisper']) assert.ok(covered.has(t), t);
});

// ── W3.7 tips ──
test('Tipeee, Patreon, Shopify, DonorDrive and Streamlabs charity become tip, membership, order and charity events without personal data', () => {
    const t = events.normaliseTip('tipeee', { appKey: 'x', event: { id: 5, type: 'donation', parameters: { username: 'Ann', amount: 3, currency: 'EUR', message: 'yo' } } });
    assert.equal(t.type, 'tip');
    assert.equal(t.amount, 3);
    assert.equal(t.dedupeKey, 'tipeee:5');
    assert.equal(events.normaliseTip('tipeee', { event: { type: 'follow' } }), null);
    const p = events.normaliseTip('patreon', { trigger: 'members:pledge:create', body: { data: { id: 'm1', attributes: { full_name: 'Ann Smith', email: 'a@b.c', currently_entitled_amount_cents: 500, patron_status: 'active_patron' } }, included: [{ type: 'tier', attributes: { title: 'Gold' } }] } });
    assert.equal(p.type, 'membership');
    assert.equal(p.user.name, 'Ann');
    assert.equal(p.amount, 5);
    assert.equal(p.metadata.tier, 'Gold');
    assert.doesNotMatch(JSON.stringify(p), /a@b\.c|Smith/);
    assert.equal(events.normaliseTip('patreon', { trigger: 'members:delete', body: {} }), null);
    const s = events.normaliseTip('shopify', { topic: 'orders/create', order: { id: 77, total_price: '28.50', currency: 'GBP', email: 'x@y.z', customer: { first_name: 'Ann' }, line_items: [{ quantity: 2 }, { quantity: 1 }] } });
    assert.equal(s.type, 'merch_order');
    assert.equal(s.amount, 28.5);
    assert.equal(s.metadata.items, 3);
    assert.doesNotMatch(JSON.stringify(s), /x@y\.z|Ann/);
    const d = events.normaliseTip('donordrive', { donationID: 'D1', displayName: 'Bo', amount: 25, message: 'for the kids', recipientName: 'Me' });
    assert.equal(d.type, 'charity');
    assert.equal(d.platform, 'donordrive');
    const c = events.normaliseTip('streamlabs', { type: 'streamlabscharitydonation', message: [{ id: 9, from: 'Ann', amount: 10, currency: 'USD', charityName: 'Water' }] });
    assert.equal(c.type, 'charity');
    assert.equal(c.metadata.charity, 'Water');
    assert.equal(events.normaliseTip('streamlabs', { type: 'donation', message: [{ id: 1, name: 'A', amount: 2 }] }).type, 'tip', 'plain Streamlabs tips are unchanged');
    assert.ok(events.eventType('charity').platforms.includes('donordrive'));
});

class FakeSocket {
    static all = [];
    constructor(url) { this.url = url; this.sent = []; this.handlers = {}; FakeSocket.all.push(this); }
    on(n, f) { this.handlers[n] = f; }
    send(f) { this.sent.push(f); }
    close() { this.handlers.close?.(); }
    emit(n, d) { this.handlers[n]?.(d); }
}
test('Tipeee: joins the room on connect, answers pings, passes new-event tips on', async () => {
    FakeSocket.all = [];
    const got = [];
    const statuses = [];
    const store = { socketTipSources: async () => [{ id: 3, profileId: 1, source: 'tipeee', ref: 'ann', token: 'KEY123' }], setTipSourceStatus: async (id, s) => { statuses.push(s); } };
    const feeds = createTipFeeds({ store, ingest: { tipForSource: (row, p) => got.push([row.source, p]) }, WebSocket: FakeSocket, setTimer: () => null, clearTimer: () => {} });
    await feeds.refresh();
    const ws = FakeSocket.all[0];
    assert.match(ws.url, /^wss:\/\/sso-cf\.tipeeestream\.com\/socket\.io\/\?EIO=3&transport=websocket&access_token=KEY123$/);
    ws.emit('open');
    ws.emit('message', '0{"pingInterval":25000}');
    ws.emit('message', '2');
    assert.equal(ws.sent.at(-1), '3');
    ws.emit('message', '40');
    assert.equal(ws.sent.at(-1), '42["join-room",{"room":"KEY123","username":"ann"}]');
    assert.ok(statuses.includes('listening'));
    ws.emit('message', '42["new-event",{"event":{"type":"donation","parameters":{"amount":2}}}]');
    assert.equal(got.length, 1);
    assert.equal(got[0][0], 'tipeee');
    feeds.stop();
});

test('DonorDrive links are parsed for DonorDrive hosts only; the poller seeds first, then passes new donations on', async () => {
    assert.equal(parseDonorDriveRef('https://www.extra-life.org/participants/12345').ref, 'www.extra-life.org/participants/12345');
    assert.equal(parseDonorDriveRef('https://www.extra-life.org/index.cfm?fuseaction=donorDrive.participant&participantID=99').id, '99');
    assert.equal(parseDonorDriveRef('https://example.donordrive.com/teams/7').kind, 'teams');
    assert.equal(parseDonorDriveRef('https://evil.example/participants/1'), null);
    assert.equal(parseDonorDriveRef('http://127.0.0.1/participants/1'), null);
    let list = [{ donationID: 'a', amount: 5 }];
    const urls = [];
    const got = [];
    const store = { pollTipSources: async () => [{ id: 4, profileId: 1, source: 'donordrive', ref: 'www.extra-life.org/participants/12345' }], setTipSourceStatus: async () => {}, setTipSourceSeen: async () => {} };
    const poller = createDonorDrivePoller({ store, ingest: { tipForSource: async (row, d) => got.push(d.donationID) }, fetchImpl: async (u) => { urls.push(u); return { ok: true, status: 200, json: async () => list }; } });
    assert.equal(await poller.pollOnce(), 0);
    list = [{ donationID: 'c', amount: 1 }, { donationID: 'b', amount: 2 }, { donationID: 'a', amount: 5 }];
    assert.equal(await poller.pollOnce(), 2);
    assert.deepEqual(got, ['b', 'c'], 'oldest first');
    assert.equal(urls[0], 'https://www.extra-life.org/api/participants/12345/donations?limit=20');
});

// ── W3.4 webhooks ──
test('Webhook received: keys, signatures, body fields as {args.*} and only the automation that was called', async () => {
    const key = 'k'.repeat(30);
    assert.deepEqual(validateHookOption({ key }, () => {}), { key });
    const errs = [];
    assert.equal(validateHookOption({ key: 'short' }, (m) => errs.push(m)), null);
    assert.equal(errs.length, 1);
    const raw = Buffer.from('{"Title":"Hello there","n":3,"deep":{"a":1}}');
    const sig = crypto.createHmac('sha256', 's'.repeat(30)).update(raw).digest('hex');
    assert.equal(verifySignature('s'.repeat(30), raw, `sha256=${sig}`), true);
    assert.equal(verifySignature('s'.repeat(30), raw, 'sha256=00'), false);
    const parsed = parseBody(raw, 'application/json');
    assert.deepEqual(parsed.body, { title: 'Hello there', n: '3', deep: '{"a":1}' });
    assert.deepEqual(parseBody(Buffer.from('a=1&b=two'), 'application/x-www-form-urlencoded').body, { a: '1', b: 'two' });
    assert.deepEqual(parseBody(Buffer.from('just text'), 'text/plain').body, { text: 'just text' });
    const e = hookEvent(key, parsed);
    assert.equal(conditions.triggerMatches({ trigger_type: 'webhook.in', trigger_config: { hook: { key } } }, e), true);
    assert.equal(conditions.triggerMatches({ trigger_type: 'webhook.in', trigger_config: { hook: { key: 'z'.repeat(30) } } }, e), false);
    assert.equal(conditions.validateTrigger('webhook.in', { hook: { key, secret: 's'.repeat(30) } }).value.hook.secret, 's'.repeat(30));
    const { engine } = engineWith();
    const out = await engine.runAutomation(profile, auto(v([{ type: 'log', text: '{args.title} / {args.n}' }]).value, { trigger_type: 'webhook.in', trigger_config: { hook: { key } } }), e);
    assert.equal(out.steps[0].detail, 'Hello there / 3');
    const finder = createHookFinder({ db: { query: async () => [[{ id: 5, profile_id: 1, trigger_config: JSON.stringify({ hook: { key, secret: 'x'.repeat(24) } }) }, { id: 6, profile_id: 2, trigger_config: { hook: { key: 'y'.repeat(30) } } }]] } });
    assert.deepEqual(await finder.find(key), [{ profileId: 1, automationId: 5, secret: 'x'.repeat(24) }]);
    assert.deepEqual(await finder.find('nope'), []);
    assert.equal(hookId(key).length, 16);
    assert.ok(HOOK_KEY.test(key));
});

async function serve(router, fn) {
    const app = express();
    app.use(router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
test('The hooks router: signed and unsigned webhooks, Patreon and Shopify signatures, the dock-key API', async () => {
    const key = 'A'.repeat(32);
    const raised = [];
    const tips = [];
    let ran = null;
    const sb = {
        extras: { hooks: { find: async (k) => (k === key ? [{ profileId: 1, automationId: 5, secret: 'S'.repeat(30) }] : []) } },
        ingest: { internal: async (pid, e) => { raised.push([pid, e]); return 1; }, tipForSource: async (row, p) => { tips.push([row.source, p]); } },
        store: {
            tipSourceByHook: async (src, k) => (k === 'a'.repeat(32) ? { id: 8, profileId: 1, secret: 'shh' } : null),
            deviceByTokenHash: async () => ({ id: 3, kind: 'dock', profileId: 1, capabilities: [] }), getProfile: async () => ({ id: 1, enabled: true }), touchDevice: async () => {},
            getAutomation: async () => ({ id: 5, enabled: true, trigger_type: 'chat' }), listVariables: async () => [{ key_name: 'deaths', value_text: '3' }],
        },
        engine: { runAutomation: async (p, a, e, o) => { ran = o; return { runId: 1, status: 'ok' }; } },
    };
    await serve(createHooksRouter({ getSb: async () => sb }), async (base) => {
        const body = '{"x":1}';
        const unsigned = await fetch(`${base}/stream/bot/hook/${key}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
        assert.equal(unsigned.status, 401);
        const sig = crypto.createHmac('sha256', 'S'.repeat(30)).update(body).digest('hex');
        const ok = await fetch(`${base}/stream/bot/hook/${key}`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-certifried-signature': `sha256=${sig}` } });
        assert.equal(ok.status, 202);
        assert.equal(raised[0][1].type, 'webhook.in');
        assert.equal(raised[0][1].metadata.body.x, '1');
        assert.equal((await fetch(`${base}/stream/bot/hook/${'B'.repeat(32)}`, { method: 'POST', body })).status, 404);
        const pBody = JSON.stringify({ data: { id: 'm' } });
        const pSig = crypto.createHmac('md5', 'shh').update(pBody).digest('hex');
        assert.equal((await fetch(`${base}/stream/bot/tips/patreon/${'a'.repeat(32)}`, { method: 'POST', body: pBody, headers: { 'x-patreon-signature': 'f'.repeat(32), 'x-patreon-event': 'members:pledge:create' } })).status, 401);
        assert.equal((await fetch(`${base}/stream/bot/tips/patreon/${'a'.repeat(32)}`, { method: 'POST', body: pBody, headers: { 'x-patreon-signature': pSig, 'x-patreon-event': 'members:pledge:create' } })).status, 200);
        const sSig = crypto.createHmac('sha256', 'shh').update('{"id":1}').digest('base64');
        assert.equal((await fetch(`${base}/stream/bot/tips/shopify/${'a'.repeat(32)}`, { method: 'POST', body: '{"id":1}', headers: { 'x-shopify-hmac-sha256': sSig, 'x-shopify-topic': 'orders/create' } })).status, 200);
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(tips.map((t) => t[0]), ['patreon', 'shopify']);
        assert.equal(tips[0][1].trigger, 'members:pledge:create');
        assert.equal((await fetch(`${base}/stream/bot/hook/api/run`, { method: 'POST', body: '{"automationId":5}', headers: { 'content-type': 'application/json' } })).status, 401);
        const dock = 'sbk_' + 'a'.repeat(22);
        const run = await fetch(`${base}/stream/bot/hook/api/run`, { method: 'POST', body: JSON.stringify({ automationId: 5, args: { Choice: 'red', 'bad key!': 'x' } }), headers: { 'content-type': 'application/json', 'x-dock-key': dock } });
        assert.equal(run.status, 200);
        assert.deepEqual(ran.vars, { 'args.choice': 'red' });
        const vals = await (await fetch(`${base}/stream/bot/hook/api/values`, { headers: { 'x-dock-key': dock } })).json();
        assert.deepEqual(vals.values, [{ name: 'deaths', value: '3' }]);
    });
    assert.equal(patreonSignatureOk('k', Buffer.from('b'), 'zz'), false);
    assert.equal(shopifySignatureOk('k', Buffer.from('b'), ''), false);
});

// ── W3.8 chat patterns, pronouns, emotes ──
test('Emote combos end with a count; pyramids finish or break', () => {
    const raised = [];
    let t = 0;
    const p = createChatPatterns({ raise: (pid, e) => raised.push(e), now: () => t });
    const chat = (id, msg, platform = 'twitch') => { t += 1000; p.onChat(1, { type: 'chat', platform, channelId: '42', user: { id, login: `u${id}`, name: `U${id}`, roles: [] }, message: msg }); };
    chat('1', 'Kappa'); chat('2', 'Kappa'); chat('3', 'Kappa'); chat('4', 'hello');
    const combo = raised.find((e) => e.type === 'chat.combo');
    assert.equal(combo.amount, 3);
    assert.equal(combo.metadata.people, 3);
    assert.equal(combo.internal, true);
    raised.length = 0;
    chat('5', 'Pog'); chat('5', 'Pog Pog'); chat('5', 'Pog Pog Pog'); chat('5', 'Pog Pog'); chat('5', 'Pog');
    assert.equal(raised.find((e) => e.type === 'chat.pyramid').amount, 3);
    raised.length = 0;
    chat('6', 'LUL'); chat('6', 'LUL LUL'); chat('6', 'LUL LUL LUL'); chat('7', 'nope');
    const broken = raised.find((e) => e.type === 'chat.pyramid_broken');
    assert.equal(broken.user.id, '7');
    assert.equal(broken.metadata.builder, 'U6');
    assert.deepEqual(repeated('[emote:1:catJAM] [emote:1:catJAM]'), { word: 'catJAM', n: 2 });
    assert.deepEqual(tokens('a  b'), ['a', 'b']);
    raised.length = 0;
    chat('8', 'Kappa', 'youtube'); chat('9', 'Kappa', 'youtube'); chat('10', 'x', 'youtube');
    assert.equal(raised.length, 0, 'YouTube chat is not counted');
});

test('Pronouns come from pronouns.alejo.io, cached, for Twitch viewers and only when the text asks', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.endsWith('/pronouns')) return { ok: true, status: 200, json: async () => ({ sheher: { subject: 'She', object: 'Her', singular: false }, theythem: { subject: 'They', object: 'Them', singular: false }, any: { subject: 'Any', object: 'Any', singular: true } }) };
        if (url.endsWith('/users/ann')) return { ok: true, status: 200, json: async () => ({ pronoun_id: 'sheher', alt_pronoun_id: 'theythem' }) };
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const p = createPronouns({ fetchImpl });
    const twitch = { platform: 'twitch', user: { login: 'ann' } };
    assert.deepEqual(await p.vars.values({ ev: twitch, template: '{user.pronouns}' }), { 'user.pronouns': 'She/They', 'user.pronoun.subject': 'She', 'user.pronoun.object': 'Her' });
    await p.vars.values({ ev: twitch, template: '{user.pronouns}' });
    assert.equal(calls.filter((u) => u.endsWith('/users/ann')).length, 1, 'cached');
    assert.deepEqual(await p.vars.values({ ev: twitch, template: 'no pronouns here' }), {});
    assert.equal((await p.vars.values({ ev: { platform: 'kick', user: { login: 'ann' } }, template: '{user.pronouns}' }))['user.pronouns'], '');
    assert.equal((await p.vars.values({ ev: { platform: 'twitch', user: { login: 'nobody' } }, template: '{user.pronouns}' }))['user.pronouns'], '');
    assert.equal(pronounText({ any: { subject: 'Any', object: 'Any', singular: true } }, 'any').pronouns, 'Any');
});

test('7TV and BetterTTV emote changes are found by comparing reads; the first read only records', async () => {
    assert.deepEqual(diff([{ id: '1', name: 'a' }], [{ id: '2', name: 'b' }]), { added: [{ id: '2', name: 'b' }], removed: [{ id: '1', name: 'a' }] });
    let seven = [{ id: 's1', name: 'catJAM' }];
    const raised = [];
    const watch = createEmoteWatch({
        db: { query: async () => [[{ profile_id: 1 }]] },
        io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '42' }, { platform: 'kick', platform_user_id: '9' }] },
        raise: async (pid, e) => raised.push(e),
        fetchImpl: async (url) => ({ ok: true, status: 200, json: async () => (url.includes('7tv') ? { emote_set: { emotes: seven } } : { channelEmotes: [{ id: 'b1', code: 'Bwave' }], sharedEmotes: [] }) }),
    });
    assert.equal(await watch.pollOnce(), 0);
    seven = [{ id: 's2', name: 'peepoHey' }];
    assert.equal(await watch.pollOnce(), 2);
    assert.deepEqual(raised.map((e) => [e.type, e.message, e.metadata.provider]), [['emote.added', 'peepoHey', '7tv'], ['emote.removed', 'catJAM', '7tv']]);
    assert.equal(raised[0].channelId, '42');
});

// ── W3.8 games and currencies ──
function fakeViewers() {
    const balances = new Map([[1, 1000], [2, 50], [3, 0]]);
    const rows = { '100': { id: 1, login: 'ann', name: 'Ann', platform: 'twitch' }, '200': { id: 2, login: 'bo', name: 'Bo', platform: 'twitch' }, '300': { id: 3, login: 'cy', name: 'Cy', platform: 'twitch' } };
    return {
        balances,
        current: {
            service: {
                ensureViewer: async (pid, e) => rows[e.user.id] || null,
                findTarget: async (pid, e, name) => Object.values(rows).find((r) => r.login === String(name).toLowerCase()) || null,
                changePoints: async (pid, id, delta, o) => { const b = balances.get(id) || 0; if (o?.strict && b + delta < 0) return { ok: false, balance: b }; balances.set(id, b + delta); return { ok: true, balance: b + delta }; },
                settingsFor: async () => ({ currency: 'points' }),
            },
            vstore: { available: async () => true, person: async (pid, id) => ({ points: balances.get(id) || 0 }) },
        },
    };
}
function memCurrency() {
    const m = new Map();
    return {
        m, available: async () => true,
        balance: async (pid, vid, key) => m.get(`${vid}:${key}`) || 0,
        change: async (pid, vid, key, d, o = {}) => { const b = m.get(`${vid}:${key}`) || 0; if (o.strict && b + d < 0) return { ok: false, balance: b, before: b }; const a = Math.max(0, b + d); m.set(`${vid}:${key}`, a); return { ok: true, balance: a, before: b }; },
        top: async (pid, key) => [...m.entries()].filter(([k]) => k.endsWith(`:${key}`)).map(([k, b]) => ({ name: `viewer ${k.split(':')[0]}`, balance: b })),
    };
}
const chatEv = (id, login, roles = [], platform = 'twitch') => ({ platform, type: 'chat', channelId: '42', user: { id, login, name: login[0].toUpperCase() + login.slice(1), roles }, message: '' });

test('Auctions: bids are checked, the highest bid that can still pay wins when it closes, nobody else pays', async () => {
    const viewers = fakeViewers();
    const raised = [];
    let settings = extrasWithDefaults({ auction: { enabled: true, minBid: 10 } });
    const games = createExtraGames({ store: { getSettingsKey: async () => settings, setSettingsKey: async (p, k, val) => { settings = val; } }, viewersRef: viewers, raise: async (pid, e) => raised.push(e), timers: false });
    const p = { id: 1 };
    assert.match((await games.run(p, 'auction', { ev: chatEv('100', 'ann'), input: 'open Next game' })).detail, /only moderators/);
    assert.match((await games.run(p, 'auction', { ev: chatEv('999', 'mod', ['moderator']), input: 'open 60 Next game' })).reply, /Auction open for Next game/);
    assert.match((await games.run(p, 'bid', { ev: chatEv('200', 'bo'), input: '500' })).reply, /you have 50/);
    assert.match((await games.run(p, 'bid', { ev: chatEv('200', 'bo'), input: '40' })).reply, /leads with 40/);
    assert.match((await games.run(p, 'bid', { ev: chatEv('100', 'ann'), input: '40' })).reply, /bid more than that/);
    assert.match((await games.run(p, 'bid', { ev: chatEv('100', 'ann'), input: '900' })).reply, /Ann leads with 900/);
    viewers.balances.set(1, 100);   // Ann spent her points elsewhere before it closed
    const closed = await games.run(p, 'auction', { ev: chatEv('999', 'mod', ['moderator']), input: 'close' });
    assert.match(closed.reply, /Bo won Next game for 40/);
    assert.equal(viewers.balances.get(2), 10);
    assert.equal(viewers.balances.get(1), 100, 'the outbid viewer pays nothing');
    assert.equal(raised[0].type, 'bid.won');
    assert.match((await games.run(p, 'bid', { ev: chatEv('200', 'kick-bo', [], 'youtube'), input: '5' })).detail, /Twitch and Kick/);
});

test('Emote bingo pays the first exact guess; vote kick times out after enough votes and never a moderator', async () => {
    const viewers = fakeViewers();
    const raised = [];
    const timeouts = [];
    let settings = extrasWithDefaults({ bingo: { enabled: true, emotes: ['Kappa', 'LUL'], prize: 25 }, votekick: { enabled: true, votes: 2, windowSec: 60, timeoutSec: 30 } });
    const games = createExtraGames({ store: { getSettingsKey: async () => settings }, viewersRef: viewers, raise: async (pid, e) => raised.push(e), rng: () => 0.9, timers: false,
        timeout: async (o) => { timeouts.push(o); return { ok: true }; } });
    const p = { id: 1 };
    assert.match((await games.run(p, 'bingo', { ev: chatEv('999', 'mod', ['moderator']), input: 'start' })).reply, /Kappa LUL/);
    await games.onChat(1, { ...chatEv('200', 'bo'), message: 'Kappa' });
    assert.equal(raised.length, 0);
    await games.onChat(1, { ...chatEv('200', 'bo'), message: 'LUL' });
    assert.equal(raised[0].type, 'bingo.won');
    assert.equal(viewers.balances.get(2), 75);
    await games.onChat(1, { ...chatEv('300', 'cy'), message: 'hi' });
    await games.onChat(1, { ...chatEv('999', 'mod', ['moderator']), message: 'hi' });
    assert.match((await games.run(p, 'votekick', { ev: chatEv('100', 'ann'), input: '@mod' })).reply, /cannot be vote kicked/);
    assert.match((await games.run(p, 'votekick', { ev: chatEv('100', 'ann'), input: '@cy' })).reply, /1 of 2/);
    assert.match((await games.run(p, 'votekick', { ev: chatEv('100', 'ann'), input: '@cy' })).reply, /1 of 2/, 'one vote each');
    assert.match((await games.run(p, 'votekick', { ev: chatEv('200', 'bo'), input: '@cy' })).reply, /timed out for 30 seconds/);
    assert.deepEqual(timeouts[0], { profileId: 1, platform: 'twitch', channelId: '42', userId: '300', seconds: 30, reason: 'Vote kick (2 votes)' });
    assert.match((await games.run(p, 'votekick', { ev: chatEv('100', 'ann'), input: '@nobody' })).reply, /has not chatted/);
});

test('Extra currencies: balance, give, moderator add, chat earning, the step and the condition', async () => {
    const viewers = fakeViewers();
    const cstore = memCurrency();
    let settings = extrasWithDefaults({ currencies: [{ key: 'gems', name: 'gems', perMessage: 2 }] });
    let t = 0;
    const games = createExtraGames({ store: { getSettingsKey: async () => settings }, viewersRef: viewers, cstore, timers: false, now: () => t });
    gamesRef.current = { games, cstore, viewers: () => viewers.current };
    const p = { id: 1 };
    await games.onChat(1, { ...chatEv('100', 'ann'), message: 'hi' });
    await games.onChat(1, { ...chatEv('100', 'ann'), message: 'again' });
    assert.equal(cstore.m.get('1:gems'), 2, 'once a minute');
    t += 61_000;
    await games.onChat(1, { ...chatEv('100', 'ann'), message: 'later' });
    assert.equal(cstore.m.get('1:gems'), 4);
    assert.match((await games.run(p, 'currency:gems', { ev: chatEv('100', 'ann'), input: '' })).reply, /you have 4 gems/);
    assert.match((await games.run(p, 'currency:gems', { ev: chatEv('100', 'ann'), input: 'give @bo 3' })).reply, /gave 3 gems to Bo/);
    assert.match((await games.run(p, 'currency:gems', { ev: chatEv('100', 'ann'), input: 'give @bo 30' })).reply, /you have 1 gems/);
    assert.match((await games.run(p, 'currency:gems', { ev: chatEv('100', 'ann'), input: 'add @bo 5' })).detail, /only moderators/);
    assert.match((await games.run(p, 'currency:gems', { ev: chatEv('100', 'ann', ['moderator']), input: 'add @bo 5' })).reply, /Bo now has 8 gems/);
    const { engine } = engineWith();
    const step = v([{ type: 'currency.change', currency: 'gems', who: 'event', amount: '{amount}' }, { type: 'log', text: 'now {args.balance}' }]);
    assert.equal(step.ok, true, step.errors.join(' '));
    const out = await engine.runAutomation(profile, auto(step.value), ev({ user: { id: '300', login: 'cy', name: 'Cy', roles: [] }, amount: 7 }));
    assert.equal(out.steps[1].detail, 'now 7');
    const yt = await engine.runAutomation(profile, auto(step.value), ev({ platform: 'youtube', amount: 7 }));
    assert.equal(yt.steps[0].status, 'skipped', 'YouTube viewers earn nothing');
    const cond = conditions.validateConditions([{ type: 'currency', currency: 'gems', op: 'gte', value: 5 }]);
    assert.equal(cond.ok, true);
    const loaded = await conditions.loadConditionData(cond.value, ev({ user: { id: '200', login: 'bo', name: 'Bo', roles: [] } }), { profileId: 1 });
    assert.equal(conditions.checkConditions(cond.value, ev(), { loaded }).ok, true);
    gamesRef.current = null;
});

test('More games settings: limits, reserved command words, defaults off', () => {
    const d = extrasWithDefaults(null);
    assert.equal(d.auction.enabled || d.bingo.enabled || d.votekick.enabled, false);
    assert.equal(validateExtras({ currencies: [{ key: 'points', name: 'Points' }] }).ok, false);
    assert.equal(validateExtras({ currencies: [{ key: 'gems', name: 'Gems' }, { key: 'gems', name: 'Gems 2' }] }).ok, false);
    assert.equal(validateExtras({ bingo: { emotes: 'Kappa' } }).ok, false);
    const ok = validateExtras({ currencies: [{ key: 'Gems', name: 'Gems', perMessage: 5000 }], votekick: { votes: 1 } });
    assert.equal(ok.ok, true, ok.errors.join(' '));
    assert.equal(ok.value.currencies[0].key, 'gems');
    assert.equal(ok.value.currencies[0].perMessage, 1000);
    assert.equal(ok.value.votekick.votes, 2);
    for (const dft of extraDrafts({ currencies: ok.value.currencies })) {
        assert.equal(conditions.validateTrigger(dft.trigger_type, dft.trigger_config).ok, true, dft.name);
        assert.equal(v(dft.actions).ok, true, dft.name);
        assert.equal(dft.enabled, false);
        assert.ok(!dft.trigger_config.platforms.includes('youtube'));
    }
});

test('Migration 483 builds the balances table under a test prefix', () => {
    const [sql] = currencyDdl('t_');
    assert.match(sql, /CREATE TABLE IF NOT EXISTS `t_currency_balances`/);
    assert.match(sql, /REFERENCES `t_viewers` \(id\) ON DELETE CASCADE/);
});

// ── W3.10 overlays ──
test('Stream Boss: damage per event, heals for the boss, the last hit crowns the next boss; YouTube never hits', () => {
    const cfg = defaultConfig('boss');
    assert.equal(bossDamage(cfg, { platform: 'twitch', type: 'cheer', amount: 300 }), 300);
    assert.equal(bossDamage(cfg, { platform: 'twitch', type: 'gift_sub', amount: 5, metadata: { count: 5 } }), 1500);
    assert.equal(bossDamage(cfg, { platform: 'kofi', type: 'tip', amount: 2.5 }), 250);
    assert.equal(bossDamage(cfg, { platform: 'youtube', type: 'tip', amount: 50 }), 0);
    assert.equal(bossDamage(cfg, { platform: 'twitch', type: 'sub', metadata: { isGift: true } }), 0);
    let s = freshBoss(cfg);
    assert.equal(s.hp, 1000);
    let r = bossHit(s, cfg, { user: { name: 'Ann' } }, 400);
    assert.equal(r.state.hp, 600);
    r = bossHit(r.state, cfg, { user: { name: 'The streamer' } }, 100);
    assert.equal(r.heal, true);
    assert.equal(r.state.hp, 700);
    r = bossHit(r.state, cfg, { user: { name: 'Bo' } }, 5000);
    assert.equal(r.defeated, true);
    assert.equal(r.state.name, 'Bo');
    assert.equal(r.state.maxHp, 1250);
    assert.equal(r.state.level, 2);
});

test('Stream Boss state follows events whether or not a page is open, and is saved like a goal', async () => {
    const writes = [];
    const sent = [];
    const entries = new Map([[7, { overlay: { id: 7, profileId: 1, type: 'boss', config: defaultConfig('boss'), state: {} }, clients: new Set([{ send: (n, d) => sent.push([n, d]) }]) }]]);
    const x = createExtraWidgets({ ostore: { list: async () => [{ id: 7, type: 'boss', config: defaultConfig('boss'), state: {} }] }, persist: (pid, id, st) => writes.push([id, st]), entries,
        sendAll: (e, n, d) => { for (const c of e.clients) c.send(n, d); return 1; } });
    await x.onEvent(1, { platform: 'twitch', type: 'cheer', amount: 100, user: { name: 'Ann' } });
    await x.onEvent(1, { platform: 'twitch', type: 'cheer', amount: 100, user: { name: 'Ann' }, test: true });
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1].boss.hp, 900);
    assert.equal(sent[0][0], 'boss');
    assert.equal(sent[0][1].hit.by, 'Ann');
    assert.equal((await x.initialState({ id: 7, profileId: 1, type: 'boss', config: defaultConfig('boss') })).boss.hp, 900);
    assert.equal((await x.reset(1, 7)).boss.hp, 1000);
    assert.equal(x.test(entries.get(7).overlay).test, true);
});

test('Sponsors, Clock and Stream Boss settings are validated; looks change only the style', async () => {
    for (const t of ['boss', 'sponsors', 'clock']) assert.ok(OVERLAY_TYPES.some((o) => o.type === t), t);
    const sp = validateConfig('sponsors', { items: 'Maple Mugs | logo.png\n\nThanks to Bo\n', intervalSec: 1 });
    assert.equal(sp.ok, true, sp.errors.join(' '));
    assert.deepEqual(sp.value.items, [{ text: 'Maple Mugs', media: 'logo.png' }, { text: 'Thanks to Bo', media: '' }]);
    assert.equal(sp.value.intervalSec, 3);
    assert.deepEqual(parseSponsors([{ text: 'A', media: '' }]), [{ text: 'A', media: '' }]);
    const x = createExtraWidgets({ ostore: { list: async () => [] }, media: { list: async () => [{ id: 'f1', name: 'logo.png', kind: 'image' }] }, persist: () => {}, entries: new Map(), sendAll: () => 0 });
    assert.deepEqual((await x.initialState({ type: 'sponsors', profileId: 1, config: sp.value })).items[0], { text: 'Maple Mugs', media: 'f1', kind: 'image' });
    assert.equal(validateConfig('clock', { timeZone: 'Europe/London', hour12: true }).ok, true);
    assert.equal(validateConfig('clock', { timeZone: 'Mars/Olympus' }).ok, false);
    assert.equal(validateConfig('boss', { baseHp: 5, bitDamage: 2.55 }).value.baseHp, 10);
    const looked = applyLook('chat', defaultConfig('chat'), 'mono');
    assert.equal(looked.font, 'mono');
    assert.equal(looked.maxMessages, defaultConfig('chat').maxMessages);
    assert.equal(validateConfig('chat', looked).ok, true);
    const al = applyLook('alerts', defaultConfig('alerts'), 'warm');
    assert.equal(al.general.font, 'georgia');
    assert.ok(al.alerts, 'the alerts themselves stay');
    assert.equal(applyLook('chat', {}, 'nope'), null);
    assert.equal(looksFor('scene').length, 0);
    assert.ok(looksFor('clock').length >= 3);
});
