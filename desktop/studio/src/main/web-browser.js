'use strict';
/*
 * Voice browser: the browser websites open in (design §5.6, §5.7). Starts it on a checked address and sends it the tab keys.
 *
 *   createWebBrowser({ win32, launch = null, spawnImpl = spawn, exists = fs.existsSync, readRegistry = () => null,
 *                      getDefault = () => null, getChoice, logger = null, env = process.env, settleMs = 80, frontWaitMs = 1500,
 *                      frontPollMs = 100 })
 *     win32          pc-win32's: windows(), foreground(), focus(id), combo(name), className(id), exePath(id), keysHeld()
 *     launch({file, args}) -> Promise   the Studio app's hand-off, as pc-run's (every program is started by the app from
 *                    its own process); answered within SPAWN_WAIT_MS or failed. Without it: spawn, like pc-run.
 *     exists(path)   whether a file is there (default fs.existsSync)
 *     readRegistry(exeName) -> string | null   the App Paths default value of that exe,
 *                    HKLM or HKCU \SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\<exeName>; the caller gives a
 *                    reader built on `reg query` run by full path (%SystemRoot%\System32\reg.exe, as pc-run's System32
 *                    tools). Quotes around the value are dropped here. The default answers null (no registry). It may
 *                    throw: that counts as null.
 *     getDefault() -> string | null   the program Windows opens web addresses with (web-default.js). It may throw: null.
 *     getChoice()    voice.pc.browser: an id of BROWSERS, or 'auto'. Anything else, and a browser that is not on this PC
 *                    (any more), is 'auto': the default browser of Windows when it is one of BROWSERS, else the first one found
 *     env            where %ProgramFiles%, %ProgramFiles(x86)% and %LOCALAPPDATA% are read
 *     settleMs       how long the keys get to arrive before the window in front before is given its focus back
 *     frontWaitMs, frontPollMs   after open() started the browser: how long (in all) and how often its window is looked
 *                    for, to bring it to the front once
 *   -> { found(), auto(), open(url, { allowHttp }), tab(name), isFront() }
 *
 *   found() -> [{ id, name, exe }]   one entry per browser installed, exe = the full path of the first one that exists:
 *                    the App Paths value, Windows' default (each a full drive path whose file name is the browser's exe),
 *                    then the usual folders under %ProgramFiles%, %ProgramFiles(x86)%, %LOCALAPPDATA%. Opera and Opera GX
 *                    have the same file name: a path with a folder "Opera GX" is Opera GX, any other is Opera
 *   auto() -> id | null   the browser 'auto' stands for now; null: none was found
 *   open(url, { allowHttp = false } = {}) -> Promise<void>   the browser is started by full path, no shell, with Firefox
 *                    ['-new-tab', url] and the others [url]. Only https:// (http:// only with allowHttp, a saved
 *                    nickname the owner typed), no whitespace, quote or control character; anything else, bad_params,
 *                    nothing started. None of the browsers on this PC: not_found.
 *                    Throws Error with a pc-run code: bad_params, not_found, failed. Once started, the browser's main
 *                    window (as for tab()) is looked for every frontPollMs for at most frontWaitMs and focused once (the
 *                    owner asked to see the page): no keys, its answer and any error ignored.
 *   tab(name) -> Promise<{ ok: true } | { ok: false, code, error }>   never throws. name is one of pc-win32's COMBOS.
 *                    A key held by the person (win32.keysHeld(): Shift, Ctrl, Alt, Windows) would change the combo:
 *                    refused "Let go of the keys and try again" before any focus change (and again just before the keys).
 *                    The keys go to the foreground window, so first: the browser's main window is brought to the front, and
 *                    only when the window in front then IS one are the keys sent (else refused and nothing sent). A main
 *                    window: process = the browser's exe (case-insensitive; for Opera and Opera GX its folder too), not a
 *                    video pop-out (any browser's "Picture
 *                    in picture" / "Picture-in-Picture") or Firefox's Library window (AUX_TITLES, PIP_RE); of those, the one most recently in front (lowest z) that is not minimised, else
 *                    the lowest z. The window that was in front before (the raw foreground handle, so an untitled one too)
 *                    is given its focus back afterwards, in a finally (also when the keys throw), unless it was a window
 *                    of the browser or has gone (win32.className answers null); that answer is only logged. Ids are
 *                    compared as pc-win32 compares them (windowKey). No main window: newTab starts the browser with no
 *                    arguments (a window with a new tab), every other name is not_running.
 *   isFront() -> boolean   whether the foreground window belongs to the browser in use. The runner uses it and
 *                    never learns exe names.
 *
 * Nothing heard becomes an argument: the address is the checked https:// one from web-address / web-resolve, and the
 * program path has one of a few fixed file names and comes from Windows. Logs carry codes, never an address or a title.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { COMBOS, windowKey } = require('./pc-win32');

const SPAWN_WAIT_MS = 5000;
const URL_MAX = 2048;
const SPAWN_OPTS = Object.freeze({ shell: false, detached: true, windowsHide: false, stdio: 'ignore' });
const FULL_PATH_RE = /^[A-Za-z]:[\\/]/;
const NONE_FOUND = 'Studio found none of the browsers it knows on this PC';
const lower = (s) => String(s ?? '').toLowerCase();
// In the order "the first one found" goes by; Edge is last because every Windows has it. exe: the file name of its windows'
// program (and of its App Paths entry); starters: files that start it (older Operas have a launcher.exe beside a folder
// per version); dirs: where its installer puts it, under the folders of ENV_ROOTS; owns: which paths are its own.
const page = (u) => [u];
const isGx = (p) => lower(p).split(/[\\/]/).includes('opera gx');
const BROWSERS = Object.freeze({
    firefox: { id: 'firefox', name: 'Firefox', exe: 'firefox.exe', dirs: ['Mozilla Firefox'], args: (u) => ['-new-tab', u] },
    chrome: { id: 'chrome', name: 'Chrome', exe: 'chrome.exe', dirs: ['Google\\Chrome\\Application'], args: page },
    brave: { id: 'brave', name: 'Brave', exe: 'brave.exe', dirs: ['BraveSoftware\\Brave-Browser\\Application'], args: page },
    vivaldi: { id: 'vivaldi', name: 'Vivaldi', exe: 'vivaldi.exe', dirs: ['Vivaldi\\Application'], args: page },
    opera: { id: 'opera', name: 'Opera', exe: 'opera.exe', starters: ['opera.exe', 'launcher.exe'], dirs: ['Programs\\Opera', 'Opera'], owns: (p) => !isGx(p), args: page },
    operagx: { id: 'operagx', name: 'Opera GX', exe: 'opera.exe', starters: ['opera.exe', 'launcher.exe'], dirs: ['Programs\\Opera GX', 'Opera GX'], owns: isGx, args: page },
    edge: { id: 'edge', name: 'Edge', exe: 'msedge.exe', dirs: ['Microsoft\\Edge\\Application'], args: page },
});
const ENV_ROOTS = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'];
// windows that take no tab keys: Firefox's video pop-out and bookmarks/downloads Library, and every browser's video
// pop-out ("Picture in picture" in Chrome, Edge and Brave; "Picture-in-Picture" in Firefox)
const AUX_TITLES = new Set(['picture-in-picture', 'library']);
const PIP_RE = /^picture[ -]in[ -]picture$/i;
const HELD = 'Let go of the keys and try again';

const err = (code, message) => Object.assign(new Error(message || code), { code });
const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
// bringFront's poll (at most frontWaitMs in all): a timer that keeps the process up while open() is still being answered
const pollWait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function createWebBrowser({ win32, launch = null, spawnImpl = spawn, exists = fs.existsSync, readRegistry = () => null,
    getDefault = () => null, getChoice = () => 'auto', logger = null, env = process.env, settleMs = 80, frontWaitMs = 1500, frontPollMs = 100 } = {}) {
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[web-browser] ${m}`, meta); } catch { /* logging must not break */ } };

    const safeExists = (p) => { try { return !!exists(p); } catch { return false; } };

    /** A path Windows gave, without the quotes around it; null when there is none or it cannot be read. */
    const told = (read) => { try { const v = read(); return typeof v === 'string' ? v.trim().replace(/^"+|"+$/g, '').trim() : null; } catch { return null; } };
    const isOwn = (b, p) => !!p && FULL_PATH_RE.test(p) && (b.starters || [b.exe]).includes(lower(path.win32.basename(p))) && (!b.owns || b.owns(p));

    /** The full path of the file that starts this browser, or null. */
    function locate(b) {
        for (const p of [told(() => readRegistry(b.exe)), told(getDefault)]) if (isOwn(b, p) && safeExists(p)) return p;
        for (const key of ENV_ROOTS) {
            const root = env?.[key];
            if (typeof root !== 'string' || !FULL_PATH_RE.test(root)) continue;
            for (const dir of b.dirs) {
                for (const file of b.starters || [b.exe]) {
                    const p = path.win32.join(root, dir, file);
                    if (safeExists(p)) return p;
                }
            }
        }
        return null;
    }

    function found() {
        const out = [];
        for (const b of Object.values(BROWSERS)) {
            const exe = locate(b);
            if (exe) out.push({ id: b.id, name: b.name, exe });
        }
        return out;
    }

    /** Windows' default when it is one of BROWSERS and on this PC, else the first one found, else null. */
    function auto() {
        const p = told(getDefault);
        const mine = Object.values(BROWSERS).find((b) => isOwn(b, p));
        return mine && locate(mine) ? mine.id : found()[0]?.id ?? null;
    }

    /** The browser in use and the file that starts it: { b, exe }; exe null when this PC has none of them. */
    function chosen() {
        let id;
        try { id = getChoice(); } catch { id = null; }
        const saved = Object.prototype.hasOwnProperty.call(BROWSERS, id) ? BROWSERS[id] : null;
        const there = saved && locate(saved);
        if (there) return { b: saved, exe: there };
        const b = BROWSERS[auto()];
        return b ? { b, exe: locate(b) } : { b: saved || BROWSERS.firefox, exe: null };
    }

    /** R20b, as pc-run: the app starts it (launch); answered within SPAWN_WAIT_MS or failed. */
    async function startInApp(file, args) {
        let timer = null;
        try {
            await Promise.race([
                Promise.resolve().then(() => launch({ file, args })),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(err('failed', 'the browser did not start')), SPAWN_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
        } catch (e) {
            throw err('failed', e?.message || String(e));
        } finally {
            clearTimeout(timer);
        }
    }

    function start(file, args) {
        if (typeof launch === 'function') return startInApp(file, args);
        return new Promise((resolve, reject) => {
            let child;
            try { child = spawnImpl(file, args, { ...SPAWN_OPTS }); } catch (e) { reject(err('failed', e?.message || String(e))); return; }
            if (!child || typeof child.once !== 'function' || typeof child.on !== 'function') {
                try { child?.unref?.(); } catch { /* ignore */ }
                reject(err('failed', 'the browser did not start'));
                return;
            }
            let done = false;
            let timer = null;
            const finish = (e) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (e) reject(err('failed', e?.message || String(e))); else resolve();
            };
            child.on('error', (e) => finish(e || new Error('could not start')));
            child.once('spawn', () => finish(null));
            timer = setTimeout(() => finish(new Error('the browser did not start')), SPAWN_WAIT_MS);
            timer.unref?.();
            try { child.unref?.(); } catch { /* ignore */ }
        });
    }

    async function open(url, { allowHttp = false } = {}) {
        const okScheme = typeof url === 'string' && (/^https:\/\//i.test(url) || (allowHttp === true && /^http:\/\//i.test(url)));
        if (!okScheme || url.length > URL_MAX || /[\s"\u0000-\u001f\u007f]/.test(url) || /^https?:\/\/$/i.test(url)) {
            throw err('bad_params', 'That is not an address Studio opens');
        }
        const { b, exe } = chosen();
        if (!exe) throw err('not_found', NONE_FOUND);
        await start(exe, b.args(url));
        await bringFront(b);
    }

    /** After open(): the browser's main window to the front, once; no keys. Never throws, its answer is ignored. */
    async function bringFront(b) {
        try {
            for (let waited = 0; ; waited += Math.max(1, frontPollMs)) {
                const wins = win32.windows().filter((w) => isMainWin(w, b));
                if (wins.length) { await win32.focus(pickMain(wins).id); return; }
                if (waited >= frontWaitMs) return;
                await pollWait(Math.max(1, frontPollMs));
            }
        } catch (e) { log('info', 'the browser could not be brought to the front', { error: e?.message }); }
    }

    // ---- tab keys ----
    /** Whether a window belongs to this browser. Opera and Opera GX: by the program's folder too, when Windows tells it. */
    const isBrowserWin = (w, b) => {
        if (lower(w?.process) !== b.exe) return false;
        const p = b.owns && typeof win32.exePath === 'function' ? win32.exePath(w.id) : '';
        return !p || b.owns(p);
    };
    const isMainWin = (w, b) => {
        const t = lower(w?.title).trim();
        return isBrowserWin(w, b) && !AUX_TITLES.has(t) && !PIP_RE.test(t);
    };
    const lowestZ = (list) => list.reduce((a, c) => (c.z < a.z ? c : a));
    /** The main window most recently in front that is not minimised, else the most recent one. */
    const pickMain = (wins) => { const shown = wins.filter((w) => w.state !== 'minimised'); return lowestZ(shown.length ? shown : wins); };
    const sameWin = (w, id) => { const k = windowKey(String(w?.id ?? '')); return k !== null && k === windowKey(String(id ?? '')); };
    const keysHeld = () => typeof win32.keysHeld === 'function' && win32.keysHeld() === true;
    /** Whether a window handle is still there (an untitled one too): className answers null for a window that has gone. */
    const stillThere = (id) => (typeof win32.className === 'function' ? win32.className(id) !== null : win32.windows().some((w) => sameWin(w, id)));

    function isFront() {
        try {
            const { b } = chosen();
            const fg = win32.foreground();
            if (fg === null || fg === undefined) return false;
            const w = win32.windows().find((x) => sameWin(x, fg));
            return !!w && isBrowserWin(w, b);
        } catch { return false; }
    }

    async function tabInner(name) {
        const { b, exe } = chosen();
        if (keysHeld()) {
            log('info', 'tab refused: keys held', { code: 'refused' });
            return { ok: false, code: 'refused', error: HELD };
        }
        const wins = win32.windows();
        const fg = win32.foreground();
        const fgWin = fg === null || fg === undefined ? null : wins.find((w) => sameWin(w, fg)) || null;
        const browserAll = wins.filter((w) => isBrowserWin(w, b));
        const browserWins = browserAll.filter((w) => isMainWin(w, b));

        if (!browserWins.length) {
            if (name !== 'newTab') return { ok: false, code: 'not_running', error: `${b.name} is not open` };
            if (!exe) return { ok: false, code: 'not_found', error: NONE_FOUND };
            await start(exe, []);
            return { ok: true };
        }

        const browserInFront = !!fgWin && isMainWin(fgWin, b);
        if (!browserInFront) {
            const took = await win32.focus(pickMain(browserWins).id);
            const now = win32.foreground();
            const nowWin = now === null || now === undefined ? null : win32.windows().find((w) => sameWin(w, now));
            if (!nowWin || !isMainWin(nowWin, b)) {
                log('info', 'tab refused: the browser could not be brought in front', { code: 'refused', focusAnswer: !!took });
                return { ok: false, code: 'refused', error: `Windows would not bring ${b.name} to the front` };
            }
        }

        let sent = false;
        let held = false;
        try {
            held = keysHeld();   // pressed while the browser came to the front: still another combo
            if (!held) sent = win32.combo(name) === true;
            if (sent && settleMs > 0) await sleep(settleMs);
        } finally {
            // the window that was in front goes back in front (an untitled one too), unless it was the browser or has gone
            if (!browserInFront && fg !== null && fg !== undefined && !browserAll.some((w) => sameWin(w, fg))) await giveBack(fgWin ? fgWin.id : fg);
        }
        if (held) {
            log('info', 'tab refused: keys held', { code: 'refused' });
            return { ok: false, code: 'refused', error: HELD };
        }
        return sent ? { ok: true } : { ok: false, code: 'refused', error: 'Windows did not take the keys' };
    }

    /** Focus back to the window in front before, when it is still there; never throws, its answer only logged. */
    async function giveBack(id) {
        try {
            if (!stillThere(id)) return;
            const back = await win32.focus(id);
            if (!back) log('info', 'the window in front before could not be given its focus back');
        } catch (e) { log('warn', 'focus back failed', { error: e?.message }); }
    }

    async function tab(name) {
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(COMBOS, name)) {
            return { ok: false, code: 'bad_params', error: 'That is not a tab command' };
        }
        try {
            return await tabInner(name);
        } catch (e) {
            const code = typeof e?.code === 'string' && ['not_found', 'failed', 'bad_params'].includes(e.code) ? e.code : 'failed';
            log('warn', 'tab failed', { code });
            return { ok: false, code, error: e?.message || String(e) };
        }
    }

    return { found, auto, open, tab, isFront };
}

module.exports = { createWebBrowser, BROWSERS };
