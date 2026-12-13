'use strict';
/*
 * studio-engine (Task 2.2): Studio's Electron main process (src/main/main.js, unchanged) running on plain Node 22 as a
 * child of the CertiFried Studio app. `node engine-main.js`; the app's bridge writes one handshake line on stdin:
 *
 *   {v:1, userData, resourcesPath, appVersion, hostExe, obs:{port, password}, token, httpPort:0}
 *
 * then stdin and stdout carry frames (host-link.js). stdout carries only frames: anything else written to it (console.log,
 * a dependency) goes to stderr. The handshake's token and OBS password are never logged.
 *
 * Boot order (ruling R1):
 *   1. read the handshake
 *   2. environment: CF_STUDIO_HOST=app, CF_STUDIO_HOST_EXE, CF_STUDIO_OBS_DIR=<config root>,
 *      CF_STUDIO_OBS_CONFIG=<config root>\plugin_config\obs-websocket\config.json; process.resourcesPath
 *      (config root: the folder holding the handshake's userData, <config root>\studio, ruling R19: the installed app's
 *      %APPDATA%\certifried-studio-app, and a portable app's own <app>\config\certifried-studio-app, never the installed
 *      one's). CF_STUDIO_USER_DATA is never set (ruling R8; an inherited one is
 *      removed): the shim's getPath('userData') is the handshake's folder, and that variable would also move main.js's
 *      Loupedeck key file and screenshots into it.
 *   3. require('electron') -> the shim (electron-shim.js)
 *   4. runImportIfNeeded(handshake): Task 2.4's import of Electron Studio's settings (import-electron.js), from
 *      %APPDATA%\CertiFried Studio into userData. Decided once, at the first start (no marker
 *      userData\.electron-import.json): no Electron Studio, or a settings.json with more than step 5's OBS keys, writes
 *      the marker 'none' and it never runs; else it runs (also after a first start whose marker could not be written:
 *      step 5 then leaves only the OBS keys), and again while the marker says 'pending' (at most 3 attempts); the backup
 *      goes to <config root>\backups (config root: the folder holding userData when userData is <config root>\studio, else
 *      %APPDATA%\certifried-studio-app). A failed import never stops the engine.
 *   5. the handshake's OBS port into settings.json (obs.port, obs.host = 127.0.0.1) and its password into the secret
 *      obsPassword, with config.js and DPAPI (an empty password leaves the saved secret alone, ruling R2)
 *   6. the page server (renderer-server.js, Task 2.3) listens on 127.0.0.1:<handshake httpPort, 0 = any free port>, with
 *      the handshake's token; the shim learns its port for the bridge's /sounds/ URLs. It starts before main.js so that no
 *      sound main.js plays can go out before the port is known. If it cannot listen, the engine says so and exits 2.
 *   7. app.whenReady() resolves; require('../main/main.js'); once its whenReady body has run: engine.ready {httpPort}
 *      (announceReady, with the page server's port). The app's dock then opens http://127.0.0.1:<port>/auth and fetches
 *      /auth?t=<token> from that page (the token is never in an address it visits).
 *   7b. the built-in CertiFried docks (Task 2.7): first importAppDocks (the dock key of CertiFried docks the app's own
 *      OBS settings already had), then createDockSync: Studio's chat, activity and controls dock addresses go to the
 *      bridge as the request docks.set {docks:[{id, title, url}], notice}, at start and whenever they change. A new dock
 *      key is only ever made when the person asks for it in the app (the bridge's event docks.reconnect)
 *   8. Recent activity: the attempt's summary (when it brought something over) and the marker's notices (for 7 days after
 *      the attempt that wrote them, readImportNotices; so at every start in that time): one 'activity' push each to any
 *      page already open, and from then on in every state:get and 'state' push (main.js's activity list is its own; the
 *      feed merges them in, so a page opened later shows them too)
 *
 * The engine quits (main.js's will-quit clean-up, then exit 0) on the bridge's host.quit event and when the link closes
 * (stdin ended: the app is gone; or a bad frame).
 *
 * The bridge's request import.electron (Task 4.1, the app's first-run wizard "Bring over CertiFried Studio") is answered
 * once step 4 has run, with importElectronReply: this start's attempt and the marker's decision and notices. It never
 * runs the import again: main.js is loaded by then and keeps its own copy of the settings; a 'pending' import is retried
 * at the next start, as before.
 *
 * Tests only: CF_STUDIO_ENGINE_TEST=1 lets the bridge side call `test.invoke {channel, payload}`, which runs an ipcMain
 * handler through the registry as the dock window would, and `test.shellBlock {ms}`, which blocks the shell thread in
 * kernel32 Sleep (answered once it sleeps) to prove a pending shell call never holds up the engine's exit. Without it the
 * bridge's requests get 'unknown_method'.
 *
 * Exit: app.quit/app.exit and the fallbacks end through native.exitProcess, which does not wait for a shell call stuck in
 * native code (electron-shim.js createNative).
 */
const path = require('node:path');
const { readHandshake, createHostLink } = require('./host-link');
const { createRendererServer, TOKEN_RE } = require('./renderer-server');
const fs = require('node:fs');
const { importElectronStudio, readImportNotices, importSummary, MARKER } = require('./import-electron');

const CONFIG_DIR = 'certifried-studio-app';
const ELECTRON_STUDIO_DIR = 'CertiFried Studio';
const STUDIO_DIR = 'studio';
const HANDSHAKE_TIMEOUT_MS = 30000;

const codeError = (code, message) => Object.assign(new Error(message), { code });

/** Everything written to stdout goes to stderr from now on; the returned function writes to the real stdout (frames). */
function redirectStdout(stdout = process.stdout, stderr = process.stderr) {
    const raw = stdout.write.bind(stdout);
    stdout.write = (chunk, encoding, cb) => stderr.write(chunk, encoding, cb);
    return (buf, cb) => raw(buf, cb);
}

function validateHandshake(h) {
    if (h.v !== 1) throw codeError('bad_handshake', `handshake version ${h.v} is not supported`);
    if (typeof h.userData !== 'string' || !path.isAbsolute(h.userData)) throw codeError('bad_handshake', 'the handshake has no userData folder');
    if (typeof h.token !== 'string' || !TOKEN_RE.test(h.token)) throw codeError('bad_handshake', 'the handshake has no usable token');
    if (h.httpPort !== undefined && !(Number.isInteger(h.httpPort) && h.httpPort >= 0 && h.httpPort <= 65535)) throw codeError('bad_handshake', 'the handshake httpPort is not a port number');
    return h;
}

function appDataDir(env = process.env) {
    let base = env.APPDATA;
    if (!base) { try { base = require('./electron-shim').createNative().knownFolder('appData'); } catch { base = null; } }
    return base || path.join(require('node:os').homedir(), 'AppData', 'Roaming');
}

function configRoot(env = process.env) {
    return path.join(appDataDir(env), CONFIG_DIR);
}

/** The app's config root for the import's backup: userData's folder when userData is <config root>\studio (installed and
 *  portable), else %APPDATA%\certifried-studio-app, never some other parent (a test's userData sits in %TEMP%). */
function studioConfigRoot(userData, env = process.env) {
    return path.basename(userData).toLowerCase() === STUDIO_DIR ? path.dirname(userData) : configRoot(env);
}

function engineEnv(handshake, env = process.env) {
    env.CF_STUDIO_HOST = 'app';
    if (typeof handshake.hostExe === 'string' && handshake.hostExe) env.CF_STUDIO_HOST_EXE = handshake.hostExe;
    delete env.CF_STUDIO_USER_DATA;   // R8
    const root = path.dirname(handshake.userData);   // R19: the app's config root, installed or portable
    env.CF_STUDIO_OBS_DIR = root;
    env.CF_STUDIO_OBS_CONFIG = path.join(root, 'plugin_config', 'obs-websocket', 'config.json');
    return env;
}

/** Task 2.4: Electron Studio's settings, before the OBS settings are written and main.js starts. Never throws. */
async function runImportIfNeeded(handshake, { env = process.env, importer = importElectronStudio, safeStorage = undefined, logger = null } = {}) {
    const root = studioConfigRoot(handshake.userData, env);
    try {
        return await importer({
            from: path.join(appDataDir(env), ELECTRON_STUDIO_DIR),
            to: handshake.userData,
            configRoot: root,
            backupRoot: path.join(root, 'backups'),
            safeStorage,
            logger,
        });
    } catch (e) {
        return { ran: true, state: null, imported: [], skipped: [], failed: ['io'], notices: ['Studio could not bring over the settings of the CertiFried Studio you used before'], error: e?.code || 'error' };
    }
}

const REPLY_ITEMS = 64;
const REPLY_ITEM_CHARS = 300;
const replyList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, REPLY_ITEMS).map((x) => x.slice(0, REPLY_ITEM_CHARS)) : []);
const replyString = (v) => (typeof v === 'string' ? v.slice(0, REPLY_ITEM_CHARS) : null);

/**
 * import.electron's answer (Task 4.1): {ran, state, reason, imported, skipped, failed, notices, summary}. state and reason
 * are this attempt's, else the marker's (none | pending | done | failed; reason no-electron | existing-settings |
 * electron-gone); the lists are this attempt's; notices are the marker's for its 7 days (readImportNotices), or an attempt
 * that threw its own; summary is the Recent activity line (importSummary) or null. Strings only, capped.
 */
function importElectronReply(result, userData) {
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(path.join(userData, MARKER), 'utf8')); } catch { marker = null; }
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) marker = {};
    const r = result && typeof result === 'object' ? result : {};
    const shown = readImportNotices(userData);
    return {
        ran: r.ran === true,
        state: replyString(r.state) ?? replyString(marker.state),
        reason: replyString(marker.reason),
        imported: replyList(r.imported),
        skipped: replyList(r.skipped),
        failed: replyList(r.failed),
        notices: replyList(shown.length ? shown : (r.error ? r.notices : [])),
        summary: replyString(r.ran === true ? importSummary({ ...r, imported: replyList(r.imported) }) : null),
    };
}

/**
 * Recent activity entries from the engine itself (the import's notices). main.js keeps its own list (uiState().activity);
 * the wrapped registry merges these into every state:get result and every 'state' push, by time, without changing
 * main.js's objects. add(items) takes texts (a notice: ok false) or {title, ok, detail}; returns the entries.
 */
function createActivityFeed(registry) {
    const entries = [];
    const merged = (list) => [...list, ...entries].sort((a, b) => (Number(a?.t) || 0) - (Number(b?.t) || 0));
    const withEntries = (state) => (entries.length && state && Array.isArray(state.activity) ? { ...state, activity: merged(state.activity) } : state);
    const wrapped = {
        ...registry,
        async invoke(channel, payload) {
            const r = await registry.invoke(channel, payload);
            return channel === 'state:get' && r && r.state ? { ...r, state: withEntries(r.state) } : r;
        },
        onPush(fn) { return registry.onPush((channel, data) => fn(channel, channel === 'state' ? withEntries(data) : data)); },
    };
    return {
        registry: wrapped,
        add(items, { now = Date.now() } = {}) {
            const added = items.map((it) => (typeof it === 'string'
                ? { t: now, kind: 'info', title: it, ok: false }
                : { t: now, kind: 'info', title: String(it.title), ...(it.detail ? { detail: String(it.detail) } : {}), ok: it.ok !== false }));
            entries.push(...added);
            return added;
        },
    };
}

/** The import's lines for Recent activity: this attempt's summary (built from what it brought over), then the notices to
 *  show (the marker's, readImportNotices; an import that threw has only its own). */
function importActivity(result, shown = []) {
    const items = [];
    const summary = importSummary(result);
    if (summary) items.push({ title: summary, ok: true });
    const notices = result?.error ? result.notices : shown;
    return items.concat([...new Set(notices)]);
}

function writeObsSettings(handshake, { safeStorage, createConfig = require('../main/config').createConfig }) {
    const obs = handshake.obs && typeof handshake.obs === 'object' ? handshake.obs : {};
    const cfg = createConfig({ dir: handshake.userData, safeStorage });
    const port = Number(obs.port);
    const wrote = { port: false, password: false };
    if (Number.isInteger(port) && port > 0 && port < 65536) { cfg.update({ obs: { host: '127.0.0.1', port } }); wrote.port = true; }
    if (typeof obs.password === 'string' && obs.password) { cfg.setSecret('obsPassword', obs.password); wrote.password = true; }
    return wrote;
}

function engineLog(link, level, message) { link.notify('engine.log', { level, message }); }

/** A notice for the bridge: no control characters, at most 200 Unicode code points (the bridge's cap too). */
function noticeText(text) {
    return Array.from(String(text).replace(/[\x00-\x1f\x7f]/g, ' ')).slice(0, 200).join('');
}

/**
 * Task 2.7: the app's built-in CertiFried docks. Studio never makes a new dock key on its own (a new key revokes the old
 * one, with the chat and channel permissions the owner switched on for it on the Devices page).
 *
 *   send(payload)    the bridge's docks.set: {docks:[{id, title, url}], notice}; url '' = no dock key yet (the dock
 *                    offers "Set up CertiFried docks"); notice: why the last reconnect did not work, or ''
 *   start()          once main.js runs
 *   onState()        every 'state' push. Both read main.js's docks:current (the key in use or saved; never a new one)
 *                    and send when the payload differs from the last one sent (the bridge keeps its docks across
 *                    engine restarts and leaves an unchanged address alone).
 *   reconnect()      the person pressed "Set up CertiFried docks" or "Reconnect docks" in the app (event
 *                    docks.reconnect): docks:prepare, regenerate when a key exists (the server said it was replaced),
 *                    i.e. main.js's own "Show the addresses" / "Make new addresses". Always answered with a docks.set.
 * The URLs hold the dock key: never logged here.
 */
function createDockSync({ registry, send, docks = require('../main/obs-docks').DOCKS }) {
    // required here, not at the top: obs-docks loads host.js, which reads CF_STUDIO_HOST once, and engineEnv sets it
    // only after this module has loaded
    let sent = null;
    let busy = false;
    let again = false;
    let notice = '';
    const current = async () => {
        let r = null;
        try { r = await registry.invoke('docks:current', {}); } catch { r = null; }
        return r && r.ok === true && r.urls && typeof r.urls === 'object' ? r.urls : null;
    };
    async function sync() {
        if (busy) { again = true; return; }
        busy = true;
        try {
            do {
                again = false;
                const urls = await current();
                const payload = { docks: docks.map((d) => ({ id: d.key, title: d.title, url: typeof urls?.[d.key] === 'string' ? urls[d.key] : '' })), notice };
                const key = JSON.stringify(payload);
                if (key !== sent) {
                    sent = key;
                    // not delivered (refused, timed out, the link dropped): sent again next time. An app without
                    // docks.set (unknown_method) is asked once.
                    try { await send(payload); } catch (e) { if (e?.code !== 'unknown_method') sent = null; }
                }
            } while (again);
        } finally {
            busy = false;
        }
    }
    return {
        start: () => sync(),
        onState: () => sync(),
        async reconnect() {
            const had = !!(await current());
            let r = null;
            try { r = await registry.invoke('docks:prepare', { regenerate: had }); } catch { r = null; }
            notice = r && r.ok === true ? '' : noticeText(r?.error || 'CertiFried did not answer. Try again in a moment.');
            sent = null;   // always answer: the bridge waits for it
            return sync();
        },
    };
}

/**
 * Task 2.7: CertiFried docks the app's own OBS settings already had (user.ini ExtraBrowserDocks, e.g. imported from
 * OBS; the bridge reads them: docks.imported -> {docks:[{id, title, url}]}). main.js's docks:adopt keeps their dock key
 * when Studio has none yet (one usable address is enough; obs-docks.js pickImportedDockKey). docks.importDone
 * {docks:[{title, url}]} names exactly the entries with that key, which the bridge then takes out of the app's custom
 * browser docks; it is sent only when Studio uses that key. Entries Studio did not take (another key, Studio's own
 * different key, a failure to save) stay where they are. Never throws.
 */
async function importAppDocks({ link, registry }) {
    let r;
    try { r = await link.request('docks.imported', {}); } catch { return 'unsupported'; }
    const list = Array.isArray(r?.docks) ? r.docks.filter((d) => d && typeof d.url === 'string').map((d) => ({ id: String(d.id ?? ''), title: typeof d.title === 'string' ? d.title : '', url: d.url })) : [];
    if (!list.length) return 'none';
    let adopted;
    try { adopted = await registry.invoke('docks:adopt', { docks: list }); } catch { adopted = null; }
    if (!adopted || adopted.ok !== true) return 'failed';
    if (adopted.adopted !== true) return 'not-taken';
    const taken = Array.isArray(adopted.taken) ? adopted.taken.filter((d) => d && typeof d.url === 'string') : [];
    if (taken.length) {
        try { await link.request('docks.importDone', { docks: taken.map((d) => ({ title: String(d.title ?? ''), url: d.url })) }); } catch { /* offered again next time */ }
    }
    return 'adopted';
}

/** engine.ready {httpPort}: the page server's port, once main.js has started. The only place engine.ready is sent. */
function announceReady(link, httpPort) { link.notify('engine.ready', { httpPort }); }

async function main() {
    const write = redirectStdout();
    let handshake;
    let rest;
    try {
        ({ handshake, rest } = await readHandshake(process.stdin, { timeoutMs: HANDSHAKE_TIMEOUT_MS }));
        validateHandshake(handshake);
    } catch (e) {
        process.stderr.write(`studio-engine: ${e.message}\n`);
        process.exit(2);
        return;
    }

    let registry = null;
    // import.electron waits for step 4 (a request can come while the import still copies files).
    let markImportDone = () => {};
    const importDone = new Promise((resolve) => { markImportDone = resolve; });
    const testHooks = process.env.CF_STUDIO_ENGINE_TEST === '1';
    const { createElectronShim, installResolver, createNative } = require('./electron-shim');
    const native = createNative({ testHooks });
    const link = createHostLink({
        input: process.stdin,
        write,
        initial: rest,
        logger: { warn: (m) => process.stderr.write(`studio-engine: ${m}\n`) },
        onRequest: async (method, params) => {
            if (method === 'import.electron') return importElectronReply(await importDone, handshake.userData);
            if (testHooks && method === 'test.invoke' && registry) return registry.invoke(String(params?.channel), params?.payload);
            if (testHooks && method === 'test.shellBlock') { await native.testShellSleep(Number(params?.ms) || 30000).started; return { blocking: true }; }
            throw codeError('unknown_method', `unknown method ${method}`);
        },
    });
    process.stdout.on('error', () => link.close('output_error'));

    engineEnv(handshake);
    if (typeof handshake.resourcesPath === 'string' && handshake.resourcesPath) process.resourcesPath = handshake.resourcesPath;

    const shim = createElectronShim({ link, handshake, native });
    const feed = createActivityFeed(shim.registry);
    registry = feed.registry;
    installResolver(shim.electron);
    const onClose = (reason) => {
        process.stderr.write(`studio-engine: the link to the app closed (${reason}); quitting\n`);
        shim.electron.app.quit();
        setTimeout(() => native.exitProcess(0), 5000).unref();
    };
    if (link.closed) onClose('closed_early'); else link.on('close', onClose);

    const imported = await runImportIfNeeded(handshake, { safeStorage: shim.electron.safeStorage, logger: { warn: (m) => engineLog(link, 'warn', m) } });
    markImportDone(imported);
    if (imported.ran) engineLog(link, imported.failed.length ? 'warn' : 'info', `Electron Studio import (${imported.state || 'error'}): ${imported.imported.length} brought over, ${imported.skipped.length} skipped, ${imported.failed.length} to retry${imported.error ? ` (${imported.error})` : ''}`);
    const importNotices = readImportNotices(handshake.userData);
    try {
        const wrote = writeObsSettings(handshake, { safeStorage: shim.electron.safeStorage });
        if (!wrote.port) engineLog(link, 'warn', 'the app gave no usable OBS port; Studio keeps its saved one');
    } catch (e) {
        engineLog(link, 'warn', `the OBS connection settings could not be saved (${e.code || 'error'})`);
    }

    let server;
    try {
        server = await createRendererServer({
            token: handshake.token,
            port: handshake.httpPort || 0,
            rendererDir: path.join(__dirname, '..', 'renderer'),
            assetsDir: path.join(__dirname, '..', '..', 'assets'),
            soundDirs: shim.soundDirs(),
            registry: feed.registry,
            logger: { info: (m) => engineLog(link, 'info', m), warn: (m) => engineLog(link, 'warn', m), error: (m) => engineLog(link, 'error', m) },
        });
    } catch (e) {
        engineLog(link, 'error', `the Studio page server could not start (${e.code || 'error'})`);
        shim.electron.app.exit(2);
        return;
    }
    shim.setSoundPort(server.port);

    shim.markReady();
    engineLog(link, 'info', `starting Studio ${shim.electron.app.getVersion()} in CertiFried Studio ${String(handshake.appVersion || '').slice(0, 40)}`);
    require('../main/main.js');
    await new Promise((r) => setImmediate(r));   // main.js's whenReady body has run
    announceReady(link, server.port);
    const dockSync = createDockSync({ registry: shim.registry, send: (payload) => link.request('docks.set', payload) });
    link.onEvent('docks.reconnect', () => { dockSync.reconnect(); });
    importAppDocks({ link, registry: shim.registry }).then((how) => {
        if (how === 'adopted') engineLog(link, 'info', 'kept the dock key of the CertiFried docks in the app\'s OBS settings');
        shim.registry.onPush((channel) => { if (channel === 'state') dockSync.onState(); });
        dockSync.start();
    });
    for (const entry of feed.add(importActivity(imported, importNotices))) server.broadcast('activity', entry);
}

if (require.main === module) {
    main().catch((e) => {
        process.stderr.write(`studio-engine could not start: ${e?.message}\n`);
        process.exit(2);
    });
}

module.exports = { createDockSync, importAppDocks, noticeText, engineEnv, writeObsSettings, runImportIfNeeded, createActivityFeed, importActivity, importElectronReply, announceReady, validateHandshake, configRoot, studioConfigRoot, redirectStdout };
