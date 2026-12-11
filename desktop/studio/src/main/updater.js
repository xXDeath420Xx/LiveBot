'use strict';
/*
 * Updates.
 *
 * Installed copies (NSIS) use electron-updater with the generic feed https://certifriedmultitool.com/downloads/studio/
 * (latest.yml). The app is not code-signed; electron-updater still checks the download against the sha512 in
 * latest.yml before installing it. Updates download in the background and install when the app quits
 * (autoInstallOnAppQuit), or at once with "Restart and update". Studio never restarts by itself.
 *
 * The portable copy cannot replace itself, so it only reads latest.yml and says when a newer version is on the
 * download page.
 *
 * When checks run (0.2.16): 15 s after start, then every 2 hours. A check or download that fails with a 5xx, 408 or
 * 429 answer or a network error is tried again after 1, 5 and 15 minutes, then at the normal 2 hours. Other failures
 * (a 404, a broken latest.yml) wait the normal 2 hours. A manual check moves the schedule along like any other.
 * Before 0.2.16 a failed check (a Cloudflare 502 while the server restarted) waited 6 hours, and the window only ever
 * said "Could not check right now" once.
 *
 * No install ID (H-767, 0.2.5): electron-updater would send a random per-install UUID (x-user-staging-id, kept in
 * userData/.updaterId) for staged roll-outs, which CertiFried does not use. blankStagingId() makes every copy send the nil
 * UUID and removes the file older versions wrote.
 *
 *   createUpdater({ app, logger, isPortable, feedUrl, fetchImpl, onStatus, loadAutoUpdater?, timers?, now?, everyMs?, retryMs?, firstMs? })
 *     check({ manual })  run a check now (no-op while one runs or an update is ready); resolves to status
 *     installNow()       quit and install a downloaded update; true when it started
 *     start() / stop()   automatic checks on or off
 *     status             { state, current, version?, percent?, transferred?, total?, phase?, kind?, httpStatus?, retryable?,
 *                          lastCheckAt, lastOkAt, nextCheckAt, failures, auto }
 *       state: 'idle'|'checking'|'none'|'downloading'|'ready'|'error'|'portable-available'|'dev'
 *   retryDelay(failures, retryable)   the wait before the next try
 *   classifyError(e)                  { kind: 'server'|'network'|'download'|'other', httpStatus, retryable, message }
 */
const fs = require('node:fs');
const path = require('node:path');
const { FEED } = require('./site');
const { isApp } = require('./host');

const APP_UPDATE_TEXT = 'Updates come with CertiFried Studio';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const CHECK_EVERY_MS = 2 * 60 * 60 * 1000;
const RETRY_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
const FIRST_CHECK_MS = 15 * 1000;

/** Every copy sends the same nil staging ID; no .updaterId file is made, and one from an older version is deleted. */
function blankStagingId(au, userDataDir) {
    au.stagingUserIdPromise = { value: Promise.resolve(NIL_UUID) };
    if (userDataDir) { try { fs.unlinkSync(path.join(userDataDir, '.updaterId')); } catch { /* none */ } }
    return au;
}

function newer(a, b) {
    const pa = String(a).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b).split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
    return false;
}

function versionFromYml(text) {
    const m = String(text).match(/^version:\s*['"]?([0-9][0-9A-Za-z.-]*)/m);
    return m ? m[1] : null;
}

const NETWORK_RE = /net::ERR_|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ESOCKETTIMEDOUT|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|timed? ?out|network/i;

/** What kind of failure this was, and whether it is worth trying again soon. */
function classifyError(e) {
    const message = String(e?.message || e || '').split('\n')[0].trim().slice(0, 200);
    let httpStatus = Number(e?.statusCode || e?.status) || null;
    if (!httpStatus) { const m = message.match(/^(?:HTTP\s*)?(\d{3})\b/) || message.match(/\bHTTP (\d{3})\b/); if (m) httpStatus = Number(m[1]); }
    if (httpStatus) {
        const retryable = httpStatus >= 500 || httpStatus === 408 || httpStatus === 429;
        return { kind: retryable ? 'server' : 'other', httpStatus, retryable, message };
    }
    const text = `${e?.code || ''} ${e?.cause?.code || ''} ${message}`;
    if (NETWORK_RE.test(text)) return { kind: 'network', httpStatus: null, retryable: true, message };
    // A file that does not match latest.yml can be a release still being uploaded: try again soon.
    if (/ERR_CHECKSUM_MISMATCH|sha512 checksum mismatch/i.test(text)) return { kind: 'download', httpStatus: null, retryable: true, message };
    return { kind: 'other', httpStatus: null, retryable: false, message };
}

/** 1, 5, 15 minutes after the 1st, 2nd and 3rd failure in a row, then the normal interval. */
function retryDelay(failures, retryable, { everyMs = CHECK_EVERY_MS, retryMs = RETRY_MS } = {}) {
    if (!retryable || failures < 1) return everyMs;
    return retryMs[failures - 1] ?? everyMs;
}

function createUpdater({
    app, logger = null, isPortable = false, feedUrl = FEED, fetchImpl = globalThis.fetch, onStatus = () => {},
    loadAutoUpdater = () => require('electron-updater').autoUpdater,
    timers = { setTimeout, clearTimeout }, now = Date.now,
    everyMs = CHECK_EVERY_MS, retryMs = RETRY_MS, firstMs = FIRST_CHECK_MS, env = process.env,
}) {
    let current = null;
    try { current = app.getVersion(); } catch { /* tests */ }
    // Task 2.1: inside the all-in-one app the app updates Studio. No electron-updater, no timers, no feed requests.
    if (isApp(env)) {
        const text = APP_UPDATE_TEXT;
        const snap = () => ({ state: 'app', status: 'app', text, current, lastCheckAt: null, lastOkAt: null, nextCheckAt: null, failures: 0, auto: false });
        return {
            check() { return Promise.resolve(snap()); },
            start() {}, stop() {}, installNow() { return false; },
            state: () => ({ status: 'app', text }),
            get status() { return snap(); },
        };
    }
    let core = { state: 'idle' };
    const meta = { lastCheckAt: null, lastOkAt: null, nextCheckAt: null, failures: 0, auto: false };
    let timer = null;
    let inflight = null;
    let au = null;

    const snapshot = () => ({ ...core, current, ...meta });
    const emit = () => { try { onStatus(snapshot()); } catch { /* ignore */ } };
    const set = (s) => { core = s; emit(); };

    function clear() { if (timer) timers.clearTimeout(timer); timer = null; meta.nextCheckAt = null; }
    function schedule(ms) {
        clear();
        if (!meta.auto || core.state === 'ready') { emit(); return; }
        meta.nextCheckAt = now() + ms;
        timer = timers.setTimeout(() => { timer = null; meta.nextCheckAt = null; check().catch(() => {}); }, ms);
        timer?.unref?.();
        emit();
    }

    function fail(e, phase) {
        if (e?.name === 'CancellationError') return;
        meta.failures += 1;
        const c = classifyError(e);
        const wait = retryDelay(meta.failures, c.retryable, { everyMs, retryMs });
        logger?.warn?.(phase === 'download' ? '[update] download failed' : '[update] check failed',
            { kind: c.kind, httpStatus: c.httpStatus, error: c.message, failures: meta.failures, nextTryMin: meta.auto ? Math.round(wait / 60000) : null });
        core = { state: 'error', phase, kind: c.kind, httpStatus: c.httpStatus, retryable: c.retryable, version: phase === 'download' ? core.version : undefined };
        schedule(wait);
    }

    function succeeded() { meta.failures = 0; meta.lastOkAt = now(); }

    function updater() {
        if (au) return au;
        au = loadAutoUpdater();
        au.logger = { info: (m) => logger?.info?.(`[update] ${m}`), warn: (m) => logger?.warn?.(`[update] ${m}`), error: (m) => logger?.warn?.(`[update] ${String(m).split('\n')[0].slice(0, 300)}`), debug() {} };
        au.autoDownload = true;
        au.autoInstallOnAppQuit = true;
        au.allowPrerelease = false;
        au.setFeedURL({ provider: 'generic', url: feedUrl, channel: 'latest' });
        let userData = null;
        try { userData = app.getPath('userData'); } catch { /* tests */ }
        blankStagingId(au, userData);
        au.on('update-not-available', () => set({ state: 'none' }));
        au.on('update-available', (i) => set({ state: 'downloading', version: i?.version, percent: 0 }));
        au.on('download-progress', (p) => set({ state: 'downloading', version: core.version, percent: Math.floor(Number(p?.percent) || 0), transferred: p?.transferred || 0, total: p?.total || 0 }));
        au.on('update-downloaded', (i) => { clear(); set({ state: 'ready', version: i?.version || core.version }); });
        // Failures are handled where the promises reject (check() and the download below); this listener only keeps
        // EventEmitter from throwing on an 'error' nobody listens to.
        au.on('error', () => {});
        return au;
    }

    async function checkPortable() {
        const res = await fetchImpl(new URL('latest.yml', feedUrl).href, { redirect: 'error' });
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { statusCode: res.status });
        const v = versionFromYml(await res.text());
        succeeded();
        set(v && newer(v, current) ? { state: 'portable-available', version: v } : { state: 'none' });
        schedule(everyMs);
    }

    async function run() {
        clear();
        meta.lastCheckAt = now();
        set({ state: 'checking' });
        try {
            if (isPortable) { await checkPortable(); return; }
            const r = await updater().checkForUpdates();
            succeeded();
            if (r && r.isUpdateAvailable && r.downloadPromise) {
                if (core.state !== 'ready' && core.state !== 'downloading') set({ state: 'downloading', version: r.updateInfo?.version, percent: 0 });
                r.downloadPromise.then(() => {
                    // Normally 'update-downloaded' has said so already.
                    if (core.state !== 'ready') set({ state: 'ready', version: r.updateInfo?.version || core.version });
                }, (e) => fail(e, 'download'));
                emit();
                return;
            }
            if (core.state === 'checking') set({ state: 'none' });
            schedule(everyMs);
        } catch (e) {
            fail(e, 'check');
        }
    }

    function check({ manual = false } = {}) {
        if (!app.isPackaged) { set({ state: 'dev' }); return Promise.resolve(snapshot()); }
        if (core.state === 'ready') return Promise.resolve(snapshot());
        if (core.state === 'downloading') return Promise.resolve(snapshot());
        if (inflight) return inflight;
        if (manual) logger?.info?.('[update] checking now (asked from the window or the tray)');
        inflight = run().finally(() => { inflight = null; }).then(() => snapshot());
        return inflight;
    }

    return {
        check,
        start() {
            meta.auto = true;
            if (core.state === 'ready' || core.state === 'downloading' || inflight) { emit(); return; }
            schedule(firstMs);
        },
        stop() { meta.auto = false; clear(); emit(); },
        installNow() {
            if (core.state !== 'ready' || !au) return false;
            logger?.info?.('[update] restarting to install', { version: core.version });
            au.quitAndInstall(false, true);
            return true;
        },
        state: () => snapshot(),
        get status() { return snapshot(); },
    };
}

module.exports = { createUpdater, newer, versionFromYml, blankStagingId, classifyError, retryDelay, NIL_UUID, FEED, CHECK_EVERY_MS, RETRY_MS, FIRST_CHECK_MS };
