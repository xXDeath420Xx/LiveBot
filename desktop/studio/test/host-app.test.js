'use strict';
// CF_STUDIO_HOST=app (Task 2.1): Studio runs inside the all-in-one app. Set before anything loads.
process.env.CF_STUDIO_HOST = 'app';
process.env.CF_STUDIO_HOST_EXE = 'C:\\Program Files\\CertiFried Studio\\bin\\64bit\\cf-all-in-one.exe';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HOST } = require('../src/main/host');
const { createUpdater } = require('../src/main/updater');
const { isObsRunning } = require('../src/main/obs-docks');
const { createPcRun } = require('../src/main/pc-run');
const { updateText } = require('../src/renderer/update-text');

test('HOST is app', () => assert.equal(HOST, 'app'));

test('(a) updater says updates come with the app and never loads electron-updater', async () => {
    let loaded = 0;
    const u = createUpdater({ app: { getVersion: () => '0.2.31', isPackaged: true }, loadAutoUpdater: () => { loaded++; throw new Error('must not load'); },
        fetchImpl: () => { throw new Error('no feed requests'); } });
    assert.deepEqual(u.state(), { status: 'app', text: 'Updates come with CertiFried Studio' });
    u.start();
    const s = await u.check({ manual: true });
    assert.equal(s.status, 'app');
    assert.equal(u.installNow(), false);
    u.stop();
    assert.equal(loaded, 0);
    // the renderer's text helper understands the app state and offers no check/install
    const t = updateText(u.status);
    assert.equal(t.line, 'Updates come with CertiFried Studio');
    assert.equal(t.canCheck, false);
    assert.equal(t.canInstall, false);
});

test('(b) isObsRunning is true without running tasklist', async () => {
    let ran = 0;
    assert.equal(await isObsRunning({ execFile: () => { ran++; } }), true);
    assert.equal(ran, 0);
});

test('(c) pc-run refuses to close the host app exe', async () => {
    const noop = async () => ({});
    const closed = [];
    const win32 = { windows: () => [{ id: '1', title: 'CertiFried Studio', process: 'cf-all-in-one.exe', z: 0, monitor: 'm-0', rect: { left: 0, top: 0, right: 10, bottom: 10 }, state: 'normal' }],
        close: (id) => { closed.push(id); return true; }, className: () => 'Qt', foreground: () => null, monitors: () => [], show: noop, place: noop, focus: noop, key: noop };
    const run = createPcRun({ win32, audio: {}, files: {}, lists: { has: () => false }, shell: { openPath: async () => '' }, env: process.env });
    const r = await run.run({ action: 'window.close', targets: { window: '1' } }, { confirmed: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'protected');
    assert.deepEqual(closed, []);
});

test('(d) the state pushed to the renderer carries host', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.match(src, /isInstalled, host: HOST,/);
    assert.match(src, /require\('\.\/host'\)/);
    const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    assert.match(app, /\[data-host-electron\][\s\S]{0,80}S\.host === 'app'/);
    // Set up OBS stays; docks, theme, the connection fields and the import button are Electron-only; one automatic line shows
    assert.doesNotMatch(html, /<button[^>]*data-tab="setup"[^>]*hidden/);
    assert.match(html, /id="step-docks" data-host-electron/);
    assert.match(html, /id="step-theme" data-host-electron/);
    assert.match(html, /data-host-app hidden>Connected to CertiFried Studio automatically/);
    assert.doesNotMatch(html, /id="step-(overlay|scenes)"[^>]*data-host-electron/);
    assert.match(src, /startedHidden/);
});

test('(e) R20b: main.js hands the app\'s launchers to pc-run and the program runner only in the app; Electron keeps spawn', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.match(src, /const appLaunch = isApp\(\) \? \{ launch: \(o\) => shell\.launch\(o\), runScript: \(o\) => shell\.runScript\(o\) \} : \{\};/);
    assert.match(src, /createPcRun\(\{[\s\S]{0,200}launch: appLaunch\.launch,/);
    assert.match(src, /createProgramRunner\(\{ getList: \(\) => config\.get\(\)\.programs \|\| \[\], logger: log, \.\.\.appLaunch \}\)/);
});

test('(f) R25: resolveVoiceInput falls back through fallbackMic with the host (app: the bridge\'s mic.sources order)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function resolveVoiceInput'), src.indexOf('function startPtt'));
    assert.match(fn, /fallbackMic\(real, \{ isBus, app: isApp\(\) \}\)/);
    assert.doesNotMatch(fn, /\/mic\/i/, 'the label rule lives in voice-input.js');
});
