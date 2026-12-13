'use strict';
/*
 * Task 2.2: studio-engine boots Studio's unchanged main.js on plain Node under a fake host (the test plays the app's
 * bridge): handshake line on stdin, then frames both ways. engine.ready arrives, state:get through the ipcMain registry
 * says host:'app', and host.quit ends the process with code 0.
 *
 * Owner-PC safety: OBS is pointed at a free local port nothing listens on; userData, APPDATA and LOCALAPPDATA are temp
 * folders; nothing is paired, so nothing connects anywhere.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createFrameDecoder, encodeJson, TYPE_JSON } = require('../src/engine/host-link');
const { writeObsSettings, engineEnv, runImportIfNeeded, redirectStdout, validateHandshake, studioConfigRoot, createActivityFeed, importActivity, importElectronReply } = require('../src/engine/engine-main');
const { createConfig } = require('../src/main/config');
const http = require('node:http');
const WebSocket = require('ws');

const ENGINE = path.join(__dirname, '..', 'src', 'engine', 'engine-main.js');
const fakeStorage = () => ({ isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`E:${s}`), decryptString: (b) => { const t = b.toString(); if (!t.startsWith('E:')) throw new Error('bad'); return t.slice(2); } });
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function httpGet(port, p, headers) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

function freePort() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.on('error', reject);
        s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    });
}

test('studioConfigRoot: the folder holding userData when userData is <config root>\\studio; else %APPDATA%\\certifried-studio-app', () => {
    assert.equal(studioConfigRoot('C:\\Users\\u\\AppData\\Roaming\\certifried-studio-app\\studio', { APPDATA: 'C:\\R' }), 'C:\\Users\\u\\AppData\\Roaming\\certifried-studio-app');
    assert.equal(studioConfigRoot('D:\\Portable\\config\\Studio', { APPDATA: 'C:\\R' }), 'D:\\Portable\\config');
    // anything else (a test's temp folder): never its parent, which could be all of %TEMP%
    assert.equal(studioConfigRoot('C:\\Temp\\cfs-eng-ud-123', { APPDATA: 'C:\\R' }), path.join('C:\\R', 'certifried-studio-app'));
});

test('runImportIfNeeded: from %APPDATA%\\CertiFried Studio into userData, backups in <config root>\\backups; nothing there: nothing done', async () => {
    const appData = tmp('cfs-eng-imp-');
    const userData = path.join(appData, 'certifried-studio-app', 'studio');
    const calls = [];
    const importer = async (opts) => { calls.push(opts); return { ran: true, imported: ['settings.json'], skipped: [], notices: ['Pick your sound output device again'] }; };
    const storage = fakeStorage();
    const r = await runImportIfNeeded({ v: 1, userData }, { env: { APPDATA: appData }, importer, safeStorage: storage });
    assert.deepEqual(r.notices, ['Pick your sound output device again']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].from, path.join(appData, 'CertiFried Studio'));
    assert.equal(calls[0].to, userData);
    assert.equal(calls[0].configRoot, path.join(appData, 'certifried-studio-app'));
    assert.equal(calls[0].backupRoot, path.join(appData, 'certifried-studio-app', 'backups'));
    assert.equal(calls[0].safeStorage, storage);

    // the real importer with no Electron Studio folder: nothing happens
    const none = await runImportIfNeeded({ v: 1, userData }, { env: { APPDATA: appData }, safeStorage: storage });
    assert.deepEqual(none, { ran: false, state: 'none', imported: [], skipped: [], failed: [], notices: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, '.electron-import.json'), 'utf8')), { state: 'none', reason: 'no-electron' });

    // an import that throws never stops the engine: one notice, and the error code only
    const broken = await runImportIfNeeded({ v: 1, userData }, { env: { APPDATA: appData }, importer: async () => { throw Object.assign(new Error('disk on fire'), { code: 'EIO' }); } });
    assert.equal(broken.ran, true);
    assert.equal(broken.error, 'EIO');
    assert.equal(broken.notices.length, 1);
    assert.match(broken.notices[0], /could not bring over/);
});

test('createActivityFeed: entries added after engine.ready join state:get and every state push, sorted by time', async () => {
    const pushFns = new Set();
    const base = {
        list: () => ['state:get', 'x'],
        invoke: async (channel) => (channel === 'state:get' ? { ok: true, state: { host: 'app', activity: [{ t: 1, title: 'a' }, { t: 5, title: 'c' }] }, pendingCode: null } : { ok: true, channel }),
        onPush: (fn) => { pushFns.add(fn); return () => pushFns.delete(fn); },
        dockWebContents: () => null,
    };
    const feed = createActivityFeed(base);
    assert.deepEqual(feed.registry.list(), ['state:get', 'x']);
    // nothing added: results pass through untouched
    assert.deepEqual((await feed.registry.invoke('state:get')).state.activity.map((a) => a.title), ['a', 'c']);

    const added = feed.add(['Re-enter obsPassword once in Studio'], { now: 3 });
    assert.deepEqual(added, [{ t: 3, kind: 'info', title: 'Re-enter obsPassword once in Studio', ok: false }]);
    feed.add([{ title: 'Brought over', ok: true }], { now: 4 });
    const st = await feed.registry.invoke('state:get');
    assert.deepEqual(st.state.activity.map((a) => a.title), ['a', 'Re-enter obsPassword once in Studio', 'Brought over', 'c']);
    assert.equal(st.state.host, 'app');
    assert.deepEqual(await feed.registry.invoke('x'), { ok: true, channel: 'x' });

    const got = [];
    const off = feed.registry.onPush((channel, data) => got.push([channel, data]));
    const stateData = { host: 'app', activity: [{ t: 9, title: 'z' }] };
    for (const fn of pushFns) fn('state', stateData);
    for (const fn of pushFns) fn('voice-level', 0.5);
    assert.deepEqual(got[0][1].activity.map((a) => a.title), ['Re-enter obsPassword once in Studio', 'Brought over', 'z']);
    assert.deepEqual(stateData.activity.map((a) => a.title), ['z'], "main.js's own object is not changed");
    assert.deepEqual(got[1], ['voice-level', 0.5]);
    off();
    assert.equal(pushFns.size, 0);
});

test('importActivity: the summary built from what came over, then the notices to show; an import that threw shows its own', () => {
    assert.deepEqual(importActivity({ ran: false, imported: [], skipped: [], failed: [], notices: [] }), []);
    assert.deepEqual(importActivity({ ran: false, state: 'done', imported: [], skipped: [], failed: [], notices: [] }, ['Re-enter the OBS password once in Studio']), ['Re-enter the OBS password once in Studio'], 'a later start still shows the marker\'s notices');
    const lines = importActivity({ ran: true, state: 'done', imported: ['settings.json', 'secret obsPassword', 'voice'], skipped: [], failed: [], notices: ['x'] }, ['x', 'x']);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].ok, true);
    assert.equal(lines[0].title, 'Studio brought over your settings, 1 saved password or key and your voice files from the CertiFried Studio you used before');
    assert.equal(lines[1], 'x');
    assert.deepEqual(importActivity({ ran: true, imported: [], skipped: [], failed: ['io'], notices: ['threw'], error: 'EIO' }, ['old']), ['threw']);
});

test('importElectronReply (Task 4.1, the app\'s first-run wizard): this start\'s attempt and the marker, plain strings, capped', () => {
    const ud = tmp('cfs-ie-');
    // no marker, no attempt
    assert.deepEqual(importElectronReply({ ran: false }, ud), { ran: false, state: null, reason: null, imported: [], skipped: [], failed: [], notices: [], summary: null });
    // a marker from an earlier start says what was decided; this start did nothing
    fs.writeFileSync(path.join(ud, '.electron-import.json'), JSON.stringify({ state: 'none', reason: 'no-electron', attempts: 0 }));
    const none = importElectronReply({ ran: false }, ud);
    assert.equal(none.state, 'none');
    assert.equal(none.reason, 'no-electron');
    // this start's attempt: its lists (strings only, at most 64 of at most 300 characters), the summary, the notices
    fs.writeFileSync(path.join(ud, '.electron-import.json'), JSON.stringify({ state: 'done', attempts: 1, notices: ['Re-enter the OBS password once in Studio', 7], noticesAt: new Date().toISOString() }));
    const r = importElectronReply({ ran: true, state: 'done', imported: ['settings.json', 'secret obsPassword', 'Sounds', 5, 'x'.repeat(400), ...Array(100).fill('y')], skipped: [], failed: [] }, ud);
    assert.equal(r.ran, true);
    assert.equal(r.state, 'done');
    assert.equal(r.imported.length, 64);
    assert.equal(r.imported[3].length, 300);
    assert.ok(r.imported.every((x) => typeof x === 'string'));
    assert.deepEqual(r.notices, ['Re-enter the OBS password once in Studio']);
    assert.match(r.summary, /^Studio brought over your settings, 1 saved password or key and your sounds from/);
    // an attempt that threw: its own error notice
    const broken = importElectronReply({ ran: true, state: null, imported: [], skipped: [], failed: ['io'], notices: ['Studio could not bring over the settings of the CertiFried Studio you used before'], error: 'EIO' }, tmp('cfs-ie-'));
    assert.deepEqual(broken.failed, ['io']);
    assert.deepEqual(broken.notices, ['Studio could not bring over the settings of the CertiFried Studio you used before']);
});

test('redirectStdout: anything written to stdout goes to stderr; the returned writer reaches the real stdout', () => {
    const out = [];
    const err = [];
    const stdout = { write: (c, e, cb) => { out.push(String(c)); const done = typeof e === 'function' ? e : cb; if (done) done(); return true; } };
    const stderr = { write: (c, e, cb) => { err.push(String(c)); const done = typeof e === 'function' ? e : cb; if (done) done(); return true; } };
    const raw = redirectStdout(stdout, stderr);
    stdout.write('console.log text\n');
    let called = false;
    raw(Buffer.from('frame'), () => { called = true; });
    assert.deepEqual(err, ['console.log text\n']);
    assert.deepEqual(out, ['frame']);
    assert.equal(called, true);
});

test('validateHandshake: version 1, an absolute userData, a token matching /^[A-Za-z0-9_-]{16,256}$/, httpPort 0..65535', () => {
    const token = 'T'.repeat(16);
    assert.doesNotThrow(() => validateHandshake({ v: 1, userData: path.resolve('ud'), token }));
    assert.doesNotThrow(() => validateHandshake({ v: 1, userData: path.resolve('ud'), token, httpPort: 0 }));
    assert.doesNotThrow(() => validateHandshake({ v: 1, userData: path.resolve('ud'), token, httpPort: 51234 }));
    assert.doesNotThrow(() => validateHandshake({ v: 1, userData: path.resolve('ud'), token: 'aZ09_-'.repeat(42).slice(0, 256) }));
    for (const h of [{ v: 2, userData: path.resolve('ud'), token }, { v: 1, token }, { v: 1, userData: 'relative', token },
        { v: 1, userData: path.resolve('ud') }, { v: 1, userData: path.resolve('ud'), token: 'short' }, { v: 1, userData: path.resolve('ud'), token: 42 },
        { v: 1, userData: path.resolve('ud'), token: `${'a'.repeat(16)}!` }, { v: 1, userData: path.resolve('ud'), token: 'a b c d e f g h i' },
        { v: 1, userData: path.resolve('ud'), token: 'x'.repeat(257) }, { v: 1, userData: path.resolve('ud'), token: `${'a'.repeat(16)};` },
        { v: 1, userData: path.resolve('ud'), token, httpPort: -1 }, { v: 1, userData: path.resolve('ud'), token, httpPort: 70000 }, { v: 1, userData: path.resolve('ud'), token, httpPort: '80' }]) {
        assert.throws(() => validateHandshake(h), (e) => e.code === 'bad_handshake', JSON.stringify(h));
    }
});

test('engineEnv: host flags and the app config root for OBS; CF_STUDIO_USER_DATA is never set (R8), an inherited one removed', () => {
    const env = { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', CF_STUDIO_USER_DATA: 'C:\\inherited' };
    engineEnv({ userData: 'C:\\ud', hostExe: 'C:\\App\\certifried-studio.exe' }, env);
    assert.equal(env.CF_STUDIO_HOST, 'app');
    assert.equal(env.CF_STUDIO_HOST_EXE, 'C:\\App\\certifried-studio.exe');
    assert.equal('CF_STUDIO_USER_DATA' in env, false);
    const fresh = engineEnv({ userData: 'C:\\ud' }, { APPDATA: 'C:\\R' });
    assert.equal('CF_STUDIO_USER_DATA' in fresh, false);
});

test('engineEnv (R19): the OBS folder and websocket config are the app config root, the folder holding userData, also portable', () => {
    const installed = engineEnv({ userData: 'C:\\Users\\u\\AppData\\Roaming\\certifried-studio-app\\studio' }, { APPDATA: 'C:\\Elsewhere' });
    assert.equal(installed.CF_STUDIO_OBS_DIR, path.join('C:\\Users\\u\\AppData\\Roaming', 'certifried-studio-app'));
    assert.equal(installed.CF_STUDIO_OBS_CONFIG, path.join('C:\\Users\\u\\AppData\\Roaming', 'certifried-studio-app', 'plugin_config', 'obs-websocket', 'config.json'));
    // portable: <app>\config\certifried-studio-app\studio, never %APPDATA%'s installed config root
    const portable = engineEnv({ userData: 'D:\\Portable CF\\config\\certifried-studio-app\\studio' }, { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' });
    assert.equal(portable.CF_STUDIO_OBS_DIR, path.join('D:\\Portable CF\\config', 'certifried-studio-app'));
    assert.equal(portable.CF_STUDIO_OBS_CONFIG, path.join('D:\\Portable CF\\config', 'certifried-studio-app', 'plugin_config', 'obs-websocket', 'config.json'));
    // an inherited value is replaced
    const inherited = engineEnv({ userData: 'E:\\cf\\studio' }, { CF_STUDIO_OBS_DIR: 'C:\\old', CF_STUDIO_OBS_CONFIG: 'C:\\old\\config.json' });
    assert.equal(inherited.CF_STUDIO_OBS_DIR, 'E:\\cf');
    assert.equal(inherited.CF_STUDIO_OBS_CONFIG, path.join('E:\\cf', 'plugin_config', 'obs-websocket', 'config.json'));
});

test('writeObsSettings: port and 127.0.0.1 into settings.json, password into the obsPassword secret; an empty password is tolerated', () => {
    const dir = tmp('cfs-eng-obs-');
    writeObsSettings({ userData: dir, obs: { port: 4466, password: 'pw-1' } }, { safeStorage: fakeStorage() });
    let cfg = createConfig({ dir, safeStorage: fakeStorage() });
    assert.equal(cfg.get().obs.port, 4466);
    assert.equal(cfg.get().obs.host, '127.0.0.1');
    assert.equal(cfg.getSecret('obsPassword'), 'pw-1');
    assert.ok(!fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8').includes('pw-1'));

    // R2: an empty password changes nothing about the saved secret, and the port is still written
    writeObsSettings({ userData: dir, obs: { port: 4477, password: '' } }, { safeStorage: fakeStorage() });
    cfg = createConfig({ dir, safeStorage: fakeStorage() });
    assert.equal(cfg.get().obs.port, 4477);
    assert.equal(cfg.getSecret('obsPassword'), 'pw-1');

    // a bad port is not written; a missing obs block is fine
    writeObsSettings({ userData: dir, obs: { port: 'x', password: '' } }, { safeStorage: fakeStorage() });
    writeObsSettings({ userData: dir }, { safeStorage: fakeStorage() });
    assert.equal(createConfig({ dir, safeStorage: fakeStorage() }).get().obs.port, 4477);
});

/**
 * Starts the real engine with the test as its host. Answers every bridge method with a stub; collects events. userData,
 * APPDATA and LOCALAPPDATA are temp folders; OBS points at a free port nothing listens on. An inherited
 * CF_STUDIO_USER_DATA (a decoy folder) must be ignored (R8).
 */
async function startEngine({ beforeHandshake, userData = tmp('cfs-eng-ud-'), appData = tmp('cfs-eng-appdata-'), stubs = {} } = {}) {
    const decoy = tmp('cfs-eng-decoy-');
    const port = await freePort();
    const TOKEN = `tok-${'Z'.repeat(40)}`;
    const PASSWORD = 'obs-pw-test-QX7';
    const env = { ...process.env, APPDATA: appData, LOCALAPPDATA: tmp('cfs-eng-local-') };
    if (beforeHandshake) beforeHandshake(userData, env);
    for (const k of Object.keys(env)) if (/^CF_STUDIO_/.test(k) || k === 'ELECTRON_RUN_AS_NODE') delete env[k];
    env.CF_STUDIO_ENGINE_TEST = '1';
    env.CF_STUDIO_USER_DATA = decoy;

    const child = spawn(process.execPath, [ENGINE], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const e = { child, userData, decoy, port, TOKEN, PASSWORD, stderr: '', events: [], methods: [], requests: [], decodeErrors: [] };
    child.stderr.on('data', (d) => { if (e.stderr.length < 200000) e.stderr += d; });
    e.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    const waiting = new Map();
    let nextId = 1;
    // a stub answer can race the test's own stdin.end() (the engine asks the bridge something while it quits): drop it
    e.send = (obj) => { if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.write(encodeJson(obj)); };
    const STUBS = { 'sound.devices': [], 'mic.sources': [], 'dialog.open': { canceled: true, filePaths: [] }, 'prompt.show': { value: null }, 'shell.readShortcut': {}, 'docks.imported': { docks: [] }, ...stubs };
    const dec = createFrameDecoder({
        onError: (err) => e.decodeErrors.push(err.message),
        onFrame: (type, payload) => {
            if (type !== TYPE_JSON) return;
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.method && msg.id != null) { e.methods.push(msg.method); e.requests.push(msg); e.send({ id: msg.id, result: STUBS[msg.method] ?? {} }); return; }
            if (msg.event) { e.events.push(msg); return; }
            const w = waiting.get(msg.id);
            if (w) { waiting.delete(msg.id); w(msg); }
        },
    });
    child.stdout.on('data', (c) => dec.push(c));
    e.hostRequest = (method, params) => new Promise((resolve) => { const id = `h${nextId++}`; waiting.set(id, resolve); e.send({ id, method, params }); });
    e.waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } return null; };
    e.exitWithin = (ms) => Promise.race([e.exited, new Promise((r) => setTimeout(() => r(null), ms))]);
    child.stdin.write(JSON.stringify({ v: 1, userData, resourcesPath: path.join(userData, 'resources'), appVersion: '33.0.3-cf.2', hostExe: 'C:\\Program Files\\CertiFried Studio App\\certifried-studio.exe', obs: { port, password: PASSWORD }, token: TOKEN, httpPort: 0 }) + '\n');
    const ready = await e.waitFor(() => e.events.find((x) => x.event === 'engine.ready'), 20000);
    assert.ok(ready, `engine.ready within 20 s; stderr:\n${e.stderr.slice(-3000)}`);
    assert.deepEqual(Object.keys(ready.data), ['httpPort']);
    assert.ok(Number.isInteger(ready.data.httpPort) && ready.data.httpPort > 0, `engine.ready carries the page server's port (${ready.data.httpPort})`);
    e.httpPort = ready.data.httpPort;
    return e;
}

test('the engine boots main.js under a fake host: engine.ready, state:get says host app, host.quit exits 0', { timeout: 90000 }, async () => {
    const e = await startEngine();
    try {
        const reply = await e.hostRequest('test.invoke', { channel: 'state:get' });
        assert.equal(reply.error, undefined, JSON.stringify(reply.error));
        assert.equal(reply.result.ok, true);
        assert.equal(reply.result.state.host, 'app');
        assert.equal(reply.result.state.version, require('../package.json').version);

        // the obs settings were written before main.js read them
        assert.equal(reply.result.state.obs.settings.port, e.port);
        assert.equal(reply.result.state.obs.settings.host, '127.0.0.1');
        assert.equal(reply.result.state.obs.hasPassword, true);
        // Task 4.1: the app's first-run wizard asks what the import did (no Electron Studio here)
        const ie = await e.hostRequest('import.electron', {});
        assert.equal(ie.error, undefined, JSON.stringify(ie.error));
        assert.equal(ie.result.state, 'none');
        assert.equal(ie.result.reason, 'no-electron');
        if (process.platform === 'win32') {
            const { createSafeStorage } = require('../src/engine/dpapi');
            assert.equal(createConfig({ dir: e.userData, safeStorage: createSafeStorage() }).getSecret('obsPassword'), e.PASSWORD);
        }
        // main.js made its tray through the bridge
        assert.ok(e.methods.includes('tray.set'), `tray.set sent (got ${[...new Set(e.methods)].join(', ')})`);
        // R8: Studio's files are in the handshake's userData; the inherited CF_STUDIO_USER_DATA was not used
        assert.equal(reply.result.state.logFile, path.join(e.userData, 'logs', 'studio.log'));
        assert.deepEqual(fs.readdirSync(e.decoy), [], 'nothing went to the inherited CF_STUDIO_USER_DATA folder');

        e.send({ event: 'host.quit', data: {} });
        const result = await e.exitWithin(5000);
        assert.ok(result, 'exited within 5 s of host.quit');
        assert.equal(result.code, 0);

        assert.deepEqual(e.decodeErrors, [], 'stdout carried only frames');
        const everything = e.stderr + JSON.stringify(e.events);
        assert.ok(!everything.includes(e.TOKEN), 'the token never appears in output');
        assert.ok(!everything.includes(e.PASSWORD), 'the OBS password never appears in output');
        assert.ok(!fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8').includes(e.PASSWORD));
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('first start with an Electron Studio folder: its settings are imported before main.js; the notices are in Recent activity', { timeout: 90000 }, async () => {
    let electronDir = null;
    let before = null;
    const e = await startEngine({
        beforeHandshake: (_ud, env) => {
            electronDir = path.join(env.APPDATA, 'CertiFried Studio');
            fs.mkdirSync(path.join(electronDir, 'Dashboard sounds'), { recursive: true });
            fs.writeFileSync(path.join(electronDir, 'Dashboard sounds', '7-boot.mp3'), 'DASH');
            fs.writeFileSync(path.join(electronDir, 'settings.json'), JSON.stringify({ device: { id: 'dev-boot', name: 'Boot PC', pairedAt: null }, sound: { outputDeviceId: 'abc123', masterVolume: 55 } }));
            // no Local State: Electron's key cannot be had, so this secret gives a notice
            fs.writeFileSync(path.join(electronDir, 'secrets.json'), JSON.stringify({ deviceToken: { v: 2, scheme: 'dpapi', data: Buffer.from(`v10${'x'.repeat(40)}`).toString('base64') } }));
            before = fs.readdirSync(electronDir).sort();
        },
    });
    try {
        const reply = await e.hostRequest('test.invoke', { channel: 'state:get' });
        assert.equal(reply.result.ok, true);
        assert.equal(reply.result.state.sound.settings.masterVolume, 55, 'main.js read the imported settings');
        assert.equal(reply.result.state.sound.settings.outputDeviceId, 'default');
        assert.equal(reply.result.state.obs.settings.port, e.port, 'the app\'s OBS port still wins over the imported one');
        const titles = reply.result.state.activity.filter((a) => a.ok === false).map((a) => a.title);
        assert.ok(titles.includes('Pick your sound output device again'), JSON.stringify(titles));
        assert.ok(titles.includes('Re-enter the CertiFried pairing once in Studio'), JSON.stringify(titles));
        assert.ok(reply.result.state.activity.some((a) => a.ok === true && /^Studio brought over your settings and your dashboard sounds from/.test(a.title)), 'the summary line');
        assert.equal(fs.readFileSync(path.join(e.userData, 'Dashboard sounds', '7-boot.mp3'), 'utf8'), 'DASH');
        assert.deepEqual(fs.readdirSync(electronDir).sort(), before, 'nothing was added to or removed from the Electron Studio folder');
        assert.equal(JSON.parse(fs.readFileSync(path.join(e.userData, '.electron-import.json'), 'utf8')).state, 'done');
        // Task 4.1: import.electron answers with this start's attempt
        const ie = await e.hostRequest('import.electron', {});
        assert.equal(ie.error, undefined, JSON.stringify(ie.error));
        assert.equal(ie.result.ran, true);
        assert.equal(ie.result.state, 'done');
        assert.ok(ie.result.imported.includes('settings.json'), JSON.stringify(ie.result.imported));
        assert.ok(ie.result.notices.includes('Re-enter the CertiFried pairing once in Studio'), JSON.stringify(ie.result.notices));
        assert.match(ie.result.summary, /^Studio brought over your settings and your dashboard sounds from/);
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('a first start whose import marker cannot be written imports nothing; Studio runs; the next start imports', { timeout: 120000 }, async () => {
    const appData = tmp('cfs-eng-appdata-');
    const userData = tmp('cfs-eng-ud-');
    const electronDir = path.join(appData, 'CertiFried Studio');
    fs.mkdirSync(electronDir, { recursive: true });
    fs.writeFileSync(path.join(electronDir, 'settings.json'), JSON.stringify({ device: { id: 'dev-two', name: 'Two PC', pairedAt: null }, sound: { outputDeviceId: 'default', masterVolume: 44 } }));
    fs.mkdirSync(path.join(userData, '.electron-import.json'));   // the marker cannot be written
    let e = await startEngine({ userData, appData });
    try {
        const reply = await e.hostRequest('test.invoke', { channel: 'state:get' });
        assert.notEqual(reply.result.state.sound.settings.masterVolume, 44, 'not imported');
        assert.ok(/marker could not be written/.test(JSON.stringify(e.events)), 'logged through engine.log');
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
    const after = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    assert.equal(after.obs.port, e.port, 'the OBS step ran (ruling R1)');

    fs.rmSync(path.join(userData, '.electron-import.json'), { recursive: true });
    e = await startEngine({ userData, appData });
    try {
        const reply = await e.hostRequest('test.invoke', { channel: 'state:get' });
        assert.equal(reply.result.state.sound.settings.masterVolume, 44, 'imported at the next start: one Studio run left only the OBS keys in settings.json');
        assert.equal(reply.result.state.obs.settings.port, e.port);
        assert.equal(JSON.parse(fs.readFileSync(path.join(userData, '.electron-import.json'), 'utf8')).state, 'done');
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('the dock page from the real engine: /auth cookie, index.html with the shim, window.studio over WS to main.js, pushes, /sounds/', { timeout: 90000 }, async () => {
    // a sound in Studio's own Sounds folder, before main.js starts its library
    const e = await startEngine({ beforeHandshake: (ud) => { fs.mkdirSync(path.join(ud, 'Sounds'), { recursive: true }); fs.writeFileSync(path.join(ud, 'Sounds', 'boot horn.mp3'), 'BOOT-HORN-BYTES'); } });
    try {
        const host = `127.0.0.1:${e.httpPort}`;
        const auth = await httpGet(e.httpPort, `/auth?t=${e.TOKEN}`, { Host: host });
        assert.equal(auth.status, 302);
        const cookie = auth.headers['set-cookie'][0].split(';')[0];
        assert.match(cookie, new RegExp(`^cf_t_${e.httpPort}=[0-9a-f]{64}$`), 'a session value, never the token');
        const page = await httpGet(e.httpPort, '/index.html', { Host: host, Cookie: cookie });
        assert.equal(page.status, 200);
        assert.match(page.body, new RegExp(`connect-src ws://127\\.0\\.0\\.1:${e.httpPort}`));
        assert.ok(page.body.includes('<script src="/studio-shim.js"></script>'));
        assert.equal((await httpGet(e.httpPort, '/index.html', { Host: `localhost:${e.httpPort}`, Cookie: cookie })).status, 403);
        assert.equal((await httpGet(e.httpPort, '/..%2Fmain%2Fmain.js', { Host: host, Cookie: cookie })).status, 403);

        const ws = new WebSocket(`ws://${host}/ws`, { headers: { Origin: `http://${host}`, Cookie: cookie } });
        const msgs = [];
        ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
        await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
        ws.send(JSON.stringify({ id: 1, call: 'state:get' }));
        const st = await e.waitFor(() => msgs.find((m) => m.id === 1), 5000);
        assert.equal(st.result.ok, true);
        assert.equal(st.result.state.host, 'app');
        assert.equal(st.result.state.version, require('../package.json').version);

        // a dock webContents.send from main.js (pushState after sound:settings) arrives as {push:'state'}
        ws.send(JSON.stringify({ id: 2, call: 'sound:settings', payload: { masterVolume: 37 } }));
        assert.deepEqual((await e.waitFor(() => msgs.find((m) => m.id === 2), 5000)).result, { ok: true });
        const pushed = await e.waitFor(() => msgs.find((m) => m.push === 'state' && m.data?.sound?.settings?.masterVolume === 37), 5000);
        assert.ok(pushed, `a state push with the new volume arrived (got ${JSON.stringify(msgs.map((m) => m.push || m.id))})`);

        // not the dock's channel: refused before main.js sees it
        ws.send(JSON.stringify({ id: 3, call: 'prompt:get' }));
        assert.deepEqual((await e.waitFor(() => msgs.find((m) => m.id === 3), 5000)).result, { ok: false, error: 'unknown call', code: 'unknown_channel' });

        // a test sound: main.js resolves it to a file:// URL; the bridge is asked to play http://127.0.0.1:<port>/sounds/<name>
        ws.send(JSON.stringify({ id: 4, call: 'sound:test', payload: { name: 'boot horn' } }));
        const play = await e.waitFor(() => e.requests.find((r) => r.method === 'sound.play'), 5000);
        assert.ok(play, `sound.play reached the bridge (msgs ${JSON.stringify(msgs.filter((m) => m.id === 4))})`);
        assert.equal(play.params.src, `http://${host}/sounds/boot%20horn.mp3`);
        const snd = await httpGet(e.httpPort, '/sounds/boot%20horn.mp3', { Host: host, Cookie: cookie });
        assert.equal(snd.status, 200);
        assert.equal(snd.body, 'BOOT-HORN-BYTES');
        assert.equal((await httpGet(e.httpPort, '/sounds/boot%20horn.mp3', { Host: host })).status, 403);
        ws.close();

        e.send({ event: 'host.quit', data: {} });
        const result = await e.exitWithin(5000);
        assert.ok(result, 'exited within 5 s of host.quit with a page connected');
        assert.equal(result.code, 0);
        const everything = e.stderr + JSON.stringify(e.events) + fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8');
        assert.ok(!everything.includes(e.TOKEN), 'the token never appears in output or logs');
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('Task 2.10: picking a sound device saves its label with its id; it lasts across a restart and goes to sound.play', { timeout: 120000 }, async () => {
    const OUT = '{0.0.0.00000000}.{5a1b-test}';
    const devices = [{ id: 'default', label: 'Default' }, { id: OUT, label: 'Speakers (Test Audio)' }, { id: '{0.0.0.00000000}.{other}', label: 'Headphones (USB)' }];
    const userData = tmp('cfs-eng-ud-');
    const settingsFile = () => JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).sound;
    const soundOf = async (e) => (await e.hostRequest('test.invoke', { channel: 'state:get' })).result.state.sound.settings;
    let e = await startEngine({ userData, stubs: { 'sound.devices': devices }, beforeHandshake: (ud) => { fs.mkdirSync(path.join(ud, 'Sounds'), { recursive: true }); fs.writeFileSync(path.join(ud, 'Sounds', 'ding.wav'), 'RIFF'); } });
    try {
        // the Sound tab lists the outputs, then the person picks one: its label is saved with the id
        assert.equal((await e.hostRequest('test.invoke', { channel: 'sound:devices' })).result.devices.length, 3);
        assert.equal((await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: OUT } })).result.ok, true);
        let s = await soundOf(e);
        assert.equal(s.outputDeviceId, OUT);
        assert.equal(s.outputDeviceLabel, 'Speakers (Test Audio)');
        assert.equal(settingsFile().outputDeviceLabel, 'Speakers (Test Audio)', 'written to settings.json');

        // a sound goes to the bridge with both
        await e.hostRequest('test.invoke', { channel: 'sound:test', payload: { name: 'ding' } });
        const play = await e.waitFor(() => e.requests.find((r) => r.method === 'sound.play'), 5000);
        assert.ok(play, 'sound.play sent');
        assert.equal(play.params.sinkId, OUT);
        assert.equal(play.params.sinkLabel, 'Speakers (Test Audio)');

        // the default device has no label
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: 'default' } });
        s = await soundOf(e);
        assert.deepEqual([s.outputDeviceId, s.outputDeviceLabel], ['default', '']);
        // another volume change leaves the device and its label alone
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: '{0.0.0.00000000}.{other}' } });
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { masterVolume: 61 } });
        s = await soundOf(e);
        assert.deepEqual([s.outputDeviceId, s.outputDeviceLabel, s.masterVolume], ['{0.0.0.00000000}.{other}', 'Headphones (USB)', 61]);
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }

    // the next start: still there. Picking before the list was asked for this run looks the label up itself; a device
    // that is gone (the "Saved device (not plugged in)" entry) keeps the label it had
    e = await startEngine({ userData, stubs: { 'sound.devices': devices.slice(0, 2) } });
    try {
        let s = await soundOf(e);
        assert.deepEqual([s.outputDeviceId, s.outputDeviceLabel], ['{0.0.0.00000000}.{other}', 'Headphones (USB)']);
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: '{0.0.0.00000000}.{other}' } });
        s = await soundOf(e);
        assert.equal(s.outputDeviceLabel, 'Headphones (USB)', 'not in the list now: the saved label stays');
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: OUT } });
        s = await soundOf(e);
        assert.equal(s.outputDeviceLabel, 'Speakers (Test Audio)', 'found by asking for the list');
        await e.hostRequest('test.invoke', { channel: 'sound:settings', payload: { outputDeviceId: 'gone-device' } });
        s = await soundOf(e);
        assert.deepEqual([s.outputDeviceId, s.outputDeviceLabel], ['gone-device', ''], 'an unknown device has no label');
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }

    // a device saved before labels were kept (settings.json without one) gets its name the first time it is listed
    const raw = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    raw.sound.outputDeviceId = OUT;
    delete raw.sound.outputDeviceLabel;
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(raw));
    e = await startEngine({ userData, stubs: { 'sound.devices': devices } });
    try {
        assert.equal((await soundOf(e)).outputDeviceLabel, '');
        await e.hostRequest('test.invoke', { channel: 'sound:devices' });
        assert.equal((await soundOf(e)).outputDeviceLabel, 'Speakers (Test Audio)');
        assert.equal(settingsFile().outputDeviceLabel, 'Speakers (Test Audio)');
        e.send({ event: 'host.quit', data: {} });
        assert.equal((await e.exitWithin(5000))?.code, 0);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('Task 2.7: a saved dock key reaches the app at start as docks.set {docks:[{id, title, url}]}; never logged', { timeout: 90000, skip: process.platform !== 'win32' && 'DPAPI' }, async () => {
    const KEY = `sbk_${'D'.repeat(22)}`;
    const urls = Object.fromEntries(['activity', 'controls', 'chat'].map((k) => [k, `https://certifriedmultitool.com/stream/bot/dock/${k}?key=${KEY}`]));
    const e = await startEngine({
        beforeHandshake: (userData) => {
            const { createSafeStorage } = require('../src/engine/dpapi');
            createConfig({ dir: userData, safeStorage: createSafeStorage() }).setSecret('dockUrls', JSON.stringify(urls));
        },
    });
    try {
        const req = await e.waitFor(() => e.requests.find((r) => r.method === 'docks.set'), 10000);
        assert.ok(req, `docks.set sent (got ${[...new Set(e.methods)].join(', ')})`);
        assert.deepEqual(req.params, { docks: [
            { id: 'activity', title: 'CertiFried Activity', url: urls.activity },
            { id: 'controls', title: 'CertiFried Controls', url: urls.controls },
            { id: 'chat', title: 'CertiFried Chat', url: urls.chat },
        ], notice: '' });
        // the saved key was used as it was: Studio did not ask the server for a new one (it is not even connected)
        const st = await e.hostRequest('test.invoke', { channel: 'state:get' });
        assert.equal(st.result.state.docks.ready, true);
        await new Promise((r) => setTimeout(r, 500));
        assert.equal(e.requests.filter((r) => r.method === 'docks.set').length, 1, 'sent once; unchanged lists are not sent again');

        e.send({ event: 'host.quit', data: {} });
        assert.ok(await e.exitWithin(5000), 'exited within 5 s of host.quit');
        const everything = e.stderr + JSON.stringify(e.events) + fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8');
        assert.ok(!everything.includes(KEY), 'the dock key never appears in output or logs');
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('Task 2.7 fix round 1: no key and no import: docks without addresses, no new key made; the import keeps the user.ini key', { timeout: 120000, skip: process.platform !== 'win32' && 'DPAPI' }, async () => {
    // 1. nothing anywhere: the three docks, not set up; Studio asks nobody for a key
    let e = await startEngine();
    try {
        const req = await e.waitFor(() => e.requests.find((r) => r.method === 'docks.set'), 10000);
        assert.ok(req, `docks.set sent (got ${[...new Set(e.methods)].join(', ')})`);
        assert.deepEqual(req.params.docks.map((d) => [d.id, d.url]), [['activity', ''], ['controls', ''], ['chat', '']]);
        assert.ok(!e.methods.includes('docks.importDone'), 'nothing imported: nothing to take out');
        e.send({ event: 'host.quit', data: {} });
        await e.exitWithin(5000);
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }

    // 2. the app's user.ini had only two CertiFried docks: their key is kept (DPAPI), all three addresses are built
    //    from it and sent; importDone names exactly those two entries
    const KEY = `sbk_${require('node:crypto').randomBytes(16).toString('base64url')}`;
    const urls = Object.fromEntries(['activity', 'controls', 'chat'].map((k) => [k, `https://certifriedmultitool.com/stream/bot/dock/${k}?key=${KEY}`]));
    const imported = [{ id: 'chat', title: 'My chat', url: urls.chat }, { id: 'activity', title: 'My activity', url: urls.activity }];
    e = await startEngine({ stubs: { 'docks.imported': { docks: imported } } });
    try {
        const req = await e.waitFor(() => e.requests.find((r) => r.method === 'docks.set'), 10000);
        assert.ok(req);
        assert.deepEqual(req.params.docks.map((d) => d.url), [urls.activity, urls.controls, urls.chat]);
        const done = e.requests.find((r) => r.method === 'docks.importDone');
        assert.ok(done);
        assert.deepEqual(done.params, { docks: imported.map(({ title, url }) => ({ title, url })) });
        assert.ok(e.methods.indexOf('docks.importDone') < e.methods.indexOf('docks.set'), 'kept before the first docks.set');
        e.send({ event: 'host.quit', data: {} });
        assert.ok(await e.exitWithin(5000));
        const { createSafeStorage } = require('../src/engine/dpapi');
        assert.deepEqual(JSON.parse(createConfig({ dir: e.userData, safeStorage: createSafeStorage() }).getSecret('dockUrls')), urls);
        const everything = e.stderr + JSON.stringify(e.events) + fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8');
        assert.ok(!everything.includes(KEY), 'the dock key never appears in output or logs');
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

test('the engine exits 0 within 5 s when its stdin ends (the app went away)', { timeout: 90000 }, async () => {
    const e = await startEngine();
    try {
        e.child.stdin.end();
        const result = await e.exitWithin(5000);
        assert.ok(result, `exited within 5 s of stdin ending; stderr:\n${e.stderr.slice(-2000)}`);
        assert.equal(result.code, 0);
        assert.match(e.stderr, /the link to the app closed \(input_ended\)/);
        assert.match(fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8'), /CertiFried Studio closed/, "main.js's will-quit clean-up ran");
    } finally {
        if (e.child.exitCode === null) e.child.kill();
    }
});

for (const how of ['host.quit', 'stdin end']) {
    test(`a shell call stuck in native code (kernel32 Sleep 30 s on the shell thread) does not hold up exit: ${how} -> exit 0 within 5 s`,
        { timeout: 90000, skip: process.platform !== 'win32' && 'Windows only' }, async () => {
            const e = await startEngine();
            try {
                const r = await e.hostRequest('test.shellBlock', { ms: 30000 });
                assert.deepEqual(r.result, { blocking: true }, JSON.stringify(r.error));
                if (how === 'host.quit') e.send({ event: 'host.quit', data: {} }); else e.child.stdin.end();
                const result = await e.exitWithin(5000);
                assert.ok(result, `exited within 5 s while the shell thread sleeps; stderr:\n${e.stderr.slice(-2000)}`);
                assert.equal(result.code, 0);
                assert.match(fs.readFileSync(path.join(e.userData, 'logs', 'studio.log'), 'utf8'), /CertiFried Studio closed/, "main.js's will-quit clean-up ran");
            } finally {
                if (e.child.exitCode === null) e.child.kill();
            }
        });
}
