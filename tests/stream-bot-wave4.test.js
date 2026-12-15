import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as actions from '../core/stream-bot/actions.js';
import * as events from '../core/stream-bot/events.js';
import * as conditions from '../core/stream-bot/conditions.js';
import { parseCron, cronMatches, describeCron, wallClock } from '../core/stream-bot/wave4/cron.js';
import { WAVE4_EVENT_TYPES, scheduleKey, validateCronOption, validateZoneOption, describeWave4, botEvent } from '../core/stream-bot/wave4/events.js';
import { createScheduler } from '../core/stream-bot/wave4/scheduler.js';
import { groupActions, groupCondition, groupVars, cleanGroup, GROUP_NAME } from '../core/stream-bot/wave4/groups.js';
import { createLiveTracker, chatConditions, scriptOf } from '../core/stream-bot/wave4/live.js';
import { wave4Steps, countVars, OBS_READ } from '../core/stream-bot/wave4/steps.js';
import { createFx, parseSegments, pickWeighted, parseColors, avatarPath } from '../core/stream-bot/wave4/overlay-fx.js';
import { wave4Ddl, addExpiry } from '../migrations/484_stream_bot_wave4.js';
import { cleanRunArgs } from '../core/stream-bot/studio.js';
import { MAX_CAPABILITIES } from '../core/stream-bot/realtime.js';

/*
 * Wave 4 of the stream feature-parity backlog (core/stream-bot/wave4): On a schedule, values that expire, viewer groups, the
 * chat tracker and its conditions, pin / unpin, OBS read, points to everyone chatting, follower and sub counts, the overlay
 * effects, Studio trigger values and the capability limit. Pure: fakes only, no database, no network.
 */

for (const def of WAVE4_EVENT_TYPES) events.registerEventType(def);
conditions.registerTriggerOption('cron', validateCronOption);
conditions.registerTriggerOption('zone', validateZoneOption);

const at = (iso) => new Date(iso);

test('cron: parse, match in a time zone, shortcuts and errors', () => {
    const p = parseCron('0 20 * * 1-5');
    assert.equal(p.ok, true);
    // Monday 2026-11-23 20:00 in London is 20:00 UTC (GMT); in Chicago it is 14:00 local.
    assert.equal(cronMatches(p.value, at('2026-11-23T20:00:30Z'), 'Europe/London'), true);
    assert.equal(cronMatches(p.value, at('2026-11-23T20:00:00Z'), 'America/Chicago'), false);
    assert.equal(cronMatches(p.value, at('2026-11-24T02:00:00Z'), 'America/Chicago'), true);   // Mon 20:00 CST
    assert.equal(cronMatches(p.value, at('2026-11-22T20:00:00Z'), 'Europe/London'), false);  // Sunday
    assert.equal(cronMatches(parseCron('*/15 * * * *').value, at('2026-11-23T10:45:00Z')), true);
    assert.equal(cronMatches(parseCron('*/15 * * * *').value, at('2026-11-23T10:46:00Z')), false);
    assert.equal(parseCron('@daily').value.text, '0 0 * * *');
    assert.equal(parseCron('0 9 * * mon,fri').ok, true);
    assert.equal(parseCron('0 9 * * 7').value.dow.has(0), true);   // 7 is Sunday
    for (const bad of ['', '61 * * * *', '* * *', '0 25 * * *', 'x y z a b', '5-1 * * * *']) assert.equal(parseCron(bad).ok, false, bad);
    // both day fields restricted: either matches (cron rule)
    const both = parseCron('0 12 1 * 1').value;
    assert.equal(cronMatches(both, at('2026-12-01T12:00:00Z'), 'UTC'), true);   // the 1st (a Tuesday)
    assert.equal(cronMatches(both, at('2026-11-30T12:00:00Z'), 'UTC'), true);   // a Monday
    assert.match(describeCron('0 20 * * 1-5'), /At 20:00 on weekdays/);
    assert.equal(wallClock(at('2026-11-23T20:00:00Z'), 'UTC').dow, 1);
});

test('schedule trigger: key, options and match', () => {
    const errs = [];
    assert.equal(validateCronOption('0 20 * * *', (m) => errs.push(m)), '0 20 * * *');
    assert.equal(validateCronOption('nope', (m) => errs.push(m)), null);
    assert.equal(validateZoneOption('Mars/Base', (m) => errs.push(m)), null);
    assert.equal(validateZoneOption('Europe/London', () => {}), 'Europe/London');
    assert.equal(errs.length, 2);
    const v = conditions.validateTrigger('schedule.cron', { cron: '0  20 * * *', zone: 'Europe/London', onlyLive: 'yes' });
    assert.equal(v.ok, true, v.errors.join(' '));
    assert.equal(v.value.cron, '0 20 * * *');
    const bad = conditions.validateTrigger('schedule.cron', { cron: '99 * * * *' });
    assert.equal(bad.ok, false);
    const key = scheduleKey(v.value);
    assert.equal(key, '0 20 * * *|Europe/London|live');
    const a = { trigger_type: 'schedule.cron', trigger_config: v.value };
    assert.equal(conditions.triggerMatches(a, botEvent('schedule.cron', { metadata: { key } })), true);
    assert.equal(conditions.triggerMatches(a, botEvent('schedule.cron', { metadata: { key: '0 21 * * *||any' } })), false);
    assert.match(describeWave4(botEvent('schedule.cron', { metadata: { schedule: '0 20 * * *' } })), /20:00/);
});

function fakeDb(handler) {
    const calls = [];
    return { calls, async query(sql, params = []) { calls.push({ sql, params }); return handler(sql, params, calls); } };
}

test('scheduler: one event per due schedule, once a minute, live-only respected; expired values swept', async () => {
    let t = Date.parse('2026-11-23T20:00:10Z');
    const raised = [];
    const deleted = [];
    const rows = [
        { profile_id: 1, trigger_config: JSON.stringify({ cron: '0 20 * * *', zone: 'UTC', onlyLive: 'no' }) },
        { profile_id: 1, trigger_config: { cron: '0 20 * * *', zone: 'UTC', onlyLive: 'no' } },   // same schedule: one event
        { profile_id: 1, trigger_config: { cron: '0 21 * * *', zone: 'UTC' } },
        { profile_id: 2, trigger_config: { cron: '0 20 * * *', zone: 'UTC', onlyLive: 'yes' } },
    ];
    const db = fakeDb((sql) => {
        if (/FROM `stream_bot_automations`/.test(sql)) return [rows];
        if (/SELECT profile_id, owner, key_name, value_text/.test(sql)) return [[{ profile_id: 1, owner: 'server', key_name: 'shield', value_text: 'on' }]];
        if (/SELECT 1 FROM `stream_bot_variables`/.test(sql)) return [[{ 1: 1 }]];
        return [[]];
    });
    const store = { variableStore: { async del(pid, owner, key) { deleted.push([pid, owner, key]); return { deleted: true }; } } };
    const s = createScheduler({ db, store, raise: async (pid, ev) => raised.push([pid, ev]), isLive: async (pid) => pid === 99, now: () => t });
    const r = await s.tick();
    assert.deepEqual(r, { schedules: 1, expired: 1 });
    assert.equal(raised.filter(([, e]) => e.type === 'schedule.cron').length, 1);
    assert.equal(raised[0][1].metadata.key, '0 20 * * *|UTC|any');
    assert.deepEqual(deleted, [[1, 'server', 'shield']]);
    const exp = raised.find(([, e]) => e.type === 'variable.expired');
    assert.equal(exp[1].metadata.key, 'shield');
    assert.equal(exp[1].metadata.value, 'on');
    raised.length = 0;
    t += 20_000;   // same minute
    assert.equal((await s.tick()).schedules, 0);
    // migration 484 not run: the sweep stops quietly
    const db2 = fakeDb((sql) => { if (/expires_at/.test(sql)) throw new Error("Unknown column 'expires_at'"); return [[]]; });
    const s2 = createScheduler({ db: db2, store, raise: async () => {}, now: () => t });
    assert.equal(await s2.sweepExpired(), 0);
    assert.equal(await s2.sweepExpired(), 0);
    assert.equal(db2.calls.length, 1);
});

test('live tracker: active chatters, scenes, variables; writing system and conditions', async () => {
    let t = 1_000_000;
    const tr = createLiveTracker({ now: () => t });
    tr.onPublish(1, { type: 'chat', platform: 'twitch', channelId: '9', user: { id: 'a', login: 'a', name: 'A' } });
    tr.onPublish(1, { type: 'chat', platform: 'kick', channelId: '8', user: { id: 'b', login: 'b', name: 'B' } });
    tr.onPublish(1, { type: 'chat', platform: 'twitch', channelId: '9', user: { id: 'a', login: 'a', name: 'A' } });
    tr.onPublish(1, { type: 'chat', test: true, platform: 'twitch', user: { id: 'z' } });
    tr.onPublish(1, { type: 'obs.scene_changed', metadata: { scene: 'Game' } });
    tr.onPublish(1, { type: 'obs.scene_changed', metadata: { scene: 'BRB' } });
    assert.equal(tr.active(1, 10).length, 2);
    assert.equal(tr.active(1, 10, ['kick']).length, 1);
    t += 11 * 60_000;
    assert.equal(tr.active(1, 10).length, 0);
    assert.equal(tr.active(1, 15).length, 2);
    const v = tr.vars.values({ profileId: 1, template: '{obs.scene} {obs.previous_scene} {chat.active}' });
    assert.deepEqual(v, { 'chat.active': '0', 'obs.scene': 'BRB', 'obs.previous_scene': 'Game' });

    assert.equal(scriptOf('hello there').script, 'latin');
    assert.equal(scriptOf('привет как дела').script, 'cyrillic');
    assert.equal(scriptOf('こんにちは').script, 'cjk');
    assert.equal(scriptOf('🙂🙂 !!!').script, null);
    const [active, script] = chatConditions(tr);
    const c1 = active.validate({ op: 'gte', value: 2, minutes: 15 });
    const loaded = { activeChatters: active.load.fn({ profileId: 1, conditions: [c1] }) };
    assert.equal(active.check(c1, {}, { loaded }).ok, true);
    const c2 = script.validate({ op: 'not', scripts: 'latin', share: 50 }, () => {});
    assert.equal(script.check(c2, { message: 'привет всем' }).ok, true);
    assert.equal(script.check(c2, { message: 'hi all Kappa' }).ok, false);
    assert.equal(script.check(c2, { message: '🙂' }).ok, false);   // no letters: never filtered
});

function stepCtx(extra = {}) {
    return {
        profile: { id: 1 }, automation: { id: 5, name: 'Test' }, ev: { platform: 'twitch', type: 'chat', channelId: '9', user: { id: 'u1', login: 'maple', name: 'Maple' }, metadata: { messageId: 'm-1' } },
        vars: {}, dryRun: false, test: false, render: async (t) => String(t ?? '').replace('{arg1}', 'bramble'), ...extra,
    };
}

test('steps: value that expires, pin and unpin, points to everyone chatting', async () => {
    const db = fakeDb(() => [{ affectedRows: 1 }]);
    const helixCalls = [];
    const helix = { async call(pid, method, path, o) {
        helixCalls.push({ method, path, query: typeof o.query === 'function' ? o.query({ userId: '9' }) : o.query, need: o.need });
        if (method === 'GET' && path === '/chat/pins') return { data: { data: [{ message_id: 'p-1', sender_user_name: 'Maple' }] } };
        return { data: null };
    } };
    const tr = createLiveTracker();
    tr.onPublish(1, { type: 'chat', platform: 'twitch', channelId: '9', user: { id: 'u1', login: 'maple', name: 'Maple' } });
    tr.onPublish(1, { type: 'chat', platform: 'twitch', channelId: '9', user: { id: '9', login: 'me', name: 'Me' } });     // the broadcaster
    tr.onPublish(1, { type: 'chat', platform: 'youtube', channelId: 'yt', user: { id: 'y1', login: 'y', name: 'Y' } });    // YouTube earns nothing
    const changed = [];
    const viewers = { service: { async ensureViewer(pid, ev) { return { id: ev.user.id === 'u1' ? 11 : 12 }; }, async changePoints(pid, id, n) { changed.push([id, n]); return { ok: true }; } } };
    const steps = Object.fromEntries(wave4Steps({ db, hub: null, helix, tracker: tr, viewersRef: () => viewers, now: () => Date.parse('2026-11-23T20:00:00Z') }).map((d) => [d.type, d]));
    for (const d of Object.values(steps)) actions.registerActionType(d);

    // validation through the shared validator
    const v = actions.validateActions([{ type: 'variable.set_timed', scope: 'channel', key: 'Shield', value: 'on', minutes: 30 }, { type: 'chat.pin', seconds: 5 }, { type: 'obs.read', what: 'input_volume' }]);
    assert.equal(v.ok, false);
    assert.equal(v.value[0].key, 'shield');
    assert.equal(v.value[1].seconds, 30);   // Twitch's minimum
    assert.ok(v.errors.some((e) => /input/.test(e)));

    const set = [];
    const ctx = stepCtx({ store: { variableStore: { async set(...a) { set.push(a); return { ok: true }; } } } });
    const r1 = await steps['variable.set_timed'].execute({ scope: 'user', key: 'shield', value: 'on', minutes: 30 }, ctx);
    assert.equal(r1.status, 'ok');
    assert.deepEqual(set[0].slice(0, 4), [1, 'twitch:u1', 'shield', 'on']);
    assert.match(db.calls[0].sql, /SET expires_at = \?/);
    assert.equal(db.calls[0].params[0].toISOString(), '2026-11-23T20:30:00.000Z');

    assert.equal((await steps['chat.pin'].execute({ seconds: 120 }, stepCtx())).status, 'ok');
    assert.deepEqual(helixCalls[0], { method: 'PUT', path: '/chat/pins', query: { broadcaster_id: '9', moderator_id: '9', message_id: 'm-1', duration_seconds: 120 }, need: ['moderator:manage:chat_messages'] });
    assert.equal((await steps['chat.pin'].execute({ seconds: 0 }, stepCtx({ ev: { platform: 'kick', metadata: { messageId: 'x' } } }))).status, 'skipped');
    const un = await steps['chat.unpin'].execute({}, stepCtx());
    assert.equal(un.status, 'ok');
    assert.deepEqual(helixCalls.at(-1).query, { broadcaster_id: '9', moderator_id: '9', message_id: 'p-1' });

    const ctx2 = stepCtx();
    const aw = await steps['points.award_active'].execute({ amount: '100', minutes: 10 }, ctx2);
    assert.equal(aw.status, 'ok');
    assert.deepEqual(changed, [[11, 100]]);
    assert.equal(ctx2.vars['args.count'], '1');
});

test('steps: OBS read waits for Studio\'s answer and sets the argument; old Studio is skipped', async () => {
    let watcher = null;
    const hub = {
        hasDevice: (pid, target, cap) => cap === 'obsread',
        async dispatch(d) { assert.equal(d.capability, 'obsread'); assert.deepEqual(d.params, { what: 'input_volume', input: 'Mic' }); setTimeout(() => watcher?.({ status: 'acked', result: { value: '72' } }), 5); return { id: 'd_1', status: 'sent' }; },
        onAck(id, fn) { watcher = fn; return () => { watcher = null; }; },
    };
    const read = wave4Steps({ db: fakeDb(() => [[]]), hub, helix: null, tracker: createLiveTracker(), viewersRef: () => null, waitMs: 500 }).find((d) => d.type === 'obs.read');
    const ctx = stepCtx({ store: { getDispatch: async () => null } });
    const r = await read.execute({ what: 'input_volume', input: 'Mic', into: 'vol' }, ctx);
    assert.equal(r.status, 'ok');
    assert.equal(ctx.vars['args.vol'], '72');
    const old = wave4Steps({ db: null, hub: { hasDevice: () => false }, tracker: createLiveTracker(), viewersRef: () => null }).find((d) => d.type === 'obs.read');
    assert.equal((await old.execute({ what: 'scene', into: 'obs' }, stepCtx())).status, 'skipped');
    // an answer that arrived before the step listened is read from the dispatch row
    const hub2 = { hasDevice: () => true, async dispatch() { return { id: 'd_2', status: 'sent' }; }, onAck: () => () => {} };
    const fast = wave4Steps({ db: null, hub: hub2, tracker: createLiveTracker(), viewersRef: () => null, waitMs: 500 }).find((d) => d.type === 'obs.read');
    const ctx3 = stepCtx({ store: { getDispatch: async () => ({ status: 'acked', result: { value: 'Game' } }) } });
    assert.equal((await fast.execute({ what: 'scene', into: 'obs' }, ctx3)).status, 'ok');
    assert.equal(ctx3.vars['args.obs'], 'Game');
    assert.ok(OBS_READ.includes('text'));
});

test('follower and sub counts: cached, never throw', async () => {
    let n = 0;
    const helix = { async call(pid, m, path) { n++; if (path === '/subscriptions') throw new Error('no'); return { data: { total: 1234 } }; } };
    const cv = countVars({ helix });
    assert.deepEqual(await cv.values({ profileId: 1, template: '{stream.followers} / {stream.subs}' }), { 'stream.followers': '1234', 'stream.subs': '' });
    await cv.values({ profileId: 1, template: '{stream.followers}' });
    assert.equal(n, 2);
});

test('groups: steps, condition and variable with fakes', async () => {
    const members = new Map();   // viewerId -> Set(group)
    const gs = {
        async available() { return true; },
        async add(pid, g, id) { const s = members.get(id) || new Set(); const had = s.has(g); s.add(g); members.set(id, s); return { added: !had }; },
        async remove(pid, g, id) { const s = members.get(id); const had = !!s?.delete(g); return { removed: had }; },
        async groupsOf(pid, id) { return [...(members.get(id) || [])].sort(); },
    };
    const viewers = { service: { async ensureViewer() { return { id: 7, platform: 'twitch', platform_user_id: 'u1', login: 'maple', display_name: 'Maple' }; }, async findTarget(pid, ev, name) { return name === 'bramble' ? { id: 8, platform: 'twitch', platform_user_id: 'u2', login: 'bramble', display_name: 'Bramble' } : null; } } };
    const raised = [];
    const ref = { groups: gs, viewers: () => viewers };
    const [add, remove] = groupActions({ ref, raise: (pid, ev) => raised.push(ev) });
    assert.equal(GROUP_NAME.test(cleanGroup('  Regulars ')), true);
    const r = await add.execute({ group: 'regulars', who: 'event' }, stepCtx());
    assert.match(r.detail, /now in regulars/);
    assert.equal(raised[0].type, 'group.added');
    assert.equal(raised[0].user.login, 'maple');
    assert.match((await add.execute({ group: 'regulars', who: 'event' }, stepCtx())).detail, /already/);
    assert.equal(raised.length, 1);
    assert.equal((await add.execute({ group: 'artists', who: 'named', viewer: '{arg1}' }, stepCtx())).status, 'ok');
    assert.equal((await add.execute({ group: 'artists', who: 'named', viewer: 'nobody' }, stepCtx({ render: async () => 'nobody' }))).status, 'skipped');
    const cond = groupCondition(ref);
    const c = cond.validate({ group: 'Regulars', op: 'in' }, () => {});
    const loaded = { groups: await cond.load.fn({ ev: stepCtx().ev, profileId: 1 }) };
    assert.equal(cond.check(c, {}, { loaded }).ok, true);
    assert.equal(cond.check({ ...c, op: 'not' }, {}, { loaded }).ok, false);
    assert.deepEqual(await groupVars(ref).values({ ev: stepCtx().ev, profileId: 1, template: '{user.groups}' }), { 'user.groups': 'regulars' });
    assert.equal((await remove.execute({ group: 'regulars', who: 'event' }, stepCtx())).status, 'ok');
    assert.equal(raised.at(-1).type, 'group.removed');
});

test('overlay effects: segments, weights, colours, avatar paths', () => {
    assert.deepEqual(parseSegments('Horror | 2\nSpeedrun\n\n;Karaoke|0'), [{ label: 'Horror', weight: 2 }, { label: 'Speedrun', weight: 1 }, { label: 'Karaoke', weight: 0 }]);
    const seg = parseSegments('a|1\nb|3');
    assert.equal(pickWeighted(seg, () => 0.1), 0);
    assert.equal(pickWeighted(seg, () => 0.5), 1);
    assert.deepEqual(parseColors('#FF0000, nope #00ff00'), ['#ff0000', '#00ff00']);
    assert.equal(avatarPath('https://static-cdn.jtvnw.net/jtv_user_pictures/8a63-profile_image-300x300.png'), 'img/tw-pic/8a63-profile_image-300x300.png');
    assert.equal(avatarPath('https://evil.example/x.png'), null);
    assert.equal(avatarPath('https://static-cdn.jtvnw.net/user-default-pictures-uv/x-profile_image-300x300.png'), null);
});

test('overlay effects: countdown start, add, pause, resume, end event; wheel picks and lands', async () => {
    let t = 0;
    const timers = [];
    const sent = [];
    const raised = [];
    const hub = { async dispatch(d) { sent.push(d); return { id: `d_${sent.length}`, status: 'sent' }; } };
    const fx = createFx({ hub, helix: null, raise: (pid, ev) => raised.push(ev), rng: () => 0.99, now: () => t,
        setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; }, clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); } });
    const defs = Object.fromEntries(fx.actions().map((d) => [d.type, d]));
    const ctx = stepCtx({ render: async (x) => String(x ?? '') });
    assert.equal((await defs['overlay.countdown'].execute({ mode: 'start', name: 'break', seconds: '300', label: 'Back in', endText: 'Back!', position: 'top', size: 'large' }, ctx)).status, 'ok');
    assert.equal(sent.at(-1).actionType, 'overlay.countdown');
    assert.equal(sent.at(-1).params.left, 300);
    t = 100_000;
    await defs['overlay.countdown'].execute({ mode: 'add', name: 'break', seconds: '60' }, ctx);
    assert.equal(sent.at(-1).params.left, 260);
    await defs['overlay.countdown'].execute({ mode: 'pause', name: 'break' }, ctx);
    assert.equal(sent.at(-1).params.state, 'paused');
    assert.equal(timers.length, 0);
    t = 500_000;   // paused: no time passes
    await defs['overlay.countdown'].execute({ mode: 'resume', name: 'break' }, ctx);
    assert.equal(sent.at(-1).params.left, 260);
    assert.deepEqual(fx.vars.values({ profileId: 1, template: '{countdown.left}' }), { 'countdown.left': '4:20' });
    assert.equal(timers.length, 1);
    t = timers[0].at; timers.shift().fn();
    assert.equal(raised[0].type, 'countdown.ended');
    assert.equal(raised[0].metadata.name, 'break');
    assert.equal((await defs['overlay.countdown'].execute({ mode: 'add', name: 'break', seconds: '5' }, ctx)).status, 'skipped');

    const w = await defs['overlay.wheel'].execute({ name: 'challenge', segments: 'Horror\nSpeedrun\nKaraoke', title: 'Spin!', spinSec: 4, position: 'center' }, ctx);
    assert.equal(w.status, 'ok');
    assert.equal(ctx.vars['args.result'], 'Karaoke');
    assert.equal(ctx.vars['args.index'], '3');
    assert.equal(sent.at(-1).params.index, 2);
    timers.shift().fn();
    assert.equal(raised.at(-1).type, 'wheel.landed');
    assert.equal(raised.at(-1).message, 'Karaoke');
    fx.stop();
});

test('overlay effects: shoutout card looks the channel up on Twitch', async () => {
    const sent = [];
    const helix = { async call(pid, m, path, o) {
        if (path === '/users') { assert.deepEqual(o.query, { login: 'bramble' }); return { data: { data: [{ id: '42', login: 'bramble', display_name: 'Bramble', profile_image_url: 'https://static-cdn.jtvnw.net/jtv_user_pictures/abc-profile_image-300x300.png' }] } }; }
        if (path === '/channels') return { data: { data: [{ game_name: 'Stardew Valley', title: 'Farming' }] } };
        throw new Error('unexpected');
    } };
    const fx = createFx({ hub: { async dispatch(d) { sent.push(d); return { id: 'd_1', status: 'sent' }; } }, helix, raise: () => {} });
    const so = fx.actions().find((d) => d.type === 'overlay.shoutout');
    const ctx = stepCtx();
    const r = await so.execute({ channel: '{arg1}', line: '', position: 'center', durationMs: 10000 }, ctx);
    assert.equal(r.status, 'ok');
    assert.equal(ctx.vars['args.game'], 'Stardew Valley');
    assert.deepEqual({ name: sent[0].params.name, avatar: sent[0].params.avatar, line: sent[0].params.line, url: sent[0].params.url },
        { name: 'Bramble', avatar: 'img/tw-pic/abc-profile_image-300x300.png', line: 'Last seen playing Stardew Valley', url: 'twitch.tv/bramble' });
    const none = createFx({ hub: { async dispatch() { return { status: 'none' }; } }, helix, raise: () => {} }).actions().find((d) => d.type === 'overlay.shoutout');
    assert.equal((await none.execute({ channel: 'bramble', line: 'hi', position: 'center', durationMs: 5000 }, stepCtx())).status, 'skipped');
});

test('Studio trigger values become run arguments; capability limit raised', () => {
    assert.deepEqual(cleanRunArgs({ Note: 60, velocity: '100', line: 'a\nb', 'bad-name': 1, obj: { x: 1 }, none: null }),
        { 'args.note': '60', 'args.velocity': '100', 'args.line': 'a b' });
    assert.deepEqual(cleanRunArgs(null), {});
    assert.deepEqual(cleanRunArgs(['x']), {});
    assert.equal(Object.keys(cleanRunArgs(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])))).length, 20);
    assert.ok(MAX_CAPABILITIES >= 40);
});

test('migration 484 and the page script wiring', async () => {
    const sql = wave4Ddl('t_');
    assert.match(sql[0], /CREATE TABLE IF NOT EXISTS `t_group_members`/);
    assert.match(sql[0], /REFERENCES `t_viewers` \(id\) ON DELETE CASCADE/);
    const db = fakeDb((q) => (/information_schema/.test(q) ? [[]] : [{}]));
    assert.equal(await addExpiry(db, 't_'), true);
    assert.match(db.calls[1].sql, /ALTER TABLE `t_variables` ADD COLUMN expires_at DATETIME NULL/);
    const page = fs.readFileSync(new URL('../dashboard/public/js/stream-bot-overlay-fx.js', import.meta.url), 'utf8');
    for (const unsafe of ['inner' + 'HTML', 'ev' + 'al(', 'new ' + 'Function']) assert.equal(page.includes(unsafe), false, unsafe);
    for (const a of ['overlay.highlight', 'overlay.shoutout', 'overlay.confetti', 'overlay.countdown', 'overlay.wheel']) assert.ok(page.includes(`'${a}'`), a);
    const main = fs.readFileSync(new URL('../dashboard/public/js/stream-bot-overlay.js', import.meta.url), 'utf8');
    assert.match(main, /window\.__sboFx\.show\(frame/);
    const ejs = fs.readFileSync(new URL('../dashboard/views/stream-bot/overlay.ejs', import.meta.url), 'utf8');
    assert.match(ejs, /stream-bot-overlay-fx\.js/);
});

test('overlay effects: "Take it off the screen" removes a countdown that already reached zero and shows its text at zero', async () => {
    // Owner report 2026-12-14: "Back in five" ends on "Back any second!", and "Let's Get Into The Game" (clear, name break) left it
    // on screen: at zero the server forgets the countdown, so clear found nothing and skipped. The page still shows the end text
    // (and after a restart or deploy the server has forgotten it too), so clear always tells the overlays to remove that name.
    let t = 0;
    const timers = [];
    const sent = [];
    const hub = { async dispatch(d) { sent.push(d); return { id: `d_${sent.length}`, status: 'sent' }; } };
    const fx = createFx({ hub, helix: null, raise: () => {}, rng: () => 0.5, now: () => t,
        setTimer: (fn, ms) => { const h = { fn, at: t + ms }; timers.push(h); return h; }, clearTimer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); } });
    const defs = Object.fromEntries(fx.actions().map((d) => [d.type, d]));
    const ctx = stepCtx({ render: async (x) => String(x ?? '') });
    await defs['overlay.countdown'].execute({ mode: 'start', name: 'break', seconds: '300', label: 'Back in', endText: 'Back any second!', position: 'top', size: 'medium' }, ctx);
    t = timers[0].at; timers.shift().fn();   // reached zero: the page now shows "Back any second!"
    const before = sent.length;
    const r = await defs['overlay.countdown'].execute({ mode: 'clear', name: 'break', overlay: '7' }, ctx);
    assert.equal(r.status, 'ok');
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1).actionType, 'overlay.countdown');
    assert.equal(sent.at(-1).params.name, 'break');
    assert.equal(sent.at(-1).params.state, 'cleared');
    assert.equal(sent.at(-1).params.overlay, undefined, 'sent to every overlay: the start may have had no overlay chosen');
    // a clear of a name the server never started (a restart forgot it) is sent too, and says so
    const r2 = await defs['overlay.countdown'].execute({ mode: 'clear', name: 'other' }, ctx);
    assert.equal(r2.status, 'ok');
    assert.match(r2.detail, /was not running/);
    assert.equal(sent.at(-1).params.name, 'other');
    assert.equal(sent.at(-1).params.state, 'cleared');
    // a dry run sends nothing
    const n = sent.length;
    assert.equal((await defs['overlay.countdown'].execute({ mode: 'clear', name: 'break' }, { ...ctx, dryRun: true })).status, 'dry');
    assert.equal(sent.length, n);
    // add, pause and resume still skip a countdown that is not running (there is nothing to change)
    assert.equal((await defs['overlay.countdown'].execute({ mode: 'pause', name: 'break' }, ctx)).status, 'skipped');
});
