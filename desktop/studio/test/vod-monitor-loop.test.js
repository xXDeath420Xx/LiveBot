'use strict';
/*
 * Studio 0.2.30: VOD-safe music catches the OBS monitoring loop (src/main/vod-safe.js) against the mock obs-websocket
 * server through the real client, and the Windows default playback device lookup (src/main/audio-endpoint.js) with a fake
 * PowerShell. Found live on 2026-12-02: the music is monitored ("Monitor and Output") on the Monitoring Device, a Desktop
 * Audio capture records that same device on the VOD track, so the music reached the VOD although its own tracks were right.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
// cleanup F1: Windows PowerShell is started by its full path inside %SystemRoot% (a fixed one off Windows)
if (!process.env.SystemRoot) process.env.SystemRoot = 'C:\\Windows';
const PS_EXE = require('../src/main/win-paths').powershellPath();
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { startMockObs } = require('./mock-obs');
const { createObs } = require('../src/main/obs');
const { createVodSafe, REASONS, deviceKey } = require('../src/main/vod-safe');
const { backupProfileIni } = require('../src/main/obs-docks');
const { parseEndpoint, createDefaultPlayback, ENDPOINT_SCRIPT } = require('../src/main/audio-endpoint');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await sleep(25); } }

const ALL = () => ({ 1: true, 2: true, 3: true, 4: true, 5: true, 6: true });
const dev = (guid) => `{0.0.0.00000000}.{${guid}}`;
// The owner's devices on 2026-12-02. VAIO3 and Voicemeeter Input (also the Windows default playback device, read on the
// owner's PC with audio-endpoint.js) are their full ids; Discord's device is known only by its first part.
const VAIO3 = dev('c98c2023-b6e2-4879-ae7f-cd7db2bb0d38');
const VM_INPUT = dev('f1393806-f5c2-419c-b5c4-bc1d01ec5c0d');
const DISCORD_DEV = dev('4ea39bd5-0000-4000-8000-000000000000');

function fakeObsDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfs-obsdir-'));
    const prof = path.join(dir, 'basic', 'profiles', 'Untitled');
    fs.mkdirSync(prof, { recursive: true });
    fs.writeFileSync(path.join(prof, 'basic.ini'), '[General]\nName=Default\n\n[Output]\nMode=Advanced\n\n[AdvOut]\nTrackIndex=1\n');
    return dir;
}

async function setup({ profile = {}, inputs = {}, enforced = true, defaultPlayback = () => null } = {}) {
    const mock = await startMockObs();
    Object.assign(mock.state.profile, profile);
    delete mock.state.inputs.Desktop;   // the mock's own default-device capture; each test names its captures
    for (const [name, i] of Object.entries(inputs)) mock.state.inputs[name] = { muted: false, mul: 1, settings: {}, uuid: `uuid-${name}`, tracks: ALL(), monitor: 'OBS_MONITORING_TYPE_NONE', ...i };
    const obs = createObs({ retry: { min: 50, max: 100 } });
    obs.configure({ enabled: true, host: '127.0.0.1', port: mock.port });
    await until(() => obs.connected);
    const dir = fakeObsDir();
    let settings = { sourceUuid: null, recordWithoutMusic: false, prevRecTracks: null };
    const logs = [];
    const logger = { info: (m, meta) => logs.push(['info', m, meta]), warn: (m, meta) => logs.push(['warn', m, meta]), debug: () => {} };
    let defaultAsks = 0;
    const vod = createVodSafe({
        obs, logger, enforced, getSettings: () => settings, saveSettings: (p) => { settings = { ...settings, ...p }; },
        backupProfile: async () => backupProfileIni({ dir, profileName: 'Default' }),
        getMusicUrl: async () => 'https://certifriedmultitool.com/stream/bot/overlay/music/k_test',
        getDefaultPlayback: async () => { defaultAsks++; return defaultPlayback(); },
    });
    obs.on('obs-event', (n, d) => vod.onObsEvent(n, d));
    const close = async () => { obs.stop(); await mock.close(); fs.rmSync(dir, { recursive: true, force: true }); };
    return { mock, obs, vod, logs, defaultAsks: () => defaultAsks, close };
}

const musicOf = (mock) => Object.entries(mock.state.inputs).find(([, i]) => i.kind === 'browser_source' && i.settings.reroute_audio === true);

test('device ids: empty and "default" are the default playback device; case does not matter', () => {
    assert.equal(deviceKey(''), 'default');
    assert.equal(deviceKey(null), 'default');
    assert.equal(deviceKey(' Default '), 'default');
    assert.equal(deviceKey(VAIO3.toUpperCase()), VAIO3);
});

test('the owner\'s setup on 2026-12-02 passes: monitoring on VAIO3, Desktop Audio on Voicemeeter Input (VOD track too), Discord on its own device, Spotify on VAIO3 but muted and off track 2', async () => {
    const h = await setup({
        profile: { 'Audio.MonitoringDeviceId': VAIO3, 'Audio.MonitoringDeviceName': 'Voicemeeter VAIO3 Input (VB-Audio Voicemeeter VAIO)' },
        inputs: {
            'Desktop Audio': { kind: 'wasapi_output_capture', settings: { device_id: VM_INPUT }, tracks: ALL() },
            Discord: { kind: 'wasapi_output_capture', settings: { device_id: DISCORD_DEV }, tracks: ALL() },
            Spotify: { kind: 'wasapi_output_capture', settings: { device_id: VAIO3 }, muted: true, tracks: { ...ALL(), 2: false } },
        },
        defaultPlayback: () => VM_INPUT,
    });
    try {
        const s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, true, s.reason);
        assert.equal(s.reason, null);
        assert.equal(s.monitorLoop, null);
        assert.deepEqual(s.monitorEcho, []);
        const [, music] = musicOf(h.mock);
        assert.equal(music.monitor, 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT', 'the music is monitored, so the check really ran');
        assert.deepEqual(music.tracks, { ...ALL(), 2: false });
        assert.equal(h.defaultAsks(), 0, 'every device is named, so Windows is never asked');
        assert.deepEqual(await h.vod.prepare(), { vodSafe: true, vodTrack: 2, source: 'CertiFried Music' });
        assert.equal(h.logs.filter(([lvl, m]) => lvl === 'warn' && /monitoring loop/.test(m)).length, 0);
    } finally { await h.close(); }
});

test('Desktop Audio records the Monitoring Device on the VOD track: music paused with the reason, nothing changed; on the stream track only: a warning, not blocking', async () => {
    const h = await setup({
        profile: { 'Audio.MonitoringDeviceId': 'default', 'Audio.MonitoringDeviceName': 'Default' },
        inputs: { 'Desktop Audio': { kind: 'wasapi_output_capture', settings: {}, tracks: ALL() } },
    });
    try {
        const s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, false);
        assert.match(s.reason, /"Desktop Audio" records that same device on the VOD track/);
        assert.match(s.reason, /Settings, Audio, Advanced, Monitoring Device/);
        assert.match(s.reason, /switch their monitoring off and on again .* or restart OBS/);
        assert.deepEqual(s.monitorLoop, { capture: 'Desktop Audio', device: 'Default (the Windows default playback device)', text: s.reason });
        assert.deepEqual(h.vod.status().monitorLoop, s.monitorLoop, 'in status() too');
        assert.equal(h.defaultAsks(), 0, 'both default: the same device without asking Windows');
        await assert.rejects(h.vod.prepare(), { code: 'vod_unsafe', message: s.reason });
        assert.deepEqual(musicOf(h.mock)[1].tracks, { ...ALL(), 2: false }, 'the music\'s own tracks are still set');
        assert.deepEqual(h.mock.state.inputs['Desktop Audio'].tracks, ALL(), 'the capture is reported, never changed');
        assert.equal(h.logs.filter(([lvl, m]) => lvl === 'warn' && /monitoring loop/.test(m)).length, 1, 'logged once');
        await h.vod.ensure('again');
        assert.equal(h.logs.filter(([lvl, m]) => lvl === 'warn' && /monitoring loop/.test(m)).length, 1, 'not again for the same loop');
        // Off the VOD track but still on the streaming track: the music plays twice live, but the VOD is clean.
        h.mock.state.inputs['Desktop Audio'].tracks[2] = false;
        h.mock.emit('InputAudioTracksChanged', { inputName: 'Desktop Audio', inputAudioTracks: { ...h.mock.state.inputs['Desktop Audio'].tracks } });
        await until(() => h.vod.status().vodSafe);
        assert.equal(h.vod.status().monitorLoop, null);
        assert.deepEqual(h.vod.status().monitorEcho, [{ capture: 'Desktop Audio', device: 'Default (the Windows default playback device)' }]);
        // Muted: neither.
        h.mock.state.inputs['Desktop Audio'].muted = true;
        const s2 = await h.vod.ensure('muted');
        assert.equal(s2.vodSafe, true);
        assert.deepEqual(s2.monitorEcho, []);
    } finally { await h.close(); }
});

test('one side "default": decided by the Windows default playback device; when Windows cannot say, not blocked and a warning is logged', async () => {
    let def = VAIO3;
    const h = await setup({
        profile: { 'Audio.MonitoringDeviceId': VAIO3, 'Audio.MonitoringDeviceName': '' },
        inputs: { 'Desktop Audio': { kind: 'wasapi_output_capture', settings: { device_id: 'default' }, tracks: ALL() } },
        defaultPlayback: () => def,
    });
    try {
        let s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, false, 'default playback is VAIO3, the monitoring device');
        assert.equal(s.monitorLoop.capture, 'Desktop Audio');
        assert.equal(s.monitorLoop.device, VAIO3, 'no device name in the profile: the id');
        def = VM_INPUT;
        s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, true, 'default playback is another device');
        def = null;
        s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, true, 'unknown: not blocked');
        assert.ok(h.logs.some(([lvl, m, meta]) => lvl === 'warn' && /default playback device could not be read/.test(m) && meta.captures.includes('Desktop Audio')));
        // The other way round: monitoring on "default", the capture names the device.
        h.mock.state.profile['Audio.MonitoringDeviceId'] = '';
        h.mock.state.inputs['Desktop Audio'].settings = { device_id: VM_INPUT };
        def = VM_INPUT;
        s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, false);
        assert.equal(s.monitorLoop.device, 'Default (the Windows default playback device)');
    } finally { await h.close(); }
});

test('application captures are no loop; nothing for a capture on neither track; a monitor type change re-checks', async () => {
    const h = await setup({
        profile: { 'Audio.MonitoringDeviceId': '' },
        inputs: {
            'Game audio': { kind: 'wasapi_process_output_capture', settings: { window: 'game.exe' }, tracks: ALL() },
            'Desktop Audio': { kind: 'wasapi_output_capture', settings: {}, tracks: { 1: false, 2: false, 3: true, 4: false, 5: false, 6: false } },
        },
    });
    try {
        const s = await h.vod.ensure('test');
        assert.equal(s.vodSafe, true, s.reason);
        assert.equal(s.monitorLoop, null);
        assert.deepEqual(s.monitorEcho, []);
        const before = h.vod.status().checkedAt;
        h.mock.emit('InputAudioMonitorTypeChanged', { inputName: 'Game audio', monitorType: 'OBS_MONITORING_TYPE_MONITOR_ONLY' });
        await until(() => h.vod.status().checkedAt > before);
    } finally { await h.close(); }
});

test('song requests off: the loop is reported as information only (nothing paused or changed); not monitored: no loop', async () => {
    const h = await setup({
        enforced: false,
        profile: { 'Audio.MonitoringDeviceId': 'default' },
        inputs: {
            'CertiFried Music': { kind: 'browser_source', settings: { reroute_audio: true }, tracks: { ...ALL(), 2: false }, monitor: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' },
            'Desktop Audio': { kind: 'wasapi_output_capture', settings: {}, tracks: ALL() },
        },
    });
    try {
        const s = await h.vod.ensure('test');
        assert.equal(s.reason, REASONS.not_used);
        assert.equal(s.monitorLoop.capture, 'Desktop Audio');
        assert.equal(h.mock.state.profileWrites.length, 0);
        h.mock.state.inputs['CertiFried Music'].monitor = 'OBS_MONITORING_TYPE_NONE';
        const s2 = await h.vod.ensure('test');
        assert.equal(s2.monitorLoop, null, 'not monitored: nothing reaches the monitoring device');
        assert.equal(h.mock.state.inputs['CertiFried Music'].monitor, 'OBS_MONITORING_TYPE_NONE', 'left alone while song requests are off');
    } finally { await h.close(); }
});

test('Windows default playback device: parsed, asked once per minute (cached, also when it fails), never through a shell', async () => {
    assert.equal(parseEndpoint('noise\r\nENDPOINT {0.0.0.00000000}.{F1393806-F5C2-419C-B5C4-BC1D01EC5C0D}\r\n'), VM_INPUT);
    assert.equal(parseEndpoint('ENDPOINT '), null);
    assert.equal(parseEndpoint(''), null);
    assert.match(ENDPOINT_SCRIPT, /GetDefaultAudioEndpoint\(0, 0, out d\)/, 'render, console role');
    let spawns = 0;
    let answer = `ENDPOINT ${VM_INPUT}\n`;
    const fakeSpawn = (file, args, opts) => {
        spawns++;
        assert.equal(file, PS_EXE);
        assert.equal(opts.shell, false);
        assert.ok(args.includes('-EncodedCommand'));
        assert.equal(Buffer.from(args[args.length - 1], 'base64').toString('utf16le'), ENDPOINT_SCRIPT);
        const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => {};
        setImmediate(() => { c.stdout.emit('data', Buffer.from(answer)); c.emit('close', 0); });
        return c;
    };
    let t = 1000;
    const d = createDefaultPlayback({ spawnImpl: fakeSpawn, now: () => t });
    const [a, b] = await Promise.all([d.get(), d.get()]);
    assert.deepEqual([a, b, spawns], [VM_INPUT, VM_INPUT, 1], 'two at once: one PowerShell');
    t += 30_000;
    assert.equal(await d.get(), VM_INPUT);
    assert.equal(spawns, 1, 'cached for at least 30 s');
    t += 31_000;
    answer = 'boom\n';
    assert.equal(await d.get(), null, 'a failure is null, never a throw');
    assert.equal(spawns, 2);
    assert.equal(await d.get(), null);
    assert.equal(spawns, 2, 'the failure is cached too');
    const notWindows = createDefaultPlayback({ platform: 'linux' });
    assert.equal(await notWindows.get(), null);
});
