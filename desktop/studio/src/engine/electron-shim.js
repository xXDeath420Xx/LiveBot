'use strict';
/*
 * studio-engine's drop-in 'electron' module (Task 2.2). Studio's main.js runs unchanged on plain Node inside the
 * CertiFried Studio app; every Electron call it makes becomes a request or event on the stdio link to the app's bridge
 * (host-link.js). engine-main.js makes the shim and installs it with installResolver, so main.js's require('electron')
 * returns `electron` below.
 *
 *   createElectronShim({ link, handshake, native?, safeStorage?, exit?, env?, version? })
 *     -> { electron, registry, markReady() }
 *
 *   electron      the members main.js uses (test/engine-shim.test.js reads main.js and checks every one is here):
 *     app            getPath (userData = handshake.userData; appData, documents, pictures, desktop, downloads, music,
 *                    videos = Windows known folders; home, temp, exe, logs), setPath, getVersion (Studio's
 *                    package.json), isPackaged = true, requestSingleInstanceLock() = true, isDefaultProtocolClient
 *                    = true (the app owns the protocol), setAsDefaultProtocolClient('certifried-studio') ->
 *                    app.registerLinks (true; any other scheme: false), setLoginItemSettings -> app.setLoginItem, whenReady (after
 *                    markReady), quit (before-quit, will-quit, quit, then flush and exit 0), exit(code) (flush, exit)
 *                    bridge 'link' {url} -> 'second-instance' with argv [hostExe, url]; bridge 'host.quit' -> quit()
 *     BrowserWindow  a fake. The kind comes from the file it loads:
 *                      index.html  the dock window: webContents.send(ch, data) -> registry.onPush subscribers;
 *                                  show()/focus() -> window.show. Its ready-to-show is not raised: whether the dock is
 *                                  visible belongs to the app's dock layout, not to Studio's start-up.
 *                      audio.html  the audio window: audio:play -> sound.play (a file:// src directly inside
 *                                  <userData>\Sounds or <userData>\Dashboard sounds becomes
 *                                  http://127.0.0.1:<port>/sounds/<name>, plus ?from=dashboard for the second folder,
 *                                  served to a session cookie by renderer-server.js; https:// stays; any other file://
 *                                  stays and is logged once; the rest, sinkId and sinkLabel included, passes through),
 *                                  audio:stop -> sound.stop, audio:pc-feedback -> sound.tone {kind, sinkId, sinkLabel}, voice:start -> mic.start, voice:stop -> mic.stop,
 *                                  audio:devices -> sound.devices (audiooutput) | mic.sources (audioinput), answered as
 *                                  audio:reply [{id, groupId:'', label}]; bridge sound.started/ended/error -> audio:*,
 *                                  mic.state -> voice:mic, PCM frames -> voice:pcm (ArrayBuffer) + voice:level
 *                      prompt.html the question window: prompt.show {promptId, ...what main's prompt:get handler returns
 *                                  for it}; the answer ({value} or a bare value) comes back as prompt:answer from that
 *                                  window. When main.js closes or destroys the window before the answer (its own timer),
 *                                  prompt.close {promptId} tells the bridge to take its question down.
 *     ipcMain        handle/removeHandler and the EventEmitter on/once/removeListener
 *     Tray, Menu     setContextMenu(Menu.buildFromTemplate(t)) -> tray.set {items:[{id,label,enabled}]} (separators
 *                    left out); bridge tray.click {id} -> that item's click; tray.click without an id -> tray 'click'
 *     globalShortcut register(acc, cb) -> hotkey.register {id, accelerator}, true; bridge hotkey.pressed {id} -> cb.
 *                    A hotkey.register the bridge refuses: engine.log warning naming the accelerator, entry dropped
 *     safeStorage    dpapi.js
 *     shell          Task 2.10b (ruling R20b): everything Studio opens or starts is opened or started by the app from its
 *                    own process (bridge host-shell.cpp), never by the engine: the engine's job ends every process in
 *                    it with the engine (an engine restart, the app closing), and a program the person opened must live on.
 *                    openExternal / openPath -> shell.open {target} (up to 60 s: a sleeping share): openPath resolves ''
 *                    or the app's text (Windows' failure; a target the app refuses, bad_params, or too many waiting,
 *                    busy: the app's message; anything else: "Windows could not open it (<code>)"); openExternal
 *                    rejects with that text. The engine never opens anything itself (fix round 1: the app it ships with
 *                    always has shell.open). Paths: a full drive path or a plain network path (\\server\share\..., R29).
 *                    showItemInFolder -> shell.launch {file: %SystemRoot%\explorer.exe, args: ['/select,', <path>]}
 *                    (nothing for a path with a quote); readShortcutLink: shell.readShortcut over the link, as a Promise
 *                    of {target, args, cwd, description, icon, iconIndex} (pc-lists.js awaits it; Electron's is
 *                    synchronous).
 *                    Not Electron's, for main.js in the app only (host.js isApp): launch({file, args, cwd?, hidden?})
 *                    -> shell.launch, runScript({file, args, cwd?}) -> shell.runScript; both resolve {pid} (null when
 *                    the app named none) and reject with the app's code (protected, bad_params, failed, ...)
 *     dialog         showOpenDialog -> dialog.open {canceled, filePaths}; showErrorBox -> the event dialog.error
 *                    {title, content} (no reply)
 *     clipboard      writeText -> clipboard.write
 *     session        defaultSession.setPermission{Check,Request}Handler: nothing (no Chromium here)
 *     nativeImage    createFromPath(p) -> {path, isEmpty(), resize()}
 *
 *   registry      for the renderer server (Task 2.3):
 *     list()                       the channels with an ipcMain.handle handler
 *     invoke(channel, payload)     -> Promise of the handler's result, called with a fake event whose sender is the dock
 *                                  window's webContents (so main.js's handle() sender check passes); rejects with
 *                                  code 'unknown_channel' when nothing handles it
 *     onPush(fn(channel, data))    -> unsubscribe; every dock webContents.send
 *     dockWebContents()            the dock window's webContents, or null
 *
 *   soundDirs()   [<userData>\Sounds, <userData>\Dashboard sounds] (main.js's sound library folders, in /sounds/ lookup order)
 *   setSoundPort(port)  the page server's port, for the sound.play URLs above (engine-main sets it before main.js runs)
 *
 *   CF_SMOKE=1 (the app's smoke test; R25): the engine counts the PCM frames it receives from the bridge, and every
 *   registry state:get result carries state.smoke = {pcmFrames}. Without it nothing is counted or added.
 *
 *   native (injectable for tests): { knownFolder(key) -> path | null, shellOpen(target) -> Promise<{ok, error?}>,
 *                    exitProcess(code) }   app.quit/app.exit end the process through native.exitProcess by default.
 *                    shellOpen (the shell thread) no longer serves the shim (R20b); it stays for the test hook
 *                    test.shellBlock and exitProcess's wait rule.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { fileURLToPath } = require('node:url');
const { windowsPath } = require('../main/win-paths');
const { createSafeStorage } = require('./dpapi');

// ── Windows: known folders, process exit (koffi) and ShellExecuteExW (on the shell thread) ──
const KNOWN_FOLDERS = {
    appData: '{3EB685DB-65F9-4CF6-A03A-E3EF65729F3D}',
    documents: '{FDD39AD0-238F-46AF-ADB4-6C85480369C7}',
    pictures: '{33E28130-4E1E-4676-835A-98395C3BC3BB}',
    desktop: '{B4BFCC3A-DB2C-424C-B029-7FE99A87C641}',
    downloads: '{374DE290-123F-4565-9164-39C4925E467B}',
    music: '{4BD8D571-6D19-48D3-BE97-422220080E43}',
    videos: '{18989B1D-99B5-455B-841C-AB7C74E4DDFC}',
};
// "open" failures, worded as Electron's openPath does it (a short text). seCode: SHELLEXECUTEINFOW.hInstApp (SE_ERR_*).
const SHELL_ERRORS = { 0: 'Windows is out of memory', 2: 'The file or folder was not found', 3: 'The file or folder was not found', 5: 'Access was denied', 8: 'Windows is out of memory', 11: 'The program could not be loaded', 26: 'The file is in use', 27: 'No program is set to open this kind of file', 28: 'The program did not answer in time', 29: 'The program did not answer', 30: 'The program is busy', 31: 'No program is set to open this kind of file', 32: 'The program could not be loaded' };
// GetLastError after ShellExecuteExW -> the SE_ERR_* code with the same meaning
const WIN_TO_SE = { 2: 2, 3: 3, 5: 5, 8: 8, 14: 8, 32: 26, 193: 11, 1155: 31, 1156: 29, 1157: 32 };

function guidBytes(s) {
    const h = s.replace(/[{}-]/g, '');
    const b = Buffer.alloc(16);
    b.writeUInt32LE(parseInt(h.slice(0, 8), 16), 0);
    b.writeUInt16LE(parseInt(h.slice(8, 12), 16), 4);
    b.writeUInt16LE(parseInt(h.slice(12, 16), 16), 6);
    Buffer.from(h.slice(16), 'hex').copy(b, 8);
    return b;
}

function openError(seCode, lastError) {
    if (seCode > 0 && seCode <= 32 && SHELL_ERRORS[seCode]) return SHELL_ERRORS[seCode];
    const se = WIN_TO_SE[lastError];
    if (se != null) return SHELL_ERRORS[se];
    return `Windows could not open it (error ${lastError || seCode || 'unknown'})`;
}

/**
 * ShellExecuteExW on its own thread (shell-worker.js), so a slow target never stalls the engine's event loop. The thread is
 * started on first use and held (ref'd) only while a call waits; if it dies, the calls it owned fail and the next call
 * starts a new one.
 *   shellOpen(target) -> Promise<{ ok, error? }>
 *   busy()            -> true while a call is still inside a live thread (exitProcess must not wait for it)
 *   testSleep(ms)     -> { started, done }   tests only (testHooks): blocks the thread in kernel32 Sleep
 */
function createShellThread({ workerPath = path.join(__dirname, 'shell-worker.js'), koffiPath = require.resolve('koffi'), Worker = require('node:worker_threads').Worker, testHooks = false } = {}) {
    let worker = null;
    let nextId = 1;
    const waiting = new Map();   // id -> { done, worker, started? }
    function start() {
        if (worker) return worker;
        const w = new Worker(workerPath, { workerData: { koffiPath, testHooks } });
        w.unref();
        w.on('message', ({ id, ok, seCode, lastError, error, started }) => {
            const call = waiting.get(id);
            if (!call) return;
            if (started) { call.started?.(); return; }
            waiting.delete(id);
            if (![...waiting.values()].some((c) => c.worker === w)) w.unref();
            call.done(error ? { ok: false, error: `Windows could not open it (${error})` } : ok ? { ok: true } : { ok: false, error: openError(seCode, lastError) });
        });
        // only the calls this thread owned fail; a newer thread's calls carry on
        const gone = () => {
            if (worker === w) worker = null;
            for (const [id, call] of waiting) if (call.worker === w) { waiting.delete(id); call.done({ ok: false, error: 'Windows could not open it (the shell thread stopped)' }); }
        };
        w.on('error', gone);
        w.on('exit', gone);
        worker = w;
        return w;
    }
    function post(message, call) {
        const id = nextId++;
        const w = start();
        waiting.set(id, { ...call, worker: w });
        w.ref();   // held only while a call waits, so the answer is not lost to an engine that is otherwise idle
        w.postMessage({ id, ...message });
    }
    return {
        shellOpen: (target) => new Promise((done) => post({ target: String(target) }, { done })),
        busy: () => waiting.size > 0,
        testSleep(ms) {
            if (!testHooks) throw new Error('test hooks are off');
            let started;
            const startedP = new Promise((r) => { started = r; });
            const doneP = new Promise((done) => post({ sleepMs: Number(ms) }, { done, started }));
            return { started: startedP, done: doneP };
        },
        stop() {
            const w = worker;
            worker = null;
            for (const [id, call] of waiting) { waiting.delete(id); call.done({ ok: false, error: 'stopped' }); }
            return w ? w.terminate() : Promise.resolve();
        },
    };
}

/**
 * exitProcess(code): process.exit, except while a shell call is still blocked inside native code (a dead network share):
 * process.exit joins every worker thread and Worker.terminate() cannot interrupt native code, so the engine would hang
 * for as long as Windows takes. Then the process's 'exit' listeners run and kernel32 TerminateProcess ends it at once
 * (ExitProcess could deadlock in DLL detach on a lock the blocked thread holds; TerminateProcess notifies no DLL). The link
 * is flushed before this is called (app.quit / app.exit).
 */
function createNative({ koffi = null, platform = process.platform, shellThread = null, testHooks = false, processExit = (code) => process.exit(code) } = {}) {
    let w = null;
    let thread = shellThread;
    const lib = () => {
        if (w) return w;
        if (platform !== 'win32') throw new Error('Windows only');
        const k = koffi || require('koffi');
        const shell32 = k.load('shell32.dll');
        const ole32 = k.load('ole32.dll');
        const kernel32 = k.load('kernel32.dll');
        w = {
            k,
            getKnownFolder: shell32.func('int32_t __stdcall SHGetKnownFolderPath(const void *rfid, uint32_t flags, void *token, _Out_ void **path)'),
            coTaskMemFree: ole32.func('void __stdcall CoTaskMemFree(void *p)'),
            getCurrentProcess: kernel32.func('void * __stdcall GetCurrentProcess()'),
            terminateProcess: kernel32.func('int __stdcall TerminateProcess(void *process, uint32_t code)'),
        };
        return w;
    };
    const shellThread_ = () => { if (!thread) thread = createShellThread({ testHooks }); return thread; };
    return {
        knownFolder(key) {
            const id = KNOWN_FOLDERS[key];
            if (!id) return null;
            const l = lib();
            const out = [null];
            const hr = l.getKnownFolder(guidBytes(id), 0, null, out);
            try {
                return hr === 0 && out[0] ? l.k.decode(out[0], 'char16_t', -1) : null;
            } finally {
                if (out[0]) l.coTaskMemFree(out[0]);
            }
        },
        async shellOpen(target) {
            if (platform !== 'win32') return { ok: false, error: 'Windows only' };
            return shellThread_().shellOpen(target);
        },
        testShellSleep: (ms) => shellThread_().testSleep(ms),
        exitProcess(code) {
            if (thread?.busy() && platform === 'win32') {
                try { process.exitCode = code; process.emit('exit', code); } catch { /* an exit listener's failure must not stop the exit */ }
                try { const l = lib(); l.terminateProcess(l.getCurrentProcess(), code >>> 0); } catch { /* fall through */ }
            }
            processExit(code);
        },
    };
}

// ── require('electron') ──────────────────────────────────────────────────────────────────────
const VIRTUAL_ID = path.join(__dirname, '__electron__.js');

/** Makes require('electron') (exactly that id, from any module) return `electron`. Returns an uninstall function. */
function installResolver(electron) {
    const m = new Module(VIRTUAL_ID, null);
    m.filename = VIRTUAL_ID;
    m.paths = [];
    m.exports = electron;
    m.loaded = true;
    Module._cache[VIRTUAL_ID] = m;
    const original = Module._resolveFilename;
    const resolveElectron = function (request, ...rest) {
        if (request === 'electron') return VIRTUAL_ID;
        return original.call(this, request, ...rest);
    };
    Module._resolveFilename = resolveElectron;
    return () => {
        if (Module._resolveFilename === resolveElectron) Module._resolveFilename = original;
        delete Module._cache[VIRTUAL_ID];
    };
}

// ── the shim ─────────────────────────────────────────────────────────────────────────────────
const noop = () => {};
const quietly = (p) => { Promise.resolve(p).catch(noop); };
/** Failures the link itself makes (host-link.js), as opposed to codes the bridge answers with. */
const LINK_CODES = new Set(['failed', 'timeout', 'link_closed', 'too_large', 'unencodable']);
/** shell.open: a target can take a while to open (a sleeping network share); the bridge answers when Windows does. */
const SHELL_OPEN_TIMEOUT_MS = 60000;

function createElectronShim({ link, handshake, native = createNative(), safeStorage = createSafeStorage(), exit = (code) => (native.exitProcess ? native.exitProcess(code) : process.exit(code)),
    env = process.env, version = require('../../package.json').version }) {
    const paths = new Map([['userData', handshake.userData]]);
    const engineLog = (level, message) => link.notify('engine.log', { level, message });
    const smoke = env.CF_SMOKE === '1';
    let smokePcmFrames = 0;
    let markReady;
    const readyPromise = new Promise((r) => { markReady = r; });
    let ready = false;
    readyPromise.then(() => { ready = true; });

    // ── app ──
    const app = new EventEmitter();
    let quitting = false;
    let exiting = false;
    function finish(code) {
        if (exiting) return;
        exiting = true;
        let flushed = false;
        const go = () => { if (flushed) return; flushed = true; exit(code); };
        Promise.resolve().then(() => link.flush()).then(go, go);
        setTimeout(go, 1000);   // a stuck pipe never keeps the engine alive
    }
    const preventable = () => { const ev = { defaultPrevented: false, preventDefault() { ev.defaultPrevented = true; } }; return ev; };
    function emitSafely(target, name, ...args) {
        try { target.emit(name, ...args); } catch (e) { process.stderr.write(`studio-engine: a ${name} handler failed: ${e?.message}\n`); }
    }
    Object.assign(app, {
        isPackaged: true,
        commandLine: { appendSwitch: noop },
        getVersion: () => version,
        getPath(name) {
            if (paths.has(name)) return paths.get(name);
            if (Object.prototype.hasOwnProperty.call(KNOWN_FOLDERS, name)) {
                const p = native.knownFolder(name);
                if (p) return p;
            } else if (name === 'home') return os.homedir();
            else if (name === 'temp') return os.tmpdir();
            else if (name === 'exe') return handshake.hostExe || process.execPath;
            else if (name === 'logs') return path.join(app.getPath('userData'), 'logs');
            throw new Error(`Failed to get '${name}' path`);
        },
        setPath(name, p) { paths.set(name, p); },
        setAppUserModelId: noop,
        requestSingleInstanceLock: () => true,
        // main.js app:registerLinks (Studio's "register links" button): the app registers its own exe for the links
        // (bridge app.registerLinks; while Electron Studio is installed this is how the app takes them over).
        setAsDefaultProtocolClient(protocol) {
            if (String(protocol) !== 'certifried-studio') return false;
            quietly(link.request('app.registerLinks', {}));
            return true;
        },
        isDefaultProtocolClient: () => true,
        setLoginItemSettings(opts = {}) { quietly(link.request('app.setLoginItem', { openAtLogin: !!opts.openAtLogin })); },
        whenReady: () => readyPromise,
        isReady: () => ready,
        quit() {
            if (quitting || exiting) return;
            quitting = true;
            setImmediate(() => {
                const before = preventable();
                emitSafely(app, 'before-quit', before);
                if (before.defaultPrevented) { quitting = false; return; }
                const will = preventable();
                emitSafely(app, 'will-quit', will);
                if (will.defaultPrevented) { quitting = false; return; }
                emitSafely(app, 'quit', {}, 0);
                finish(0);
            });
        },
        exit(code = 0) { finish(Number(code) || 0); },
    });

    // ── ipcMain and the registry ──
    const handlers = new Map();
    const ipcMain = new EventEmitter();
    ipcMain.setMaxListeners(0);
    Object.assign(ipcMain, {
        handle(channel, fn) {
            if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
            handlers.set(channel, fn);
        },
        removeHandler(channel) { handlers.delete(channel); },
    });
    const ipcEvent = (sender) => ({ sender, senderFrame: null, processId: 0, frameId: 0, returnValue: undefined, reply: noop });
    const emitIpc = (channel, sender, ...args) => emitSafely(ipcMain, channel, ipcEvent(sender), ...args);

    const pushFns = new Set();
    let dock = null;    // the window that loaded index.html
    let audio = null;   // the window that loaded audio.html
    const registry = {
        list: () => [...handlers.keys()],
        async invoke(channel, payload) {
            const fn = handlers.get(channel);
            if (!fn) throw Object.assign(new Error(`nothing handles ${channel}`), { code: 'unknown_channel' });
            const r = await fn(ipcEvent(dock && !dock.isDestroyed() ? dock.webContents : null), payload);
            if (smoke && channel === 'state:get' && r && r.state && typeof r.state === 'object') return { ...r, state: { ...r.state, smoke: { pcmFrames: smokePcmFrames } } };
            return r;
        },
        onPush(fn) { pushFns.add(fn); return () => pushFns.delete(fn); },
        dockWebContents: () => (dock && !dock.isDestroyed() ? dock.webContents : null),
    };

    // ── sounds for the bridge's player ──
    const soundDirs = () => { const ud = app.getPath('userData'); return [path.join(ud, 'Sounds'), path.join(ud, 'Dashboard sounds')]; };
    const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
    let soundPort = 0;
    let loggedOtherFile = false;
    /** main.js's file:// sound URLs -> the page server's /sounds/<name> (the bridge cannot read file:// for us). */
    function soundSrc(src) {
        if (typeof src !== 'string' || !/^file:/i.test(src)) return src;
        let full = null;
        try { full = fileURLToPath(src); } catch { full = null; }
        const at = full && soundPort ? soundDirs().findIndex((d) => samePath(d, path.dirname(full))) : -1;
        if (at < 0) {
            if (!loggedOtherFile) { loggedOtherFile = true; engineLog('warn', soundPort ? 'a sound outside the Sounds folders was passed on as a file:// address; the app may not play it' : 'a sound was passed on as a file:// address before the page server was up; the app may not play it'); }
            return src;
        }
        return `http://127.0.0.1:${soundPort}/sounds/${encodeURIComponent(path.basename(full))}${at === 1 ? '?from=dashboard' : ''}`;
    }

    // ── windows ──
    const deviceList = (list) => (Array.isArray(list) ? list : Array.isArray(list?.devices) ? list.devices : [])
        .filter((d) => d && (d.id != null || d.name != null))
        .map((d) => {
            const id = String(d.id ?? d.name);
            // mic.sources' group (mic | other | desktop, fix round 1): which sources Studio may pick as the microphone
            return { id, groupId: '', label: String(d.label ?? d.name ?? id), ...(typeof d.group === 'string' ? { group: d.group } : {}) };
        });

    function audioSend(wc, channel, data) {
        switch (channel) {
        case 'audio:play':
            link.request('sound.play', data && typeof data === 'object' ? { ...data, src: soundSrc(data.src) } : data).catch(() => { if (audio?.webContents === wc) emitIpc('audio:error', wc, String(data?.id), 'playback_error'); });
            break;
        case 'audio:stop': quietly(link.request('sound.stop', { id: data ?? null })); break;
        case 'audio:pc-feedback': quietly(link.request('sound.tone', data)); break;
        case 'voice:start':
            // a reason the bridge gives passes through (today's names: NotFoundError, NotReadableError, ...); the link's own
            // failures (no answer in 15 s, link closed) read as today's generic 'mic_error'
            link.request('mic.start', data).catch((e) => { if (audio?.webContents === wc) emitIpc('voice:mic', wc, 'error', e?.code && !LINK_CODES.has(e.code) ? String(e.code) : 'mic_error'); });
            break;
        case 'voice:stop': quietly(link.request('mic.stop', {})); break;
        case 'audio:devices': {
            const method = data?.kind === 'audioinput' ? 'mic.sources' : 'sound.devices';
            link.request(method, {}).then(deviceList, () => []).then((list) => { if (!wc.isDestroyed()) emitIpc('audio:reply', wc, data?.id, list); });
            break;
        }
        default: break;
        }
    }

    /** prompt.show {promptId, ...question}; while it is open, main.js closing the window early sends prompt.close. */
    function startPrompt(win) {
        const wc = win.webContents;
        const promptId = `p${wc.id}`;
        Promise.resolve()
            .then(() => { const get = handlers.get('prompt:get'); return get ? get(ipcEvent(wc)) : null; })
            .then((prompt) => {
                if (!prompt || win.isDestroyed()) return null;
                const timeoutMs = Math.max(1000, Number(prompt.timeoutMs) || 30000) + 5000;
                win._openPrompt = promptId;
                return link.request('prompt.show', { promptId, ...prompt }, { timeoutMs }).then((r) => (r && typeof r === 'object' && 'value' in r ? r.value : r));
            })
            .catch(() => null)
            .then((value) => {
                win._openPrompt = null;
                if (!win.isDestroyed()) emitIpc('prompt:answer', wc, value == null ? null : value);
            });
    }

    let nextWebContentsId = 1;
    class WebContents extends EventEmitter {
        constructor(win) {
            super();
            this.id = nextWebContentsId++;
            this._win = win;
        }
        send(channel, ...args) {
            const win = this._win;
            if (win.isDestroyed()) return;
            if (win._kind === 'dock') { for (const fn of [...pushFns]) { try { fn(channel, args[0]); } catch { /* one subscriber's failure is not main's */ } } } else if (win._kind === 'audio') audioSend(this, channel, args[0]);
        }
        executeJavaScript() { return Promise.resolve(undefined); }
        setWindowOpenHandler(fn) { this._openHandler = fn; }
        isDestroyed() { return this._win.isDestroyed(); }
    }

    class BrowserWindow extends EventEmitter {
        constructor() {
            super();
            this._kind = 'other';
            this._file = null;
            this._destroyed = false;
            this._openPrompt = null;   // prompt.show sent and not answered yet
            this.webContents = new WebContents(this);
        }
        loadFile(file) {
            const base = path.basename(String(file)).toLowerCase();
            this._file = String(file);
            this._kind = base === 'index.html' ? 'dock' : base === 'audio.html' ? 'audio' : base === 'prompt.html' ? 'prompt' : 'other';
            if (this._kind === 'dock') dock = this;
            if (this._kind === 'audio') audio = this;
            setImmediate(() => {
                if (this._destroyed) return;
                emitSafely(this.webContents, 'did-finish-load');
                if (this._kind !== 'dock') emitSafely(this, 'ready-to-show');
                if (this._kind === 'prompt') startPrompt(this);
            });
            return Promise.resolve();
        }
        show() {
            if (this._kind === 'dock') quietly(link.request('window.show', {}));
        }
        focus() { if (this._kind === 'dock') quietly(link.request('window.show', {})); }
        hide() {}
        isMinimized() { return false; }
        restore() {}
        isDestroyed() { return this._destroyed; }
        close() {
            if (this._destroyed) return;
            const ev = preventable();
            emitSafely(this, 'close', ev);
            if (!ev.defaultPrevented) this.destroy();
        }
        destroy() {
            if (this._destroyed) return;
            this._destroyed = true;
            if (this._openPrompt) { const promptId = this._openPrompt; this._openPrompt = null; quietly(link.request('prompt.close', { promptId })); }
            if (dock === this) dock = null;
            if (audio === this) audio = null;
            emitSafely(this, 'closed');
        }
        reload() { /* the app's dock reloads its own page */ }
        removeMenu() {}
        setAlwaysOnTop() {}
        setBackgroundColor() {}
    }

    // ── tray and menu ──
    let trayItems = new Map();
    let theTray = null;
    class Tray extends EventEmitter {
        constructor(image) { super(); this._image = image; this._destroyed = false; theTray = this; }
        setImage(image) { this._image = image; }
        setToolTip(text) { this._tip = String(text || ''); }
        setContextMenu(menu) {
            const items = [];
            const map = new Map();
            (menu?.items || []).forEach((it, i) => {
                if (!it || it.type === 'separator') return;
                const id = `t${i}`;
                const enabled = it.enabled !== false;
                items.push({ id, label: String(it.label ?? ''), enabled });
                map.set(id, { enabled, click: typeof it.click === 'function' ? it.click : null });
            });
            trayItems = map;
            quietly(link.request('tray.set', { items }));
        }
        destroy() { this._destroyed = true; if (theTray === this) theTray = null; }
        isDestroyed() { return this._destroyed; }
    }
    const Menu = {
        buildFromTemplate: (template) => ({ items: (template || []).map((t) => ({ ...t })) }),
    };

    // ── global shortcuts ──
    const shortcuts = new Map();   // accelerator -> { id, cb }
    let nextShortcut = 1;
    const globalShortcut = {
        register(accelerator, cb) {
            const acc = String(accelerator);
            if (shortcuts.has(acc)) return false;
            const id = `k${nextShortcut++}`;
            shortcuts.set(acc, { id, cb });
            // true at once, as the brief says (hotkeys.js reads it synchronously); a refusal arrives later: logged, and the
            // entry is dropped so a stray press can never run a stale callback
            link.request('hotkey.register', { id, accelerator: acc }).catch((e) => {
                if (shortcuts.get(acc)?.id === id) shortcuts.delete(acc);
                engineLog('warn', `the app could not register the shortcut ${acc} (${e?.code || 'refused'})`);
            });
            return true;
        },
        unregister(accelerator) {
            const s = shortcuts.get(String(accelerator));
            if (!s) return;
            shortcuts.delete(String(accelerator));
            quietly(link.request('hotkey.unregister', { id: s.id }));
        },
        unregisterAll() { for (const acc of [...shortcuts.keys()]) globalShortcut.unregister(acc); },
        isRegistered: (accelerator) => shortcuts.has(String(accelerator)),
    };

    // ── shell, dialog, clipboard, session, nativeImage ──
    /** '' or why not (R20b: the app opens it). */
    async function hostOpen(target) {
        try {
            const r = await link.request('shell.open', { target }, { timeoutMs: SHELL_OPEN_TIMEOUT_MS });
            return typeof r === 'string' ? r : '';
        } catch (e) {
            // the app's own words: a target it refuses (bad_params), or too many opens waiting (busy)
            if (e?.code === 'bad_params' || e?.code === 'busy') return String(e.message || 'Studio does not open that');
            return `Windows could not open it (${e?.code || 'failed'})`;
        }
    }
    const pidOf = (r) => ({ pid: Number.isInteger(r?.pid) ? r.pid : null });
    const shell = {
        async openExternal(url) {
            const error = await hostOpen(String(url));
            if (error) throw new Error(error);
        },
        openPath: (p) => hostOpen(String(p)),
        showItemInFolder(p) {
            const full = path.win32.normalize(String(p || ''));
            const explorer = windowsPath(env, 'explorer.exe');
            if (!p || full.includes('"') || !explorer) return;
            quietly(shell.launch({ file: explorer, args: ['/select,', full] }));
        },
        async launch({ file, args = [], cwd, hidden = false } = {}) {
            const params = { file: String(file), args: (Array.isArray(args) ? args : []).map(String), ...(cwd ? { cwd: String(cwd) } : {}), hidden: !!hidden };
            return pidOf(await link.request('shell.launch', params));
        },
        async runScript({ file, args = [], cwd } = {}) {
            const params = { file: String(file), args: (Array.isArray(args) ? args : []).map(String), ...(cwd ? { cwd: String(cwd) } : {}) };
            return pidOf(await link.request('shell.runScript', params));
        },
        async readShortcutLink(p) {
            const r = (await link.request('shell.readShortcut', { path: String(p) })) || {};
            const str = (v) => (typeof v === 'string' ? v : '');
            return { target: str(r.target), args: str(r.args), cwd: str(r.cwd), description: str(r.description), icon: str(r.icon), iconIndex: Number(r.iconIndex) || 0 };
        },
    };
    const dialog = {
        async showOpenDialog(a, b) {
            const o = (b !== undefined ? b : a) || {};
            const params = {};
            for (const k of ['title', 'defaultPath', 'buttonLabel', 'filters', 'properties']) if (o[k] !== undefined) params[k] = o[k];
            try {
                const r = (await link.request('dialog.open', params, { timeoutMs: 0 })) || {};
                const filePaths = Array.isArray(r.filePaths) ? r.filePaths.filter((f) => typeof f === 'string') : [];
                return { canceled: !!r.canceled || !filePaths.length, filePaths };
            } catch { return { canceled: true, filePaths: [] }; }
        },
        showErrorBox(title, content) { link.notify('dialog.error', { title: String(title ?? ''), content: String(content ?? '') }); },
    };
    const clipboard = { writeText(text) { quietly(link.request('clipboard.write', { text: String(text ?? '') })); } };
    const session = { defaultSession: { setPermissionCheckHandler: noop, setPermissionRequestHandler: noop } };
    const nativeImage = {
        createFromPath(p) {
            const img = { path: String(p), isEmpty: () => !fs.existsSync(img.path), resize: () => img };
            return img;
        },
    };

    // ── bridge events ──
    const toAudio = (channel, ...args) => { if (audio && !audio.isDestroyed()) emitIpc(channel, audio.webContents, ...args); };
    link.onEvent('sound.started', (d) => toAudio('audio:started', String(d?.id)));
    link.onEvent('sound.ended', (d) => toAudio('audio:ended', String(d?.id)));
    link.onEvent('sound.error', (d) => toAudio('audio:error', String(d?.id), String(d?.reason || 'playback_error')));
    link.onEvent('mic.state', (d) => toAudio('voice:mic', String(d?.state || 'off'), d?.reason == null ? undefined : String(d.reason)));
    link.onPcm(({ level, samples }) => {
        if (smoke) smokePcmFrames++;
        if (!audio || audio.isDestroyed()) return;
        toAudio('voice:pcm', samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.length));
        toAudio('voice:level', level);
    });
    link.onEvent('hotkey.pressed', (d) => {
        const s = [...shortcuts.values()].find((x) => x.id === d?.id);
        // an id the engine no longer holds (its hotkey.register timed out and was dropped, or it was unregistered): the
        // app still has it, so tell it to let go
        if (!s) { if (d?.id != null) quietly(link.request('hotkey.unregister', { id: d.id })); return; }
        try { s.cb(); } catch { /* main's own errors */ }
    });
    link.onEvent('tray.click', (d) => {
        if (d?.id == null) { if (theTray) emitSafely(theTray, 'click', {}); return; }
        const it = trayItems.get(String(d.id));
        if (it && it.enabled && it.click) { try { it.click(); } catch { /* main's own errors */ } }
    });
    link.onEvent('link', (d) => { if (typeof d?.url === 'string' && d.url) emitSafely(app, 'second-instance', preventable(), [handshake.hostExe || process.execPath, d.url], process.cwd()); });
    link.onEvent('host.quit', () => app.quit());

    const electron = { app, BrowserWindow, Tray, Menu, ipcMain, safeStorage, globalShortcut, shell, nativeImage, session, dialog, clipboard };
    return {
        electron, registry, markReady: () => markReady(), soundDirs,
        setSoundPort(port) { soundPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : 0; },
    };
}

module.exports = { createElectronShim, installResolver, createNative, createShellThread, openError, KNOWN_FOLDERS };
