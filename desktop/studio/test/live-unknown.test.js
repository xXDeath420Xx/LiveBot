'use strict';
/*
 * "OBS does not answer" is not "not live". obs.js keeps null until OBS has said whether it streams, and everything that must
 * not happen during a stream waits: an update is asked about first, the tray does not restart Studio, PC voice control is
 * paused, VOD-safe music and the alert sounds change nothing, the privacy guard keeps hidden what it hid. main.js and app.js
 * need Electron and a page, so their functions are cut out and run with stand-ins; OBS is the mock server or a fake client.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { startMockObs } = require('./mock-obs');
const { createObs } = require('../src/main/obs');
const { createVodSafe } = require('../src/main/vod-safe');
const { createAlertAudio } = require('../src/main/alert-audio');
const { createPrivacyGuard } = require('../src/main/privacy-guard');
const { updateText } = require('../src/renderer/update-text');
const live = require('../src/main/live-state');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(20); } }

/** Functions of a file, cut out by name; `pad` is the indentation they stand at. */
function cut(src, pad, names) {
    return names.map((name) => {
        const m = new RegExp(`\\n${pad}(?:async )?function ${name}\\(`).exec(src);
        assert.ok(m, `function ${name} not found`);
        return src.slice(m.index + 1, src.indexOf(`\n${pad}}\n`, m.index + 1) + pad.length + 2);
    }).join('\n');
}

// ── obs.js: what is known, and since when ──

test('OBS that does not say whether it streams: null, asked again until it answers', async () => {
    const mock = await startMockObs();
    mock.state.silent.add('GetStreamStatus');
    mock.state.stream = true;
    const obs = createObs({ retry: { min: 50, max: 100, outputs: 40 } });
    try {
        assert.deepEqual([obs.snapshot().streaming, obs.snapshot().recording], [null, null], 'before any connection');
        obs.configure({ enabled: true, host: '127.0.0.1', port: mock.port });
        await until(() => obs.connected && obs.snapshot().scenes.length);
        assert.deepEqual([obs.snapshot().streaming, obs.snapshot().recording], [null, false]);
        const states = [];
        obs.on('state', (s) => states.push(s.streaming));
        mock.state.silent.clear();
        await until(() => obs.snapshot().streaming === true);
        await until(() => states.includes(true));
        mock.emit('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
        await until(() => states.at(-1) === false);   // told at once, so the tray and the voice pause follow
        mock.emit('StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
        await until(() => states.at(-1) === true);
        mock.state.silent.add('GetStreamStatus').add('GetRecordStatus');
        await obs.refresh();
        assert.equal(obs.snapshot().streaming, true, 'one missed answer does not wipe out what is known');
        await mock.close();
        await until(() => !obs.connected);
        assert.deepEqual([obs.snapshot().streaming, obs.snapshot().recording], [null, null], 'the connection is gone: not known, not "no"');
    } finally { obs.stop(); await mock.close().catch(() => {}); }
});

test('a stream that starts while the question is on its way: the later answer "no" does not undo it', async () => {
    let answer;
    class SlowObs extends EventEmitter {
        async connect() { return {}; }
        async disconnect() { /* nothing */ }
        async callBatch() { return []; }
        async call(type) {
            if (type === 'GetStreamStatus') return new Promise((res) => { answer = () => res({ outputActive: false }); });
            if (type === 'GetRecordStatus') return { outputActive: false };
            if (type === 'GetSceneList') return { currentProgramSceneName: 'Main', scenes: [{ sceneName: 'Main', sceneIndex: 0 }] };
            return {};
        }
    }
    const clients = [];
    const obs = createObs({ OBSWebSocket: class extends SlowObs { constructor() { super(); clients.push(this); } }, EventSubscription: { All: 0 } });
    try {
        obs.configure({ enabled: true, host: '127.0.0.1', port: 4455 });
        await until(() => answer);
        clients[0].emit('StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
        answer();
        await until(() => obs.snapshot().scenes.length);
        assert.equal(obs.snapshot().streaming, true);
    } finally { obs.stop(); }
});

// ── the parts that change OBS ──

test('VOD-safe music: no answer counts as on air, so the OBS profile is not touched', async () => {
    const mock = await startMockObs();
    mock.state.profile['AdvOut.VodTrackEnabled'] = 'false';
    mock.state.silent.add('GetStreamStatus').add('GetRecordStatus');
    const obs = createObs({ retry: { min: 50, max: 100 } });
    let backups = 0;
    try {
        obs.configure({ enabled: true, host: '127.0.0.1', port: mock.port });
        await until(() => obs.connected);
        const vod = createVodSafe({ obs, getSettings: () => ({}), saveSettings() {}, backupProfile: async () => { backups++; return 'backup'; }, getMusicUrl: async () => 'https://certifriedmultitool.com/x' });
        const s = await vod.ensure('test');
        assert.deepEqual([s.vodSafe, s.live], [false, true]);
        assert.deepEqual([mock.state.profileWrites.length, backups], [0, 0]);
        await assert.rejects(vod.setRecordWithoutMusic(true), (e) => /did not say whether it is recording/.test(e.message));
        mock.state.silent.clear();
        assert.equal((await vod.ensure('again')).vodSafe, true, 'OBS answers: done as before');
    } finally { obs.stop(); await mock.close(); }
});

test('alert sounds: no answer, nothing changed, and the message says why', async () => {
    const writes = [];
    let fails = ['GetStreamStatus'];
    const obs = {
        connected: true,
        async call(type, d) {
            if (fails.includes(type)) throw new Error('timed out');
            if (type === 'GetStreamStatus' || type === 'GetRecordStatus') return { outputActive: false };
            if (type === 'GetInputList') return { inputs: [{ inputName: 'SoundAlerts', inputKind: 'browser_source', inputUuid: 'u1' }] };
            if (type === 'GetInputSettings') return { inputSettings: { url: 'https://source.soundalerts.com/alert/x' } };
            if (type.startsWith('Set')) writes.push([type, d]);
            return { inputAudioTracks: { 1: true, 2: true }, monitorType: 'OBS_MONITORING_TYPE_NONE' };
        },
    };
    const aa = createAlertAudio({ obs, getVod: async () => ({ vodTrack: 2 }), getSaved: () => ({ sources: [] }), save() {} });
    await assert.rejects(aa.apply(), (e) => e.code === 'live_unknown' && /did not say whether it is streaming/.test(e.message));
    assert.equal(writes.length, 0);
    fails = [];
    await aa.apply();
    assert.ok(writes.length > 0);
});

test('privacy guard: what it hid stays hidden while OBS does not say that the stream is over', async () => {
    const state = { stream: false, answers: false, enabled: false };
    const obs = {
        connected: true,
        async call(type, d) {
            if (type === 'GetStreamStatus' || type === 'GetRecordStatus') { if (!state.answers) throw new Error('timed out'); return { outputActive: state.stream }; }
            if (type === 'GetSceneList') return { currentProgramSceneName: 'Main', scenes: [{ sceneName: 'Main' }] };
            if (type === 'GetSceneItemList') return { sceneItems: [{ sceneItemId: 1, sourceName: 'Chat window', sceneItemEnabled: state.enabled }] };
            if (type === 'SetSceneItemEnabled') { state.enabled = d.sceneItemEnabled; return {}; }
            if (type === 'GetSourceScreenshot') return { imageData: 'data:image/png;base64,AAAA' };
            throw new Error(type);
        },
    };
    const settings = { enabled: true, words: ['secret'], sources: ['Chat window'], everySec: 60, hidden: [{ scene: 'Main', id: 1, source: 'Chat window', group: false }] };
    const guard = createPrivacyGuard({ obs, getSettings: () => settings, saveHidden: (h) => { settings.hidden = h; }, ocr: { recognize: async () => 'secret', stop() {}, stats: () => ({}) } });
    try {
        await guard.tick();
        assert.equal(state.enabled, false, 'no answer: still hidden');
        assert.equal(settings.hidden.length, 1);
        state.answers = true;
        await guard.tick();
        assert.equal(state.enabled, true, 'OBS says that nothing runs: shown again');
    } finally { guard.stop(); }
});

// ── main.js: the update and the tray ──

/** liveNow, isLive, updateView, installUpdate and updateTray of main.js with stand-ins. */
function mainParts({ snap = { connected: false, streaming: null }, running = false, host = '127.0.0.1' } = {}) {
    const w = { snap, running, host, installs: 0, shown: 0, menu: null };
    const deps = {
        live, updateText, obsRunning: { running: () => w.running },
        obs: { snapshot: () => w.snap, get status() { return w.snap.connected ? 'connected' : 'unreachable'; } },
        config: { get: () => ({ obs: { host: w.host } }) },
        updater: { status: { state: 'ready', version: '0.2.99' }, installNow: () => { w.installs++; return true; }, check: async () => ({}) },
        engine: { status: 'connected' }, ENGINE_STATUS: {}, OBS_STATUS: {},
        tray: { setImage() {}, setToolTip() {}, setContextMenu: (m) => { w.menu = m; } }, trayImage: () => null,
        Menu: { buildFromTemplate: (t) => t }, showWindow: () => { w.shown++; }, sound: {}, buildEngine() {}, app: { quit() {} },
    };
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(deps), `let quitting = false, trayKey = '';\n${cut(read('src', 'main', 'main.js'), '', ['liveNow', 'isLive', 'updateView', 'installUpdate', 'updateTray'])}\nreturn { liveNow, isLive, updateView, installUpdate, updateTray };`)(...Object.values(deps));
    const item = () => { w.menu = null; api.updateTray(); return w.menu?.find((i) => /pdate/.test(i.label || '') && !/^Updates:/.test(i.label)); };
    return { ...api, w, item };
}

test('an update: straight away when not live, asked first when live, and asked first when Studio cannot tell', () => {
    const x = mainParts({ running: true });
    assert.equal(x.liveNow(), 'unknown');
    assert.deepEqual(x.installUpdate(), { live: true, unsure: true });
    assert.equal(x.w.installs, 0, 'nothing restarted');
    assert.deepEqual(x.updateView(), { state: 'ready', version: '0.2.99', live: true, unsure: true });
    x.w.snap = { connected: true, streaming: true };
    assert.deepEqual(x.installUpdate(), { live: true, unsure: false });
    assert.equal(x.w.installs, 0);
    assert.deepEqual(x.installUpdate({ confirmLive: true }), {});
    assert.equal(x.w.installs, 1, 'the person said yes');
    x.w.snap = { connected: false, streaming: null }; x.w.running = false;
    assert.deepEqual(x.installUpdate(), {}, 'no OBS runs: nothing to disturb');
    assert.equal(x.w.installs, 2);
});

test('the tray: restarts only when it is sure, and opens the window when it is not', () => {
    const x = mainParts({ running: true });
    const ask = x.item();
    assert.equal(ask.label, 'Update to 0.2.99...');
    ask.click();
    assert.deepEqual([x.w.shown, x.w.installs], [1, 0]);
    x.w.snap = { connected: true, streaming: true };
    const wait = x.item();
    assert.match(wait.label, /after you stop streaming/);
    assert.equal(wait.enabled, false);
    x.w.snap = { connected: true, streaming: false };
    const go = x.item();
    assert.equal(go.label, 'Restart and update to 0.2.99');
    go.click();
    assert.equal(x.w.installs, 1);
});

test('OBS on another PC that cannot be reached is unknown, whatever runs here', () => {
    const x = mainParts({ running: false, host: '192.168.1.20' });
    assert.equal(x.liveNow(), 'unknown');
    assert.equal(x.isLive(), true);
});

test('main.js watches for OBS from the start and whenever the connection is not there', () => {
    const main = read('src', 'main', 'main.js');
    assert.match(main, /step\('OBS', \(\) => \{ obsRunning\.watch\(true\); obs\.configure\(/, 'also with the OBS connection switched off');
    const status = main.slice(main.indexOf("obs.on('status', "), main.indexOf("obs.on('state', "));
    assert.match(status, /obsRunning\.watch\(st !== 'connected'\);/);
    assert.match(main, /obs\?\.stop\(\); obsRunning\.watch\(false\);/);
});

// ── the window ──

function page(names, state, extra = {}) {
    const els = new Map();
    const $ = (id) => { if (!els.has(id)) els.set(id, { id, hidden: false, disabled: false, checked: false, value: '', textContent: '', style: {}, replaceChildren(...k) { this.kids = k; } }); return els.get(id); };
    const deps = { $, S: state, document: { activeElement: null }, el: (tag, a, ...kids) => ({ tag, ...a, kids }), pill: (id, text) => { $(id).pill = text; }, setMsg() {}, window: { StudioUpdateText: { updateText } }, ...extra };
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(deps), `${cut(read('src', 'renderer', 'app.js'), '    ', names)}\nreturn { ${names.join(', ')} };`)(...Object.values(deps));
    return { ...api, $ };
}

test('Voice tab: paused while live and while Studio cannot tell, each with its own sentence', () => {
    const src = read('src', 'renderer', 'app.js');
    const fn = cut(src, '    ', ['renderPc']);
    // only the part up to the pause lines matters here; the lists below it need the whole page
    const head = `${fn.slice(0, fn.indexOf("$('pc-settings').hidden"))}\n    }`;
    const show = (state, pc = { enabled: true }) => {
        const p = page([], { live: state });
        // eslint-disable-next-line no-new-func
        new Function('$', 'S', 'document', 'pill', `${head}\nreturn renderPc;`)(p.$, { live: state }, { activeElement: null }, (id, text) => { p.$(id).pill = text; })({ available: true, engine: 'whisper', settings: { pc } });
        return [p.$('pc-pill').pill, p.$('pc-live-paused').hidden, p.$('pc-live-paused').textContent];
    };
    assert.deepEqual(show('not_live').slice(0, 2), ['On', true]);
    const liveNow = show('live');
    assert.deepEqual(liveNow, ['Paused', false, "PC voice control is paused while you're streaming."]);
    for (const state of ['unknown', undefined]) {
        const r = show(state);
        assert.deepEqual(r.slice(0, 2), ['Paused', false], String(state));
        assert.match(r[2], /cannot reach OBS, so it does not know whether you are live/);
    }
    assert.deepEqual(show('unknown', { enabled: true, whileLive: true }).slice(0, 2), ['On', true], 'the person chose to keep it on');
    assert.equal(show('unknown', { enabled: false })[0], 'Off');
});

test('the question before a restart says what Studio knows', async () => {
    const asked = [];
    const calls = [];
    const run = async (answer) => {
        const p = page(['installUpdate'], {}, { confirm: (t) => { asked.push(t); return true; }, call: async (ch, a) => { calls.push([ch, a]); return a ? {} : answer; } });
        await p.installUpdate();
    };
    await run({ live: true, unsure: true });
    assert.match(asked[0], /^Studio cannot reach OBS, so it does not know whether you are live\. Restarting closes Studio/);
    await run({ live: true, unsure: false });
    assert.match(asked[1], /^You're live\. Restarting closes Studio/);
    await run({});
    assert.equal(asked.length, 2, 'not live: no question');
    assert.deepEqual(calls.map((c) => c[1]), [undefined, { confirmLive: true }, undefined, { confirmLive: true }, undefined]);
});
