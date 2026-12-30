import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { OVERLAY_TYPES } from '../core/stream-bot/overlays/config.js';
import { createObsClient, authString, obsUrl, OP } from '../dashboard/public/js/studio-web/obs-client.js';
import { createRunner, cleanOverlays, addOverlay, WEB_ACTIONS, WEB_CAPABILITIES } from '../dashboard/public/js/studio-web/runner.js';

/*
 * Studio Web's OBS side (dashboard/public/js/studio-web/obs-client.js and runner.js) against a fake obs-websocket v5 server
 * (no OBS, no network): the Hello / Identify password check, requests and their RequestStatus codes, and the Studio jobs the
 * browser runs (add_browser_source, set_scene_items, transform, screenshot, mute) with the desktop app's reason codes.
 */
const PASSWORD = 'correct horse';
const sha = (s) => crypto.createHash('sha256').update(s).digest('base64');
const expectedAuth = (pw, salt, challenge) => sha(sha(pw + salt) + challenge);

/** A tiny OBS: scenes with items, inputs with settings, outputs. Every request is recorded. */
function fakeObsWorld() {
    return {
        streaming: false, recording: false, current: 'Main', nextId: 10,
        scenes: { Main: [{ id: 1, source: 'Camera', enabled: true, index: 0, kind: 'dshow_input' }, { id: 2, source: 'Old Alerts', enabled: true, index: 1, kind: 'browser_source' }], BRB: [] },
        inputs: { Camera: { kind: 'dshow_input', settings: {} }, 'Old Alerts': { kind: 'browser_source', settings: { url: 'https://streamlabs.com/x' } }, Mic: { kind: 'wasapi_input_capture', settings: {}, muted: false } },
        transforms: {},
        calls: [],
    };
}

function handle(w, type, d = {}) {
    const nf = () => { const e = new Error('not found'); e.status = 600; throw e; };
    switch (type) {
        case 'GetStreamStatus': return { outputActive: w.streaming };
        case 'GetRecordStatus': return { outputActive: w.recording };
        case 'GetCurrentProgramScene': return { currentProgramSceneName: w.current, sceneName: w.current };
        case 'GetStudioModeEnabled': return { studioModeEnabled: false };
        case 'GetSceneList': return { currentProgramSceneName: w.current, scenes: Object.keys(w.scenes).map((n, i) => ({ sceneName: n, sceneIndex: i })) };
        case 'GetSceneItemList': {
            const s = w.scenes[d.sceneName]; if (!s) nf();
            return { sceneItems: s.map((i) => ({ sceneItemId: i.id, sourceName: i.source, sceneItemEnabled: i.enabled, sceneItemIndex: i.index, inputKind: i.kind })) };
        }
        case 'GetInputList': return { inputs: Object.entries(w.inputs).map(([n, v]) => ({ inputName: n, inputKind: v.kind })) };
        case 'GetInputSettings': { const i = w.inputs[d.inputName]; if (!i) nf(); return { inputKind: i.kind, inputSettings: i.settings }; }
        case 'SetInputSettings': { const i = w.inputs[d.inputName]; if (!i) nf(); i.settings = { ...i.settings, ...d.inputSettings }; return {}; }
        case 'CreateInput': {
            const s = w.scenes[d.sceneName]; if (!s) nf();
            w.inputs[d.inputName] = { kind: d.inputKind, settings: d.inputSettings };
            const id = w.nextId++; s.push({ id, source: d.inputName, enabled: !!d.sceneItemEnabled, index: s.length, kind: d.inputKind });
            return { sceneItemId: id };
        }
        case 'CreateSceneItem': { const s = w.scenes[d.sceneName]; if (!s) nf(); const id = w.nextId++; s.push({ id, source: d.sourceName, enabled: !!d.sceneItemEnabled, index: s.length, kind: w.inputs[d.sourceName]?.kind }); return { sceneItemId: id }; }
        case 'SetSceneItemTransform': w.transforms[`${d.sceneName}:${d.sceneItemId}`] = { ...(w.transforms[`${d.sceneName}:${d.sceneItemId}`] || {}), ...d.sceneItemTransform }; return {};
        case 'GetSceneItemTransform': return { sceneItemTransform: { scaleX: 1, scaleY: 1, ...(w.transforms[`${d.sceneName}:${d.sceneItemId}`] || {}) } };
        case 'SetSceneItemIndex': { const it = w.scenes[d.sceneName].find((i) => i.id === d.sceneItemId); it.index = d.sceneItemIndex; return {}; }
        case 'SetSceneItemEnabled': { const it = (w.scenes[d.sceneName] || []).find((i) => i.id === d.sceneItemId); if (!it) nf(); it.enabled = d.sceneItemEnabled; return {}; }
        case 'GetSceneItemId': { const it = (w.scenes[d.sceneName] || []).find((i) => i.source === d.sourceName); if (!it) nf(); return { sceneItemId: it.id }; }
        case 'SetInputAudioMonitorType': return {};
        case 'ToggleInputMute': { const i = w.inputs[d.inputName]; if (!i) nf(); i.muted = !i.muted; return { inputMuted: i.muted }; }
        case 'SetInputMute': { const i = w.inputs[d.inputName]; if (!i) nf(); i.muted = d.inputMuted; return {}; }
        case 'GetSourceScreenshot': { if (!w.scenes[d.sourceName] && !w.inputs[d.sourceName]) nf(); return { imageData: 'data:image/png;base64,iVBORw0KGgo=' }; }
        default: { const e = new Error(`Your request type is not valid: ${type}`); e.status = 204; throw e; }
    }
}

/** A WebSocket class that is obs-websocket (optionally with a password). */
function fakeObsSocket(world, { password = PASSWORD } = {}) {
    const salt = 'c2FsdA=='; const challenge = 'Y2hhbGxlbmdl';
    return class FakeObs {
        constructor(url) {
            this.url = url; this.readyState = 0; world.url = url;
            setImmediate(() => {
                this.readyState = 1;
                this.onmessage?.({ data: JSON.stringify({ op: OP.Hello, d: { obsWebSocketVersion: '5.5.4', rpcVersion: 1, ...(password ? { authentication: { salt, challenge } } : {}) } }) });
            });
        }
        send(text) {
            const m = JSON.parse(text);
            setImmediate(() => {
                if (m.op === OP.Identify) {
                    if (password && m.d.authentication !== expectedAuth(password, salt, challenge)) { this.readyState = 3; this.onclose?.({ code: 4009, reason: 'Authentication failed.' }); return; }
                    world.subscriptions = m.d.eventSubscriptions;
                    this.onmessage?.({ data: JSON.stringify({ op: OP.Identified, d: { negotiatedRpcVersion: 1 } }) });
                } else if (m.op === OP.Request) {
                    const { requestType, requestId, requestData } = m.d;
                    world.calls.push([requestType, requestData || {}]);
                    let out;
                    try { out = { requestStatus: { result: true, code: 100 }, responseData: handle(world, requestType, requestData || {}) }; } catch (e) { out = { requestStatus: { result: false, code: e.status || 205, comment: e.message } }; }
                    this.onmessage?.({ data: JSON.stringify({ op: OP.RequestResponse, d: { requestType, requestId, ...out } }) });
                }
            });
        }
        close() { this.readyState = 3; }
    };
}

async function connected(world, opts) {
    const obs = createObsClient({ WebSocketImpl: fakeObsSocket(world, opts), subtle: crypto.webcrypto.subtle });
    await obs.connect({ host: '127.0.0.1', port: 4455, password: PASSWORD });
    return obs;
}

const OVERLAY = { id: 7, url: 'https://certifriedmultitool.com/stream/bot/overlay/alerts/sbo_' + 'a'.repeat(32), sourceName: 'CertiFried Alerts', type: 'alerts', label: 'Alerts', audio: true };

test('authString is obs-websocket v5: base64(sha256(base64(sha256(password + salt)) + challenge))', async () => {
    assert.equal(await authString('pw', 'salt', 'challenge', crypto.webcrypto.subtle), expectedAuth('pw', 'salt', 'challenge'));
});

test('only OBS on this PC: 127.0.0.1 (an https page cannot reach anything else; CSP cannot name [::1]), port 1 to 65535', () => {
    assert.equal(obsUrl('127.0.0.1', 4455), 'ws://127.0.0.1:4455');
    assert.equal(obsUrl('127.0.0.1', 4456), 'ws://127.0.0.1:4456');
    assert.equal(obsUrl('', ''), 'ws://127.0.0.1:4455');
    for (const h of ['192.168.1.20', 'localhost', '::1', '[::1]', 'evil.example', '127.0.0.1.nip.io']) assert.throws(() => obsUrl(h, 4455), (e) => e.code === 'bad_host', h);
    assert.throws(() => obsUrl('127.0.0.1', 70000), (e) => e.code === 'bad_port');
});

test('connects with the password; a wrong or missing password is auth_failed; events are subscribed', async () => {
    const w = fakeObsWorld();
    const obs = await connected(w);
    assert.equal(obs.connected, true);
    assert.equal(obs.version, '5.5.4');
    assert.equal(w.url, 'ws://127.0.0.1:4455');
    assert.ok(w.subscriptions > 0);
    assert.deepEqual(await obs.call('GetCurrentProgramScene'), { currentProgramSceneName: 'Main', sceneName: 'Main' });
    await assert.rejects(obs.call('GetSceneItemList', { sceneName: 'Nope' }), (e) => e.code === 600);
    obs.close();
    await assert.rejects(obs.call('GetStreamStatus'), (e) => e.code === 'obs_not_connected');

    const bad = createObsClient({ WebSocketImpl: fakeObsSocket(fakeObsWorld()), subtle: crypto.webcrypto.subtle });
    await assert.rejects(bad.connect({ password: 'wrong' }), (e) => e.code === 'auth_failed');
    assert.equal(bad.status, 'auth_failed');
    const none = createObsClient({ WebSocketImpl: fakeObsSocket(fakeObsWorld()), subtle: crypto.webcrypto.subtle });
    await assert.rejects(none.connect({ password: '' }), (e) => e.code === 'auth_failed');
    const open = createObsClient({ WebSocketImpl: fakeObsSocket(fakeObsWorld(), { password: null }), subtle: crypto.webcrypto.subtle });
    await open.connect({});
    assert.equal(open.connected, true, 'OBS without a password');
});

test('capabilities and actions: OBS only (no sound, hotkey, files, voice or lights)', () => {
    assert.deepEqual([...WEB_CAPABILITIES], ['obs', 'obsextra', 'obsread', 'web']);
    for (const a of ['obs.add_browser_source', 'obs.set_scene_items', 'obs.transform', 'obs.screenshot', 'obs.mute']) assert.ok(WEB_ACTIONS.includes(a), a);
    for (const a of ['sound.play', 'studio.hotkey', 'obs.alert_audio', 'light.set', 'voice.enable', 'studio.close_apps']) assert.ok(!WEB_ACTIONS.includes(a), a);
});

test('obs.add_browser_source: one hidden CertiFried source from the server overlay list, above the one it replaces, never on air', async () => {
    const w = fakeObsWorld();
    const obs = await connected(w);
    const asked = [];
    const runner = createRunner({ obs, resolveOverlay: async (id) => { asked.push(id); return id === 7 ? OVERLAY : null; } });
    const r = await runner.run('obs.add_browser_source', { name: 'CertiFried Alerts', overlayId: 7, replaces: 'Old Alerts', placements: [{ scene: 'Main', nextTo: 'Old Alerts', transform: { positionX: 10, positionY: 20 } }] });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(asked, [7]);
    assert.equal(r.result.created, true);
    assert.equal(r.result.sceneOnAirUnchanged, true);
    const item = w.scenes.Main.find((i) => i.source === 'CertiFried Alerts');
    assert.equal(item.enabled, false, 'added hidden');
    assert.equal(w.inputs['CertiFried Alerts'].settings.url, OVERLAY.url, 'the address from the overlay list');
    assert.equal(w.inputs['CertiFried Alerts'].settings.certifried_overlay, 7);
    assert.equal(w.inputs['CertiFried Alerts'].settings.certifried_replaces, 'Old Alerts');
    assert.equal(w.transforms[`Main:${item.id}`].positionX, 10);
    assert.ok(!w.calls.some(([t]) => t === 'SetCurrentProgramScene'), 'the scene on air is never changed');

    // again: our own source is reused, nothing new
    const again = await runner.run('obs.add_browser_source', { name: 'CertiFried Alerts', overlayId: 7, placements: [{ scene: 'Main', transform: {} }] });
    assert.equal(again.ok, true, again.error);
    assert.equal(again.result.created, false);
    assert.equal(w.scenes.Main.filter((i) => i.source === 'CertiFried Alerts').length, 1);

    // refused: not our overlay, a name that belongs to something else, a non-CertiFried name, live
    assert.match((await runner.run('obs.add_browser_source', { name: 'CertiFried Chat', overlayId: 99, placements: [{ scene: 'Main' }] })).error, /^overlay_not_found/);
    w.inputs['CertiFried Chat'] = { kind: 'browser_source', settings: { url: 'https://other.example' } };
    assert.match((await runner.run('obs.add_browser_source', { name: 'CertiFried Chat', overlayId: 7, placements: [{ scene: 'Main' }] })).error, /^name_taken/);
    assert.match((await runner.run('obs.add_browser_source', { name: 'Alerts', overlayId: 7, placements: [{ scene: 'Main' }] })).error, /^bad_params/);
    w.streaming = true;
    const live = await runner.run('obs.add_browser_source', { name: 'CertiFried Alerts', overlayId: 7, placements: [{ scene: 'Main' }] });
    assert.match(live.error, /^obs_live/);
});

test('obs.add_browser_source createScene: only a "CertiFried ..." scene is created', async () => {
    const w = fakeObsWorld();
    const runner = createRunner({ obs: await connected(w), resolveOverlay: async () => OVERLAY });
    const r = await runner.run('obs.add_browser_source', { name: 'CertiFried Alerts', overlayId: 7, createScene: true, placements: [{ scene: 'CertiFried widgets' }] });
    assert.equal(r.ok, false, 'the fake has no CreateScene: OBS refuses');
    assert.match(r.error, /^obs_error/);
    assert.match((await runner.run('obs.add_browser_source', { name: 'CertiFried Alerts', overlayId: 7, createScene: true, placements: [{ scene: 'Gameplay' }] })).error, /^bad_params/);
});

test('obs.set_scene_items: shows and hides, reports a missing scene or source per change; idleOnly refuses while live', async () => {
    const w = fakeObsWorld();
    const runner = createRunner({ obs: await connected(w) });
    const r = await runner.run('obs.set_scene_items', { changes: [{ scene: 'Main', source: 'Old Alerts', enabled: false }, { scene: 'Main', source: 'Gone', enabled: true }, { scene: 'Nope', source: 'X', enabled: true }] });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.result.changes.map((c) => [c.source, c.ok, c.error || null, c.previous ?? null]), [['Old Alerts', true, null, true], ['Gone', false, 'source_not_found', null], ['X', false, 'scene_not_found', null]]);
    assert.equal(w.scenes.Main.find((i) => i.source === 'Old Alerts').enabled, false);
    w.recording = true;
    assert.match((await runner.run('obs.set_scene_items', { idleOnly: true, changes: [{ scene: 'Main', source: 'Camera', enabled: false }] })).error, /^obs_live/);
});

test('obs.transform, obs.mute, obs.screenshot (shown on the page, no file), and what a browser cannot do', async () => {
    const w = fakeObsWorld();
    const shots = [];
    const runner = createRunner({ obs: await connected(w), onScreenshot: async (s) => { shots.push(s); return { width: 1280, height: 720 }; } });
    const t = await runner.run('obs.transform', { source: 'Camera', x: 100, rotation: -350, flip: 'horizontal' });
    assert.equal(t.ok, true, t.error);
    assert.deepEqual([t.result.positionX, t.result.rotation, t.result.scaleX], [100, 10, -1]);
    assert.match((await runner.run('obs.transform', { source: 'Camera' })).error, /^bad_params/);
    assert.match((await runner.run('obs.transform', { source: 'Nope' })).error, /^source_not_found/);

    assert.deepEqual((await runner.run('obs.mute', { input: 'Mic' })).result, { input: 'Mic', muted: true });
    assert.deepEqual((await runner.run('obs.mute', { input: 'Mic', state: 'unmute' })).result, { input: 'Mic', muted: false });
    assert.match((await runner.run('obs.mute', { input: 'Nope', state: 'mute' })).error, /^input_not_found/);

    const s = await runner.run('obs.screenshot', {});
    assert.equal(s.ok, true, s.error);
    assert.deepEqual(s.result, { source: 'Main', shown: true, width: 1280, height: 720 });
    assert.equal('file' in s.result, false, 'nothing saved to a folder');
    assert.equal(shots.length, 1);
    assert.match(shots[0].dataUrl, /^data:image\/png;base64,/);
    assert.ok(!w.calls.some(([type]) => type === 'SaveSourceScreenshot'), 'never SaveSourceScreenshot (a file on the PC)');

    assert.match((await runner.run('obs.raw', { request: 'GetSceneList' })).error, /^raw_off/);
    assert.match((await runner.run('obs.media_file', { source: 'Camera', folder: 'a', file: 'b.png' })).error, /^not_allowed/);
    assert.match((await runner.run('sound.play', { sound: 'x' })).error, /^unsupported_action/);
});

test('every action answers obs_not_connected once OBS is gone', async () => {
    const obs = await connected(fakeObsWorld());
    obs.close();
    const runner = createRunner({ obs, resolveOverlay: async () => OVERLAY });
    for (const a of ['obs.add_browser_source', 'obs.set_scene_items', 'obs.transform', 'obs.screenshot', 'obs.mute', 'obs.output_status']) {
        assert.match((await runner.run(a, { name: 'CertiFried Alerts', overlayId: 7, placements: [{ scene: 'Main' }], changes: [{ scene: 'Main', source: 'Camera' }], source: 'Camera', input: 'Mic', x: 1 })).error, /^obs_not_connected/, a);
    }
});

test('Studio and Studio Web list every kind of overlay the server has, each under its own name', () => {
    const app = createRequire(import.meta.url)('../desktop/studio/src/main/obs-overlays.js');
    const all = OVERLAY_TYPES.map((t, i) => ({ id: i + 1, type: t.type, label: t.label, name: t.label, sourceName: t.sourceName, audio: t.audio, url: `https://certifriedmultitool.com/stream/bot/overlay/${t.type}/sbo_${'a'.repeat(32)}` }));
    assert.ok(all.length > 30);
    for (const [where, clean] of [['the app', app.cleanOverlays], ['the browser', (l) => cleanOverlays(l, { siteHost: 'certifriedmultitool.com' })]]) {
        assert.deepEqual(clean(all).map((o) => [o.type, o.sourceName]), OVERLAY_TYPES.map((t) => [t.type, t.sourceName]), where);
    }
});

test('overlays: only CertiFried overlay addresses; Add to OBS goes into the scene on air and not while live', async () => {
    const list = cleanOverlays([
        OVERLAY, { id: 8, url: 'https://evil.example/stream/bot/overlay/alerts/sbo_' + 'b'.repeat(32) },
        { id: 9, url: OVERLAY.url + '?x=1' }, { id: 10, url: 'http://certifriedmultitool.com/stream/bot/overlay/chat/sbo_' + 'c'.repeat(32) },
    ], { origin: 'https://certifriedmultitool.com', siteHost: 'certifriedmultitool.com' });
    assert.deepEqual(list.map((o) => o.id), [7]);
    const w = fakeObsWorld();
    const obs = await connected(w);
    const r = await addOverlay(obs, list[0]);
    assert.deepEqual(r, { scene: 'Main', sourceName: 'CertiFried Alerts', action: 'add' });
    assert.equal(w.scenes.Main.find((i) => i.source === 'CertiFried Alerts').enabled, true);
    assert.equal((await addOverlay(obs, list[0])).action, 'there');
    w.streaming = true;
    await assert.rejects(addOverlay(obs, list[0]), (e) => e.code === 'obs_live');
});
