import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHub, isWebClient } from '../core/stream-bot/realtime.js';
import { createStudioJobs, canRun, WEB_JOB_ACTIONS } from '../core/stream-bot/studio-jobs.js';
import { hashSecret } from '../core/stream-bot/pairing.js';
import { studioDisconnectHook } from '../core/web-push/studio-hook.js';
import { studioView } from '../dashboard/services/stream-bot-view.js';

/*
 * Studio Web next to the desktop app (core/stream-bot/realtime.js, studio-jobs.js), with fake sockets and a fake store
 * (no database, no network):
 *   - a user with only Studio Web gets actions and Studio jobs (no desktop version or check-in needed)
 *   - the desktop app always comes first: Studio Web stands by (no actions, state, OBS events or heart rate; reads only),
 *     is left out of hub.connected(), and takes over again when the desktop app closes
 *   - two Studio Web pages (a tab and an OBS dock): the newer one works, the older may still send heart rate
 *   - no "Studio lost its connection" push for a closed browser tab
 */
const tick = () => new Promise((r) => setImmediate(r));
const TOKENS = { desk: 'sbd_' + 'd'.repeat(43), web: 'sbd_' + 'w'.repeat(43), web2: 'sbd_' + 'x'.repeat(43), other: 'sbd_' + 'o'.repeat(43) };
const DEVICES = new Map([
    [hashSecret(TOKENS.desk), { id: 1, profileId: 5, kind: 'studio', name: 'Desktop' }],
    [hashSecret(TOKENS.web), { id: 2, profileId: 5, kind: 'studio', name: 'Studio Web (Chrome)' }],
    [hashSecret(TOKENS.web2), { id: 3, profileId: 5, kind: 'studio', name: 'Studio Web (OBS dock)' }],
    [hashSecret(TOKENS.other), { id: 4, profileId: 6, kind: 'studio', name: 'Someone else' }],
]);

function fakeStore() {
    const dispatches = new Map();
    const settings = new Map();
    return {
        dispatches,
        async deviceByTokenHash(h) { return DEVICES.get(h) || null; },
        async touchDevice() {},
        async insertDispatch(r) { dispatches.set(r.id, { ...r }); },
        async updateDispatch(id, f) { dispatches.set(id, { ...(dispatches.get(id) || {}), ...f }); },
        async queuedDispatches() { return []; },
        async expireDispatches() {},
        async getDispatch(id) { return dispatches.get(id) || null; },
        async getSettingsKey(pid, k) { return settings.get(`${pid}:${k}`) ?? null; },
        async setSettingsKey(pid, k, v) { settings.set(`${pid}:${k}`, JSON.parse(JSON.stringify(v))); },
    };
}

class FakeWs extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.sent = []; }
    send(t) { this.sent.push(JSON.parse(t)); }
    close(code) { if (this.readyState === 3) return; this.readyState = 3; setImmediate(() => this.emit('close', code)); }
    terminate() { this.close(1006); }
    frames(type) { return this.sent.filter((m) => m.type === type); }
    last(type) { return this.frames(type).at(-1); }
}

let clock = 1_800_000_000_000;
async function connect(hub, token, app, version) {
    const ws = new FakeWs();
    hub.handleConnection(ws);
    clock += 10;   // each connection is newer than the one before
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', proto: 1, token, client: { app, version }, capabilities: app === 'certifried-studio-web' ? ['obs', 'obsextra', 'obsread', 'web'] : ['obs', 'sound', 'hotkey', 'alertaudio'] })), false);
    await tick(); await tick();
    return ws;
}
const msg = (ws, m) => { ws.emit('message', Buffer.from(JSON.stringify(m)), false); };

function setup() {
    const store = fakeStore();
    const calls = { state: [], event: [], request: [], connect: [] };
    const hub = createHub({ store, now: () => clock, heartbeatMs: 60_000 });
    hub.use({
        onState: (c) => { calls.state.push(c.deviceId); return true; },
        onEvent: async (c) => { calls.event.push(c.deviceId); return 'ok'; },
        onRequest: async (c, method) => { calls.request.push([c.deviceId, method]); return { ok: 1 }; },
        onConnect: (c) => { calls.connect.push(c.deviceId); },
    });
    return { store, hub, calls };
}

test('sockets that never say who they are cannot take the places of overlays and Studio', async () => {
    const { hub } = setup();
    const studio = await connect(hub, TOKENS.desk, 'certifried-studio', '0.2.36');
    const silent = Array.from({ length: 2100 }, () => { const ws = new FakeWs(); hub.handleConnection(ws); return ws; });
    await tick();
    assert.deepEqual([studio.readyState, hub.connected(5).length], [1, 1], 'who said hello stays');
    assert.equal(silent.filter((ws) => ws.readyState === 1).length, 1999, 'never more than 2,000');
    assert.deepEqual([silent[0].readyState, silent.at(-1).readyState], [3, 1], 'who has waited longest makes room');
    const other = await connect(hub, TOKENS.other, 'certifried-studio', '0.2.36');
    assert.ok(other.last('welcome'), 'there is always a place for the next one');
    hub.close();
});

test('isWebClient: only the certifried-studio-web client name', () => {
    assert.equal(isWebClient({ client: 'certifried-studio-web 1.0.0' }), true);
    assert.equal(isWebClient({ client: 'certifried-studio 0.2.20' }), false);
    assert.equal(isWebClient({ client: 'certifried-studio-webx 1' }), false);
    assert.equal(isWebClient({}), false);
});

test('Studio Web alone: welcome says no desktop, it gets actions, reports state and counts as the profile\'s Studio', async () => {
    const { hub, calls, store } = setup();
    const web = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    const w = web.last('welcome');
    assert.equal(w.deviceId, 2);
    assert.equal(w.desktop, false);
    assert.equal(w.standby, false);
    assert.deepEqual(calls.connect, [2], 'the "Studio connected" hook runs');
    const d = await hub.dispatch({ profileId: 5, target: 'studio', capability: 'obs', actionType: 'obs.mute', params: { input: 'Mic' }, queueSeconds: 0 });
    assert.equal(d.status, 'sent');
    assert.equal(web.last('action').action, 'obs.mute');
    msg(web, { type: 'ack', id: d.id, ok: true, result: { muted: true } });
    await tick(); await tick();
    assert.equal(store.dispatches.get(d.id).status, 'acked');
    // a capability it does not announce (sound) is not sent to it
    assert.equal((await hub.dispatch({ profileId: 5, target: 'studio', capability: 'sound', actionType: 'sound.play', params: {}, queueSeconds: 0 })).status, 'none');
    msg(web, { type: 'state', obs: { connected: true } });
    assert.deepEqual(calls.state, [2]);
    assert.deepEqual(hub.connected(5).map((c) => [c.deviceId, c.web, c.standby]), [[2, true, false]]);
    hub.close();
});

test('desktop app connected: it gets every action; Studio Web stands by and takes over when the desktop app closes', async () => {
    const { hub, calls } = setup();
    const web = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    const desk = await connect(hub, TOKENS.desk, 'certifried-studio', '0.2.20');
    assert.deepEqual(web.last('peers'), { type: 'peers', desktop: true, standby: true });
    const d = await hub.dispatch({ profileId: 5, target: 'studio', capability: 'obs', actionType: 'obs.scene', params: { scene: 'BRB' }, queueSeconds: 0 });
    assert.equal(d.status, 'sent');
    assert.equal(desk.frames('action').length, 1, 'the desktop app runs it');
    assert.equal(web.frames('action').length, 0, 'never both');
    msg(desk, { type: 'ack', id: d.id, ok: true, result: {} });
    await tick(); await tick();
    assert.deepEqual(hub.connected(5).map((c) => c.deviceId), [1], 'lookups find only the desktop app');
    assert.deepEqual(hub.connected(5, { includeStandby: true }).map((c) => [c.deviceId, !!c.standby]).sort(), [[1, false], [2, true]], 'the Devices page sees both');
    assert.equal(hub.desktopOnline(5), true);
    assert.equal(hub.desktopOnline(6), false);

    // standby: state is not used, OBS events are dropped, only reads may be asked
    calls.state.length = 0; calls.event.length = 0; calls.request.length = 0;
    msg(web, { type: 'state', obs: { connected: true } });
    msg(web, { type: 'event', event: { type: 'obs.scene_changed', metadata: {} } });
    msg(web, { type: 'request', id: 'a1', method: 'heart.rate', params: { bpm: 80 } });
    msg(web, { type: 'request', id: 'a2', method: 'automations.run', params: { automationId: 1 } });
    msg(web, { type: 'request', id: 'a3', method: 'overlays.list', params: {} });
    await tick(); await tick();
    assert.deepEqual(calls.state, []);
    assert.deepEqual(calls.event, []);
    assert.deepEqual(web.last('state_ok'), { type: 'state_ok', standby: true });
    const resp = Object.fromEntries(web.frames('response').map((r) => [r.id, r]));
    assert.equal(resp.a1.error, 'desktop_active');
    assert.equal(resp.a2.error, 'desktop_active');
    assert.equal(resp.a3.ok, true);
    assert.deepEqual(calls.request, [[2, 'overlays.list']]);

    // a Studio Web that connects while the desktop app is there: standby from the start, no "connected" hook
    calls.connect.length = 0;
    const web2 = await connect(hub, TOKENS.web2, 'certifried-studio-web', '1.0.0');
    assert.equal(web2.last('welcome').desktop, true);
    assert.equal(web2.last('welcome').standby, true);
    assert.deepEqual(calls.connect, []);
    web2.close(1001); await tick(); await tick();

    // the desktop app closes: Studio Web is told and gets the next action (an unanswered one is retried there too)
    desk.close(1000);
    await tick(); await tick();
    assert.deepEqual(web.last('peers'), { type: 'peers', desktop: false, standby: false });
    const d2 = await hub.dispatch({ profileId: 5, target: 'studio', capability: 'obs', actionType: 'obs.scene', params: { scene: 'Main' }, queueSeconds: 0 });
    assert.equal(d2.status, 'sent');
    assert.equal(web.frames('action').length, 1);
    hub.close();
});

test('two Studio Web pages (a tab and an OBS dock): the newer works, the older stands by but may send heart rate', async () => {
    const { hub, calls } = setup();
    const tab = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    const dock = await connect(hub, TOKENS.web2, 'certifried-studio-web', '1.0.0');
    assert.deepEqual(tab.last('peers'), { type: 'peers', desktop: false, standby: true });
    assert.equal(dock.last('welcome').standby, false);
    await hub.dispatch({ profileId: 5, target: 'studio', capability: 'obs', actionType: 'obs.mute', params: {}, queueSeconds: 0 });
    assert.equal(dock.frames('action').length, 1);
    assert.equal(tab.frames('action').length, 0);
    calls.request.length = 0;
    msg(tab, { type: 'request', id: 'h1', method: 'heart.rate', params: { bpm: 90 } });
    msg(tab, { type: 'request', id: 'h2', method: 'automations.run', params: {} });
    await tick(); await tick();
    const resp = Object.fromEntries(tab.frames('response').map((r) => [r.id, r]));
    assert.equal(resp.h1.ok, true, 'heart rate from the tab (an OBS dock has no Bluetooth)');
    assert.equal(resp.h2.error, 'web_active');
    hub.close();
});

test('Studio jobs run on Studio Web without a desktop check-in or version; the desktop app is preferred; other profiles untouched', async () => {
    const { hub, store } = setup();
    const jobs = createStudioJobs({ store, hub, isLive: async () => false, minGapMs: 0, ackWaitMs: 2000 });
    await jobs.add(5, { id: 'widgets-scene', actionType: 'obs.add_browser_source', capability: 'obs', minVersion: '0.2.19', params: { name: 'CertiFried Alerts' } });
    await jobs.add(5, { id: 'alert-audio', actionType: 'obs.alert_audio', capability: 'alertaudio', minVersion: '0.2.10', params: {} });
    // nothing connected: waiting
    await jobs.check(5);
    assert.equal((await jobs.list(5)).find((j) => j.id === 'widgets-scene').skipped, 'studio_offline');

    const web = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    const other = await connect(hub, TOKENS.other, 'certifried-studio', '0.2.20');
    const run = jobs.check(5);
    await tick(); await tick(); await tick();
    const a = web.last('action');
    assert.equal(a?.action, 'obs.add_browser_source', 'Studio Web gets the job');
    assert.equal(other.frames('action').length, 0);
    msg(web, { type: 'ack', id: a.id, ok: true, result: { created: true } });
    await run;
    const list = await jobs.list(5);
    assert.equal(list.find((j) => j.id === 'widgets-scene').status, 'done');
    const aa = list.find((j) => j.id === 'alert-audio');
    assert.equal(aa.status, 'pending', 'a desktop-only job waits for the desktop app');
    assert.equal(aa.skipped, 'studio_too_old');

    // canRun: desktop by version, web by action type
    assert.equal(canRun({ client: 'certifried-studio 0.2.18' }, { actionType: 'obs.add_browser_source', minVersion: '0.2.19' }), false);
    assert.equal(canRun({ client: 'certifried-studio 0.2.19' }, { actionType: 'obs.add_browser_source', minVersion: '0.2.19' }), true);
    assert.equal(canRun({ client: 'certifried-studio-web 1.0.0' }, { actionType: 'obs.add_browser_source', minVersion: '9.9.9' }), true);
    assert.equal(canRun({ client: 'certifried-studio-web 1.0.0' }, { actionType: 'obs.alert_audio' }), false);
    for (const t of ['obs.add_browser_source', 'obs.set_scene_items', 'obs.transform', 'obs.screenshot', 'obs.mute']) assert.ok(WEB_JOB_ACTIONS.has(t), t);
    hub.close();
});

test('Studio jobs go to the desktop app when both are connected', async () => {
    const { hub, store } = setup();
    const jobs = createStudioJobs({ store, hub, isLive: async () => false, minGapMs: 0, ackWaitMs: 2000 });
    await jobs.add(5, { id: 'scene-items', actionType: 'obs.set_scene_items', capability: 'obs', params: { changes: [] } });
    const desk = await connect(hub, TOKENS.desk, 'certifried-studio', '0.2.20');
    const web = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    const run = jobs.check(5);
    await tick(); await tick(); await tick();
    const a = desk.last('action');
    assert.equal(a?.action, 'obs.set_scene_items');
    assert.equal(web.frames('action').length, 0);
    msg(desk, { type: 'ack', id: a.id, ok: true, result: {} });
    await run;
    assert.equal((await jobs.list(5))[0].status, 'done');
    hub.close();
});

test('jobs never run while the streamer might be live, for Studio Web too', async () => {
    const { hub, store } = setup();
    const jobs = createStudioJobs({ store, hub, isLive: async () => true, minGapMs: 0 });
    await jobs.add(5, { id: 'mute-job', actionType: 'obs.mute', capability: 'obs', params: { input: 'Mic' } });
    const web = await connect(hub, TOKENS.web, 'certifried-studio-web', '1.0.0');
    await jobs.check(5);
    assert.equal(web.frames('action').length, 0);
    assert.equal((await jobs.list(5))[0].skipped, 'live');
    hub.close();
});

test('no "Studio lost its connection" push when a Studio Web tab goes away; the Devices page marks Studio Web', async () => {
    const timers = [];
    const sent = [];
    const hook = studioDisconnectHook({ store: { getProfile: async () => ({ ownerDiscordId: '1' }) }, notify: (...a) => sent.push(a), setTimer: (fn) => timers.push(fn) });
    hook({ kind: 'studio', profileId: 5, deviceId: 2, client: 'certifried-studio-web 1.0.0' }, 1006);
    assert.equal(timers.length, 0);
    hook({ kind: 'studio', profileId: 5, deviceId: 1, client: 'certifried-studio 0.2.20' }, 1006);
    assert.equal(timers.length, 1, 'the desktop app still does');
    assert.deepEqual([studioView({ kind: 'studio', client: 'certifried-studio-web 1.0.0', standby: true }).web, studioView({ kind: 'studio', client: 'certifried-studio-web 1.0.0', standby: true }).standby], [true, true]);
    assert.equal(studioView({ kind: 'studio', client: 'certifried-studio 0.2.20' }).web, false);
    assert.equal(studioView({ kind: 'studio', client: 'certifried-studio 0.2.20' }).appVersion, '0.2.20');
});
