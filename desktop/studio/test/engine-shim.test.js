'use strict';
/*
 * Task 2.2: studio-engine's drop-in 'electron' module (src/engine/electron-shim.js). Studio's main.js runs unchanged on
 * plain Node; every Electron call it makes goes to the app's bridge over the stdio link.
 *
 * The parity test reads main.js (and the modules main.js hands Electron objects to) and checks that every Electron member
 * they use exists on the shim, so a future main.js change that adds an Electron call fails here first.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createElectronShim, installResolver, createNative, createShellThread, openError } = require('../src/engine/electron-shim');

const MAIN = path.join(__dirname, '..', 'src', 'main');
const read = (f) => fs.readFileSync(path.join(MAIN, f), 'utf8');
const VERSION = require('../package.json').version;
const tick = () => new Promise((r) => setImmediate(r));

function fakeLink(replies = {}) {
    const requests = [];
    const notes = [];
    const events = new Map();
    const pcm = [];
    return {
        requests, notes,
        request(method, params, opts) {
            requests.push({ method, params, opts });
            const r = replies[method];
            if (r instanceof Error) return Promise.reject(r);
            return Promise.resolve().then(() => (typeof r === 'function' ? r(params) : r === undefined ? {} : r));
        },
        notify(event, data) { notes.push({ event, data }); },
        onEvent(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); },
        onPcm(fn) { pcm.push(fn); },
        fire(name, data) { for (const fn of events.get(name) || []) fn(data); },
        firePcm(f) { for (const fn of pcm) fn(f); },
        flush: () => Promise.resolve(),
        of(method) { return requests.filter((r) => r.method === method); },
    };
}

function make(opts = {}) {
    const link = opts.link || fakeLink(opts.replies);
    const opened = [];
    const exits = [];
    const native = { knownFolder: (k) => ({ appData: 'C:\\Users\\u\\AppData\\Roaming', documents: 'C:\\Users\\u\\Documents', pictures: 'C:\\Users\\u\\Pictures', desktop: 'C:\\Users\\u\\Desktop' })[k] || null,
        shellOpen: async (t) => { opened.push(t); return t.includes('missing') ? { ok: false, error: 'The file or folder was not found' } : { ok: true }; } };
    const safeStorage = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`E:${s}`), decryptString: (b) => String(b).slice(2) };
    const shim = createElectronShim({
        link, native, safeStorage,
        handshake: { v: 1, userData: 'C:\\Temp\\ud', resourcesPath: 'C:\\App\\resources', appVersion: '33.0.3-cf.2', hostExe: 'C:\\App\\certifried-studio.exe', obs: { port: 4455, password: '' }, token: 'tok', httpPort: 0 },
        exit: (code) => exits.push(code),
        env: { SystemRoot: 'C:\\Windows' },
    });
    return { shim, e: shim.electron, link, opened, exits };
}

// ── parity with main.js ──────────────────────────────────────────────────────────────────────

/** The source with comments, string and template text, and regex literals blanked out (template ${...} code kept). */
function codeOnly(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    const braces = [];   // one counter per open template ${ }
    let last = '';       // the last significant code character
    const blank = (s) => s.replace(/[^\n]/g, ' ');
    function template() {
        while (i < n) {
            if (src[i] === '\\') { out += '  '; i += 2; continue; }
            if (src[i] === '`') { out += '`'; i++; last = '`'; return; }
            if (src[i] === '$' && src[i + 1] === '{') { out += '${'; i += 2; braces.push(0); last = '{'; return; }
            out += src[i] === '\n' ? '\n' : ' ';
            i++;
        }
    }
    while (i < n) {
        const c = src[i];
        const d = src[i + 1];
        if (c === '/' && d === '/') { const j = src.indexOf('\n', i); const e = j < 0 ? n : j; out += blank(src.slice(i, e)); i = e; continue; }
        if (c === '/' && d === '*') { const j = src.indexOf('*/', i + 2); const e = j < 0 ? n : j + 2; out += blank(src.slice(i, e)); i = e; continue; }
        if (c === '"' || c === "'") {
            let j = i + 1;
            while (j < n && src[j] !== c) { if (src[j] === '\\') j++; j++; }
            out += c + blank(src.slice(i + 1, j)) + c;
            i = j + 1;
            last = c;
            continue;
        }
        if (c === '`') { out += '`'; i++; template(); continue; }
        if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(return|typeof|case|in|of)\s*$/.test(out))) {
            let j = i + 1;
            let cls = false;
            while (j < n && (cls || src[j] !== '/')) { if (src[j] === '\\') j++; else if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false; j++; }
            j++;
            while (j < n && /[a-z]/.test(src[j])) j++;
            out += blank(src.slice(i, j));
            i = j;
            last = '/';
            continue;
        }
        if (c === '}' && braces.length && braces[braces.length - 1] === 0) { braces.pop(); out += '}'; i++; template(); continue; }
        if (braces.length && c === '{') braces[braces.length - 1]++;
        if (braces.length && c === '}') braces[braces.length - 1]--;
        out += c;
        if (!/\s/.test(c)) last = c;
        i++;
    }
    return out;
}

/** Every `<name>.a.b` (also `<name>?.a`) member chain in code, as 'a.b'. */
function chains(code, name) {
    const re = new RegExp(`(?<![\\w$.])${name}\\??\\.([A-Za-z_$][\\w$]*(?:\\??\\.[A-Za-z_$][\\w$]*)*)`, 'g');
    return [...code.matchAll(re)].map((m) => m[1].replace(/\?\./g, '.'));
}

function assertHas(root, chain, label) {
    let o = root;
    for (const part of chain.split('.')) {
        assert.ok(o != null && (typeof o === 'object' || typeof o === 'function') && part in o, `the shim lacks ${label}.${chain}`);
        if (typeof o[part] === 'function' && !/^[A-Z]/.test(part)) return;   // a method: what follows is on its result
        o = o[part];
    }
}

test('the shim has every Electron member main.js (and the modules it hands them to) uses', () => {
    const { e } = make();
    const src = read('main.js');
    const code = codeOnly(src);
    const names = /const\s*\{([^}]*)\}\s*=\s*require\('electron'\)/.exec(src)[1].split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(names.length >= 12, 'the electron import was found');
    const seen = new Set();
    for (const name of names) {
        assert.ok(name in e, `the shim exports ${name}`);
        for (const c of chains(code, name)) { assertHas(e[name], c, name); seen.add(`${name}.${c}`); }
    }
    // modules main.js hands an Electron object to
    for (const [file, name] of [['hotkeys.js', 'globalShortcut'], ['pc-run.js', 'shell'], ['config.js', 'safeStorage']]) {
        for (const c of chains(codeOnly(read(file)), name)) { assertHas(e[name], c, name); seen.add(`${name}.${c}`); }
    }
    // instances: the windows main.js makes, their webContents, the tray, the tray image
    const win = new e.BrowserWindow({});
    const promptBody = code.slice(code.indexOf('function showPromptWindow'), code.indexOf('function registerPromptIpc'));
    for (const c of [...chains(code, 'mainWindow'), ...chains(code, 'audioWindow'), ...chains(promptBody, 'w')]) { assertHas(win, c, 'BrowserWindow#'); seen.add(`BrowserWindow#${c}`); }
    for (const c of chains(code, 'tray')) { assertHas(new e.Tray(null), c, 'Tray#'); seen.add(`Tray#${c}`); }
    const img = e.nativeImage.createFromPath('x.png');
    for (const c of [...chains(code, 'img'), ...[...code.matchAll(/createFromPath\((?:[^()]|\([^()]*\))*\)\.(\w+)/g)].map((m) => m[1])]) { assertHas(img, c, 'NativeImage#'); seen.add(`NativeImage#${c}`); }
    // the scan really found main.js's calls (and no comment or string text)
    for (const k of ['app.getPath', 'app.whenReady', 'app.commandLine.appendSwitch', 'session.defaultSession.setPermissionRequestHandler', 'shell.readShortcutLink',
        'dialog.showOpenDialog', 'ipcMain.handle', 'ipcMain.on', 'globalShortcut.register', 'globalShortcut.unregisterAll', 'safeStorage.encryptString',
        'BrowserWindow#webContents.send', 'BrowserWindow#webContents.executeJavaScript', 'BrowserWindow#loadFile', 'Tray#setContextMenu', 'NativeImage#resize']) assert.ok(seen.has(k), `found ${k}`);
    for (const k of ['app.asar', 'app.theme', 'app.window', 'app.volume']) assert.ok(!seen.has(k), `${k} is not an Electron call`);
});

// ── app ─────────────────────────────────────────────────────────────────────────────────────

test('app: paths, version, packaged, single instance, protocol, login item', async () => {
    const { e, link } = make();
    assert.equal(e.app.getPath('userData'), 'C:\\Temp\\ud');
    assert.equal(e.app.getPath('appData'), 'C:\\Users\\u\\AppData\\Roaming');
    assert.equal(e.app.getPath('documents'), 'C:\\Users\\u\\Documents');
    assert.equal(e.app.getPath('pictures'), 'C:\\Users\\u\\Pictures');
    assert.throws(() => e.app.getPath('nonsense'));
    e.app.setPath('userData', 'C:\\Other');
    assert.equal(e.app.getPath('userData'), 'C:\\Other');
    assert.equal(e.app.getVersion(), VERSION);
    assert.equal(e.app.isPackaged, true);
    assert.equal(e.app.requestSingleInstanceLock(), true);
    assert.equal(e.app.setAsDefaultProtocolClient('certifried-studio'), true);
    assert.equal(e.app.isDefaultProtocolClient('certifried-studio'), true);
    e.app.setAppUserModelId('com.certifried.studio');
    e.app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
    e.session.defaultSession.setPermissionCheckHandler(() => true);
    e.session.defaultSession.setPermissionRequestHandler(() => {});
    e.app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] });
    await tick();
    assert.deepEqual(link.requests.map((r) => r.method), ['app.registerLinks', 'app.setLoginItem']);
    assert.deepEqual(link.requests[1].params, { openAtLogin: true });
});

test('app.setAsDefaultProtocolClient: certifried-studio asks the app to register its links (app.registerLinks); nothing else', async () => {
    const { e, link } = make();
    // main.js app:registerLinks passes its own exe and no args; the app registers itself, whatever path was given.
    assert.equal(e.app.setAsDefaultProtocolClient('certifried-studio', 'C:\\App\\studio-engine\\node.exe', []), true);
    await tick();
    assert.deepEqual(link.of('app.registerLinks').map((r) => r.params), [{}]);
    // Another scheme is not the app's to register.
    assert.equal(e.app.setAsDefaultProtocolClient('mailto'), false);
    await tick();
    assert.equal(link.requests.length, 1);
    // A refusal from the app is quiet (main.js already answered {registered: true}).
    const refused = make({ replies: { 'app.registerLinks': Object.assign(new Error('nope'), { code: 'failed' }) } });
    assert.equal(refused.e.app.setAsDefaultProtocolClient('certifried-studio'), true);
    await tick();
    assert.equal(refused.link.of('app.registerLinks').length, 1);
});

test('app.whenReady resolves only after the handshake is marked ready', async () => {
    const { shim, e } = make();
    let ready = false;
    e.app.whenReady().then(() => { ready = true; });
    await tick();
    assert.equal(ready, false);
    assert.equal(e.app.isReady(), false);
    shim.markReady();
    await tick();
    assert.equal(ready, true);
    assert.equal(e.app.isReady(), true);
});

test('app.quit runs before-quit and will-quit, flushes and exits 0; app.exit exits with its code and no events', async () => {
    const a = make();
    const seen = [];
    a.e.app.on('before-quit', () => seen.push('before-quit'));
    a.e.app.on('will-quit', () => seen.push('will-quit'));
    a.e.app.quit();
    a.e.app.quit();   // twice: one exit
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(seen, ['before-quit', 'will-quit']);
    assert.deepEqual(a.exits, [0]);

    const b = make();
    const seenB = [];
    b.e.app.on('will-quit', () => seenB.push('will-quit'));
    b.e.app.exit(3);
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(seenB, []);
    assert.deepEqual(b.exits, [3]);
});

test('bridge host.quit quits; bridge link arrives as second-instance with the URL in argv', async () => {
    const { e, link, exits } = make();
    const argvs = [];
    e.app.on('second-instance', (_ev, argv) => argvs.push(argv));
    link.fire('link', { url: 'certifried-studio://pair?code=ABCD-EFGH' });
    assert.equal(argvs.length, 1);
    assert.ok(argvs[0].includes('certifried-studio://pair?code=ABCD-EFGH'));
    link.fire('host.quit', {});
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(exits, [0]);
});

// ── windows, IPC registry ───────────────────────────────────────────────────────────────────

test('dock window: pushes reach subscribers, show/focus send window.show, registry invokes with the dock as sender', async () => {
    const { shim, e, link } = make();
    const dock = new e.BrowserWindow({ show: false });
    dock.loadFile(path.join('C:\\x', 'src', 'renderer', 'index.html'));
    const pushes = [];
    const off = shim.registry.onPush((ch, data) => pushes.push([ch, data]));
    dock.webContents.send('state', { host: 'app' });
    off();
    dock.webContents.send('activity', { t: 1 });
    assert.deepEqual(pushes, [['state', { host: 'app' }]]);
    assert.equal(shim.registry.dockWebContents(), dock.webContents);

    let gotSender = null;
    e.ipcMain.handle('state:get', async (ev, payload) => { gotSender = ev.sender; return { ok: ev.sender === dock.webContents, payload }; });
    e.ipcMain.handle('pair', async () => ({ ok: true }));
    assert.deepEqual(shim.registry.list().sort(), ['pair', 'state:get']);
    assert.deepEqual(await shim.registry.invoke('state:get', { a: 1 }), { ok: true, payload: { a: 1 } });
    assert.equal(gotSender, dock.webContents);
    await assert.rejects(shim.registry.invoke('nope', {}), (err) => err.code === 'unknown_channel');
    assert.throws(() => e.ipcMain.handle('pair', async () => ({})), 'a second handler is refused, as in Electron');

    dock.show();
    dock.focus();
    await tick();
    assert.equal(link.of('window.show').length, 2);
    assert.equal(await dock.webContents.executeJavaScript('1+1'), undefined);
    // the dock's ready-to-show is not raised (the app's dock layout decides whether it shows); did-finish-load is
    let finished = false;
    dock.webContents.once('did-finish-load', () => { finished = true; });
    dock.loadFile('index.html');
    await tick();
    assert.equal(finished, true);
    await tick();
    assert.equal(link.of('window.show').length, 2);
    dock.destroy();
    assert.equal(dock.isDestroyed(), true);
    assert.equal(shim.registry.dockWebContents(), null);
});

test('audio window: sends map to sound/mic methods, bridge events come back as the ipcMain events main.js expects', async () => {
    const replies = {
        'sound.devices': [{ id: '{out-1}', label: 'Speakers' }],
        'mic.sources': [{ id: 'Mic/Aux', label: 'Mic/Aux', group: 'mic' }, { name: 'Headset' }, { id: 'Desktop Audio', label: 'Desktop Audio', group: 'desktop' }],
        'mic.start': new Error('no source'),
    };
    const { e, link } = make({ replies });
    const audio = new e.BrowserWindow({ show: false });
    audio.loadFile('C:\\x\\src\\renderer\\audio.html');
    const got = [];
    for (const ch of ['audio:started', 'audio:ended', 'audio:error', 'audio:reply', 'voice:pcm', 'voice:level', 'voice:mic']) {
        e.ipcMain.on(ch, (ev, ...args) => got.push([ch, ev.sender === audio.webContents, ...args]));
    }
    audio.webContents.send('audio:play', { id: 's1', src: 'file:///C:/s/a.mp3', volume: 0.5, sinkId: '{out-1}', sinkLabel: 'Speakers' });
    audio.webContents.send('audio:stop', 's1');
    audio.webContents.send('audio:pc-feedback', { kind: 'done', sinkId: '{out-1}', sinkLabel: 'Speakers' });
    audio.webContents.send('voice:start', { deviceId: 'Mic/Aux' });
    audio.webContents.send('voice:stop');
    audio.webContents.send('audio:devices', { id: 'q1', kind: 'audiooutput' });
    audio.webContents.send('audio:devices', { id: 'q2', kind: 'audioinput' });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(link.requests.map((r) => r.method), ['sound.play', 'sound.stop', 'sound.tone', 'mic.start', 'mic.stop', 'sound.devices', 'mic.sources']);
    // Task 2.10: the saved device's label goes along, so the bridge can find the device by name when the id is unknown
    assert.deepEqual(link.of('sound.play')[0].params, { id: 's1', src: 'file:///C:/s/a.mp3', volume: 0.5, sinkId: '{out-1}', sinkLabel: 'Speakers' });
    assert.deepEqual(link.of('sound.stop')[0].params, { id: 's1' });
    assert.deepEqual(link.of('sound.tone')[0].params, { kind: 'done', sinkId: '{out-1}', sinkLabel: 'Speakers' });
    assert.deepEqual(link.of('mic.start')[0].params, { deviceId: 'Mic/Aux' });
    const replyOut = got.find((g) => g[0] === 'audio:reply' && g[2] === 'q1');
    assert.deepEqual(replyOut, ['audio:reply', true, 'q1', [{ id: '{out-1}', groupId: '', label: 'Speakers' }]]);
    const replyIn = got.find((g) => g[0] === 'audio:reply' && g[2] === 'q2');
    // mic.sources' group (fix round 1) passes through, so main.js picks only a microphone
    assert.deepEqual(replyIn, ['audio:reply', true, 'q2', [{ id: 'Mic/Aux', groupId: '', label: 'Mic/Aux', group: 'mic' }, { id: 'Headset', groupId: '', label: 'Headset' },
        { id: 'Desktop Audio', groupId: '', label: 'Desktop Audio', group: 'desktop' }]]);
    assert.deepEqual(got.find((g) => g[0] === 'voice:mic'), ['voice:mic', true, 'error', 'mic_error'], 'a refused mic.start reads as a mic error');

    got.length = 0;
    link.fire('sound.started', { id: 's1' });
    link.fire('sound.ended', { id: 's1' });
    link.fire('sound.error', { id: 's2', reason: 'playback_error' });
    link.fire('mic.state', { state: 'off', reason: 'source_missing' });
    const samples = Buffer.alloc(1024);
    samples.writeInt16LE(-5, 0);
    link.firePcm({ level: 0.5, samples });
    assert.deepEqual(got.slice(0, 4), [['audio:started', true, 's1'], ['audio:ended', true, 's1'], ['audio:error', true, 's2', 'playback_error'], ['voice:mic', true, 'off', 'source_missing']]);
    const [pcmEv, levelEv] = got.slice(4);
    assert.equal(pcmEv[0], 'voice:pcm');
    assert.ok(pcmEv[2] instanceof ArrayBuffer);
    assert.equal(pcmEv[2].byteLength, 1024);
    assert.equal(Buffer.from(pcmEv[2]).readInt16LE(0), -5);
    assert.deepEqual(levelEv, ['voice:level', true, 0.5]);
});

test('audio window: a sound the bridge refuses is reported as audio:error', async () => {
    const { e } = make({ replies: { 'sound.play': new Error('device gone') } });
    const audio = new e.BrowserWindow({});
    audio.loadFile('audio.html');
    const errs = [];
    e.ipcMain.on('audio:error', (_ev, id, reason) => errs.push([id, reason]));
    audio.webContents.send('audio:play', { id: 's9', src: 'https://x.test/a.mp3', volume: 1 });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(errs, [['s9', 'playback_error']]);
});

test('audio window: requests the app never answers (15 s timeout) or a closed link map to today\'s reasons', async () => {
    const timeout = () => Promise.reject(Object.assign(new Error('no answer'), { code: 'timeout' }));
    const { e } = make({ replies: { 'sound.play': timeout, 'mic.start': timeout } });
    const audio = new e.BrowserWindow({});
    audio.loadFile('audio.html');
    const got = [];
    e.ipcMain.on('audio:error', (_ev, id, reason) => got.push(['audio:error', id, reason]));
    e.ipcMain.on('voice:mic', (_ev, state, reason) => got.push(['voice:mic', state, reason]));
    audio.webContents.send('audio:play', { id: 's1', src: 'https://x.test/a.mp3', volume: 1 });
    audio.webContents.send('voice:start', { deviceId: 'Mic/Aux' });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(got, [['audio:error', 's1', 'playback_error'], ['voice:mic', 'error', 'mic_error']]);

    const closed = make({ replies: { 'mic.start': () => Promise.reject(Object.assign(new Error('gone'), { code: 'link_closed' })) } });
    const a2 = new closed.e.BrowserWindow({});
    a2.loadFile('audio.html');
    const reasons = [];
    closed.e.ipcMain.on('voice:mic', (_ev, _s, reason) => reasons.push(reason));
    a2.webContents.send('voice:start', { deviceId: 'x' });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(reasons, ['mic_error']);

    const named = make({ replies: { 'mic.start': () => Promise.reject(Object.assign(new Error('unplugged'), { code: 'NotFoundError' })) } });
    const a3 = new named.e.BrowserWindow({});
    a3.loadFile('audio.html');
    const r3 = [];
    named.e.ipcMain.on('voice:mic', (_ev, _s, reason) => r3.push(reason));
    a3.webContents.send('voice:start', { deviceId: 'x' });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(r3, ['NotFoundError'], "the app's own reason passes through");
});

test('prompt window: prompt.show carries the question, the answer arrives as prompt:answer from that window', async () => {
    const { e, link } = make({ replies: { 'prompt.show': { value: 'Yes' } } });
    const questions = new Map();
    e.ipcMain.handle('prompt:get', (ev) => questions.get(ev.sender.id) || null);
    const answers = [];
    e.ipcMain.on('prompt:answer', (ev, value) => answers.push([ev.sender.id, value]));
    const w = new e.BrowserWindow({ show: false, title: 'Q' });
    questions.set(w.webContents.id, { kind: 'choice', title: 'Q', message: 'Raid now?', choices: ['Yes', 'No'], timeoutMs: 20000, theme: 'dark' });
    w.once('ready-to-show', () => { w.show(); w.focus(); });
    w.loadFile('prompt.html');
    for (let i = 0; i < 6; i++) await tick();
    assert.deepEqual(link.of('prompt.show').map((r) => r.params), [{ promptId: `p${w.webContents.id}`, kind: 'choice', title: 'Q', message: 'Raid now?', choices: ['Yes', 'No'], timeoutMs: 20000, theme: 'dark' }]);
    assert.deepEqual(answers, [[w.webContents.id, 'Yes']]);
    assert.equal(link.of('window.show').length, 0, 'the prompt window never raises the dock');
    w.destroy();   // main's finish() after the answer: nothing is open any more
    assert.equal(link.of('prompt.close').length, 0);
});

test('prompt window: main.js closing it before the answer sends prompt.close with the same promptId', async () => {
    let answer;
    const { e, link } = make({ replies: { 'prompt.show': () => new Promise((r) => { answer = r; }) } });
    e.ipcMain.handle('prompt:get', () => ({ kind: 'text', title: 'Q', message: 'Your name?', choices: [], timeoutMs: 1000, theme: 'dark' }));
    const answers = [];
    e.ipcMain.on('prompt:answer', (_ev, value) => answers.push(value));
    const w = new e.BrowserWindow({});
    w.loadFile('prompt.html');
    for (let i = 0; i < 6; i++) await tick();
    const { promptId } = link.of('prompt.show')[0].params;
    assert.equal(promptId, `p${w.webContents.id}`);
    w.destroy();   // main's own timer ran out
    assert.deepEqual(link.of('prompt.close').map((r) => r.params), [{ promptId }]);
    w.destroy();
    assert.equal(link.of('prompt.close').length, 1, 'once');
    answer({ value: 'late' });
    for (let i = 0; i < 4; i++) await tick();
    assert.deepEqual(answers, [], 'a late answer for a closed window is dropped');

    // close() (not destroy) before the answer also takes it down
    const b = make({ replies: { 'prompt.show': () => new Promise(() => {}) } });
    b.e.ipcMain.handle('prompt:get', () => ({ kind: 'choice', title: 'Q', message: 'm', choices: ['a'], timeoutMs: 1000 }));
    const w2 = new b.e.BrowserWindow({});
    w2.loadFile('prompt.html');
    for (let i = 0; i < 6; i++) await tick();
    w2.close();
    assert.equal(b.link.of('prompt.close').length, 1);
});

// ── tray, menu, shortcuts ───────────────────────────────────────────────────────────────────

test('tray: setContextMenu sends tray.set items and tray.click runs that item', async () => {
    const { e, link } = make();
    const tray = new e.Tray(e.nativeImage.createFromPath('tray.png'));
    tray.setImage(e.nativeImage.createFromPath('tray-off.png'));
    tray.setToolTip('CertiFried Studio');
    const clicked = [];
    tray.setContextMenu(e.Menu.buildFromTemplate([
        { label: 'Open CertiFried Studio', click: () => clicked.push('open') },
        { label: 'CertiFried: Connected', enabled: false },
        { type: 'separator' },
        { label: 'Quit', click: () => clicked.push('quit') },
    ]));
    await tick();
    const items = link.of('tray.set')[0].params.items;
    assert.deepEqual(items.map((i) => Object.keys(i).sort()), items.map(() => ['enabled', 'id', 'label']));
    assert.deepEqual(items.map((i) => [i.label, i.enabled]), [['Open CertiFried Studio', true], ['CertiFried: Connected', false], ['Quit', true]]);
    link.fire('tray.click', { id: items[2].id });
    link.fire('tray.click', { id: items[1].id });   // disabled: nothing
    link.fire('tray.click', { id: 'unknown' });
    assert.deepEqual(clicked, ['quit']);
    assert.deepEqual(e.nativeImage.createFromPath('C:\\a\\tray.png').path, 'C:\\a\\tray.png');
});

test('globalShortcut: register sends hotkey.register and returns true; hotkey.pressed calls back; unregister', async () => {
    const { e, link } = make();
    const fired = [];
    assert.equal(e.globalShortcut.register('Ctrl+Shift+F1', () => fired.push('a')), true);
    assert.equal(e.globalShortcut.register('F13', () => fired.push('b')), true);
    assert.equal(e.globalShortcut.register('F13', () => fired.push('c')), false, 'already registered, as in Electron');
    await tick();
    const regs = link.of('hotkey.register').map((r) => r.params);
    assert.deepEqual(regs.map((r) => r.accelerator), ['Ctrl+Shift+F1', 'F13']);
    assert.notEqual(regs[0].id, regs[1].id);
    link.fire('hotkey.pressed', { id: regs[1].id });
    assert.deepEqual(fired, ['b']);
    e.globalShortcut.unregister('F13');
    assert.equal(e.globalShortcut.isRegistered('F13'), false);
    e.globalShortcut.unregisterAll();
    await tick();
    assert.deepEqual(link.of('hotkey.unregister').map((r) => r.params.id).sort(), [regs[0].id, regs[1].id].sort());
    link.fire('hotkey.pressed', { id: regs[0].id });
    assert.deepEqual(fired, ['b']);
});

test('globalShortcut: a hotkey.register the app refuses is logged with its accelerator and dropped', async () => {
    const { e, link } = make({ replies: { 'hotkey.register': (p) => (p.accelerator === 'F14' ? Promise.reject(Object.assign(new Error('taken'), { code: 'in_use' })) : {}) } });
    const fired = [];
    assert.equal(e.globalShortcut.register('F14', () => fired.push('stale')), true, 'still true at once, as hotkeys.js reads it');
    assert.equal(e.globalShortcut.register('F15', () => fired.push('ok')), true);
    for (let i = 0; i < 4; i++) await tick();
    const [f14, f15] = link.of('hotkey.register').map((r) => r.params.id);
    assert.equal(e.globalShortcut.isRegistered('F14'), false);
    assert.equal(e.globalShortcut.isRegistered('F15'), true);
    const logs = link.notes.filter((n) => n.event === 'engine.log');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].data.level, 'warn');
    assert.match(logs[0].data.message, /F14/);
    assert.match(logs[0].data.message, /in_use/);
    link.fire('hotkey.pressed', { id: f14 });
    link.fire('hotkey.pressed', { id: f15 });
    assert.deepEqual(fired, ['ok']);
    // the same accelerator can be tried again later (hotkeys.js re-applies on every save)
    assert.equal(e.globalShortcut.register('F14', () => {}), true);
});

test('globalShortcut: a hotkey.pressed for an id the engine no longer holds sends hotkey.unregister for it', async () => {
    const { e, link } = make({ replies: { 'hotkey.register': () => Promise.reject(Object.assign(new Error('no answer'), { code: 'timeout' })) } });
    const fired = [];
    e.globalShortcut.register('F16', () => fired.push('stale'));
    for (let i = 0; i < 4; i++) await tick();
    const id = link.of('hotkey.register')[0].params.id;
    assert.equal(e.globalShortcut.isRegistered('F16'), false, 'dropped after the timeout');
    link.fire('hotkey.pressed', { id });   // the app did register it after all
    await tick();
    assert.deepEqual(fired, []);
    assert.deepEqual(link.of('hotkey.unregister').map((r) => r.params), [{ id }]);
    link.fire('hotkey.pressed', {});        // no id: nothing to remove
    await tick();
    assert.equal(link.of('hotkey.unregister').length, 1);
});

// ── dialogs, clipboard, shell, safeStorage ──────────────────────────────────────────────────

test('dialog, clipboard: bridge round trips with Electron return shapes', async () => {
    const { e, link } = make({ replies: { 'dialog.open': { canceled: false, filePaths: ['C:\\Games'] } } });
    const r = await e.dialog.showOpenDialog({}, { title: 'Pick a folder Studio may use', properties: ['openDirectory'] });
    assert.deepEqual(r, { canceled: false, filePaths: ['C:\\Games'] });
    assert.deepEqual(link.of('dialog.open')[0].params, { title: 'Pick a folder Studio may use', properties: ['openDirectory'] });
    assert.equal(link.of('dialog.open')[0].opts.timeoutMs, 0, 'a person may take their time');
    const r2 = await e.dialog.showOpenDialog({ title: 'no window' });
    assert.equal(r2.canceled, false);
    assert.equal(link.of('dialog.open')[1].params.title, 'no window');
    e.dialog.showErrorBox('CertiFried Studio', 'The app could not start');
    e.clipboard.writeText('hello');
    await tick();
    assert.equal(link.of('dialog.error').length, 0, 'dialog.error is an event, not a request');
    assert.deepEqual(link.notes.filter((n) => n.event === 'dialog.error').map((n) => n.data), [{ title: 'CertiFried Studio', content: 'The app could not start' }]);
    assert.deepEqual(link.of('clipboard.write')[0].params, { text: 'hello' });

    const failing = make({ replies: { 'dialog.open': new Error('gone') } });
    assert.deepEqual(await failing.e.dialog.showOpenDialog({}, {}), { canceled: true, filePaths: [] });
});

/** The bridge's shell.open as plugin host-shell.cpp answers it: '' or Windows' failure text; Studio's refusals: bad_params. */
const bridgeOpen = (p) => (p.target.includes('missing') ? 'The file or folder was not found'
    : /^(https?:\/\/|[A-Za-z]:\\|\\\\[^\\?.:]+\\[^\\:]+)/.test(p.target) ? ''
        : Object.assign(new Error('Studio opens only web links (http, https) and files or folders named by their full drive or network path'), { code: 'bad_params' }));
const replyWith = (fn) => (p) => { const r = fn(p); if (r instanceof Error) throw r; return r; };

test('shell (R20b): openExternal/openPath through the app (shell.open), showItemInFolder through shell.launch, readShortcutLink through the bridge', async () => {
    const { e, link, opened } = make({ replies: { 'shell.open': replyWith(bridgeOpen), 'shell.launch': { pid: 77 },
        'shell.readShortcut': { target: 'C:\\P\\app.exe', args: '-x', cwd: 'C:\\P', description: 'App', icon: 'C:\\P\\app.ico', iconIndex: 2, extra: 1 } } });
    await e.shell.openExternal('https://certifriedmultitool.com/x');
    assert.equal(await e.shell.openPath('C:\\Sounds'), '');
    assert.equal(await e.shell.openPath('C:\\missing'), 'The file or folder was not found');
    await assert.rejects(e.shell.openExternal('https://missing.test'), /not found/);
    assert.deepEqual(link.of('shell.open').map((r) => r.params), [{ target: 'https://certifriedmultitool.com/x' }, { target: 'C:\\Sounds' }, { target: 'C:\\missing' }, { target: 'https://missing.test' }]);
    assert.ok(link.of('shell.open').every((r) => r.opts?.timeoutMs === 60000), 'a slow target (a sleeping share) gets a minute');
    // a target the app refuses (bad_params): openPath answers the refusal as its text, openExternal rejects with it
    const refused = 'Studio opens only web links (http, https) and files or folders named by their full drive or network path';
    assert.equal(await e.shell.openPath('\\\\?\\C:\\x'), refused);
    // R29: a network folder goes to the app like any other path
    assert.equal(await e.shell.openPath('\\\\nas\\Stream Clips'), '');
    assert.deepEqual(link.of('shell.open').at(-1).params, { target: '\\\\nas\\Stream Clips' });
    await assert.rejects(e.shell.openExternal('ms-settings:privacy'), (err) => err.message === refused);
    assert.deepEqual(opened, [], 'nothing is opened from the engine itself');
    e.shell.showItemInFolder('C:\\Games\\my script.lua');
    await tick();
    assert.deepEqual(link.of('shell.launch').map((r) => r.params), [{ file: 'C:\\Windows\\explorer.exe', args: ['/select,', 'C:\\Games\\my script.lua'], hidden: false }]);
    e.shell.showItemInFolder('C:\\Games\\"quoted".lua');
    e.shell.showItemInFolder('');
    await tick();
    assert.equal(link.of('shell.launch').length, 1, 'a quote or no path: nothing started');
    const sc = await e.shell.readShortcutLink('C:\\Start\\App.lnk');
    assert.deepEqual(sc, { target: 'C:\\P\\app.exe', args: '-x', cwd: 'C:\\P', description: 'App', icon: 'C:\\P\\app.ico', iconIndex: 2 });
    assert.deepEqual(link.of('shell.readShortcut')[0].params, { path: 'C:\\Start\\App.lnk' });
    const broken = make({ replies: { 'shell.readShortcut': new Error('not a link') } });
    await assert.rejects(broken.e.shell.readShortcutLink('C:\\x.lnk'));
});

test('shell.open: the engine never opens anything itself; busy keeps the app\'s message; the link failing is a result text', async () => {
    // fix round 1: no fallback to the engine's own shell thread, even for an app without shell.open
    const busy = make({ replies: { 'shell.open': Object.assign(new Error('the app is still busy opening other things; try again in a moment'), { code: 'busy' }) } });
    assert.equal(await busy.e.shell.openPath('C:\\Sounds'), 'the app is still busy opening other things; try again in a moment');
    await assert.rejects(busy.e.shell.openExternal('https://certifriedmultitool.com/x'), /still busy/);
    assert.deepEqual(busy.opened, []);
    for (const code of ['timeout', 'link_closed', 'host_stopping', 'unknown_method']) {
        const { e, opened } = make({ replies: { 'shell.open': Object.assign(new Error('x'), { code }) } });
        assert.equal(await e.shell.openPath('C:\\Sounds'), `Windows could not open it (${code})`);
        await assert.rejects(e.shell.openExternal('https://certifriedmultitool.com/x'), new RegExp(`\\(${code}\\)`));
        assert.deepEqual(opened, [], `${code}: never opened by the engine instead`);
    }
    const odd = make({ replies: { 'shell.open': { not: 'a string' } } });
    assert.equal(await odd.e.shell.openPath('C:\\Sounds'), '', 'an answer that is not a text is no error');
});

test('shell.launch / shell.runScript (app only, R20b): the app starts the program; its refusals keep their code', async () => {
    const { e, link } = make({ replies: { 'shell.launch': { pid: 4321 }, 'shell.runScript': { pid: 99 } } });
    assert.deepEqual(await e.shell.launch({ file: 'C:\\Code\\Code.exe', args: ['--x', 5], cwd: 'C:\\Code', hidden: 1 }), { pid: 4321 });
    assert.deepEqual(link.of('shell.launch')[0].params, { file: 'C:\\Code\\Code.exe', args: ['--x', '5'], cwd: 'C:\\Code', hidden: true });
    assert.deepEqual(await e.shell.launch({ file: 'C:\\Windows\\explorer.exe' }), { pid: 4321 });
    assert.deepEqual(link.of('shell.launch')[1].params, { file: 'C:\\Windows\\explorer.exe', args: [], hidden: false });
    assert.deepEqual(await e.shell.runScript({ file: 'C:\\Tools\\scene.bat', args: ['one'], cwd: 'C:\\Tools' }), { pid: 99 });
    assert.deepEqual(link.of('shell.runScript')[0].params, { file: 'C:\\Tools\\scene.bat', args: ['one'], cwd: 'C:\\Tools' });
    const odd = make({ replies: { 'shell.launch': { pid: 'x' } } });
    assert.deepEqual(await odd.e.shell.launch({ file: 'C:\\a.exe' }), { pid: null });
    const refused = make({ replies: { 'shell.launch': Object.assign(new Error('Studio does not start command shells (cmd, PowerShell) this way'), { code: 'protected' }),
        'shell.runScript': Object.assign(new Error('Studio does not pass % to a batch file'), { code: 'protected' }) } });
    await assert.rejects(refused.e.shell.launch({ file: 'C:\\Windows\\System32\\cmd.exe' }), (err) => err.code === 'protected' && /command shells/.test(err.message));
    await assert.rejects(refused.e.shell.runScript({ file: 'C:\\x.bat', args: ['%PATH%'] }), (err) => err.code === 'protected');
});

test('CF_SMOKE=1 only: state:get carries the engine\'s count of PCM frames it received (smoke.pcmFrames)', async () => {
    const frame = () => ({ level: 0.1, samples: Buffer.alloc(1024) });
    for (const smoke of [true, false]) {
        const link = fakeLink();
        const shim = createElectronShim({ link, native: { knownFolder: () => null, shellOpen: async () => ({ ok: true }) }, safeStorage: {}, exit: () => {},
            handshake: { v: 1, userData: 'C:\\ud' }, env: smoke ? { CF_SMOKE: '1' } : {} });
        shim.electron.ipcMain.handle('state:get', async () => ({ ok: true, state: { voice: { mic: 'on' } } }));
        shim.electron.ipcMain.handle('other', async () => ({ ok: true, state: { x: 1 } }));
        link.firePcm(frame());   // counted even before the audio window exists
        const audio = new shim.electron.BrowserWindow({});
        audio.loadFile('audio.html');
        for (let i = 0; i < 11; i++) link.firePcm(frame());
        const r = await shim.registry.invoke('state:get', {});
        if (smoke) assert.deepEqual(r, { ok: true, state: { voice: { mic: 'on' }, smoke: { pcmFrames: 12 } } });
        else assert.deepEqual(r, { ok: true, state: { voice: { mic: 'on' } } }, 'nothing extra without CF_SMOKE');
        assert.deepEqual(await shim.registry.invoke('other', {}), { ok: true, state: { x: 1 } }, 'only state:get');
    }
});

test('the shell thread: answers come back from the worker; a dying thread fails only its own calls; the next call starts anew', async () => {
    const { EventEmitter } = require('node:events');
    const made = [];
    class FakeWorker extends EventEmitter {
        constructor(file, opts) { super(); this.file = file; this.opts = opts; this.refs = 0; this.sent = []; made.push(this); }
        ref() { this.refs++; }
        unref() { this.refs = 0; }
        postMessage(m) { this.sent.push(m); }
        get last() { return this.sent.at(-1); }
        terminate() { return Promise.resolve(0); }
    }
    const t = createShellThread({ Worker: FakeWorker, workerPath: 'w.js', koffiPath: 'k' });
    assert.equal(t.busy(), false);
    const p1 = t.shellOpen('C:\\a.txt');
    assert.equal(made.length, 1);
    assert.deepEqual(made[0].opts.workerData, { koffiPath: 'k', testHooks: false });
    assert.ok(made[0].refs > 0, 'held while a call waits');
    assert.equal(t.busy(), true);
    made[0].emit('message', { id: made[0].last.id, ok: true });
    assert.deepEqual(await p1, { ok: true });
    assert.equal(made[0].refs, 0, 'let go once idle');
    assert.equal(t.busy(), false);
    const p2 = t.shellOpen('C:\\missing.txt');
    made[0].emit('message', { id: made[0].last.id, ok: false, seCode: 2, lastError: 2 });
    assert.deepEqual(await p2, { ok: false, error: 'The file or folder was not found' });

    // thread A dies with a call; thread B takes the next one; A's late 'exit' after its 'error' leaves B's call alone
    const pA = t.shellOpen('C:\\slow');
    made[0].emit('error', new Error('boom'));
    assert.equal((await pA).ok, false);
    const pB = t.shellOpen('C:\\again');
    assert.equal(made.length, 2, 'a new thread after the old one died');
    made[0].emit('exit', 1);
    let settled = false;
    pB.then(() => { settled = true; });
    await tick();
    assert.equal(settled, false, "the old thread's exit does not fail the new thread's call");
    made[1].emit('message', { id: made[1].last.id, ok: true });
    assert.deepEqual(await pB, { ok: true });
    assert.throws(() => t.testSleep(10), /test hooks are off/);
});

test('openError: SE_ERR codes from hInstApp first, then GetLastError, in the texts openPath has always given', () => {
    assert.equal(openError(2, 2), 'The file or folder was not found');
    assert.equal(openError(31, 1155), 'No program is set to open this kind of file');
    assert.equal(openError(0, 1155), 'No program is set to open this kind of file');
    assert.equal(openError(0, 5), 'Access was denied');
    assert.equal(openError(0, 32), 'The file is in use');
    assert.equal(openError(0, 1223), 'Windows could not open it (error 1223)');
});

test('exitProcess: a plain process exit while no shell call is pending', async () => {
    const exits = [];
    const idle = { busy: () => false, shellOpen: async () => ({ ok: true }) };
    createNative({ shellThread: idle, processExit: (c) => exits.push(c) }).exitProcess(0);
    assert.deepEqual(exits, [0]);
    // (a pending call takes the TerminateProcess path; test/engine-boot.test.js proves it with a 30 s native Sleep)
});

test('the real shell thread opens nothing for a missing path, answers off the event loop, and gives openPath\'s error text', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
    const thread = createShellThread();
    try {
        const native = createNative({ shellThread: thread });
        const missing = `C:\\cf-engine-test-missing-${process.pid}-${Date.now()}\\nothing.txt`;
        let ticked = false;
        setImmediate(() => { ticked = true; });
        const pending = native.shellOpen(missing);
        assert.ok(pending instanceof Promise);
        const r = await pending;
        assert.equal(ticked, true, 'the event loop ran while Windows was asked');
        assert.deepEqual(r, { ok: false, error: 'The file or folder was not found' });
    } finally { await thread.stop(); }
});

test('safeStorage is the injected DPAPI one', () => {
    const { e } = make();
    assert.equal(e.safeStorage.decryptString(e.safeStorage.encryptString('x')), 'x');
    assert.equal(e.safeStorage.isEncryptionAvailable(), true);
});

// ── require('electron') ─────────────────────────────────────────────────────────────────────

test("installResolver makes require('electron') return the shim, and only for that exact id", () => {
    const { e } = make();
    const uninstall = installResolver(e);
    try {
        assert.equal(require('electron'), e);
        assert.match(require.resolve('electron/package.json'), /node_modules[\\/]electron[\\/]package\.json$/, 'other ids resolve as before');
    } finally { uninstall(); }
    assert.notEqual(require('electron'), e, 'restored: the electron npm package again');
});
