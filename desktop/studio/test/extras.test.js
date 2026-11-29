'use strict';
/* 0.2.15: extras.js wiring (settings, window calls, secrets, triggers to actions), the "never the default microphone" rule, and
 * the files that must carry it (main, preload, window, packaging). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createConfig } = require('../src/main/config');
const { createExtras } = require('../src/main/extras');
const { createUio } = require('../src/main/uio');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const fakeSafe = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`x${s}`), decryptString: (b) => String(b).slice(1) };

function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-extras-'));
    const config = createConfig({ dir, safeStorage: fakeSafe });
    const obsCalls = [];
    const obs = { connected: true, async call(type, data) { obsCalls.push([type, data]); return type === 'GetInputSettings' ? { inputKind: 'text_gdiplus_v3' } : {}; } };
    const ran = [];
    const handlers = new Map();
    const hook = { on() {}, off() {}, start() {}, stop() {} };
    const extras = createExtras({ config, obs, uio: createUio({ load: () => ({ uIOhook: hook, UiohookKey: {} }) }), helperPath: null, runAction: async (a, title) => { ran.push([a, title]); } });
    extras.ipc((ch, fn) => handlers.set(ch, fn), { pickFolder: async () => dir });
    const ipc = (ch, p = {}) => handlers.get(ch)(p);
    return { dir, config, extras, ipc, handlers, obsCalls, ran, cleanup: () => { extras.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('everything starts off; capabilities and handlers are announced; the view has no secrets', async () => {
    const { config, extras, ipc, cleanup } = setup();
    const s = config.get();
    assert.equal(s.midi.enabled, false); assert.equal(s.gamepad.enabled, false); assert.equal(s.mouse.enabled, false);
    assert.deepEqual(s.files.folders, []); assert.deepEqual(s.triggers, []); assert.equal(s.obs.allowRaw, false);
    for (const k of Object.keys(s.integrations)) assert.equal(s.integrations[k].enabled, false, k);
    assert.deepEqual(extras.capabilities(), ['midi', 'files', 'vts', 'voicemod', 'wavelink', 'lumia', 'tits', 'obsbot']);
    const h = extras.handlers();
    for (const t of ['midi.send', 'file.write', 'file.read_line', 'vts.hotkey', 'vts.model', 'vts.expression', 'vts.move', 'voicemod.voice', 'voicemod.toggle', 'voicemod.sound',
        'voicemod.stop_sounds', 'voicemod.beep', 'wavelink.channel', 'wavelink.mix', 'lumia.command', 'lumia.color', 'lumia.default', 'lumia.tts', 'tits.throw', 'tits.trigger',
        'obsbot.preset', 'obsbot.zoom', 'obsbot.tracking', 'obsbot.gimbal', 'obsbot.power']) assert.equal(typeof h[t], 'function', t);
    await assert.rejects(h['lumia.command']({ command: 'x' }), { code: 'lumia_off' });
    await assert.rejects(h['file.write']({ folder: 'Any', file: 'a.txt', text: 'x' }), { code: 'not_allowed' });
    await ipc('apps:secret', { app: 'lumia', value: 'super-secret-token' });
    await ipc('apps:secret', { app: 'voicemod', value: 'another-secret' });
    assert.equal(config.getSecret('dev:lumia:token'), 'super-secret-token');
    const view = JSON.stringify(extras.view());
    assert.equal(view.includes('super-secret-token') || view.includes('another-secret'), false);
    assert.equal(extras.view().apps.lumia.hasKey, true);
    config.update({ app: { theme: 'dark' } });
    assert.equal(fs.readFileSync(config.paths.settingsFile, 'utf8').includes('super-secret'), false, 'keys never reach settings.json');
    assert.equal(fs.readFileSync(config.paths.secretsFile, 'utf8').includes('super-secret'), false, 'and are sealed in secrets.json');
    await ipc('apps:secret', { app: 'lumia', value: '' });
    assert.equal(config.getSecret('dev:lumia:token'), null);
    await assert.rejects(ipc('apps:secret', { app: 'wavelink', value: 'x' }));
    await assert.rejects(ipc('apps:settings', { app: 'tits', port: 80 }), /1024 to 65535/);
    await assert.rejects(ipc('apps:settings', { app: 'nope', enabled: true }));
    await ipc('apps:settings', { app: 'obsbot', port: 9000, device: 2 });
    assert.deepEqual(config.get().integrations.obsbot, { enabled: false, port: 9000, device: 2 });
    await ipc('obs:raw', { allow: true });
    assert.equal(extras.obsContext.allowRaw(), true);
    cleanup();
});

test('folders, triggers and the file steps through the window calls; a trigger runs its action', async () => {
    const { dir, config, extras, ipc, obsCalls, ran, cleanup } = setup();
    await assert.rejects(ipc('files:save', { folder: { name: 'Bad/Name', path: dir } }));
    const { folder } = await ipc('files:save', { folder: { name: 'Stream', path: dir } });
    assert.equal(folder.path, path.win32.normalize(dir));
    await assert.rejects(ipc('files:save', { folder: { name: 'stream', path: dir } }), /already has that name/);
    const h = extras.handlers();
    await h['file.write']({ folder: 'Stream', file: 'quotes.txt', text: 'Never give up' });
    await h['file.write']({ folder: 'Stream', file: 'quotes.txt', text: 'GG' });
    assert.equal(fs.readFileSync(path.join(dir, 'quotes.txt'), 'utf8'), 'Never give up\r\nGG\r\n');
    const r = await h['file.read_line']({ folder: 'Stream', file: 'quotes.txt', line: 'last', textSource: 'Quote' });
    assert.deepEqual(r, { lines: 2, length: 2, textSource: 'Quote' });
    assert.deepEqual(obsCalls.find((c) => c[0] === 'SetInputSettings')[1].inputSettings, { text: 'GG' });
    assert.equal(extras.obsContext.resolveFile('Stream', 'a.png'), path.win32.join(path.win32.normalize(dir), 'a.png'));
    await assert.rejects(ipc('triggers:save', { triggers: [{ source: 'mouse', match: { button: 'left' }, action: { kind: 'automation', automationId: 1 } }] }), /Left and right/);
    const saved = await ipc('triggers:save', { triggers: [{ source: 'process', match: { name: 'Game.exe' }, action: { kind: 'action', type: 'obs.scene', params: { scene: 'Gaming' } } }] });
    assert.equal(config.get().triggers.length, 1);
    await ipc('triggers:run', { id: saved.triggers[0].id });
    assert.deepEqual(ran[0][0], { kind: 'action', type: 'obs.scene', params: { scene: 'Gaming' } });
    assert.match(ran[0][1], /game\.exe started \(test\)/);
    extras._parts.runner.handle('process', { type: 'process.started', name: 'game.exe' });
    await new Promise((res) => setImmediate(res));
    assert.equal(ran.length, 2);
    assert.equal(extras.view().triggers[0].text, 'game.exe started');
    await ipc('files:remove', { id: folder.id });
    await assert.rejects(h['file.read_line']({ folder: 'Stream', file: 'quotes.txt' }), { code: 'not_allowed' });
    cleanup();
});

test('voice never opens Windows\' default microphone without saying which one', () => {
    const audio = read('src', 'renderer', 'audio.js');
    // 0.2.27: the line also forgets the wanted device (no reopening) and closes any open microphone first
    assert.match(audio, /if \(!req \|\| !req\.deviceId \|\| req\.deviceId === 'default'\) \{ want = null; await stopMic\(\); bridge\.voiceState\('error', 'NoDeviceError'\); return; \}/);
    assert.doesNotMatch(audio.replace(/\/\/.*$/gm, ''), /getUserMedia\(\{ audio: true/);
    const main = read('src', 'main', 'main.js');
    assert.match(main, /NoDeviceError: 'Pick the microphone/);
    assert.match(main, /Voice commands use your Windows communications microphone/);
    const fn = main.slice(main.indexOf('async function resolveVoiceInput'), main.indexOf('function startPtt'));
    assert.match(fn, /for \(let i = 0; i < 4 && audioWindow/, 'asks for the device list again before falling back');
    assert.doesNotMatch(fn, /return 'default'|id = 'default'/);
});

test('wiring: main, preload, window, help text and packaging carry 0.2.15', () => {
    const main = read('src', 'main', 'main.js');
    assert.match(main, /createExtras\(/);
    assert.match(main, /\.\.\.extras\.handlers\(\)/);
    // 0.2.22 adds the Games capabilities (games/index.js) after the 0.2.15 ones.
    assert.match(main, /obsContext: extras\.obsContext, extraCapabilities: \(\) => \[\.\.\.extras\.capabilities\(\), \.\.\.games\.capabilities\(\), \.\.\.tools\.capabilities\(\)\]/);
    assert.match(main, /uio\.acquire\('ptt'\)/);
    assert.doesNotMatch(main, /uIOhook\.start\(\)|uIOhook\.stop\(\)/, 'only uio.js starts and stops the hook');
    assert.match(main, /extras\.ipc\(handle/);
    assert.match(main, /extras\?\.close\(\)/);
    const pre = read('src', 'preload', 'preload.js');
    for (const ch of ['midi:settings', 'gamepad:settings', 'mouse:settings', 'files:save', 'triggers:save', 'triggers:run', 'apps:settings', 'apps:secret', 'apps:check', 'obs:raw']) assert.ok(pre.includes(`'${ch}'`), ch);
    assert.ok(pre.includes("'input-seen'"));
    const html = read('src', 'renderer', 'index.html');
    for (const id of ['tab-triggers', 'tab-apps', 'tr-form', 'midi-enabled', 'pad-enabled', 'mouse-enabled', 'folders-form', 'apps-list', 'obs-raw']) assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(html.includes('<script src="extras.js"></script>'));
    const ui = read('src', 'renderer', 'extras.js');
    assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML|outerHTML/, 'text from the main process is never parsed as HTML');
    assert.match(read('src', 'renderer', 'app.js'), /new CustomEvent\('studio:state'/);
    const pkg = JSON.parse(read('package.json'));
    assert.ok(!require('../src/main/updater').newer('0.2.15', pkg.version), 'version 0.2.15 or later');
    assert.ok(pkg.build.asarUnpack.includes('src/input/**/*'));
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['electron-updater', 'koffi', 'multicast-dns', 'node-hid', 'obs-websocket-js', 'onnxruntime-node', 'uiohook-napi', 'ws'], 'no new dependency');
});
