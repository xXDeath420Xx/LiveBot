'use strict';
/*
 * 0.2.16: update checks at start and every 2 hours, retries after 1, 5 and 15 minutes when the server or network fails,
 * a download that resumes the same way, "Restart and update" only when asked, and the words the window and tray show.
 * electron-updater is replaced by a fake EventEmitter, and time by a fake clock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createUpdater, classifyError, retryDelay, CHECK_EVERY_MS, RETRY_MS, FIRST_CHECK_MS } = require('../src/main/updater');
const { updateText, ago, inWords } = require('../src/renderer/update-text');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');

function fakeClock(start = Date.UTC(2026, 10, 21, 8, 0, 0)) {
    let t = start;
    let seq = 0;
    const pending = new Map();
    return {
        now: () => t,
        timers: {
            setTimeout(fn, ms) { const id = ++seq; pending.set(id, { fn, at: t + ms }); return { id, unref() {} }; },
            clearTimeout(h) { if (h) pending.delete(h.id); },
        },
        pending: () => [...pending.values()].map((p) => p.at - t),
        /** Move to the next timer and run it. */
        async next() {
            const [id, p] = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0] || [];
            if (!id) throw new Error('no timer pending');
            pending.delete(id);
            t = p.at;
            p.fn();
            await settle();
        },
        advance(ms) { t += ms; },
    };
}
const settle = () => new Promise((r) => setImmediate(r));

function httpError(code) { return Object.assign(new Error(`${code} \n"method: GET url: https://certifriedmultitool.com/downloads/studio/latest.yml"\nHeaders: {...}`), { statusCode: code, name: 'HttpError' }); }

/** A fake electron-updater autoUpdater: each checkForUpdates() takes the next scripted answer. */
function fakeAu() {
    const au = new EventEmitter();
    au.answers = [];
    au.checks = 0;
    au.installs = [];
    au.setFeedURL = (o) => { au.feed = o; };
    au.checkForUpdates = async () => {
        au.checks++;
        au.emit('checking-for-update');
        const a = au.answers.shift();
        if (!a) throw new Error('no scripted answer');
        if (a.fail) { au.emit('error', a.fail); throw a.fail; }
        if (!a.version) { au.emit('update-not-available', { version: '0.2.16' }); return { isUpdateAvailable: false, updateInfo: { version: '0.2.16' } }; }
        au.emit('update-available', { version: a.version });
        let ok; let ko;
        const downloadPromise = new Promise((res, rej) => { ok = res; ko = rej; });
        downloadPromise.catch(() => {});
        au.download = {
            progress: (percent, total = 139148349) => au.emit('download-progress', { percent, transferred: Math.round(total * percent / 100), total }),
            finish: () => { au.emit('update-downloaded', { version: a.version }); ok([]); },
            fail: (e) => { au.emit('error', e); ko(e); },
        };
        return { isUpdateAvailable: true, updateInfo: { version: a.version }, downloadPromise };
    };
    au.quitAndInstall = (silent, runAfter) => au.installs.push({ silent, runAfter });
    return au;
}

function make({ portable = false, fetchImpl } = {}) {
    const clock = fakeClock();
    const au = fakeAu();
    const seen = [];
    const logs = [];
    const logger = { info: (m, x) => logs.push(['info', m, x]), warn: (m, x) => logs.push(['warn', m, x]) };
    const up = createUpdater({
        app: { isPackaged: true, getVersion: () => '0.2.16', getPath: () => { throw new Error('tests'); } },
        logger, isPortable: portable, fetchImpl, loadAutoUpdater: () => au, timers: clock.timers, now: clock.now,
        onStatus: (s) => seen.push(s.state),
    });
    return { up, au, clock, seen, logs };
}

// ── the schedule ──

test('retry schedule: 1, 5, 15 minutes after failures in a row, then every 2 hours; other failures wait 2 hours', () => {
    assert.deepEqual(RETRY_MS, [1 * MIN, 5 * MIN, 15 * MIN]);
    assert.equal(CHECK_EVERY_MS, 2 * HOUR);
    assert.equal(FIRST_CHECK_MS, 15 * 1000);
    assert.deepEqual([1, 2, 3, 4, 5, 9].map((n) => retryDelay(n, true)), [MIN, 5 * MIN, 15 * MIN, 2 * HOUR, 2 * HOUR, 2 * HOUR]);
    assert.deepEqual([1, 2, 3].map((n) => retryDelay(n, false)), [2 * HOUR, 2 * HOUR, 2 * HOUR]);
    assert.equal(retryDelay(0, true), 2 * HOUR);
});

test('which failures are worth trying again soon', () => {
    for (const code of [500, 502, 503, 504, 520, 522, 408, 429]) {
        const c = classifyError(httpError(code));
        assert.equal(c.retryable, true, `HTTP ${code}`);
        assert.equal(c.httpStatus, code);
        assert.equal(c.kind, 'server');
    }
    // electron-updater's HttpError message, without the statusCode property
    assert.equal(classifyError(new Error('502 \n"method: GET url: x"')).httpStatus, 502);
    assert.equal(classifyError(new Error('HTTP 503')).retryable, true);
    for (const code of [400, 403, 404, 410]) assert.equal(classifyError(httpError(code)).retryable, false, `HTTP ${code}`);
    for (const m of ['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_CONNECTION_RESET', 'getaddrinfo ENOTFOUND certifriedmultitool.com', 'socket hang up', 'connect ETIMEDOUT 1.2.3.4:443']) {
        const c = classifyError(new Error(m));
        assert.equal(c.kind, 'network', m);
        assert.equal(c.retryable, true, m);
    }
    const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    assert.equal(classifyError(fetchFailed).kind, 'network');
    assert.equal(classifyError(Object.assign(new Error('sha512 checksum mismatch, expected x'), { code: 'ERR_CHECKSUM_MISMATCH' })).retryable, true);
    const other = classifyError(new Error('Cannot parse update info from latest.yml in the latest release artifacts'));
    assert.equal(other.kind, 'other');
    assert.equal(other.retryable, false);
    assert.ok(!classifyError(httpError(502)).message.includes('Headers'), 'only the first line is kept for the log');
});

test('a 502 at start is tried again after 1, 5 and 15 minutes, then every 2 hours, and success resets it', async () => {
    const { up, au, clock, logs } = make();
    au.answers.push({ fail: httpError(502) }, { fail: httpError(502) }, { fail: new Error('net::ERR_CONNECTION_RESET') }, { fail: httpError(503) }, {}, { fail: httpError(502) });
    up.start();
    assert.deepEqual(clock.pending(), [FIRST_CHECK_MS], 'first check 15 s after start');
    assert.equal(up.status.auto, true);

    const waits = [];
    for (let i = 0; i < 4; i++) {
        await clock.next();
        assert.equal(up.status.state, 'error');
        waits.push(clock.pending()[0]);
        assert.equal(up.status.nextCheckAt, clock.now() + waits[i]);
    }
    assert.deepEqual(waits, [MIN, 5 * MIN, 15 * MIN, 2 * HOUR]);
    assert.equal(up.status.failures, 4);
    assert.equal(up.status.kind, 'server');

    await clock.next();   // the 2-hour check works
    assert.equal(up.status.state, 'none');
    assert.equal(up.status.failures, 0);
    assert.deepEqual(clock.pending(), [2 * HOUR]);

    await clock.next();   // the next one fails again: back to 1 minute
    assert.deepEqual(clock.pending(), [MIN]);
    assert.equal(au.checks, 6);
    assert.equal(clock.pending().length, 1, 'never more than one timer');
    const failLines = logs.filter((l) => l[1] === '[update] check failed');
    assert.equal(failLines.length, 5, 'one log line per failure (0.2.15 wrote two)');
    assert.deepEqual(failLines[0][2], { kind: 'server', httpStatus: 502, error: '502', failures: 1, nextTryMin: 1 });
});

test('a 404 is not hammered: next check in 2 hours', async () => {
    const { up, au, clock } = make();
    au.answers.push({ fail: httpError(404) });
    up.start();
    await clock.next();
    assert.equal(up.status.state, 'error');
    assert.equal(up.status.retryable, false);
    assert.deepEqual(clock.pending(), [2 * HOUR]);
});

test('found, downloading with progress, ready; installs on quit; restarts only when asked', async () => {
    const { up, au, clock, seen } = make();
    au.answers.push({ version: '0.2.17' });
    up.start();
    await clock.next();
    assert.equal(au.autoDownload, true);
    assert.equal(au.autoInstallOnAppQuit, true, 'installs when Studio quits');
    assert.equal(up.status.state, 'downloading');
    assert.equal(up.status.version, '0.2.17');
    assert.deepEqual(clock.pending(), [], 'no check while downloading');
    au.download.progress(41.7);
    assert.equal(up.status.percent, 41);
    assert.equal(up.status.total, 139148349);
    assert.equal(up.installNow(), false, 'nothing to install yet');
    au.download.finish();
    await settle();
    assert.equal(up.status.state, 'ready');
    assert.deepEqual(clock.pending(), [], 'no more checks once an update is ready');
    assert.equal(au.installs.length, 0, 'never restarts by itself');
    const again = await up.check({ manual: true });
    assert.equal(again.state, 'ready');
    assert.equal(au.checks, 1, 'a manual check while ready does not download again');
    up.start();
    assert.deepEqual(clock.pending(), [], 'turning checks on again does not schedule one while ready');
    assert.equal(up.installNow(), true);
    assert.deepEqual(au.installs, [{ silent: false, runAfter: true }]);
    assert.deepEqual([...new Set(seen)], ['idle', 'checking', 'downloading', 'ready']);
});

test('a download that stops is tried again after 1 minute', async () => {
    const { up, au, clock } = make();
    au.answers.push({ version: '0.2.17' }, { version: '0.2.17' });
    up.start();
    await clock.next();
    au.download.progress(10);
    au.download.fail(httpError(502));
    await settle();
    assert.equal(up.status.state, 'error');
    assert.equal(up.status.phase, 'download');
    assert.equal(up.status.version, '0.2.17');
    assert.deepEqual(clock.pending(), [MIN]);
    await clock.next();
    assert.equal(up.status.state, 'downloading');
    au.download.finish();
    await settle();
    assert.equal(up.status.state, 'ready');
});

test('a manual check runs now, replaces the waiting retry, and two clicks make one check', async () => {
    const { up, au, clock } = make();
    au.answers.push({ fail: httpError(502) }, {});
    up.start();
    await clock.next();
    assert.deepEqual(clock.pending(), [MIN]);
    const [a, b] = await Promise.all([up.check({ manual: true }), up.check({ manual: true })]);
    assert.equal(a.state, 'none');
    assert.equal(b.state, 'none');
    assert.equal(au.checks, 2);
    assert.deepEqual(clock.pending(), [2 * HOUR]);
    assert.equal(up.status.lastCheckAt, clock.now());
});

test('automatic checks off: no timers, and a failed manual check is not retried by itself', async () => {
    const { up, au, clock } = make();
    up.start();
    up.stop();
    assert.deepEqual(clock.pending(), []);
    assert.equal(up.status.auto, false);
    au.answers.push({ fail: httpError(502) });
    await up.check({ manual: true });
    assert.equal(up.status.state, 'error');
    assert.deepEqual(clock.pending(), []);
});

test('the portable copy reads latest.yml with the same retries', async () => {
    const answers = [{ ok: false, status: 502 }, { ok: true, status: 200, text: 'version: 0.2.17\npath: x.exe\n' }];
    const fetchImpl = async () => { const a = answers.shift(); return { ok: a.ok, status: a.status, text: async () => a.text }; };
    const { up, clock } = make({ portable: true, fetchImpl });
    up.start();
    await clock.next();
    assert.equal(up.status.state, 'error');
    assert.equal(up.status.httpStatus, 502);
    assert.deepEqual(clock.pending(), [MIN]);
    await clock.next();
    assert.equal(up.status.state, 'portable-available');
    assert.equal(up.status.version, '0.2.17');
    assert.equal(up.installNow(), false, 'the portable copy cannot install');
});

test('unpackaged (npm start): says so and never loads electron-updater', async () => {
    let loaded = false;
    const up = createUpdater({ app: { isPackaged: false, getVersion: () => '0.2.16' }, loadAutoUpdater: () => { loaded = true; return fakeAu(); } });
    assert.equal((await up.check()).state, 'dev');
    assert.equal(loaded, false);
});

// ── the words ──

test('state messages in plain words', () => {
    const now = Date.UTC(2026, 10, 21, 10, 0, 0);
    const base = { current: '0.2.16', auto: true, lastCheckAt: now - 3 * MIN };

    let t = updateText({ ...base, state: 'none', nextCheckAt: now + 2 * HOUR - 3 * MIN }, now);
    assert.equal(t.line, "You're up to date");
    assert.equal(t.tone, 'ok');
    assert.equal(t.detail, 'Version 0.2.16 is the newest. Next check in 2 hours.');
    assert.match(t.last, /^\d\d:\d\d \(3 minutes ago\)$/);
    assert.equal(t.canCheck, true);
    assert.equal(t.canInstall, false);

    t = updateText({ ...base, state: 'error', kind: 'server', httpStatus: 502, retryable: true, nextCheckAt: now + 5 * MIN }, now);
    assert.equal(t.line, "Couldn't reach the update server, try again");
    assert.equal(t.tone, 'bad');
    assert.equal(t.detail, 'Studio tries again in 5 minutes.');
    assert.equal(t.canCheck, true);

    t = updateText({ ...base, state: 'error', kind: 'network', retryable: true, nextCheckAt: now + MIN }, now);
    assert.equal(t.line, "Couldn't reach the update server, try again");
    assert.equal(t.detail, 'Studio tries again in 1 minute.');

    t = updateText({ ...base, state: 'error', kind: 'other', httpStatus: 404, retryable: false, nextCheckAt: now + 2 * HOUR }, now);
    assert.equal(t.line, "Couldn't check for updates (the server answered 404), try again");
    assert.equal(t.detail, 'Next check in 2 hours.');

    t = updateText({ ...base, auto: false, state: 'error', kind: 'server', retryable: true }, now);
    assert.equal(t.detail, 'Automatic checks are off, so Studio will not try again by itself.');

    t = updateText({ ...base, state: 'error', phase: 'download', version: '0.2.17', kind: 'server', retryable: true, nextCheckAt: now + MIN }, now);
    assert.equal(t.line, 'The download of version 0.2.17 stopped, try again');

    t = updateText({ ...base, state: 'checking' }, now);
    assert.equal(t.line, 'Checking for updates...');
    assert.equal(t.canCheck, false);

    t = updateText({ ...base, state: 'downloading', version: '0.2.17', percent: 41.9, transferred: 58 * 1048576, total: 132.7 * 1048576 }, now);
    assert.equal(t.line, 'Downloading version 0.2.17');
    assert.equal(t.progress, 41);
    assert.equal(t.detail, '41%, 58.0 MB of 132.7 MB.');
    assert.equal(t.tray, 'Downloading version 0.2.17 (41%)');
    assert.equal(t.canCheck, false);

    t = updateText({ ...base, state: 'ready', version: '0.2.17' }, now);
    assert.equal(t.line, 'Version 0.2.17 is ready');
    assert.equal(t.canInstall, true);
    assert.equal(t.detail, 'Choose Restart and update, or it installs the next time you quit Studio.');
    t = updateText({ ...base, state: 'ready', version: '0.2.17', live: true }, now);
    assert.match(t.detail, /^You're live, so Studio won't restart on its own\./);
    assert.equal(t.canInstall, true, 'the person can still choose to');

    assert.equal(updateText({ state: 'portable-available', version: '0.2.17' }, now).line, 'Version 0.2.17 is on the download page');
    assert.equal(updateText({ state: 'dev' }, now).line, 'Updates work only in the installed app');
    assert.equal(updateText({ state: 'idle', auto: false }, now).line, 'Automatic checks are off');
    t = updateText({ state: 'idle', auto: true, nextCheckAt: now + 15000 }, now);
    assert.equal(t.line, 'Not checked yet');
    assert.equal(t.detail, 'Next check in less than a minute.');
    assert.equal(t.last, 'Not yet');
    assert.equal(updateText(null, now).line, 'Automatic checks are off');
});

test('times in words', () => {
    const now = Date.UTC(2026, 10, 21, 10, 0, 0);
    assert.equal(ago(now - 10 * 1000, now), 'just now');
    assert.equal(ago(now - MIN, now), '1 minute ago');
    assert.equal(ago(now - 47 * MIN, now), '47 minutes ago');
    assert.equal(ago(now - 3 * HOUR, now), '3 hours ago');
    assert.equal(ago(null, now), null);
    assert.equal(inWords(30 * 1000), 'less than a minute');
    assert.equal(inWords(MIN), '1 minute');
    assert.equal(inWords(15 * MIN), '15 minutes');
    assert.equal(inWords(2 * HOUR), '2 hours');
});

// ── wiring ──

test('window, tray and main process are wired to the new flow', () => {
    const html = read('src', 'renderer', 'index.html');
    for (const id of ['update-card', 'update-current', 'update-last', 'update-line', 'update-meter', 'update-bar', 'update-detail', 'app-updates', 'app-check', 'update-install', 'update-banner']) {
        assert.match(html, new RegExp(`id="${id}"`), id);
    }
    assert.ok(html.indexOf('src="update-text.js"') > -1 && html.indexOf('src="update-text.js"') < html.indexOf('src="app.js"'), 'update-text.js loads before app.js');
    const ui = read('src', 'renderer', 'app.js');
    assert.match(ui, /StudioUpdateText\.updateText\(/);
    assert.match(ui, /text: 'Restart and update'/);
    assert.match(ui, /confirmLive: true/);
    assert.doesNotMatch(ui, /Restart to update/);

    const main = read('src', 'main', 'main.js');
    assert.match(main, /label: 'Check for updates'/, 'tray item');
    assert.match(main, /Restart and update to \$\{u\.version\} \(after you stop streaming\)/, 'tray will not restart while live');
    assert.match(main, /if \(isLive\(\) && !confirmLive\) return \{ live: true, unsure: /, 'asked first while live, and while Studio cannot tell (behaviour: live-unknown.test.js)');
    assert.match(main, /patch\.checkUpdates === true\) updater\.start\(\)/, 'turning checks on takes effect at once');
    assert.equal((main.match(/updater\.installNow\(\)/g) || []).length, 1, 'only installUpdate() restarts');
    const src = read('src', 'main', 'updater.js');
    assert.equal((src.match(/quitAndInstall\(/g) || []).length, 1, 'only installNow() calls quitAndInstall');
    assert.match(src, /au\.autoInstallOnAppQuit = true;/);
});
