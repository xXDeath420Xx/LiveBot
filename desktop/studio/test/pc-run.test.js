'use strict';
/*
 * PC voice commands (0.2.31): the runner (src/main/pc-run.js) carries out one intent from the matcher through win32, audio,
 * files, lists and shell. Every one of those is a fake here: nothing touches a real window, the volume, a file, or starts
 * a program.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const COMMANDS = require('../src/main/pc-commands.json');
const { createPcRun, splitArgs, RATE_MAX, RATE_MS } = require('../src/main/pc-run');
const { snapRect, fullRect, moveRect } = require('../src/main/pc-win32');

const M0 = { x: 0, y: 0, w: 2560, h: 1400 };
const M1 = { x: 2560, y: 0, w: 1920, h: 1040 };
const MONITORS = [{ id: 'm-0', name: 'left screen', work: M0, primary: true }, { id: 'm-1', name: 'right screen', work: M1, primary: false }];
const WINDOWS = [
    { id: '101', title: 'Docs - Google Chrome', process: 'chrome.exe', z: 1, monitor: 'm-0', rect: { x: 100, y: 100, w: 800, h: 600 }, state: 'normal' },
    { id: '102', title: 'Twitch - Google Chrome', process: 'chrome.exe', z: 0, monitor: 'm-0', rect: { x: 1300, y: 50, w: 1000, h: 700 }, state: 'normal' },
    { id: '103', title: 'Spotify Premium', process: 'spotify.exe', z: 2, monitor: 'm-1', rect: { x: -32000, y: -32000, w: 160, h: 28 }, state: 'minimised' },
    { id: '104', title: 'OBS 31.0.0 - Profile: Stream', process: 'obs64.exe', z: 3, monitor: 'm-0', rect: { x: 0, y: 0, w: 1200, h: 800 }, state: 'normal' },
    { id: '105', title: 'secret.txt - Notepad', process: 'notepad.exe', z: 4, monitor: 'm-0', rect: { ...M0 }, state: 'maximised' },
    { id: '106', title: 'CertiFried Studio', process: 'certifried studio.exe', z: 5, monitor: 'm-0', rect: { x: 10, y: 10, w: 900, h: 700 }, state: 'normal' },
    { id: '107', title: 'Elevated thing', process: '', z: 6, monitor: 'm-0', rect: { x: 10, y: 10, w: 900, h: 700 }, state: 'normal' },
];
// where a minimised window lands when it is restored
const RESTORED = { 103: { x: 2660, y: 100, w: 800, h: 600 }, 105: { x: 300, y: 200, w: 1000, h: 700 } };

function fakeWin32(over = {}) {
    const calls = [];
    const wins = WINDOWS.map((w) => ({ ...w, rect: { ...w.rect } }));
    const w32 = {
        calls,
        windows: () => { calls.push(['windows']); return wins.map((w) => ({ ...w, rect: { ...w.rect } })); },
        foreground: () => '101',
        monitors: () => MONITORS.map((m) => ({ ...m, work: { ...m.work } })),
        show(id, how) {
            calls.push(['show', id, how]);
            const w = wins.find((x) => x.id === id);
            if (!w) return false;
            if (how === 'restore' && w.state === 'minimised') { w.state = 'normal'; w.rect = { ...RESTORED[id] }; }
            else if (how === 'restore' && w.state === 'maximised') { w.state = 'normal'; w.rect = { ...(RESTORED[id] || w.rect) }; }
            else if (how === 'minimise') w.state = 'minimised';
            else if (how === 'maximise') w.state = 'maximised';
            return true;
        },
        place(id, rect) { calls.push(['place', id, rect]); return true; },
        focus(id) { calls.push(['focus', id]); return true; },
        close(id) { calls.push(['close', id]); return true; },
        key(name) { calls.push(['key', name]); return true; },
        ...over,
    };
    return w32;
}

function fakeAudio(over = {}) {
    const calls = [];
    return {
        calls,
        master: async (...a) => { calls.push(['master', ...a]); return { volume: 50, muted: false }; },
        app: async (...a) => { calls.push(['app', ...a]); return { sessions: 1, volume: 30, muted: false }; },
        mic: async (...a) => { calls.push(['mic', ...a]); return { muted: true }; },
        ...over,
    };
}

const SHOT = 'C:\\Users\\x\\Pictures\\Screenshots\\shot.png';
const CLIP = 'C:\\Users\\x\\Videos\\clip.mp4';
function fakeFiles(over = {}) {
    const calls = [];
    return {
        calls,
        // pc-files is asynchronous (final review C2): the fake answers with promises too
        select: async (t) => { calls.push(['select', t]); return [t.kind === 'clip' ? CLIP : SHOT]; },
        move: async (paths, to) => { calls.push(['move', paths, to]); return { moved: paths.map((p) => ({ from: p, to: 'D:\\Clips\\x' })) }; },
        copy: async (paths, to) => { calls.push(['copy', paths, to]); return { copied: paths.map((p) => ({ from: p, to: 'D:\\Clips\\x' })) }; },
        undo: async () => { calls.push(['undo']); return { undone: 1 }; },
        ...over,
    };
}

const APPS = {
    'a-google-chrome': { process: 'chrome.exe', link: 'C:\\Menu\\Google Chrome.lnk', target: { target: 'C:\\Chrome\\chrome.exe', args: '' } },
    'a-discord': { process: 'discord.exe', link: 'C:\\Menu\\Discord.lnk', target: { target: 'C:\\x\\Update.exe', args: '--processStart Discord.exe' } },
    'a-visual-studio-code': { process: 'code.exe', link: 'C:\\Menu\\Visual Studio Code.lnk',
        target: { target: 'C:\\Code\\Code.exe', args: '--reuse-window --profile "Work Stuff"' } },
    'a-obs-studio': { process: 'obs64.exe', link: 'C:\\Menu\\OBS Studio.lnk', target: { target: 'C:\\OBS\\obs64.exe', args: '' } },
    'a-certifried-studio': { process: 'certifried studio.exe', link: 'C:\\Menu\\CertiFried Studio.lnk', target: null },
    'a-spotify': { process: 'spotify.exe', link: 'C:\\Menu\\Spotify.lnk', target: { target: 'C:\\Spotify\\Spotify.exe', args: '' } },
    'a-paint': { process: 'mspaint.exe', link: 'C:\\Menu\\Paint.lnk', target: { target: 'C:\\Windows\\mspaint.exe', args: '' } },
};
const FOLDERS = { 'f-downloads': 'C:\\Users\\x\\Downloads', 'f-clips': 'D:\\Clips' };
function fakeLists(over = {}) {
    return {
        appProcess: (id) => APPS[id]?.process ?? null,
        appLink: (id) => APPS[id]?.link ?? null,
        appTarget: (id) => APPS[id]?.target ?? null,
        folderPath: (id) => FOLDERS[id] ?? null,
        ...over,
    };
}

function fakeSpawn({ fail = null } = {}) {
    const calls = [];
    const impl = (file, args, opts) => {
        const child = new EventEmitter();
        child.unref = () => { calls.push(['unref']); };
        calls.push(['spawn', file, args, opts]);
        process.nextTick(() => (fail ? child.emit('error', Object.assign(new Error(fail), { code: 'ENOENT' })) : child.emit('spawn')));
        return child;
    };
    impl.calls = calls;
    return impl;
}

// The apps the owner approved under "Open files with" (voice.pc.openWith) in these tests.
const APPROVED = ['a-visual-studio-code', 'a-paint', 'a-discord', 'a-certifried-studio'];

function setup(over = {}) {
    const x = {
        t: 1_000_000,
        win32: over.win32 || fakeWin32(),
        audio: over.audio || fakeAudio(),
        files: over.files || fakeFiles(),
        lists: over.lists || fakeLists(),
        opened: [],
        helps: 0,
        shows: 0,
        logs: [],
    };
    // voice browser (Task 6): fakes for the resolver and the browser; what they were asked is in x.web.calls / x.browser.calls
    x.web = { calls: [], resolve: (words) => { x.web.calls.push(['resolve', words]); return over.resolve ? over.resolve(words) : { ok: true, url: 'https://www.youtube.com', step: 2 }; } };
    x.browser = {
        calls: [], front: over.front ?? true,
        open: async (url, o) => { x.browser.calls.push(['open', url, o]); },
        tab: async (name) => { x.browser.calls.push(['tab', name]); return over.tab ? over.tab(name) : { ok: true }; },
        isFront: () => x.browser.front,
    };
    x.shell = over.shell || { openPath: async (p) => { x.opened.push(p); return ''; } };
    x.spawnImpl = over.spawnImpl || fakeSpawn();
    // file.openIn's long-name check (G7): these fake paths are already long names
    x.realpath = over.realpath || (async (p) => p);
    const logger = { info: (...a) => x.logs.push(a), warn: (...a) => x.logs.push(a), error: (...a) => x.logs.push(a) };
    x.runner = createPcRun({ win32: x.win32, audio: x.audio, files: x.files, lists: x.lists, shell: x.shell, spawnImpl: x.spawnImpl,
        onHelp: () => { x.helps += 1; }, onShowStudio: () => { x.shows += 1; }, now: () => x.t, logger, getOpenWith: over.getOpenWith || (() => APPROVED), realpath: x.realpath, ...(over.env ? { env: over.env } : {}), ...(over.launch ? { launch: over.launch } : {}),
        ...('web' in over ? { web: over.web } : { web: x.web }), ...('browser' in over ? { browser: over.browser } : { browser: x.browser }),
        ...(over.isLiveLocked ? { isLiveLocked: over.isLiveLocked } : {}) });
    // the confirm word was said (pc-voice passes { confirmed: true } only then); x.runRaw for anything else
    x.run = (action, targets = {}) => x.runner.run({ action, targets }, { confirmed: true });
    x.runRaw = (...a) => x.runner.run(...a);
    return x;
}

const has = (calls, want) => calls.some((c) => { try { assert.deepEqual(c, want); return true; } catch { return false; } });
const SPAWN_OPTS = { shell: false, detached: true, windowsHide: false, stdio: 'ignore' };

// One valid intent per action id, and what the right fake must have been asked.
const TABLE = {
    'app.open': [{ app: 'a-discord' }, (x) => assert.deepEqual(x.opened, ['C:\\Menu\\Discord.lnk'])],
    'app.close': [{ app: 'a-google-chrome' }, (x) => {
        assert.ok(has(x.win32.calls, ['close', '101']) && has(x.win32.calls, ['close', '102']), 'every Chrome window');
        assert.equal(x.win32.calls.filter((c) => c[0] === 'close').length, 2);
    }],
    'app.focus': [{ app: 'a-google-chrome' }, (x) => assert.ok(has(x.win32.calls, ['focus', '102']), 'the top Chrome window')],
    'window.focus': [{ window: '103' }, (x) => assert.ok(has(x.win32.calls, ['focus', '103']))],
    'window.minimise': [{ window: '101' }, (x) => assert.ok(has(x.win32.calls, ['show', '101', 'minimise']))],
    'window.maximise': [{ window: 'foreground' }, (x) => assert.ok(has(x.win32.calls, ['show', '101', 'maximise']))],
    'window.restore': [{ window: '103' }, (x) => assert.ok(has(x.win32.calls, ['show', '103', 'restore']))],
    'window.snap': [{ window: '101', side: 'left' }, (x) => assert.ok(has(x.win32.calls, ['place', '101', snapRect(M0, 'left')]))],
    'window.half': [{ window: '102' }, (x) => assert.ok(has(x.win32.calls, ['place', '102', snapRect(M0, 'right')]), 'the half it mostly sits in')],
    'window.full': [{ window: '101' }, (x) => assert.ok(has(x.win32.calls, ['place', '101', fullRect(M0)]))],
    'window.monitor': [{ window: '101', monitor: 'm-1' }, (x) => assert.ok(has(x.win32.calls, ['place', '101', { x: 2635, y: 74, w: 800, h: 600 }]))],
    'window.showDesktop': [{}, (x) => assert.ok(has(x.win32.calls, ['key', 'showDesktop']))],
    'window.close': [{ window: '101' }, (x) => assert.ok(has(x.win32.calls, ['close', '101']))],
    'volume.masterSet': [{ number: 50 }, (x) => assert.deepEqual(x.audio.calls, [['master', 'set', 50]])],
    'volume.masterUp': [{}, (x) => assert.deepEqual(x.audio.calls, [['master', 'up']])],
    'volume.masterDown': [{}, (x) => assert.deepEqual(x.audio.calls, [['master', 'down']])],
    'volume.masterMute': [{}, (x) => assert.deepEqual(x.audio.calls, [['master', 'mute']])],
    'volume.masterUnmute': [{}, (x) => assert.deepEqual(x.audio.calls, [['master', 'unmute']])],
    'volume.appSet': [{ program: 'spotify.exe', number: 30 }, (x) => assert.deepEqual(x.audio.calls, [['app', 'spotify.exe', 'set', 30]])],
    'volume.appUp': [{ program: 'spotify.exe' }, (x) => assert.deepEqual(x.audio.calls, [['app', 'spotify.exe', 'up']])],
    'volume.appDown': [{ program: 'spotify.exe' }, (x) => assert.deepEqual(x.audio.calls, [['app', 'spotify.exe', 'down']])],
    'volume.appMute': [{ program: 'spotify.exe' }, (x) => assert.deepEqual(x.audio.calls, [['app', 'spotify.exe', 'mute']])],
    'volume.appUnmute': [{ program: 'spotify.exe' }, (x) => assert.deepEqual(x.audio.calls, [['app', 'spotify.exe', 'unmute']])],
    'mic.mute': [{}, (x) => assert.deepEqual(x.audio.calls, [['mic', 'mute']])],
    'mic.unmute': [{}, (x) => assert.deepEqual(x.audio.calls, [['mic', 'unmute']])],
    'media.playPause': [{}, (x) => assert.ok(has(x.win32.calls, ['key', 'playPause']))],
    'media.next': [{}, (x) => assert.ok(has(x.win32.calls, ['key', 'next']))],
    'media.previous': [{}, (x) => assert.ok(has(x.win32.calls, ['key', 'previous']))],
    'folder.open': [{ folder: 'f-downloads' }, (x) => assert.deepEqual(x.opened, ['C:\\Users\\x\\Downloads'])],
    'file.openIn': [{ kind: 'screenshot', select: 'newest', app: 'a-visual-studio-code' }, (x) => {
        assert.deepEqual(x.files.calls, [['select', { select: 'newest', kind: 'screenshot' }]]);
        assert.deepEqual(x.spawnImpl.calls[0], ['spawn', 'C:\\Code\\Code.exe', ['--reuse-window', '--profile', 'Work Stuff', SHOT], SPAWN_OPTS]);
        assert.ok(has(x.spawnImpl.calls, ['unref']));
    }],
    'file.move': [{ kind: 'clip', select: 'newest', to: 'f-clips' }, (x) => assert.deepEqual(x.files.calls,
        [['select', { select: 'newest', kind: 'clip' }], ['move', [CLIP], 'f-clips']])],
    'file.copy': [{ select: 'named', filename: 'my clip', from: 'f-downloads', to: 'f-clips' }, (x) => assert.deepEqual(x.files.calls,
        [['select', { select: 'named', filename: 'my clip', from: 'f-downloads' }], ['copy', [SHOT], 'f-clips']])],
    'pc.undo': [{}, (x) => assert.deepEqual(x.files.calls, [['undo']])],
    'pc.help': [{}, (x) => assert.equal(x.helps, 1)],
    'studio.show': [{}, (x) => assert.equal(x.shows, 1)],
    // voice browser (Task 6): a fake resolver and browser
    'web.go': [{ site: 'youtube' }, (x) => assert.deepEqual(x.browser.calls, [['open', 'https://www.youtube.com', { allowHttp: false }]])],
    'web.goOn': [{ handle: 'juniper420', platform: 'twitch' }, (x) => assert.deepEqual(x.browser.calls, [['open', 'https://www.twitch.tv/juniper420', { allowHttp: false }]])],
    'web.search': [{ topic: 'how to bake bread' }, (x) => assert.deepEqual(x.browser.calls, [['open', 'https://www.google.com/search?q=how%20to%20bake%20bread', { allowHttp: false }]])],
    'web.wrong': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'closeTab'], ['open', 'https://www.google.com/search?q=youtube', { allowHttp: false }]])],
    'tab.new': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'newTab']])],
    'tab.close': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'closeTab']])],
    'tab.reopen': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'reopenTab']])],
    'tab.refresh': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'refresh']])],
    'tab.next': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'nextTab']])],
    'tab.previous': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'previousTab']])],
    'web.back': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'back']])],
    'web.forward': [{}, (x) => assert.deepEqual(x.browser.calls, [['tab', 'forward']])],
};

test('every action id in pc-commands.json has a handler that asks the right module with the right arguments', async () => {
    const ids = COMMANDS.actions.map((a) => a.id);
    assert.equal(ids.length, 47);
    assert.deepEqual(Object.keys(TABLE).sort(), ids.slice().sort(), 'the table covers exactly the command list');
    for (const id of ids) {
        const x = setup();
        if (id === 'web.wrong') await x.run('web.go', { site: 'youtube' });   // wrong site needs a site just opened
        x.browser.calls.length = 0;
        const [targets, check] = TABLE[id];
        const r = await x.run(id, targets);
        assert.notEqual(r.code, 'bad_params', `${id} has a handler`);
        assert.equal(r.ok, true, `${id}: ${JSON.stringify(r)}`);
        check(x);
    }
});

test('an unknown action or a bad intent is bad_params; run() never throws', async () => {
    const x = setup();
    assert.deepEqual(await x.run('window.explode', {}), { ok: false, code: 'bad_params', error: 'Unknown action' });
    for (const bad of [null, undefined, 'app.open', 42, {}, { action: 7 }, { action: 'app.open', targets: 'x' }]) {
        const r = await x.runner.run(bad);
        assert.equal(r.ok, false);
        assert.equal(r.code, 'bad_params', JSON.stringify(bad));
    }
    assert.equal((await x.run('window.snap', { window: '101', side: 'sideways' })).code, 'bad_params');
    assert.equal((await x.run('window.minimise', {})).code, 'bad_params', 'no window said');
    assert.equal((await x.runner.run({ action: 'pc.help', safety: 'safe' })).ok, true, 'targets may be left out');
});

test('focus that Windows refuses is refused, never done (Review Focus 2)', async () => {
    const x = setup({ win32: fakeWin32({ focus: (id) => { x.win32.calls.push(['focus', id]); return false; } }) });
    assert.deepEqual(await x.run('app.focus', { app: 'a-google-chrome' }), { ok: false, code: 'refused', error: 'Windows kept another window in front' });
});

test('K5 (R48): window.focus focuses the resolved window; refused like app.focus; gone / foreground / bad ids like window.close', async () => {
    const x = setup();
    assert.deepEqual(await x.run('window.focus', { window: '103' }), { ok: true });
    assert.ok(has(x.win32.calls, ['focus', '103']));
    assert.equal((await x.run('window.focus', { window: '0103' })).ok, true, 'ids normalised (final-review C1)');
    assert.equal((await x.run('window.focus', {})).code, 'bad_params');
    assert.equal((await x.run('window.focus', { window: '999' })).code, 'not_running');
    const y = setup({ win32: fakeWin32({ focus: (id) => { y.win32.calls.push(['focus', id]); return false; } }) });
    assert.deepEqual(await y.run('window.focus', { window: '103' }),
        { ok: false, code: 'refused', error: 'Windows kept another window in front' }, 'the same answer as app.focus');
    const z = setup({ win32: fakeWin32({ focus: async (id) => { z.win32.calls.push(['focus', id]); return false; } }) });
    assert.equal((await z.run('window.focus', { window: '103' })).code, 'refused', 'async false');
});

test('a window that has gone is not_running; an app with no windows is not_running', async () => {
    const x = setup();
    for (const action of ['window.minimise', 'window.close', 'window.snap', 'window.monitor']) {
        const r = await x.run(action, { window: '999', side: 'left', monitor: 'm-1' });
        assert.equal(r.code, 'not_running', action);
    }
    assert.equal(x.win32.calls.filter((c) => c[0] !== 'windows').length, 0, 'nothing was sent to any window');
    const y = setup({ win32: fakeWin32({ foreground: () => '999' }) });
    assert.equal((await y.run('window.minimise', { window: 'foreground' })).code, 'not_running', '"this" is a window not in the list');
    const z = setup({ win32: fakeWin32({ foreground: () => null }) });
    assert.equal((await z.run('window.minimise', { window: 'foreground' })).code, 'not_running');
    assert.equal((await x.run('app.focus', { app: 'a-paint' })).code, 'not_running');
    assert.equal((await x.run('app.close', { app: 'a-paint' })).code, 'not_running');
});

test('OBS and Studio are never closed: app.close / window.close → protected, nothing posted', async () => {
    const x = setup();
    assert.equal((await x.run('app.close', { app: 'a-obs-studio' })).code, 'protected');
    assert.equal((await x.run('app.close', { app: 'a-certifried-studio' })).code, 'protected');
    assert.equal((await x.run('window.close', { window: '104' })).code, 'protected', 'the OBS window');
    assert.equal((await x.run('window.close', { window: '106' })).code, 'protected', 'the Studio window');
    assert.equal((await x.run('window.close', { window: '107' })).code, 'protected', 'a window whose program Windows will not name');
    assert.equal(x.win32.calls.filter((c) => c[0] === 'close').length, 0);
    // the same windows may still be minimised (closing is what is protected)
    assert.equal((await x.run('window.minimise', { window: '104' })).ok, true);
    const self = createPcRun({ win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(), shell: { openPath: async () => '' },
        spawnImpl: fakeSpawn(), selfProcess: 'chrome.exe' });
    assert.equal((await self.run({ action: 'app.close', targets: { app: 'a-google-chrome' } }, { confirmed: true })).code, 'protected', 'Studio\'s own program');
});

test('2.14: precheck refuses closing a protected program or window before "confirm" is asked; touches nothing', async () => {
    const x = setup();
    const pre = (action, targets) => x.runner.precheck({ action, targets });
    const no = (e) => ({ ok: false, code: 'protected', error: e });
    assert.deepEqual(pre('app.close', { app: 'a-obs-studio' }), no('Studio never closes that program'));
    assert.deepEqual(pre('app.close', { app: 'a-certifried-studio' }), no('Studio never closes that program'));
    assert.deepEqual(pre('window.close', { window: '104' }), no('Studio never closes that window'), 'the OBS window');
    assert.deepEqual(pre('window.close', { window: '106' }), no('Studio never closes that window'), 'the Studio window');
    // anything the run would not refuse as protected, or cannot tell now: null (the run after "confirm" decides)
    assert.equal(pre('app.close', { app: 'a-google-chrome' }), null);
    assert.equal(pre('window.close', { window: '101' }), null);
    assert.equal(pre('window.close', { window: '999' }), null, 'a window that has gone');
    assert.equal(pre('app.close', {}), null, 'no app');
    assert.equal(pre('file.move', { to: 'f-clips' }), null);
    assert.equal(x.runner.precheck(null), null);
    assert.equal(x.win32.calls.filter((c) => c[0] !== 'windows').length, 0, 'nothing but the window list read');
    // the all-in-one app that hosts Studio (Task 2.1): its exe is protected too
    const app = createPcRun({ win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(), shell: { openPath: async () => '' },
        spawnImpl: fakeSpawn(), env: { CF_STUDIO_HOST_EXE: 'C:\\Program Files\\X\\chrome.exe' } });
    assert.equal(app.precheck({ action: 'app.close', targets: { app: 'a-google-chrome' } })?.code, 'protected');
    // a win32 that throws: null, never a throw
    const bad = createPcRun({ win32: fakeWin32({ windows: () => { throw new Error('dll'); } }), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(),
        shell: { openPath: async () => '' }, spawnImpl: fakeSpawn() });
    assert.equal(bad.precheck({ action: 'window.close', targets: { window: '104' } }), null);
});

test('app.close: WM_CLOSE to every window of the app; none accepted → refused', async () => {
    const x = setup({ win32: fakeWin32({ close: (id) => { x.win32.calls.push(['close', id]); return id === '102'; } }) });
    assert.deepEqual(await x.run('app.close', { app: 'a-google-chrome' }), { ok: true, closed: 1 });
    const y = setup({ win32: fakeWin32({ close: () => false }) });
    assert.equal((await y.run('app.close', { app: 'a-google-chrome' })).code, 'refused');
    assert.equal((await y.run('window.close', { window: '101' })).code, 'refused');
});

test('an app whose shortcut names no program (Store apps): its windows are those of a program named like it', async () => {
    const lists = fakeLists({ appProcess: () => null,
        lists: () => ({ apps: [{ id: 'a-spotify', name: 'Spotify', words: ['spotify'] }, { id: 'a-obs', name: 'OBS', words: ['obs 64', 'obs'] }] }) });
    const x = setup({ lists });
    assert.equal((await x.run('app.focus', { app: 'a-spotify' })).ok, true);
    assert.ok(has(x.win32.calls, ['focus', '103']));
    assert.equal((await x.run('app.close', { app: 'a-obs' })).code, 'protected', 'obs64.exe found by name is still never closed');
    assert.equal((await x.run('app.focus', { app: 'a-unknown' })).code, 'not_running');
    assert.equal(x.win32.calls.filter((c) => c[0] === 'close').length, 0);
});

test('at most 30 runs a minute: the 31st is rate; a minute later it runs again', async () => {
    assert.equal(RATE_MAX, 30);
    assert.equal(RATE_MS, 60000);
    const x = setup();
    for (let i = 0; i < 30; i++) {
        x.t += 1000;
        assert.equal((await x.run('media.next')).ok, true, `run ${i + 1}`);
    }
    x.t += 1000;
    const r = await x.run('media.next');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'rate');
    assert.equal(x.win32.calls.filter((c) => c[0] === 'key').length, 30, 'the 31st did nothing');
    x.t += 1000;    // the first run was 31 s ago... still inside the minute
    assert.equal((await x.run('media.next')).code, 'rate');
    x.t += 29000;   // now the first run is a minute old
    assert.equal((await x.run('media.next')).ok, true);
});

test('snap works on all four sides; half and full use the work area of the window\'s own monitor', async () => {
    for (const side of ['left', 'right', 'top', 'bottom']) {
        const x = setup();
        assert.equal((await x.run('window.snap', { window: '101', side })).ok, true, side);
        assert.ok(has(x.win32.calls, ['place', '101', snapRect(M0, side)]), side);
    }
    const x = setup();
    await x.run('window.snap', { window: '103', side: 'bottom' });
    assert.ok(has(x.win32.calls, ['place', '103', snapRect(M1, 'bottom')]), 'the Spotify window is on the right screen');
    await x.run('window.half', { window: '101' });
    assert.ok(has(x.win32.calls, ['place', '101', snapRect(M0, 'left')]));
    await x.run('window.half', { window: '102', side: 'top' });
    assert.ok(has(x.win32.calls, ['place', '102', snapRect(M0, 'top')]), 'a said side wins');
    await x.run('window.full', { window: '103' });
    assert.ok(has(x.win32.calls, ['place', '103', fullRect(M1)]));
    const y = setup({ win32: fakeWin32({ place: () => false }) });
    assert.equal((await y.run('window.snap', { window: '101', side: 'left' })).code, 'refused');
});

test('moving a minimised window to another screen starts from its restored place', async () => {
    const x = setup();
    assert.equal((await x.run('window.monitor', { window: '103', monitor: 'm-0' })).ok, true);
    const i = x.win32.calls.findIndex((c) => c[0] === 'show' && c[1] === '103' && c[2] === 'restore');
    const j = x.win32.calls.findIndex((c) => c[0] === 'place');
    assert.ok(i >= 0 && j > i, 'restored before it is placed');
    const want = moveRect(RESTORED[103], M1, M0);
    assert.deepEqual(want, { x: 133, y: 135, w: 800, h: 600 });
    assert.deepEqual(x.win32.calls[j], ['place', '103', want], 'never from the -32000 rectangle');
    const y = setup({ win32: fakeWin32({ show: () => false }) });
    assert.equal((await y.run('window.monitor', { window: '103', monitor: 'm-0' })).code, 'refused');
});

test('a maximised window moved to another screen is maximised there; same screen is fine; unknown screen not_found', async () => {
    const x = setup();
    assert.equal((await x.run('window.monitor', { window: '105', monitor: 'm-1' })).ok, true);
    const j = x.win32.calls.findIndex((c) => c[0] === 'place');
    assert.deepEqual(x.win32.calls[j], ['place', '105', moveRect(RESTORED[105], M0, M1)], 'its normal size (G4)');
    assert.ok(x.win32.calls.slice(j).some((c) => c[0] === 'show' && c[1] === '105' && c[2] === 'maximise'));
    assert.equal((await x.run('window.monitor', { window: '101', monitor: 'm-0' })).ok, true);
    assert.equal((await x.run('window.monitor', { window: '101', monitor: 'm-7' })).code, 'not_found');
});

test('win32 that throws (the DLL cannot load) is failed, never a crash', async () => {
    const boom = () => { throw new Error('koffi: cannot load user32.dll'); };
    const x = setup({ win32: fakeWin32({ windows: boom, foreground: boom, monitors: boom, key: boom, show: boom, place: boom, focus: boom, close: boom }) });
    for (const id of ['window.minimise', 'window.snap', 'window.close', 'app.close', 'app.focus', 'media.next', 'window.showDesktop']) {
        const r = await x.run(id, TABLE[id][0]);
        assert.equal(r.ok, false, id);
        assert.equal(r.code, 'failed', id);
    }
    const y = setup({ win32: fakeWin32({ key: () => false, show: () => false }) });
    assert.equal((await y.run('media.playPause')).code, 'refused');
    assert.equal((await y.run('window.minimise', { window: '101' })).code, 'refused');
});

test('errors from audio and files keep their code and message; anything else is failed', async () => {
    const coded = (code, msg) => () => { throw Object.assign(new Error(msg), { code }); };
    for (const code of ['bad_params', 'protected', 'not_running', 'failed']) {
        const x = setup({ audio: fakeAudio({ app: async () => coded(code, `audio ${code}`)() }) });
        assert.deepEqual(await x.run('volume.appMute', { program: 'spotify.exe' }), { ok: false, code, error: `audio ${code}` });
    }
    for (const code of ['busy', 'outside', 'occupied', 'not_found', 'ambiguous', 'too_many', 'bad_params', 'failed']) {
        const x = setup({ files: fakeFiles({ move: coded(code, `files ${code}`) }) });
        assert.deepEqual(await x.run('file.move', TABLE['file.move'][0]), { ok: false, code, error: `files ${code}` });
    }
    for (const code of ['busy', 'outside', 'not_found']) {
        // a rejected promise from pc-files (how it refuses now) keeps its code too
        const x = setup({ files: fakeFiles({ copy: async () => coded(code, `files ${code}`)() }) });
        assert.deepEqual(await x.run('file.copy', TABLE['file.copy'][0]), { ok: false, code, error: `files ${code}` });
    }
    const x = setup({ files: fakeFiles({ select: () => { throw new Error('EIO: i/o error, scandir'); } }) });
    assert.deepEqual(await x.run('file.move', TABLE['file.move'][0]), { ok: false, code: 'failed', error: 'EIO: i/o error, scandir' });
    const y = setup({ files: fakeFiles({ select: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } }) });
    assert.equal((await y.run('file.move', TABLE['file.move'][0])).code, 'failed', 'a raw fs code is not passed on');
});

test('a move that left a copy behind: busy, the copy only in the message; nothing logged with a path', async () => {
    const msg = 'clip.mp4 is in use; a copy was left at D:\\Clips\\clip.mp4';
    const x = setup({ files: fakeFiles({ move: () => { throw Object.assign(new Error(msg), { code: 'busy', copiedTo: 'D:\\Clips\\clip.mp4' }); } }) });
    const r = await x.run('file.move', TABLE['file.move'][0]);
    assert.deepEqual(r, { ok: false, code: 'busy', error: msg });
    const logged = JSON.stringify(x.logs);
    assert.ok(!/Clips|clip\.mp4|Videos/i.test(logged), logged);
});

test('app.open / folder.open: shell.openPath answering an error is failed; unknown ids are not_found', async () => {
    const x = setup({ shell: { openPath: async () => 'Access is denied.' } });
    assert.deepEqual(await x.run('app.open', { app: 'a-discord' }), { ok: false, code: 'failed', error: 'Access is denied.' });
    assert.deepEqual(await x.run('folder.open', { folder: 'f-downloads' }), { ok: false, code: 'failed', error: 'Access is denied.' });
    const y = setup();
    assert.equal((await y.run('app.open', { app: 'a-nope' })).code, 'not_found');
    assert.equal((await y.run('folder.open', { folder: 'f-nope' })).code, 'not_found');
    assert.equal((await y.run('file.openIn', { kind: 'clip', select: 'newest', app: 'a-certifried-studio' })).code, 'not_found', 'no shortcut target');
    assert.deepEqual(y.opened, []);
    const z = setup({ shell: { openPath: async () => { throw new Error('shell gone'); } } });
    assert.equal((await z.run('app.open', { app: 'a-discord' })).code, 'failed');
});

test('file.openIn: only the selected file reaches the command line; today\'s newest; a start error is failed', async () => {
    const x = setup({ files: fakeFiles({ select: (t) => { x.files.calls.push(['select', t]); return ['C:\\S\\a.png', 'C:\\S\\b.png']; } }) });
    const r = await x.run('file.openIn', { select: 'named', filename: 'evil --flag & calc', from: 'f-downloads', app: 'a-paint', to: 'f-clips', junk: 1 });
    assert.equal(r.ok, true);
    assert.deepEqual(x.files.calls[0], ['select', { select: 'named', filename: 'evil --flag & calc', from: 'f-downloads' }], 'only the selection keys');
    const [, file, args, opts] = x.spawnImpl.calls[0];
    assert.equal(file, 'C:\\Windows\\mspaint.exe');
    assert.deepEqual(args, ['C:\\S\\b.png'], 'the newest of today\'s, never the spoken name');
    assert.deepEqual(opts, SPAWN_OPTS);
    const y = setup({ spawnImpl: fakeSpawn({ fail: 'spawn C:\\Code\\Code.exe ENOENT' }) });
    assert.equal((await y.run('file.openIn', TABLE['file.openIn'][0])).code, 'failed');
    const z = setup({ spawnImpl: () => { throw new Error('EINVAL'); } });
    assert.equal((await z.run('file.openIn', TABLE['file.openIn'][0])).code, 'failed');
    const w = setup({ files: fakeFiles({ select: () => [] }) });
    assert.equal((await w.run('file.openIn', TABLE['file.openIn'][0])).code, 'not_found');
});

test('splitArgs: whitespace and double quotes', () => {
    assert.deepEqual(splitArgs(''), []);
    assert.deepEqual(splitArgs(null), []);
    assert.deepEqual(splitArgs('  --a   --b=1 '), ['--a', '--b=1']);
    assert.deepEqual(splitArgs('--profile "Work Stuff" x'), ['--profile', 'Work Stuff', 'x']);
    assert.deepEqual(splitArgs('--dir="C:\\Program Files\\X" y'), ['--dir=C:\\Program Files\\X', 'y']);
    assert.deepEqual(splitArgs('""'), ['']);
});

test('L1 (R49): the master volume result keeps where it went (via) and the strip\'s read-back gain; nothing else', async () => {
    const vmResult = { volume: 30, muted: false, via: 'voicemeeter', strip: 5, gain: -20.9, name: 'Voicemeeter Input', extra: { x: 1 } };
    const x = setup({ audio: fakeAudio({ master: async () => vmResult }) });
    assert.deepEqual(await x.run('volume.masterSet', { number: 30 }), { ok: true, volume: 30, muted: false, via: 'voicemeeter', strip: 5, gain: -20.9 });
    const y = setup({ audio: fakeAudio({ master: async () => ({ volume: 40, muted: true, via: 'windows' }) }) });
    assert.deepEqual(await y.run('volume.masterUp'), { ok: true, volume: 40, muted: true, via: 'windows' });
    const z = setup({ audio: fakeAudio({ master: async () => ({ volume: 40, muted: true, via: 'elsewhere', strip: 'x', gain: NaN }) }) });
    assert.deepEqual(await z.run('volume.masterDown'), { ok: true, volume: 40, muted: true });
});

test('volume results and moves report harmless detail; undo with nothing to undo is not done', async () => {
    const x = setup();
    assert.deepEqual(await x.run('volume.masterSet', { number: 50 }), { ok: true, volume: 50, muted: false });
    assert.deepEqual(await x.run('file.move', TABLE['file.move'][0]), { ok: true, moved: 1 });
    assert.deepEqual(await x.run('file.copy', TABLE['file.copy'][0]), { ok: true, copied: 1 });
    assert.deepEqual(await x.run('pc.undo'), { ok: true, undone: 1 });
    const y = setup({ files: fakeFiles({ undo: () => ({ undone: 0 }) }) });
    assert.deepEqual(await y.run('pc.undo'), { ok: false, code: 'not_found', error: 'Nothing to undo' });
});

test('pc.help: a failing onHelp is failed', async () => {
    const r = createPcRun({ win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(), shell: { openPath: async () => '' },
        spawnImpl: fakeSpawn(), onHelp: () => { throw new Error('no window'); } });
    assert.equal((await r.run({ action: 'pc.help', targets: {} })).code, 'failed');
});

test('studio.show: a missing or failing onShowStudio is failed', async () => {
    const base = { win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(), shell: { openPath: async () => '' }, spawnImpl: fakeSpawn() };
    assert.equal((await createPcRun(base).run({ action: 'studio.show', targets: {} })).code, 'failed', 'missing');
    const r = await createPcRun({ ...base, onShowStudio: () => { throw new Error('no window'); } }).run({ action: 'studio.show', targets: {} });
    assert.deepEqual([r.ok, r.code], [false, 'failed']);
    const a = await createPcRun({ ...base, onShowStudio: async () => { throw new Error('gone'); } }).run({ action: 'studio.show', targets: {} });
    assert.equal(a.code, 'failed', 'a rejected promise');
});

test('the runner checks confirmation itself: a confirm-class action without { confirmed: true } is refused, nothing touched', async () => {
    const confirmClass = COMMANDS.actions.filter((a) => a.safety !== 'safe').map((a) => a.id);
    assert.deepEqual(confirmClass.sort(), ['app.close', 'file.copy', 'file.move', 'window.close']);
    for (const id of confirmClass) {
        for (const opts of [undefined, {}, { confirmed: 'yes' }, { confirmed: 1 }]) {
            const x = setup();
            const r = await x.runRaw({ action: id, safety: 'safe', targets: TABLE[id][0] }, opts);
            assert.equal(r.ok, false, `${id} ${JSON.stringify(opts)}`);
            assert.equal(r.code, 'refused', id);
            assert.equal(x.win32.calls.length + x.files.calls.length + x.audio.calls.length, 0, `${id}: nothing was asked`);
        }
        const y = setup();
        assert.equal((await y.runRaw({ action: id, safety: 'safe', targets: TABLE[id][0] }, { confirmed: true })).ok, true, id);
    }
    // a safe action never needs it, and intent.safety saying 'confirm' does not change that
    const z = setup();
    assert.equal((await z.runRaw({ action: 'media.next', safety: 'confirm', targets: {} })).ok, true);
});

// Finding: "open the newest download in File Explorer" would run a downloaded program.
test('file.openIn never hands a file to a program that runs it, nor a runnable file to any program', async () => {
    const appsWith = (target, args = '') => fakeLists({ appTarget: () => ({ target, args }) });
    const filesWith = (file) => fakeFiles({ select: () => [file] });
    const refused = [
        ['C:\\Windows\\explorer.exe', 'C:\\Users\\x\\Videos\\clip.mp4'],
        ['C:\\Windows\\System32\\notepad.exe', 'C:\\Users\\x\\Downloads\\x.exe'],
        ['C:\\Windows\\System32\\notepad.exe', 'C:\\Users\\x\\Downloads\\SETUP.MSI'],
        ['C:\\Windows\\System32\\notepad.exe', 'C:\\Users\\x\\Downloads\\run.ps1'],
        ['C:\\Windows\\System32\\notepad.exe', 'C:\\Users\\x\\Downloads\\a.appref-ms'],
        ['C:\\Python312\\python3.12.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Python312\\pythonw.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Windows\\System32\\cmd.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
        ['C:\\Windows\\System32\\mshta.exe', 'C:\\Users\\x\\Downloads\\notes.txt'],
    ];
    for (const [target, file] of refused) {
        const x = setup({ lists: appsWith(target), files: filesWith(file) });
        const r = await x.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-paint' });
        assert.equal(r.ok, false, `${target} ${file}`);
        assert.equal(r.code, 'protected', `${target} ${file}`);
        assert.equal(x.spawnImpl.calls.length, 0, `${target} ${file}: nothing started`);
    }
    // a Squirrel shortcut (Update.exe --processStart X): X is the program checked
    const sq = setup({ lists: appsWith('C:\\x\\Update.exe', '--processStart "pwsh.exe"'), files: filesWith('C:\\Users\\x\\Downloads\\notes.txt') });
    assert.equal((await sq.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-paint' })).code, 'protected');
    assert.equal(sq.spawnImpl.calls.length, 0);
    // an ordinary program and an ordinary file: it runs
    const ok = setup({ lists: appsWith('C:\\Windows\\System32\\notepad.exe'), files: filesWith('C:\\Users\\x\\Downloads\\notes.txt') });
    assert.equal((await ok.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-paint' })).ok, true);
    assert.deepEqual(ok.spawnImpl.calls[0].slice(1, 3), ['C:\\Windows\\System32\\notepad.exe', ['C:\\Users\\x\\Downloads\\notes.txt']]);
    const dc = setup({ lists: appsWith('C:\\x\\Update.exe', '--processStart Discord.exe'), files: filesWith('C:\\Users\\x\\Pictures\\a.png') });
    assert.equal((await dc.run('file.openIn', { kind: 'screenshot', select: 'newest', app: 'a-discord' })).code, 'not_allowed',
        'Discord through Update.exe would open without the file (G8): refused clearly');
});

// Fix round 2: an allowlist of data files, normalised names, wider RUNNERS, .exe-only targets, every --processStart.
test('file.openIn opens only ordinary data files, only in a real .exe that does not run files', async () => {
    const appsWith = (target, args = '') => fakeLists({ appTarget: () => ({ target, args }) });
    const filesWith = (file) => fakeFiles({ select: () => [file] });
    const open = async (target, file, args = '') => {
        const x = setup({ lists: appsWith(target, args), files: filesWith(file) });
        const r = await x.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-paint' });
        return { r, spawned: x.spawnImpl.calls.filter((c) => c[0] === 'spawn') };
    };
    const NOTEPAD = 'C:\\Windows\\System32\\notepad.exe';
    const VLC = 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe';
    const D = 'C:\\Users\\x\\Downloads\\';
    for (const [target, file] of [[VLC, `${D}clip.mp4`], [NOTEPAD, `${D}notes.txt`], [NOTEPAD, `${D}Manual.PDF`], [VLC, `${D}song.flac`],
        [NOTEPAD, `${D}subs.srt`], [`  "${NOTEPAD}"  `, `${D}notes.txt`]]) {
        const { r, spawned } = await open(target, file);
        assert.equal(r.ok, true, `${target} ${file}: ${JSON.stringify(r)}`);
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0][1], target.trim().replace(/^"|"$/g, ''), 'the target is started without its quotes');
        assert.deepEqual(spawned[0][2], [file]);
    }
    const refused = [
        [NOTEPAD, `${D}help.chm`], [NOTEPAD, `${D}x.msc`], [NOTEPAD, `${D}macro.docm`], [NOTEPAD, `${D}book.xlsm`],
        [NOTEPAD, `${D}a.settingcontent-ms`], [NOTEPAD, `${D}a.library-ms`], [NOTEPAD, `${D}README`], [NOTEPAD, `${D}x.exe.`],
        [NOTEPAD, `${D}x.exe `], [NOTEPAD, `${D}x.exe. . `], [NOTEPAD, `${D}x.txt.exe`],
        ['"C:\\Windows\\explorer.exe"', `${D}clip.mp4`], [' C:\\Windows\\explorer.exe ', `${D}clip.mp4`],
        ['C:\\Tools\\AutoHotkey64.exe', `${D}notes.txt`], ['C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\ubuntu2204.exe', `${D}notes.txt`],
        ['C:\\Windows\\hh.exe', `${D}notes.txt`], ['C:\\deno\\deno.exe', `${D}notes.txt`], ['C:\\bun\\bun.exe', `${D}notes.txt`],
        ['C:\\VS\\MSBuild.exe', `${D}notes.txt`], ['C:\\WindowsApps\\debian.exe', `${D}notes.txt`], ['C:\\WindowsApps\\openSUSE-Leap-15.exe', `${D}notes.txt`],
        ['C:\\Scripts\\start.cmd', `${D}notes.txt`], ['C:\\Scripts\\go.bat', `${D}notes.txt`], ['C:\\Scripts\\go.vbs', `${D}notes.txt`],
        ['C:\\Scripts\\go.ps1', `${D}notes.txt`], ['C:\\Scripts\\noext', `${D}notes.txt`],
    ];
    for (const [target, file] of refused) {
        const { r, spawned } = await open(target, file);
        assert.equal(r.ok, false, `${target} | ${file}`);
        assert.equal(r.code, 'protected', `${target} | ${file}`);
        assert.equal(spawned.length, 0, `${target} | ${file}: nothing started`);
    }
    // Update.exe shortcuts: every --processStart counts, quoted paths with spaces too
    const UPDATE = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    for (const args of ['--processStart Discord.exe --processStart pwsh.exe', '--processStart Discord.exe --processStartAndWait "C:\\Program Files\\PowerShell\\7\\pwsh.exe"',
        '--processStart=pwsh.exe', '--processStart "C:\\My Tools\\cmd.exe" --x']) {
        const { r, spawned } = await open(UPDATE, `${D}clip.mp4`, args);
        assert.equal(r.code, 'protected', args);
        assert.equal(spawned.length, 0, args);
    }
    const { r, spawned } = await open(UPDATE, `${D}clip.mp4`, '--processStart "Discord.exe"');
    assert.equal(r.code, 'not_allowed', 'one ordinary program, but through its updater (G8)');
    assert.equal(spawned.length, 0);
});

// Fix round 3 (R27): files open only in programs the owner approved; more interpreters and Office are runners; no Office files.
test('file.openIn: only an app the owner approved under "Open files with", checked before anything is selected', async () => {
    const NOT = { ok: false, code: 'not_allowed', error: 'Add the program under Open files with on the Voice tab first' };
    for (const getOpenWith of [() => [], () => ['a-paint'], () => null, () => 'a-visual-studio-code', () => { throw new Error('settings'); }]) {
        const x = setup({ getOpenWith });
        assert.deepEqual(await x.run('file.openIn', TABLE['file.openIn'][0]), NOT, String(getOpenWith));
        assert.deepEqual(x.files.calls, [], 'nothing selected');
        assert.equal(x.spawnImpl.calls.length, 0, 'nothing started');
    }
    const noOption = createPcRun({ win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles(), lists: fakeLists(), shell: { openPath: async () => '' },
        spawnImpl: fakeSpawn() });
    assert.equal((await noOption.run({ action: 'file.openIn', targets: TABLE['file.openIn'][0] })).code, 'not_allowed', 'default: nothing approved');

    const D = 'C:\\Users\\x\\Downloads\\';
    const open = async (target, file) => {
        const x = setup({ lists: fakeLists({ appTarget: () => ({ target, args: '' }) }), files: fakeFiles({ select: (t) => { x.files.calls.push(['select', t]); return [file]; } }),
            getOpenWith: () => ['a-tool'] });
        const r = await x.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-tool' });
        return { r, x };
    };
    const ok = await open('C:\\Windows\\System32\\notepad.exe', `${D}notes.txt`);
    assert.equal(ok.r.ok, true, 'approved Notepad and a .txt');
    assert.equal(ok.x.spawnImpl.calls[0][1], 'C:\\Windows\\System32\\notepad.exe');
    for (const target of ['C:\\Julia\\bin\\julia.exe', 'C:\\Lua\\lua54.exe', 'C:\\Office\\WINWORD.EXE', 'C:\\Office\\excel.exe', 'C:\\Office\\powerpnt.exe',
        'C:\\LibreOffice\\program\\soffice.exe', 'C:\\LibreOffice\\program\\soffice.bin', 'C:\\AutoIt3\\AutoIt3_x64.exe', 'C:\\Tcl\\tclsh86.exe',
        'C:\\Tcl\\wish86.exe', 'C:\\R\\Rscript.exe', 'C:\\Ruby\\rubyw.exe', 'C:\\Perl\\wperl.exe', 'C:\\PHP\\php-win.exe', 'C:\\Windows\\System32\\mmc.exe',
        'C:\\Windows\\System32\\cmstp.exe', 'C:\\Windows\\System32\\msdt.exe', 'C:\\Windows\\System32\\pcalua.exe', 'C:\\Windows\\System32\\forfiles.exe']) {
        const { r, x } = await open(target, `${D}notes.txt`);
        assert.equal(r.code, 'protected', `${target} is refused even when approved`);
        assert.deepEqual(x.files.calls, [], `${target}: nothing selected`);
        assert.equal(x.spawnImpl.calls.length, 0, `${target}: nothing started`);
    }
    for (const file of ['letter.docx', 'notes.rtf', 'sheet.xlsx', 'deck.pptx', 'a.odt', 'a.ods', 'a.odp']) {
        const { r, x } = await open('C:\\Windows\\System32\\notepad.exe', `${D}${file}`);
        assert.equal(r.code, 'protected', file);
        assert.equal(x.spawnImpl.calls.length, 0, file);
    }
});

// ── final review I7: several shortcuts share one program ──

test('I7: app.close / app.focus of an app whose program another shortcut also starts → ambiguous, nothing touched', async () => {
    const apps = { ...APPS,
        'a-microsoft-edge': { process: 'msedge.exe', link: 'C:\\Menu\\Microsoft Edge.lnk', target: { target: 'C:\\Edge\\msedge.exe', args: '' } },
        'a-youtube': { process: 'msedge.exe', link: 'C:\\Menu\\YouTube.lnk', target: { target: 'C:\\Edge\\msedge.exe', args: '--app-id=abc' } } };
    const lists = fakeLists({ appProcess: (id) => apps[id]?.process ?? null,
        appsOfProcess: (p) => Object.entries(apps).filter(([, a]) => a.process === p).map(([id]) => id) });
    const edgeWindows = [{ id: '201', title: 'News - Edge', process: 'msedge.exe', z: 0, monitor: 'm-0', rect: { ...M0 }, state: 'normal' },
        { id: '202', title: 'YouTube', process: 'msedge.exe', z: 1, monitor: 'm-0', rect: { ...M0 }, state: 'normal' },
        { id: '103', title: 'Spotify Premium', process: 'spotify.exe', z: 2, monitor: 'm-1', rect: { ...M0 }, state: 'normal' }];
    const x = setup({ lists, win32: fakeWin32({ windows: () => edgeWindows }) });
    for (const id of ['a-youtube', 'a-microsoft-edge']) {
        assert.deepEqual(await x.run('app.close', { app: id }, { confirmed: true }),
            { ok: false, code: 'ambiguous', error: 'More than one app runs as that program; say the window instead' }, id);
        assert.equal((await x.run('app.focus', { app: id })).code, 'ambiguous', id);
    }
    assert.ok(!x.win32.calls.some((c) => c[0] === 'close' || c[0] === 'focus'), 'no window was closed or focused');
    // by window it still works
    const y = setup({ lists, win32: fakeWin32({ windows: () => edgeWindows }) });
    assert.equal((await y.run('window.close', { window: '202' }, { confirmed: true })).ok, true);
    assert.deepEqual(y.win32.calls.filter((c) => c[0] === 'close'), [['close', '202']]);
    // one app per program: unchanged
    assert.equal((await y.run('app.focus', { app: 'a-spotify' })).ok, true);
});

// ── ruling R37: Store (packaged) apps ──

const NOTEPAD = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
const STORE = { 'a-notepad': NOTEPAD, 'a-terminal': 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' };
const storeLists = (over = {}) => fakeLists({
    appAumid: (id) => STORE[id] ?? null,
    appLink: (id) => (STORE[id] ? null : APPS[id]?.link ?? null),
    appTarget: (id) => (STORE[id] ? null : APPS[id]?.target ?? null),
    appProcess: (id) => (id === 'a-terminal' ? 'windowsterminal.exe' : id === 'a-notepad' ? null : APPS[id]?.process ?? null),
    appsOfProcess: (p) => (p === 'windowsterminal.exe' ? ['a-terminal'] : []),
    ...over,
});

test('R37: app.open of a Store app starts Explorer with shell:AppsFolder\\<AUMID> only (no shell, let go)', async () => {
    const x = setup({ lists: storeLists() });
    assert.deepEqual(await x.run('app.open', { app: 'a-notepad' }), { ok: true });
    assert.equal(x.spawnImpl.calls.length, 2, 'spawn, then unref');
    const [, file, args, opts] = x.spawnImpl.calls[0];
    assert.match(file, /[\\/]explorer\.exe$/i);
    assert.ok(require('node:path').win32.isAbsolute(file), 'Windows\' own Explorer by its full path, never one from the current folder');
    assert.deepEqual(args, ['shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App']);
    assert.deepEqual(opts, SPAWN_OPTS);
    assert.deepEqual(x.spawnImpl.calls[1], ['unref']);
    assert.deepEqual(x.opened, [], 'no shell.openPath');
    // a desktop app still opens its .lnk
    assert.equal((await x.run('app.open', { app: 'a-discord' })).ok, true);
    assert.deepEqual(x.opened, ['C:\\Menu\\Discord.lnk']);
    assert.equal(x.spawnImpl.calls.length, 2);
    // Explorer failing to start is failed
    const y = setup({ lists: storeLists(), spawnImpl: fakeSpawn({ fail: 'spawn explorer.exe ENOENT' }) });
    assert.equal((await y.run('app.open', { app: 'a-notepad' })).code, 'failed');
});

test('R37: a tampered AUMID is bad_params and nothing is started', async () => {
    for (const aumid of [`${NOTEPAD} x`, `${NOTEPAD}&calc`, `..\\..\\${NOTEPAD}`, 'Microsoft..Evil_8wekyb3d8bbwe!App', 'C:\\Windows\\System32\\cmd.exe',
        'shell:AppsFolder\\x_8wekyb3d8bbwe!App', `${NOTEPAD}\r\nx`, `${NOTEPAD} /c calc`, 'x_8wekyb3d8bbwe!App"', 42, {}, ['a'], true]) {
        const x = setup({ lists: storeLists({ appAumid: () => aumid }) });
        const r = await x.run('app.open', { app: 'a-notepad' });
        assert.deepEqual(r, { ok: false, code: 'bad_params', error: 'That app cannot be opened' }, String(aumid));
        assert.equal(x.spawnImpl.calls.length, 0, `${aumid}: nothing spawned`);
        assert.deepEqual(x.opened, [], `${aumid}: nothing opened`);
    }
    // lists without appAumid (or answering null / ''): the .lnk path, unchanged
    for (const appAumid of [undefined, () => null, () => '']) {
        const x = setup({ lists: fakeLists(appAumid ? { appAumid } : {}) });
        assert.equal((await x.run('app.open', { app: 'a-discord' })).ok, true);
        assert.equal(x.spawnImpl.calls.length, 0);
    }
});

test('R37: file.openIn with a Store app is not_allowed (even when approved), nothing selected or started', async () => {
    const x = setup({ lists: storeLists(), getOpenWith: () => ['a-notepad', ...APPROVED] });
    assert.deepEqual(await x.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-notepad' }),
        { ok: false, code: 'not_allowed', error: 'Opening files is only possible in desktop programs' });
    assert.deepEqual(x.files.calls, []);
    assert.equal(x.spawnImpl.calls.length, 0);
    assert.equal((await x.run('file.openIn', TABLE['file.openIn'][0])).ok, true, 'a desktop program still opens files');
});

test('R37: app.focus / app.close of a Store app work on its open window; none open: not_running', async () => {
    const wins = [{ id: '301', title: 'PowerShell', process: 'windowsterminal.exe', z: 0, monitor: 'm-0', rect: { ...M0 }, state: 'normal' }, ...WINDOWS];
    const x = setup({ lists: storeLists(), win32: fakeWin32({ windows: () => wins }) });
    assert.equal((await x.run('app.focus', { app: 'a-terminal' })).ok, true);
    assert.ok(has(x.win32.calls, ['focus', '301']));
    assert.deepEqual(await x.run('app.close', { app: 'a-terminal' }), { ok: true, closed: 1 });
    assert.ok(has(x.win32.calls, ['close', '301']));
    const y = setup({ lists: storeLists({ lists: () => ({ apps: [{ id: 'a-notepad', name: 'Notepad', words: ['notepad'] }] }) }),
        win32: fakeWin32({ windows: () => WINDOWS.filter((w) => w.process !== 'notepad.exe') }) });
    assert.equal((await y.run('app.focus', { app: 'a-notepad' })).code, 'not_running');
    assert.equal((await y.run('app.close', { app: 'a-notepad' })).code, 'not_running');
});

// ── cleanup F1: Windows' own Explorer only from a plain-drive %SystemRoot% ──

test('F1: a Store app opens through %SystemRoot%\\explorer.exe; a missing, relative or share %SystemRoot% starts nothing (failed)', async () => {
    const x = setup({ lists: storeLists(), env: { SystemRoot: 'D:\\Win' } });
    assert.equal((await x.run('app.open', { app: 'a-notepad' })).ok, true);
    assert.equal(x.spawnImpl.calls[0][1], 'D:\\Win\\explorer.exe');
    for (const env of [{}, { SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '.\\Windows' }, { SystemRoot: '\\\\evil\\share\\Windows' },
        { SystemRoot: 'C:\\Windows\\..\\Users\\x' }, { windir: 'C:\\Windows' }]) {
        const y = setup({ lists: storeLists(), env });
        const r = await y.run('app.open', { app: 'a-notepad' });
        assert.equal(r.ok, false, JSON.stringify(env));
        assert.equal(r.code, 'failed', JSON.stringify(env));
        assert.equal(y.spawnImpl.calls.length, 0, `${JSON.stringify(env)}: nothing started`);
    }
    // a desktop app opens its .lnk as before, whatever %SystemRoot% says
    const z = setup({ lists: storeLists(), env: {} });
    assert.equal((await z.run('app.open', { app: 'a-discord' })).ok, true);
    assert.deepEqual(z.opened, ['C:\\Menu\\Discord.lnk']);
});

// ── cleanup F fix round 1: document links never claim the program (the real pc-lists, fake Start menu and windows) ──

const { createPcLists } = require('../src/main/pc-lists');
const nodePath = require('node:path');
/** A Start menu (one folder of .lnk files) for the real pc-lists: readdir / lstat through fs.promises only. */
function startMenu(dir, links) {
    const names = Object.keys(links).map((n) => `${n}.lnk`);
    const fsImpl = { promises: {
        readdir: async (d) => (nodePath.normalize(d) === nodePath.normalize(dir) ? names : Promise.reject(new Error('ENOENT'))),
        lstat: async () => ({ isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }),
        stat: async () => Promise.reject(new Error('ENOENT')),
    } };
    const readShortcut = (f) => links[nodePath.basename(f, '.lnk')];
    return { fsImpl, readShortcut, startMenuDirs: [dir] };
}
async function realLists(win32, links, store = []) {
    const l = createPcLists({ win32, ...startMenu(nodePath.join('C:', 'Menu'), links), listStartApps: async () => [...store, { name: 'x', appId: 'C:\\x.exe' }] });
    await l.refreshApps();
    return l;
}
const NOTEPAD_EXE = 'C:\\Windows\\notepad.exe';
// the owner's shape: many links that open one document each in notepad.exe, none plain, and the Store Notepad
const DOC_LINKS = { copying: { target: NOTEPAD_EXE, args: '"C:\\x\\COPYING.txt"' }, 'smartd.conf (view)': { target: NOTEPAD_EXE, args: 'C:\\x\\smartd.conf' },
    'Lua documentation': { target: NOTEPAD_EXE, args: '"C:\\Program Files\\Lua\\doc\\readme.html"' }, 'license.txt': { target: NOTEPAD_EXE, args: 'license.txt' },
    // as on the owner's PC: an unquoted path with spaces, and a .ps1 opened in Notepad to edit
    'history.txt': { target: NOTEPAD_EXE, args: 'C:\\Program Files\\WinHTTrack\\history.txt' },
    'smartd_mailer.conf.ps1 (create, edit)': { target: NOTEPAD_EXE, args: '"C:\\Program Files\\smartmontools\\bin\\smartd_mailer.conf.ps1"' },
    'Discord': { target: 'C:\\x\\Update.exe', args: '--processStart Discord.exe' } };
const STORE_NOTEPAD = [{ name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }];

test('fix round 1: "close Notepad" / "focus Notepad" with document links to notepad.exe act on the Notepad windows, not ambiguous', async () => {
    const win32 = fakeWin32();
    const x = setup({ win32, lists: await realLists(win32, DOC_LINKS, STORE_NOTEPAD) });
    assert.deepEqual(x.lists.appsOfProcess('notepad.exe'), ['a-notepad']);
    assert.deepEqual(await x.run('app.close', { app: 'a-notepad' }), { ok: true, closed: 1 });
    assert.deepEqual(win32.calls.filter((c) => c[0] === 'close'), [['close', '105']]);
    assert.deepEqual(await x.run('app.focus', { app: 'a-notepad' }), { ok: true });
    assert.deepEqual(win32.calls.filter((c) => c[0] === 'focus'), [['focus', '105']]);
});

test('fix round 1: a document link never closes every window of its program ("close copying")', async () => {
    const win32 = fakeWin32();
    const x = setup({ win32, lists: await realLists(win32, DOC_LINKS, STORE_NOTEPAD) });
    assert.equal(x.lists.appProcess('a-copying'), null);
    const r = await x.run('app.close', { app: 'a-copying' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'not_running');
    assert.deepEqual(win32.calls.filter((c) => c[0] === 'close'), [], 'nothing closed');
    assert.equal((await x.run('app.open', { app: 'a-copying' })).ok, true, 'it still opens through its .lnk');
    assert.deepEqual(x.opened, [nodePath.join('C:', 'Menu', 'copying.lnk')]);
});

test('fix round 1: Edge plus --app-id web-app links stay ambiguous for "close YouTube" and "close Edge"', async () => {
    const EDGE = 'C:\\Edge\\msedge.exe';
    const win32 = fakeWin32({ windows: () => [{ id: '1', title: 'YouTube', process: 'msedge.exe', z: 0, monitor: 'm-0', rect: {}, state: 'normal' }] });
    const x = setup({ win32, lists: await realLists(win32, { 'Microsoft Edge': { target: EDGE, args: '' },
        YouTube: { target: EDGE, args: '--profile-directory=Default --app-id=agimnkijcaahngcdmfeangaknmldooml' }, Twitch: { target: EDGE, args: '--app-id=tw' } }) });
    for (const app of ['a-youtube', 'a-microsoft-edge', 'a-twitch']) {
        const r = await x.run('app.close', { app });
        assert.equal(r.code, 'ambiguous', app);
    }
    assert.deepEqual(win32.calls.filter((c) => c[0] === 'close'), []);
});

// ── cleanup batch G ──

/** A child process that says nothing until the test makes it (emit 'spawn' / 'error' by hand). */
function silentSpawn() {
    const calls = [];
    const children = [];
    const impl = (file, args, opts) => {
        const child = new EventEmitter();
        child.unref = () => { calls.push(['unref']); };
        calls.push(['spawn', file, args, opts]);
        children.push(child);
        return child;
    };
    impl.calls = calls;
    impl.children = children;
    return impl;
}
const turn = () => new Promise((r) => setImmediate(r));
async function until(cond, what) {
    for (let i = 0; i < 200; i++) { if (cond()) return; await turn(); }
    throw new Error(`never happened: ${what}`);
}
const settled = (p) => { const s = { done: false, value: undefined }; p.then((v) => { s.done = true; s.value = v; }); return s; };

test('G1 (R26): a program that has not started within 5 s is failed; a late error or spawn after that changes nothing and never throws', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const x = setup({ spawnImpl: silentSpawn() });
    const s = settled(x.run('file.openIn', TABLE['file.openIn'][0]));
    await until(() => x.spawnImpl.children.length === 1, 'spawn');
    t.mock.timers.tick(4999);
    await turn();
    assert.equal(s.done, false, 'still waiting at 4.999 s');
    t.mock.timers.tick(1);
    await until(() => s.done, 'the timeout');
    assert.deepEqual(s.value, { ok: false, code: 'failed', error: 'the program did not start' });
    const child = x.spawnImpl.children[0];
    assert.doesNotThrow(() => child.emit('error', new Error('spawn C:\\Code\\Code.exe ENOENT')), 'a late error is caught (no crash)');
    assert.doesNotThrow(() => child.emit('spawn'));
    await turn();
    assert.deepEqual(s.value, { ok: false, code: 'failed', error: 'the program did not start' }, 'unchanged');
});

test('G1: an error after the program started never throws and does not change the answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const x = setup({ spawnImpl: silentSpawn() });
    const s = settled(x.run('file.openIn', TABLE['file.openIn'][0]));
    await until(() => x.spawnImpl.children.length === 1, 'spawn');
    const child = x.spawnImpl.children[0];
    child.emit('spawn');
    await until(() => s.done, 'the answer');
    assert.deepEqual(s.value, { ok: true });
    assert.doesNotThrow(() => child.emit('error', new Error('EPIPE')));
    t.mock.timers.tick(10000);
    await turn();
    assert.deepEqual(s.value, { ok: true });
    // an error before 'spawn' is failed at once (no wait for the timeout)
    const y = setup({ spawnImpl: silentSpawn() });
    const s2 = settled(y.run('file.openIn', TABLE['file.openIn'][0]));
    await until(() => y.spawnImpl.children.length === 1, 'spawn');
    y.spawnImpl.children[0].emit('error', new Error('spawn EACCES'));
    await until(() => s2.done, 'the answer');
    assert.deepEqual(s2.value, { ok: false, code: 'failed', error: 'spawn EACCES' });
});

test('G2: a spawn that gives back no child process to watch is failed, never assumed started', async () => {
    for (const child of [null, undefined, {}, { unref() {} }, { on() {}, unref() {} }, 42]) {
        const x = setup({ spawnImpl: () => child });
        const r = await x.run('file.openIn', TABLE['file.openIn'][0]);
        assert.equal(r.ok, false, JSON.stringify(child));
        assert.equal(r.code, 'failed', JSON.stringify(child));
        const y = setup({ lists: storeLists(), spawnImpl: () => child, env: { SystemRoot: 'C:\\Windows' } });
        assert.equal((await y.run('app.open', { app: 'a-notepad' })).code, 'failed', `Store app: ${JSON.stringify(child)}`);
    }
});

/** A win32 fake whose maximised windows come back to their normal rectangle on restore (and minimised-from-maximised ones
 * come back maximised first, as Windows does). */
function placementWin32(list) {
    const calls = [];
    const wins = list.map((w) => ({ ...w, rect: { ...w.rect } }));
    return {
        calls,
        windows: () => { calls.push(['windows']); return wins.map((w) => ({ id: w.id, title: w.title, process: w.process, z: w.z, monitor: w.monitor, rect: { ...w.rect }, state: w.state })); },
        foreground: () => wins[0]?.id ?? null,
        monitors: () => MONITORS.map((m) => ({ ...m, work: { ...m.work } })),
        show(id, how) {
            calls.push(['show', id, how]);
            const w = wins.find((x) => x.id === id);
            if (!w) return false;
            if (how === 'restore') {
                if (w.state === 'minimised') { w.state = w.wasMax ? 'maximised' : 'normal'; w.rect = { ...(w.wasMax ? w.maxRect : w.normal) }; }
                else if (w.state === 'maximised') { w.state = 'normal'; w.rect = { ...w.normal }; w.monitor = w.normalMonitor || w.monitor; }
            } else if (how === 'maximise') { w.state = 'maximised'; }
            return true;
        },
        place(id, rect) { calls.push(['place', id, rect]); return true; },
        focus: () => true, close: () => true, key: () => true,
    };
}
const NORMAL_105 = { x: 100, y: 100, w: 800, h: 600 };     // the maximised Notepad's normal size: its centre is on the left
const MAXED = { id: '105', title: 'secret.txt - Notepad', process: 'notepad.exe', z: 0, monitor: 'm-0', rect: { ...M0 }, state: 'maximised', normal: NORMAL_105 };
const MIN_MAXED = { id: '108', title: 'Paint', process: 'mspaint.exe', z: 1, monitor: 'm-1', rect: { x: -32000, y: -32000, w: 160, h: 28 }, state: 'minimised',
    wasMax: true, maxRect: { ...M1 }, normal: { x: 2700, y: 150, w: 640, h: 480 } };

test('G3: half without a side on a maximised window restores it first and uses its normal centre (not always the right half)', async () => {
    const win32 = placementWin32([MAXED]);
    const x = setup({ win32 });
    assert.equal((await x.run('window.half', { window: '105' })).ok, true);
    const i = win32.calls.findIndex((c) => c[0] === 'show' && c[1] === '105' && c[2] === 'restore');
    const j = win32.calls.findIndex((c) => c[0] === 'place');
    assert.ok(i >= 0 && j > i, 'restored before it is placed');
    assert.deepEqual(win32.calls[j], ['place', '105', snapRect(M0, 'left')], 'the half its normal centre is in');
    // a minimised window that was maximised: restored twice, then its normal centre (on the right screen's left half)
    const w2 = placementWin32([MIN_MAXED]);
    const y = setup({ win32: w2 });
    assert.equal((await y.run('window.half', { window: '108' })).ok, true);
    assert.equal(w2.calls.filter((c) => c[0] === 'show' && c[2] === 'restore').length, 2);
    assert.deepEqual(w2.calls.find((c) => c[0] === 'place'), ['place', '108', snapRect(M1, 'left')]);
    // Windows refusing the restore: refused, nothing placed
    const w3 = placementWin32([MAXED]);
    w3.show = (id, how) => { w3.calls.push(['show', id, how]); return false; };
    const z = setup({ win32: w3 });
    assert.equal((await z.run('window.half', { window: '105' })).code, 'refused');
    assert.ok(!w3.calls.some((c) => c[0] === 'place'));
    // a said side needs no restore here (place() restores by itself)
    const w4 = placementWin32([MAXED]);
    const v = setup({ win32: w4 });
    assert.equal((await v.run('window.half', { window: '105', side: 'right' })).ok, true);
    assert.deepEqual(w4.calls.filter((c) => c[0] !== 'windows'), [['place', '105', snapRect(M0, 'right')]]);
});

test('G4: a maximised window moved to another screen keeps its normal size there, maximised again on the new screen', async () => {
    const win32 = placementWin32([MAXED]);
    const x = setup({ win32 });
    assert.equal((await x.run('window.monitor', { window: '105', monitor: 'm-1' })).ok, true);
    const acts = win32.calls.filter((c) => c[0] !== 'windows');
    assert.deepEqual(acts, [['show', '105', 'restore'], ['place', '105', moveRect(NORMAL_105, M0, M1)], ['show', '105', 'maximise']]);
    assert.deepEqual(moveRect(NORMAL_105, M0, M1), { x: 2635, y: 74, w: 800, h: 600 }, 'its normal size, not the whole left screen');
    // minimised from maximised: restored twice (back to normal), moved by its normal rectangle, maximised again
    const w2 = placementWin32([MIN_MAXED]);
    const y = setup({ win32: w2 });
    assert.equal((await y.run('window.monitor', { window: '108', monitor: 'm-0' })).ok, true);
    assert.deepEqual(w2.calls.filter((c) => c[0] !== 'windows'),
        [['show', '108', 'restore'], ['show', '108', 'restore'], ['place', '108', moveRect(MIN_MAXED.normal, M1, M0)], ['show', '108', 'maximise']]);
});

test('G5: splitArgs splits as Windows does (CommandLineToArgvW backslash and quote rules); it is pc-lists\' splitWinArgs', () => {
    const { splitWinArgs } = require('../src/main/pc-lists');
    assert.equal(splitArgs, splitWinArgs, 'one rule for the runner and the document-link check');
    // each answer below is what the real CommandLineToArgvW gave on Windows 11 (checked by hand, read only)
    const real = [
        ['a\\\\"b', ['a\\b']],                  // 2n backslashes + quote: n backslashes, the quote opens a quoted part
        ['a\\\\\\"b', ['a\\"b']],               // 2n+1 backslashes + quote: n backslashes and a literal quote
        ['a\\\\b', ['a\\\\b']],                 // backslashes not before a quote are literal
        ['a""b c', ['ab', 'c']],
        ['""', ['']], ['""""', ['"']],
        ['"a b\\\\" c', ['a b\\', 'c']],
        ['\\\\\\\\"x y" z', ['\\\\x y', 'z']],
        ['a\\\\\\\\\\"b', ['a\\\\"b']],
        ['"abc" d e', ['abc', 'd', 'e']],
        ['a\tb', ['a', 'b']],
        ['"a"b" c', ['ab c']],
        ['--profile "Work Stuff" x', ['--profile', 'Work Stuff', 'x']],
        ['--dir="C:\\Program Files\\X" y', ['--dir=C:\\Program Files\\X', 'y']],
        ['"C:\\dir\\\\" next', ['C:\\dir\\', 'next']],
        ['"C:\\dir\\" next', ['C:\\dir" next']],      // the old splitter ended the quote here and lost the backslash
    ];
    for (const [s, want] of real) assert.deepEqual(splitArgs(s), want, s);
    // "" inside a quoted part: a literal quote, and the quoted part ENDS (ruling R38: as the real CommandLineToArgvW)
    assert.deepEqual(splitArgs('"a""b c" d'), ['a"b', 'c d']);
    assert.deepEqual(splitArgs('"a""""b"'), ['a"b']);
    // only space and tab separate (a newline is part of an argument, as in Windows)
    assert.deepEqual(splitArgs('a\nb'), ['a\nb']);
});

test('G6: every Update.exe spelling of processStart is recognised (-, --, /; = : or a space; any case); every one is checked', () => {
    const { opensFiles } = require('../src/main/pc-run');
    const UPDATE = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    for (const args of ['/processStart pwsh.exe', '-processStart pwsh.exe', '--processStart:pwsh.exe', '-processStart=pwsh.exe', '/processStart:pwsh.exe',
        '/processStartAndWait:"C:\\My Tools\\cmd.exe"', '-processStartAndWait cmd.exe', '--PROCESSSTART pwsh.exe', '--processstart=pwsh.exe',
        '--processStart Discord.exe /processStart:pwsh.exe', '/processStart:Discord.exe -processStart "C:\\Windows\\System32\\cmd.exe" --x',
        '"--processStart=C:\\Program Files\\PowerShell\\7\\pwsh.exe"', '/processStart', '--processStart Discord.exe -processStart',
        // an empty program is no program (fix round 1)
        '--processStart=', '/processStart:', '--processStart ""', '-processStart=""', '--processStart Discord.exe --processStart=']) {
        assert.equal(opensFiles(UPDATE, args), false, args);
    }
    for (const args of ['/processStart:Discord.exe', '-processStart Discord.exe', '--processStart=Discord.exe --process-start-args="--x"', '']) {
        assert.equal(opensFiles(UPDATE, args), true, args);
    }
});

test('G7: a short (8.3) target name is expanded to its long name (realpath, asynchronous) before the runner check; that path is started', async () => {
    const D = 'C:\\Users\\x\\Downloads\\';
    const LONG = { 'C:\\PROGRA~1\\POWERS~1\\7\\pwsh.exe': 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        'C:\\Windows\\System32\\WINDOW~1\\v1.0\\POWERS~1.EXE': 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'C:\\Tools\\PYTHON~1.EXE': 'C:\\Tools\\python3.12.exe',
        'C:\\Tools\\Editor.exe': 'C:\\Tools\\real\\cmd.exe',              // a link (symbolic) to a runner
        'C:\\PROGRA~1\\VIDEOL~1\\VLC\\vlc.exe': 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe' };
    const asked = [];
    const realpath = async (p) => { asked.push(p); if (LONG[p]) return LONG[p]; throw Object.assign(new Error(`ENOENT: no such file, realpath '${p}'`), { code: 'ENOENT' }); };
    const open = async (target, over = {}) => {
        const x = setup({ lists: fakeLists({ appTarget: () => ({ target, args: '' }) }), files: fakeFiles({ select: (t) => { x.files.calls.push(['select', t]); return [`${D}clip.mp4`]; } }),
            realpath, ...over });
        return { r: await x.run('file.openIn', { kind: 'download', select: 'newest', app: 'a-paint' }), x };
    };
    for (const short of ['C:\\PROGRA~1\\POWERS~1\\7\\pwsh.exe', 'C:\\Windows\\System32\\WINDOW~1\\v1.0\\POWERS~1.EXE', 'C:\\Tools\\PYTHON~1.EXE', 'C:\\Tools\\Editor.exe']) {
        const { r, x } = await open(short);
        assert.equal(r.code, 'protected', short);
        assert.deepEqual(x.files.calls, [], `${short}: nothing selected`);
        assert.equal(x.spawnImpl.calls.length, 0, `${short}: nothing started`);
    }
    const { r, x } = await open('  "C:\\PROGRA~1\\VIDEOL~1\\VLC\\vlc.exe" ');
    assert.equal(r.ok, true);
    assert.deepEqual(asked.at(-1), 'C:\\PROGRA~1\\VIDEOL~1\\VLC\\vlc.exe', 'the target without its quotes and spaces');
    assert.equal(x.spawnImpl.calls[0][1], 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe', 'the long path that was checked is the one started');
    // the program is not there: not_found; Windows will not say its real name (an execution alias answers EACCES): failed
    assert.equal((await open('C:\\Gone\\gone.exe')).r.code, 'not_found');
    const denied = await open('C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\tool.exe',
        { realpath: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } });
    assert.equal(denied.r.code, 'failed');
    assert.equal(denied.x.spawnImpl.calls.length, 0);
    // a target that is not a full path is never resolved against Studio's own folder or PATH
    for (const rel of ['vlc.exe', '\\Program Files\\VLC\\vlc.exe', 'C:vlc.exe', '..\\vlc.exe', '\\\\?\\C:\\VLC\\vlc.exe', '\\\\.\\C:\\VLC\\vlc.exe',
        // a share is refused outright (fix round 1): a server that does not answer would hold a thread past the 5 s cap
        '\\\\nas\\apps\\vlc.exe', '\\\\?\\UNC\\nas\\apps\\vlc.exe', '//nas/apps/vlc.exe']) {
        const n = asked.length;
        const o = await open(rel);
        assert.equal(o.r.code, 'protected', rel);
        assert.equal(asked.length, n, `${rel}: not resolved`);
        assert.equal(o.x.spawnImpl.calls.length, 0, rel);
    }
});

test('G7: the default realpath is fs.promises.realpath (Windows: it expands 8.3 names; read only)', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
    let long;
    try { long = await require('node:fs').promises.realpath('C:\\PROGRA~1'); } catch { long = null; }
    if (!long || long === 'C:\\PROGRA~1') { t.skip('this PC has no 8.3 name for C:\\Program Files'); return; }
    assert.equal(long.toLowerCase(), 'c:\\program files');
    // the runner without an injected realpath resolves a real short name the same way
    const x = createPcRun({ win32: fakeWin32(), audio: fakeAudio(), files: fakeFiles({ select: async () => [CLIP] }), shell: { openPath: async () => '' },
        lists: fakeLists({ appTarget: () => ({ target: 'C:\\PROGRA~1\\definitely-not-here-g7\\x.exe', args: '' }) }), spawnImpl: fakeSpawn(), getOpenWith: () => ['a-paint'] });
    assert.equal((await x.run({ action: 'file.openIn', targets: { kind: 'clip', select: 'newest', app: 'a-paint' } })).code, 'not_found');
});

test('G8: file.openIn never opens a Squirrel (Update.exe) app without the file: refused clearly, nothing selected or started', async () => {
    const UPDATE = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    for (const args of ['--processStart Discord.exe', '--processStart "Discord.exe"', '/processStart:Slack.exe', '--processStartAndWait=Teams.exe --process-start-args="--x"']) {
        const x = setup({ lists: fakeLists({ appTarget: () => ({ target: UPDATE, args }) }) });
        const r = await x.run('file.openIn', { kind: 'screenshot', select: 'newest', app: 'a-discord' });
        assert.deepEqual(r, { ok: false, code: 'not_allowed', error: 'That program starts through its updater and cannot be handed a file' }, args);
        assert.deepEqual(x.files.calls, [], `${args}: nothing selected`);
        assert.equal(x.spawnImpl.calls.length, 0, `${args}: nothing started`);
    }
    // an 8.3 name of Update.exe is still Update.exe
    const y = setup({ lists: fakeLists({ appTarget: () => ({ target: 'C:\\Users\\x\\AppData\\Local\\Discord\\UPDATE~1.EXE', args: '--processStart Discord.exe' }) }),
        realpath: async () => UPDATE });
    assert.equal((await y.run('file.openIn', { kind: 'screenshot', select: 'newest', app: 'a-discord' })).code, 'not_allowed');
    assert.equal(y.spawnImpl.calls.length, 0);
    // app.open of a Squirrel app is unchanged (its .lnk)
    const z = setup();
    assert.equal((await z.run('app.open', { app: 'a-discord' })).ok, true);
    assert.deepEqual(z.opened, ['C:\\Menu\\Discord.lnk']);
});

test('G11: window ids are compared as numbers, the pc-win32 rule (C5): a leading zero is the same window; junk is no window', async () => {
    const { windowKey } = require('../src/main/pc-win32');
    assert.equal(windowKey('0101'), '101');
    assert.equal(windowKey('101'), '101');
    for (const bad of ['0', '000', '', ' 101', '101 ', '-101', '+101', '1e3', '0x65', '99999999999999999999', '9223372036854775808', 101, null, undefined, {}]) {
        assert.equal(windowKey(bad), null, JSON.stringify(bad));
    }
    assert.equal(windowKey('9223372036854775807'), '9223372036854775807', 'the largest 64-bit handle');
    const x = setup();
    assert.equal((await x.run('window.minimise', { window: '0101' })).ok, true);
    assert.ok(has(x.win32.calls, ['show', '101', 'minimise']), 'sent to window 101 by its own id');
    for (const id of ['101 ', '0x65', '-101', '0']) {
        const y = setup();
        assert.equal((await y.run('window.minimise', { window: id })).code, 'not_running', id);
        assert.equal(y.win32.calls.filter((c) => c[0] !== 'windows').length, 0, `${id}: nothing sent`);
    }
    // a minimised window found by a zero-padded id is read again after its restore (window.monitor)
    const z = setup();
    assert.equal((await z.run('window.monitor', { window: '00103', monitor: 'm-0' })).ok, true);
    assert.ok(has(z.win32.calls, ['place', '103', moveRect(RESTORED[103], M1, M0)]));
    // "this window" that win32 names with a leading zero
    const v = setup({ win32: fakeWin32({ foreground: () => '0102' }) });
    assert.equal((await v.run('window.maximise', { window: 'foreground' })).ok, true);
    assert.ok(has(v.win32.calls, ['show', '102', 'maximise']));
});

// R25 / G9: folder windows can be closed by voice; the desktop, the taskbar and every other Explorer window cannot.
const EXPLORER_WINDOWS = [
    ['401', 'CabinetWClass', 'a folder window'], ['402', 'Progman', 'the desktop'], ['403', 'WorkerW', 'the desktop behind the icons'],
    ['404', 'Shell_TrayWnd', 'the taskbar'], ['405', 'Shell_SecondaryTrayWnd', 'a second screen\'s taskbar'], ['406', null, 'class unknown (gone)'],
    ['407', 'THROWS', 'className throws'], ['408', 'cabinetwclass', 'not exactly the class'], ['409', 'CabinetWClass ', 'not exactly the class'],
    ['410', 'ExploreWClass', 'another Explorer class'], ['411', 'Windows.UI.Core.CoreWindow', 'Start / search'],
];
function explorerWin32(over = {}) {
    const wins = EXPLORER_WINDOWS.map(([id, , title], i) => ({ id, title, process: 'explorer.exe', z: 10 + i, monitor: 'm-0', rect: { x: 0, y: 0, w: 800, h: 600 }, state: 'normal' }));
    const classes = Object.fromEntries(EXPLORER_WINDOWS.map(([id, cls]) => [id, cls]));
    const w32 = fakeWin32({
        windows: () => { w32.calls.push(['windows']); return [...WINDOWS, ...wins].map((w) => ({ ...w, rect: { ...w.rect } })); },
        className: (id) => { w32.calls.push(['className', id]); if (classes[id] === 'THROWS') throw new Error('koffi'); return classes[id] ?? null; },
        ...over,
    });
    return w32;
}

test('G9 (R25): a folder window (explorer.exe, class exactly CabinetWClass) closes by voice after "confirm"; every other Explorer window is protected', async () => {
    const x = setup({ win32: explorerWin32() });
    assert.deepEqual(await x.run('window.close', { window: '401' }), { ok: true });
    assert.deepEqual(x.win32.calls.filter((c) => c[0] === 'close'), [['close', '401']]);
    for (const [id, , what] of EXPLORER_WINDOWS.slice(1)) {
        const y = setup({ win32: explorerWin32() });
        assert.deepEqual(await y.run('window.close', { window: id }), { ok: false, code: 'protected', error: 'Studio never closes that window' }, what);
        assert.equal(y.win32.calls.filter((c) => c[0] === 'close').length, 0, `${what}: nothing posted`);
    }
    // still confirm-class: without the confirm word nothing is asked of Windows at all, not even the class
    const z = setup({ win32: explorerWin32() });
    assert.equal((await z.runRaw({ action: 'window.close', targets: { window: '401' } })).code, 'refused');
    assert.deepEqual(z.win32.calls, []);
    // a win32 without className (or a class read for another program) changes nothing for other programs
    const v = setup({ win32: explorerWin32({ className: undefined }) });
    assert.equal((await v.run('window.close', { window: '401' })).code, 'protected', 'no way to read the class: protected');
    assert.equal((await v.run('window.close', { window: '101' })).ok, true, 'Chrome closes as before');
    // the folder window by a zero-padded id is still the folder window (G11)
    const u = setup({ win32: explorerWin32() });
    assert.equal((await u.run('window.close', { window: '0401' })).ok, true);
    assert.ok(has(u.win32.calls, ['className', '401']));
});

test('G9: only explorer.exe gets the folder-window exception: other protected programs and the unnamed stay protected; app.close never closes Explorer', async () => {
    const wins = [{ id: '501', title: 'x', process: 'cmd.exe', z: 0, monitor: 'm-0', rect: { x: 0, y: 0, w: 1, h: 1 }, state: 'normal' },
        { id: '502', title: 'y', process: '', z: 1, monitor: 'm-0', rect: { x: 0, y: 0, w: 1, h: 1 }, state: 'normal' },
        { id: '503', title: 'z', process: 'obs64.exe', z: 2, monitor: 'm-0', rect: { x: 0, y: 0, w: 1, h: 1 }, state: 'normal' }];
    const x = setup({ win32: fakeWin32({ windows: () => wins, className: () => 'CabinetWClass' }) });
    for (const id of ['501', '502', '503']) assert.equal((await x.run('window.close', { window: id })).code, 'protected', id);
    assert.equal(x.win32.calls.filter((c) => c[0] === 'close').length, 0);
    // "close File Explorer" (an app whose windows are Explorer's): protected, as before (the taskbar is one of them)
    const lists = fakeLists({ appProcess: () => null, lists: () => ({ apps: [{ id: 'a-file-explorer', name: 'File Explorer', words: ['explorer'] }] }) });
    const y = setup({ lists, win32: explorerWin32() });
    assert.equal((await y.run('app.close', { app: 'a-file-explorer' })).code, 'protected');
    const z = setup({ lists: fakeLists({ appProcess: () => 'explorer.exe' }), win32: explorerWin32() });
    assert.equal((await z.run('app.close', { app: 'a-file-explorer' })).code, 'protected');
    assert.equal([...y.win32.calls, ...z.win32.calls].filter((c) => c[0] === 'close').length, 0);
});

test('G10: a refusal\'s error text (it may hold a path or a file name) stays on this PC: never in the server voice log or the runner\'s log', async () => {
    const { createPcVoice } = require('../src/main/pc-voice');
    const { voiceSummary, SERVER_OUTCOME } = require('../src/main/voice-server-log');
    const SECRET = 'C:\\Users\\me\\Secret Plans';
    const intents = {
        'open launcher': { action: 'app.open', safety: 'safe', targets: { app: 'a-discord' } },
        'move the newest clip to clips': { action: 'file.move', safety: 'confirm', targets: { kind: 'clip', select: 'newest', to: 'f-clips' } },
        'open the newest screenshot in code': { action: 'file.openIn', safety: 'safe', targets: { kind: 'screenshot', select: 'newest', app: 'a-visual-studio-code' } },
        'open downloads': { action: 'folder.open', safety: 'safe', targets: { folder: 'f-downloads' } },
    };
    const x = setup({
        shell: { openPath: async (p) => `${SECRET}\\${p.replace(/^.*\\/, '')} could not be opened` },
        files: fakeFiles({ move: async () => { throw Object.assign(new Error(`clip.mp4 is in use; a copy was left at ${SECRET}\\clip.mp4`), { code: 'busy' }); } }),
        spawnImpl: fakeSpawn({ fail: `spawn ${SECRET}\\Code.exe ENOENT` }),
    });
    const voiceLogs = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }), getLists: () => ({}),
        parse: (text) => intents[text] || null,
        run: (intent, opts) => x.runner.run(intent, opts), isStreamWhole: () => false, onFeedback: () => {}, foreground: () => null,
        now: () => 0, logger: { info: (...a) => voiceLogs.push(a), warn: (...a) => voiceLogs.push(a), error: (...a) => voiceLogs.push(a) },
    });
    const results = [];
    for (const said of ['Computer, open launcher.', 'Computer, move the newest clip to clips.', 'Confirm.', 'Computer, open the newest screenshot in code.',
        'Computer, open downloads.']) {
        const r = await pc.consider({ text: said, startAt: 0, endAt: 0 });
        if (r && r.outcome !== 'pc-confirm') results.push(r);
    }
    assert.equal(results.length, 4);
    for (const r of results) {
        assert.equal(r.outcome, 'pc-refused', JSON.stringify(r));
        assert.ok(r.error.includes(SECRET), `the error is kept on this PC (Studio shows it): ${r.error}`);
        assert.ok(SERVER_OUTCOME[r.outcome], 'this line does go to the server ...');
        for (const v of [{ logAllSpeech: true, shareSpeechText: true }, { logAllSpeech: false, shareSpeechText: false }]) {
            const sent = JSON.stringify(voiceSummary({ ...r, t: 1, id: 'x' }, v));
            for (const leak of ['Secret', 'Plans', 'clip.mp4', 'Code.exe', 'Discord', 'Downloads', 'could not', 'in use', 'ENOENT', r.result]) {
                assert.ok(!sent.includes(leak), `... but without "${leak}": ${sent}`);
            }
        }
    }
    const local = JSON.stringify([x.logs, voiceLogs]);
    for (const leak of ['Secret', 'clip.mp4', 'Code.exe', 'could not', 'in use']) assert.ok(!local.includes(leak), `the runner and pc-voice log codes only: ${leak}`);
});

// ── batch G fix round 1 ──

test('fix round 1 (R38): splitArgs follows the real CommandLineToArgvW for "" inside quotes (a literal quote, then the quoted part ends)', () => {
    // each answer checked against the real CommandLineToArgvW on Windows 11 (read only)
    const R38 = [
        ['"a""b c" d', ['a"b', 'c d']],
        ['a"b"" c', ['ab"', 'c']],
        ['x """ y', ['x', '"', 'y']],
        ['"a""""b"', ['a"b']],
        ['"x""" y', ['x" y']],
        ['"""" x', ['" x']],
        ['--processStart "Discord.exe""" z', ['--processStart', 'Discord.exe" z']],
    ];
    for (const [s, want] of R38) assert.deepEqual(splitArgs(s), want, s);
});

test('fix round 1: a maximised window that was restored for half / monitor is maximised again when the command then fails', async () => {
    const lastActs = (w) => w.calls.filter((c) => c[0] !== 'windows');
    // place refused (half without a side, and monitor)
    for (const [action, targets] of [['window.half', { window: '105' }], ['window.monitor', { window: '105', monitor: 'm-1' }]]) {
        const win32 = placementWin32([MAXED]);
        win32.place = (id, rect) => { win32.calls.push(['place', id, rect]); return false; };
        const x = setup({ win32 });
        assert.equal((await x.run(action, targets)).code, 'refused', action);
        const acts = lastActs(win32);
        assert.deepEqual(acts[0], ['show', '105', 'restore'], action);
        assert.deepEqual(acts.at(-1), ['show', '105', 'maximise'], `${action}: maximised again after the refusal`);
    }
    // the restored rectangle cannot be read (rectOf throws)
    for (const [action, targets] of [['window.half', { window: '105' }], ['window.monitor', { window: '105', monitor: 'm-1' }]]) {
        const win32 = placementWin32([{ ...MAXED, normal: { x: NaN, y: 0, w: 1, h: 1 } }]);
        const x = setup({ win32 });
        assert.equal((await x.run(action, targets)).code, 'failed', action);
        assert.deepEqual(lastActs(win32), [['show', '105', 'restore'], ['show', '105', 'maximise']], action);
    }
    // a half-finished restore: minimised from maximised, the first restore worked (it is maximised), the second is refused
    for (const [action, targets] of [['window.half', { window: '108' }], ['window.monitor', { window: '108', monitor: 'm-0' }]]) {
        const win32 = placementWin32([MIN_MAXED]);
        const show = win32.show;
        let restores = 0;
        win32.show = (id, how) => (how === 'restore' && ++restores === 2 ? (win32.calls.push(['show', id, how]), false) : show(id, how));
        const x = setup({ win32 });
        assert.equal((await x.run(action, targets)).code, 'refused', action);
        // G12: it was minimised when the command began, so it is minimised again after the maximise
        assert.deepEqual(lastActs(win32), [['show', '108', 'restore'], ['show', '108', 'restore'], ['show', '108', 'maximise'], ['show', '108', 'minimise']], action);
    }
    // the maximise afterwards is best effort: its own failure (false or a throw) never hides the first error
    for (const bad of [() => false, () => { throw new Error('koffi'); }]) {
        const win32 = placementWin32([MAXED]);
        const show = win32.show;
        win32.show = (id, how) => (how === 'maximise' ? (win32.calls.push(['show', id, how]), bad()) : show(id, how));
        win32.place = () => false;
        const x = setup({ win32 });
        assert.deepEqual(await x.run('window.half', { window: '105' }), { ok: false, code: 'refused', error: 'Windows did not move the window' });
    }
    // a window that was not maximised is not maximised by a failure
    const w2 = placementWin32([{ ...MAXED, state: 'normal', rect: { ...NORMAL_105 } }]);
    w2.place = () => false;
    const y = setup({ win32: w2 });
    assert.equal((await y.run('window.half', { window: '105' })).code, 'refused');
    assert.ok(!w2.calls.some((c) => c[0] === 'show'));
});

test('G12: a window that was minimised when half / monitor began is minimised again when the command then fails (best effort)', async () => {
    const lastActs = (w) => w.calls.filter((c) => c[0] !== 'windows');
    const MIN_NORMAL = { ...MIN_MAXED, wasMax: false };
    // a plain minimised window: restored, the place refused, minimised again
    for (const [action, targets] of [['window.half', { window: '108' }], ['window.monitor', { window: '108', monitor: 'm-0' }]]) {
        const win32 = placementWin32([MIN_NORMAL]);
        win32.place = (id, rect) => { win32.calls.push(['place', id, rect]); return false; };
        const x = setup({ win32 });
        assert.equal((await x.run(action, targets)).code, 'refused', action);
        const acts = lastActs(win32);
        assert.deepEqual(acts[0], ['show', '108', 'restore'], action);
        assert.deepEqual(acts.at(-1), ['show', '108', 'minimise'], `${action}: minimised again after the refusal`);
        assert.ok(!acts.some((c) => c[2] === 'maximise'), `${action}: never maximised (it was not)`);
    }
    // minimised from maximised: maximised again first (its restore state), then minimised
    for (const [action, targets] of [['window.half', { window: '108' }], ['window.monitor', { window: '108', monitor: 'm-0' }]]) {
        const win32 = placementWin32([MIN_MAXED]);
        win32.place = () => false;
        const x = setup({ win32 });
        assert.equal((await x.run(action, targets)).code, 'refused', action);
        assert.deepEqual(lastActs(win32).slice(-2), [['show', '108', 'maximise'], ['show', '108', 'minimise']], action);
    }
    // the minimise afterwards is best effort: its own failure (false or a throw) never hides the first error
    for (const bad of [() => false, () => { throw new Error('koffi'); }]) {
        const win32 = placementWin32([MIN_NORMAL]);
        const show = win32.show;
        win32.show = (id, how) => (how === 'minimise' ? (win32.calls.push(['show', id, how]), bad()) : show(id, how));
        win32.place = () => false;
        const x = setup({ win32 });
        assert.deepEqual(await x.run('window.half', { window: '108' }), { ok: false, code: 'refused', error: 'Windows did not move the window' });
    }
    // success leaves it where the command put it (not minimised again); a window that was not minimised is not minimised
    const ok = placementWin32([MIN_NORMAL]);
    assert.equal((await setup({ win32: ok }).run('window.half', { window: '108' })).ok, true);
    assert.ok(!ok.calls.some((c) => c[2] === 'minimise'));
    const w2 = placementWin32([{ ...MAXED, state: 'normal', rect: { ...NORMAL_105 } }]);
    w2.place = () => false;
    assert.equal((await setup({ win32: w2 }).run('window.monitor', { window: '105', monitor: 'm-1' })).code, 'refused');
    assert.ok(!w2.calls.some((c) => c[0] === 'show'));
});

// ── Task 2.10b (R20b): in the CertiFried Studio app the app starts the programs (bridge shell.launch) ──
function fakeLaunch({ fail = null, hang = false } = {}) {
    const calls = [];
    const impl = async (o) => {
        calls.push(o);
        if (hang) return new Promise(() => {});
        if (fail) throw fail;
        return { pid: 321 };
    };
    impl.calls = calls;
    return impl;
}

test('R20b: with launch (the app), a Store app and file.openIn go to launch, never spawn; .lnk and folders still open through shell', async () => {
    const launch = fakeLaunch();
    const x = setup({ lists: storeLists(), launch });
    assert.deepEqual(await x.run('app.open', { app: 'a-notepad' }), { ok: true });
    assert.equal(launch.calls.length, 1);
    assert.match(launch.calls[0].file, /^[A-Za-z]:\\.*\\explorer\.exe$/i, 'Windows\' own Explorer by its full path');
    assert.deepEqual(launch.calls[0].args, ['shell:AppsFolder\\Microsoft.WindowsNotepad_8wekyb3d8bbwe!App']);
    assert.equal((await x.run('file.openIn', TABLE['file.openIn'][0])).ok, true);
    assert.deepEqual(launch.calls[1], { file: 'C:\\Code\\Code.exe', args: ['--reuse-window', '--profile', 'Work Stuff', SHOT] });
    assert.equal(x.spawnImpl.calls.length, 0, 'nothing spawned by Studio itself');
    assert.equal((await x.run('app.open', { app: 'a-discord' })).ok, true);
    assert.equal((await x.run('folder.open', { folder: 'f-downloads' })).ok, true);
    assert.deepEqual(x.opened, ['C:\\Menu\\Discord.lnk', 'C:\\Users\\x\\Downloads'], 'shell.openPath (the app\'s shell.open in the engine)');
    assert.equal(launch.calls.length, 2);
});

test('R20b: the app refusing (protected) stays protected; any other failure, or no answer in time, is failed', async () => {
    const protectedErr = Object.assign(new Error('Studio does not start command shells (cmd, PowerShell) this way'), { code: 'protected' });
    const p = setup({ launch: fakeLaunch({ fail: protectedErr }) });
    assert.deepEqual(await p.run('file.openIn', TABLE['file.openIn'][0]), { ok: false, code: 'protected', error: 'Studio does not start command shells (cmd, PowerShell) this way' });
    for (const code of ['failed', 'bad_params', 'timeout', 'link_closed', 'host_stopping', undefined]) {
        const f = setup({ lists: storeLists(), launch: fakeLaunch({ fail: Object.assign(new Error(`launch ${code}`), { code }) }) });
        const r = await f.run('app.open', { app: 'a-notepad' });
        assert.equal(r.code, 'failed', String(code));
        assert.equal(r.error, `launch ${code}`);
    }
    // no answer within SPAWN_WAIT_MS (5 s): failed, never a command that waits forever
    const t = setup({ lists: storeLists(), launch: fakeLaunch({ hang: true }) });
    const started = Date.now();
    const alive = setInterval(() => {}, 1000);   // the runner's own timer is unref'd (the engine's link keeps it alive)
    const r = await t.run('app.open', { app: 'a-notepad' }).finally(() => clearInterval(alive));
    assert.deepEqual(r, { ok: false, code: 'failed', error: 'the program did not start' });
    assert.ok(Date.now() - started >= 4900, 'waited the 5 s');
});

// ---- voice browser (Task 6) ----
const SAFE_BROWSER = ['web.go', 'web.goOn', 'web.search', 'web.wrong', 'tab.new', 'tab.close', 'tab.reopen', 'tab.refresh', 'tab.next', 'tab.previous', 'web.back', 'web.forward'];

test('browser actions are all safe: they run without "confirm"', async () => {
    for (const id of SAFE_BROWSER) {
        const x = setup();
        if (id === 'web.wrong') await x.runRaw({ action: 'web.go', targets: { site: 'youtube' } });
        const r = await x.runRaw({ action: id, targets: { site: 'youtube', handle: 'juniper420', platform: 'twitch', topic: 'bread' } });
        assert.equal(r.ok, true, `${id}: ${JSON.stringify(r)}`);
    }
});

test('web.go opens the resolved address and answers with the step; a nickname step 1 may be http', async () => {
    const x = setup();
    assert.deepEqual(await x.run('web.go', { site: 'youtube' }), { ok: true, step: 2, url: 'https://www.youtube.com' });
    assert.deepEqual(x.web.calls, [['resolve', 'youtube']]);
    const y = setup({ resolve: () => ({ ok: true, url: 'http://nas.local', step: 1 }) });
    assert.deepEqual(await y.run('web.go', { site: 'nas' }), { ok: true, step: 1, url: 'http://nas.local' });
    assert.deepEqual(y.browser.calls, [['open', 'http://nas.local', { allowHttp: true }]]);
});

test('web.go: live-locked resolver answer is refused not_allowed and nothing is opened', async () => {
    const x = setup({ resolve: () => ({ ok: false, code: 'live' }), isLiveLocked: () => true });
    assert.deepEqual(await x.run('web.go', { site: 'something unknown' }),
        { ok: false, code: 'not_allowed', error: 'Only your nicknames and known sites open while you are live, or while Studio cannot reach OBS' });
    assert.deepEqual(x.browser.calls, []);
    const y = setup({ resolve: () => ({ ok: false, code: 'bad_params' }) });
    assert.equal((await y.run('web.go', { site: 'x' })).code, 'bad_params');
    assert.equal((await setup().run('web.go', {})).code, 'bad_params', 'no site said');
});

test('web.go: a resolver that wrongly answers step 3+ (or no step) while live-locked is refused, nothing opened; steps 0, 1 and 2 still open', async () => {
    for (const step of [3, 4, 5, 6, undefined, '2']) {
        const x = setup({ resolve: () => ({ ok: true, url: 'https://example.com', step }), isLiveLocked: () => true });
        assert.deepEqual(await x.run('web.go', { site: 'unknown thing' }),
            { ok: false, code: 'not_allowed', error: 'Only your nicknames and known sites open while you are live, or while Studio cannot reach OBS' }, String(step));
        assert.deepEqual(x.browser.calls, []);
    }
    // final fix 2 (spec §5.7, R4/R11): step 0, an address said as an address, opens while live too
    for (const step of [0, 1, 2]) {
        const x = setup({ resolve: () => ({ ok: true, url: 'https://example.com', step }), isLiveLocked: () => true });
        assert.deepEqual(await x.run('web.go', { site: 'kumabot' }), { ok: true, step, url: 'https://example.com' }, String(step));
        assert.equal(x.browser.calls.length, 1);
        assert.deepEqual(x.browser.calls[0], ['open', 'https://example.com', { allowHttp: step === 1 }], 'http only for a nickname');
    }
    const y = setup({ resolve: () => ({ ok: true, url: 'https://example.com', step: 4 }), isLiveLocked: () => { throw new Error('x'); } });
    assert.equal((await y.run('web.go', { site: 'a' })).code, 'not_allowed', 'cannot tell: locked');
});

test('web.search: live locked is refused and nothing opens; otherwise Google', async () => {
    const x = setup({ isLiveLocked: () => true });
    assert.deepEqual(await x.run('web.search', { topic: 'bread' }), { ok: false, code: 'not_allowed', error: 'Searching is not available while you are live, or while Studio cannot reach OBS' });
    assert.deepEqual(x.browser.calls, []);
    const y = setup();
    assert.deepEqual(await y.run('web.search', { topic: 'a & b' }), { ok: true, step: 6, url: 'https://www.google.com/search?q=a%20%26%20b' });
    assert.deepEqual(y.browser.calls, [['open', 'https://www.google.com/search?q=a%20%26%20b', { allowHttp: false }]]);
    assert.equal((await y.run('web.search', {})).code, 'bad_params');
});

test('web.goOn: a bad handle is bad_params and nothing opens; wrong site then searches "<handle> <platform>"', async () => {
    const x = setup();
    assert.equal((await x.run('web.goOn', { handle: '', platform: 'twitch' })).code, 'bad_params');
    assert.equal((await x.run('web.goOn', { handle: 'a/../b', platform: 'twitch' })).code, 'bad_params');
    assert.equal((await x.run('web.goOn', { handle: 'juniper420', platform: 'nope' })).code, 'bad_params');
    assert.deepEqual(x.browser.calls, []);
    assert.deepEqual(await x.run('web.goOn', { handle: 'juniper420', platform: 'twitch' }), { ok: true, step: 2, url: 'https://www.twitch.tv/juniper420' });
    x.browser.calls.length = 0;
    assert.deepEqual(await x.run('web.wrong'), { ok: true, step: 6, url: 'https://www.google.com/search?q=juniper420%20twitch' });
    assert.deepEqual(x.browser.calls, [['tab', 'closeTab'], ['open', 'https://www.google.com/search?q=juniper420%20twitch', { allowHttp: false }]]);
});

test('web.wrong: closes the tab (browser in front), searches the same words, forgets; 121 s later or nothing before: not_found', async () => {
    const x = setup();
    await x.run('web.go', { site: 'kuma bot' });
    x.t += 10000;
    x.browser.calls.length = 0;
    assert.equal((await x.run('web.wrong')).ok, true);
    assert.deepEqual(x.browser.calls, [['tab', 'closeTab'], ['open', 'https://www.google.com/search?q=kuma%20bot', { allowHttp: false }]]);
    x.browser.calls.length = 0;
    assert.deepEqual(await x.run('web.wrong'), { ok: false, code: 'not_found', error: 'There is no site to correct' });
    assert.deepEqual(x.browser.calls, [], 'forgotten after use');
    await x.run('web.go', { site: 'kuma bot' });
    x.t += 121000;
    assert.equal((await x.run('web.wrong')).code, 'not_found');
    assert.equal((await setup().run('web.wrong')).code, 'not_found', 'nothing before');
});

test('web.wrong: the browser not in front: no close, the search still opens; live locked is refused', async () => {
    const x = setup({ front: false });
    await x.run('web.go', { site: 'kuma bot' });
    x.browser.calls.length = 0;
    assert.equal((await x.run('web.wrong')).ok, true);
    assert.deepEqual(x.browser.calls, [['open', 'https://www.google.com/search?q=kuma%20bot', { allowHttp: false }]]);
    const y = setup({ isLiveLocked: () => true });
    await y.run('web.go', { site: 'kuma bot' });
    assert.equal((await y.run('web.wrong')).code, 'not_allowed');
});

test('web.wrong: a failed close does not stop the search, and is logged with its code (final fix 11)', async () => {
    const x = setup({ tab: () => ({ ok: false, code: 'refused', error: 'Let go of the keys and try again' }) });
    await x.run('web.go', { site: 'kuma bot' });
    x.browser.calls.length = 0;
    x.logs.length = 0;
    assert.equal((await x.run('web.wrong')).ok, true);
    assert.equal(x.browser.calls.length, 2);
    assert.ok(x.logs.some((l) => /close refused/.test(l[0]) && l[1]?.code === 'refused'), JSON.stringify(x.logs));
    assert.ok(!JSON.stringify(x.logs).includes('kuma'), 'the words are not logged');
    // a close answering nothing at all is logged too
    const y = setup({ tab: () => undefined });
    await y.run('web.go', { site: 'kuma bot' });
    y.logs.length = 0;
    assert.equal((await y.run('web.wrong')).ok, true);
    assert.ok(y.logs.some((l) => /close refused/.test(l[0])));
});

test('final fix 11: "wrong site" whose search fails to open keeps the words for another try', async () => {
    const x = setup();
    await x.run('web.go', { site: 'kuma bot' });
    const open = x.browser.open;
    x.browser.open = async () => { throw Object.assign(new Error('the browser did not start'), { code: 'failed' }); };
    assert.equal((await x.run('web.wrong')).code, 'failed');
    x.browser.open = open;
    x.browser.calls.length = 0;
    assert.equal((await x.run('web.wrong')).ok, true, 'the words were kept');
    assert.deepEqual(x.browser.calls.at(-1), ['open', 'https://www.google.com/search?q=kuma%20bot', { allowHttp: false }]);
    assert.equal((await x.run('web.wrong')).code, 'not_found', 'forgotten once the search opened');
});

test('final fix 5: browser results carry only step and url', async () => {
    const x = setup({ resolve: () => ({ ok: true, url: 'https://orsokuma.com', step: 1, extra: 'no', words: 'kumabot' }) });
    assert.deepEqual(Object.keys(await x.run('web.go', { site: 'kumabot' })).sort(), ['ok', 'step', 'url']);
    assert.deepEqual(await x.run('tab.refresh'), { ok: true }, 'tab keys: nothing extra');
});

test('final fix 4: "go to my Downloads" (targets.to) opens the folder; targets.folder still wins', async () => {
    const x = setup();
    assert.deepEqual(await x.run('folder.open', { to: 'f-downloads' }), { ok: true });
    assert.deepEqual(x.opened, ['C:\\Users\\x\\Downloads']);
    assert.equal((await x.run('folder.open', {})).code, 'bad_params');
    assert.equal((await x.run('folder.open', { to: 'f-nope' })).code, 'not_found');
});

test('tab commands pass through browser.tab; its refusal comes back as the refusal', async () => {
    const x = setup({ tab: () => ({ ok: false, code: 'refused', error: 'The browser could not be brought in front' }) });
    assert.deepEqual(await x.run('tab.refresh'), { ok: false, code: 'refused', error: 'The browser could not be brought in front' });
    assert.deepEqual(x.browser.calls, [['tab', 'refresh']]);
});

test('no web or no browser: failed "Browser commands are not available"', async () => {
    for (const over of [{ web: null }, { browser: null }]) {
        const x = setup(over);
        for (const id of SAFE_BROWSER) assert.deepEqual(await x.run(id, { site: 'a', topic: 'a', handle: 'abc', platform: 'twitch' }), { ok: false, code: 'failed', error: 'Browser commands are not available' }, id);
    }
});

test('browser actions count in the rate limit; an open that throws keeps its code', async () => {
    const x = setup();
    for (let i = 0; i < 30; i++) { x.t += 1000; assert.equal((await x.run('tab.next')).ok, true); }
    x.t += 1000;
    assert.equal((await x.run('web.go', { site: 'youtube' })).code, 'rate');
    const y = setup();
    y.browser.open = async () => { throw Object.assign(new Error('Firefox is not installed'), { code: 'not_found' }); };
    assert.deepEqual(await y.run('web.go', { site: 'youtube' }), { ok: false, code: 'not_found', error: 'Firefox is not installed' });
});
