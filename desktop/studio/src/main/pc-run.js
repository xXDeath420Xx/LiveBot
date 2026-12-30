'use strict';
/*
 * Studio 0.2.31: PC voice commands, the runner. Carries out one intent from the matcher (pc-match.js parse():
 * { action, safety, targets }) through the modules that touch the PC: pc-win32 (windows, monitors, keys), pc-audio (volume
 * and mute), pc-files (select, move, copy, undo), pc-lists (shortcuts, folders) and Electron's shell.
 *
 *   createPcRun({ win32, audio, files, lists, shell, spawnImpl = spawn, onHelp, onShowStudio, now = Date.now, logger, selfProcess,
 *                 getOpenWith = () => [], env = process.env, realpath = fs.promises.realpath, launch = null })
 *     launch({file, args}) -> Promise   the CertiFried Studio app (Task 2.10b, ruling R20b; main.js passes the app's
 *                    shell.launch): every program pc-run starts (a Store app's Explorer, file.openIn's program) is started
 *                    by the app from its own process instead of spawn, so it is not in studio-engine's job and lives on
 *                    when the engine restarts. Its refusal ('protected') stays protected; any other failure, or no answer
 *                    within SPAWN_WAIT_MS, is failed. .lnk files and folders still go to shell.openPath (in the app: its
 *                    shell.open). Without it (Electron): spawn, as below.
 *     realpath(p)    a shortcut target's real, long path (G7; Windows: GetFinalPathNameByHandleW expands 8.3 names)
 *     env            where %SystemRoot% is read (F1): Windows' own Explorer is %SystemRoot%\explorer.exe, and nothing is
 *                    started when %SystemRoot% is missing, relative or not a plain drive path (win-paths.js windowsPath)
 *     getOpenWith()  the app ids the owner approved under "Open files with" (settings voice.pc.openWith); file.openIn
 *                    hands files only to those (fail closed: anything but an array of ids approves nothing)
 *     run(intent, { confirmed } = {}) -> Promise<{ ok: true, ...detail } | { ok: false, code, error }>     never throws
 *       The action's safety comes from pc-commands.json by its id (intent.safety is ignored): a confirm-class action
 *       (close, move, copy) runs only with { confirmed: true }, which pc-voice passes after "confirm" / "do it";
 *       without it: refused, nothing touched (defence in depth: the caller asks first, the runner checks again).
 *     precheck(intent) -> null | { ok: false, code: 'protected', error }     never throws, touches nothing
 *       Task 2.14: asked by pc-voice BEFORE it asks for "confirm": app.close / window.close of a program or window the
 *       run would refuse as protected (Studio, the app that hosts it, OBS, Windows) is refused now, so no confirm is
 *       asked for a command that can never run. Anything else, or a check that cannot tell (the app not running, the
 *       window gone, ambiguous, an error), is null: the run after "confirm" decides as before.
 *
 * Nothing heard becomes a path, an argument or a command line: every target is an id from the lists (a window id, an app
 * id, a folder id, a monitor id, a program's process name the lists found running) or one of a few fixed words. Paths come
 * from pc-lists (a shortcut, a folder) and pc-files (a real file inside an allowed folder, picked from that folder's own
 * listing); a spoken file name only reaches pc-files.select(), which compares it with the names already there.
 *
 *   app.open        shell.openPath(the app's .lnk)                 '' = opened, any other string = failed
 *                   A Store app (lists.appAumid, R37): spawn(%SystemRoot%\explorer.exe, ['shell:AppsFolder\\<AUMID>'],
 *                   { shell: false, detached: true }) and let it go; the AUMID is checked again here (pc-lists isAumid),
 *                   else bad_params; no trustworthy %SystemRoot%: failed, nothing started (F1)
 *   app.close       WM_CLOSE (win32.close) to every top-level window of the app's program: the app's own close, never
 *                   forced. Never OBS, Studio or Windows itself (winapps PROTECTED + NO_CLOSE, Studio's own exe), and
 *                   never a window whose program Windows will not name: protected
 *   app.focus       the app's top window (lowest z); Windows refusing the foreground change is refused (Review Focus 2)
 *                   app.close / app.focus: when more than one app runs as the same program (lists.appsOfProcess: Edge
 *                   and an Edge web app), ambiguous, nothing touched ("close YouTube" must never close every Edge
 *                   window); window.* by window still works (I7)
 *   window.focus    the resolved window (as window.close); Windows refusing the foreground change is refused like app.focus (R48)
 *   window.*        the window id (pc-voice pins "this window" to the window in front when it was said; 'foreground'
 *                   is still accepted as a fallback = win32.foreground() now) resolved now against win32.windows(), ids
 *                   compared as pc-win32 compares them (windowKey, G11: '0101' is window 101); a window that has gone is
 *                   not_running. window.close: never a window whose program app.close would never close, with one
 *                   exception (R25, G9): a folder window (explorer.exe, class exactly CabinetWClass, win32.className);
 *                   the desktop, the taskbars and every other Explorer window stay protected. snap / half / full use
 *                   the work area of the window's own monitor; half without a side takes the half its centre is in; a
 *                   minimised or maximised window is restored first and its normal centre used (G3). window.monitor
 *                   moves the window's normal rectangle (a minimised or maximised window is restored first: the -32000
 *                   rectangle and the whole-screen one are never used, G4); a maximised window is maximised again on
 *                   the new screen. When half / monitor then fails, a window that was maximised is maximised again
 *                   and one that was minimised is minimised again (G12), best effort, before the refusal is answered
 *   volume.* mic.*  pc-audio master / app / mic                    media.*, window.showDesktop: win32.key()
 *                   main.js gives volume.master* pc-vm-master.js's master (L1, R49: the Voicemeeter input strip the default
 *                   playback device feeds, else pc-audio's); its via / strip / gain are kept in the result
 *   folder.open     shell.openPath(the folder's path); the folder is targets.folder, else targets.to ("go to my Downloads"
 *                   fills targets.to: a {folder} after "to")
 *   file.openIn     A Store app (lists.appAumid) never: not_allowed, nothing selected (only desktop programs take a file).
 *                   pc-files.select() → one file (of several of today's: the newest) → spawn(the shortcut's target,
 *                   [...its arguments, file], { shell: false, detached: true }) and let it go. Checked in this order:
 *                   the app is one the owner approved (getOpenWith(), else not_allowed, before anything is selected: an
 *                   interpreter runs any file whatever its name, and on stream viewer TTS can say the lead word and
 *                   "confirm"); then, as a second layer even for an approved app, the target checks below (protected);
 *                   then the selection; then the file's type. Only an ordinary data
 *                   file (DATA_EXT, an allowlist: video, audio, images, plain text and PDF, no Office formats; the name's
 *                   trailing dots and spaces dropped first), and only to a shortcut target that is an .exe (quotes and
 *                   spaces around it dropped) and not a program that runs what it is given (a shell, a script host,
 *                   Explorer, an installer, a WSL distribution: RUNNERS, RUNNER_RES, PROTECTED; for an Update.exe
 *                   shortcut every --processStart / --processStartAndWait program too, in every spelling: -, -- or /,
 *                   = or :, G6). Otherwise protected, nothing started: a downloaded file is someone else's content, and
 *                   on stream the speakers can reach the mic. The target must be a full drive path (relative, device
 *                   and share paths: protected); its real long name (realpath, asynchronous, at most REALPATH_WAIT_MS: an 8.3 name
 *                   such as POWERS~1.EXE, or a link) passes the same check and is the path started (G7); not there:
 *                   not_found; Windows not naming it: failed. An Update.exe (Squirrel) app is not_allowed (G8): Update.exe
 *                   starts the app without the file, so it is refused clearly instead of opened without it.
 *   file.move/copy  pc-files.select() then move() / copy() to targets.to (all awaited: pc-files is asynchronous)
 *   pc.undo         files.undo()                                   pc.help: onHelp()
 *   studio.show     onShowStudio(): shows the CertiFried Studio window (missing or throwing: failed)
 *
 * Voice browser (Task 6; createPcRun also takes web, browser, isLiveLocked = () => false; web / browser missing: every
 * action below is failed "Browser commands are not available"):
 *   web.go          web.resolve(site) (web-resolve): { ok: false, code: 'live' } is not_allowed, any other miss bad_params;
 *                   while live only steps 0-2 open (a second check behind the resolver); else browser.open(url, { allowHttp:
 *                   step === 1 }) (http only for the owner's own nickname). Answers { step, url } and remembers the words
 *                   for 120 s ("wrong site")
 *   web.goOn        web-address handleUrl(platform, handle) (null: bad_params) opened; remembers "<handle> <platform>";
 *                   answers { step: 2, url } (a platform is a built-in, §5.3 step 2)
 *   web.search      isLiveLocked() (live with PC control kept on): not_allowed; else the Google search address of the topic;
 *                   answers { step: 6, url }
 *   web.wrong       isLiveLocked(): not_allowed; nothing remembered within 120 s: not_found; else the tab is closed only when
 *                   the browser is in front (browser.isFront(); a refused close is only logged, with its code), then the same
 *                   words are searched; forgotten once that search has opened (a failed open keeps them). { step: 6, url }
 *   The web results carry exactly step and url (pc-voice puts them in the local voice log; the server never sees them).
 *   tab.new/close/reopen/refresh/next/previous, web.back/forward   browser.tab(newTab, closeTab, reopenTab, refresh, nextTab,
 *                   previousTab, back, forward); its { ok: false, code, error } is the refusal
 * The address is always a checked https:// one from web-address / web-resolve; nothing heard reaches the browser's command line.
 *
 * Starting a program (spawn): 'failed' when it has not said it started within SPAWN_WAIT_MS (R26), when it errors first,
 * or when spawn gives back no child process to watch (G2: never assumed started); an error after the start is caught.
 * Results: win32 answering false → refused; win32 throwing (the DLL cannot load) → failed; an Error with one of the known
 * codes (pc-audio, pc-files: bad_params, protected, not_running, busy, outside, occupied, not_found, ambiguous, too_many,
 * failed) keeps its code and message; any other error is failed. An unknown action or a malformed intent is bad_params.
 * At most RATE_MAX runs in any RATE_MS (sliding): rate. The log gets the action id and the code only: never a window
 * title, a file name or a path (an error message may hold a file name; it is returned, not logged).
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { snapRect, halfRect, fullRect, moveRect, windowKey } = require('./pc-win32');
const { PROTECTED, NO_CLOSE } = require('./winapps');
const { hostExeName } = require('./host');
const { isAumid, splitWinArgs, processStarts, FOLDER_CLASS } = require('./pc-lists');
const { windowsPath, NO_SYSTEM_ROOT } = require('./win-paths');
const { handleUrl, searchUrl } = require('./web-address');
const COMMANDS = require('./pc-commands.json');

const RATE_MAX = 30;
const RATE_MS = 60000;
const SPAWN_WAIT_MS = 5000;
const WRONG_MS = 120000;         // "wrong site" corrects the site opened within this long
const LIVE_SITES = 'Only your nicknames and known sites open while you are live, or while Studio cannot reach OBS';
const LIVE_SEARCH = 'Searching is not available while you are live, or while Studio cannot reach OBS';
const REALPATH_WAIT_MS = 5000;   // a target that does not answer: failed, never a run that waits forever
// A full drive path. Never relative, drive-relative (C:x, \x), a device path (\\?\, \\.\) or a share (\\server\...):
// realpath on a server that does not answer holds a thread long after the cap (fix round 1), so shares are refused.
const FULL_PATH_RE = /^[A-Za-z]:[\\/]/;
const SPAWN_OPTS = Object.freeze({ shell: false, detached: true, windowsHide: false, stdio: 'ignore' });
const CODES = new Set(['bad_params', 'protected', 'not_allowed', 'not_running', 'busy', 'outside', 'occupied', 'not_found', 'ambiguous',
    'too_many', 'failed', 'refused', 'rate', 'off']);
const SIDES = new Set(['left', 'right', 'top', 'bottom']);
const SELECT_KEYS = ['select', 'kind', 'filename', 'from'];
const SAFETY = new Map(COMMANDS.actions.map((a) => [a.id, a.safety]));
// Programs that run, execute or install what they are given: file.openIn never hands them a file.
const RUNNERS = new Set(['pwsh.exe', 'powershell.exe', 'powershell_ise.exe', 'cmd.exe', 'wt.exe', 'windowsterminal.exe', 'node.exe',
    'py.exe', 'pyw.exe', 'pythonw.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'bash.exe', 'wsl.exe',
    'git-bash.exe', 'sh.exe', 'msiexec.exe', 'explorer.exe', 'conhost.exe', 'java.exe', 'javaw.exe', 'ruby.exe', 'perl.exe', 'php.exe',
    'hh.exe', 'deno.exe', 'bun.exe', 'msbuild.exe', 'alpine.exe', 'arch.exe', 'debian.exe', 'kali.exe',
    'julia.exe', 'rubyw.exe', 'wperl.exe', 'php-win.exe', 'rscript.exe', 'mmc.exe', 'cmstp.exe', 'msdt.exe', 'pcalua.exe', 'forfiles.exe',
    // Office programs run macros and parse rich formats: never handed a file by voice
    'winword.exe', 'excel.exe', 'powerpnt.exe', 'soffice.exe', 'soffice.bin', 'swriter.exe', 'scalc.exe']);
const RUNNER_RES = [/^python[\d.]*w?\.exe$/, /^autohotkey.*\.exe$/, /^ubuntu.*\.exe$/, /^opensuse.*\.exe$/, /^sles.*\.exe$/, /^fedora.*\.exe$/,
    /^autoit3.*\.exe$/, /^tclsh.*\.exe$/, /^wish.*\.exe$/, /^lua.*\.exe$/];
// The only files file.openIn hands to a program: ordinary data (an allowlist; a denylist of runnable types is never complete).
const DATA_EXT = new Set([
    '.mp4', '.mkv', '.mov', '.webm', '.avi', '.flv', '.m4v', '.ts', '.wmv',
    '.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.wma',
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.avif',
    '.txt', '.md', '.log', '.csv', '.json', '.pdf', '.srt', '.vtt', '.ass',
]);

const err = (code, message) => Object.assign(new Error(message || code), { code });
const lower = (s) => String(s ?? '').toLowerCase();
const fileName = (p) => lower(String(p ?? '').replace(/^.*[\\/]/, ''));
/** A shortcut target as a program path: spaces and surrounding quotes dropped. */
const cleanTarget = (t) => String(t ?? '').trim().replace(/^"+|"+$/g, '').trim();
const isRunner = (name) => RUNNERS.has(name) || PROTECTED.includes(name) || RUNNER_RES.some((re) => re.test(name));

/**
 * Whether file.openIn may hand files to this shortcut target: it must be an .exe and not a program that runs what it is
 * given. An Update.exe shortcut starts its --processStart / --processStartAndWait programs: every one of them counts too.
 */
function opensFiles(target, args) {
    const name = fileName(cleanTarget(target));
    if (!/\.exe$/.test(name) || isRunner(name)) return false;
    if (name !== 'update.exe') return true;
    // every processStart program, in every spelling Update.exe takes (G6), and one with no program named: refused
    return processStarts(args).programs.every((prog) => prog !== undefined && !isRunner(fileName(cleanTarget(prog))));
}
/** Whether a file is ordinary data: its extension (after the name's trailing dots and spaces) is on DATA_EXT. */
const isData = (file) => DATA_EXT.has(path.win32.extname(lower(fileName(file).replace(/[. ]+$/, ''))));

/**
 * A shortcut's argument string as a list, split as Windows' CommandLineToArgvW does (G5): space and tab separate; 2n
 * backslashes before a quote are n backslashes and the quote opens or closes a quoted part; 2n+1 are n and a literal
 * quote; other backslashes are literal; "" inside quotes is a literal quote and ends the quoted part (R38, as the real
 * CommandLineToArgvW). One rule with pc-lists (its splitWinArgs).
 */
const splitArgs = splitWinArgs;

function createPcRun({ win32, audio, files, lists, shell, spawnImpl = spawn, onHelp = null, onShowStudio = null, now = () => Date.now(), logger = null,
    selfProcess = path.basename(process.execPath), getOpenWith = () => [], env = process.env, realpath = fs.promises.realpath, launch = null,
    web = null, browser = null, isLiveLocked = () => false } = {}) {
    const stamps = [];
    let lastSite = null;   // { words, at }: the site just opened, for "wrong site"
    // Task 2.1: the all-in-one app that hosts Studio is protected like Studio's own exe
    const hostExe = hostExeName(env);
    const noClose = new Set([...PROTECTED, ...NO_CLOSE, selfProcess, hostExe].filter(Boolean).map(lower));
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[pc-run] ${m}`, meta); } catch { /* logging must not break */ } };

    const need = (v, what) => {
        if (typeof v !== 'string' || !v) throw err('bad_params', `Say which ${what}`);
        return v;
    };
    const must = (ok, message) => { if (!ok) throw err('refused', message); };
    const closeable = (proc) => !!proc && !noClose.has(lower(proc));
    /**
     * Whether window.close may close this window. Its program's rule (closeable), with one exception (R25, G9): a folder
     * window, whose program is explorer.exe and whose class is exactly CabinetWClass. The desktop (Progman, WorkerW),
     * the taskbars (Shell_TrayWnd, Shell_SecondaryTrayWnd) and every other Explorer window stay protected (WM_CLOSE to
     * the desktop opens the shut-down dialog); a class Windows will not tell (or no way to ask) is protected too.
     */
    const closeableWindow = (w) => {
        if (closeable(w.process)) return true;
        if (lower(w.process) !== 'explorer.exe' || typeof win32.className !== 'function') return false;
        let cls = null;
        try { cls = win32.className(w.id); } catch { cls = null; }
        return cls === FOLDER_CLASS;
    };
    /** Whether the owner approved this app for opening files (anything but an array of ids approves nothing). */
    const approved = (appId) => {
        let list;
        try { list = getOpenWith(); } catch { return false; }
        return Array.isArray(list) && list.some((id) => typeof id === 'string' && id === appId);
    };

    // voice browser
    const liveLocked = () => { try { return isLiveLocked() === true; } catch { return true; } };   // cannot tell: locked
    const browserParts = () => {
        if (!web || !browser) throw err('failed', 'Browser commands are not available');
        return { web, browser };
    };
    const remember = (words) => { lastSite = { words, at: now() }; };
    /** A tab or page key combo by pc-win32's name; its { ok: false } is the refusal. */
    async function tabKeys(name) {
        const { browser: b } = browserParts();
        const r = await b.tab(name);
        if (!r?.ok) throw err(CODES.has(r?.code) ? r.code : 'failed', r?.error || 'The browser did not take the key');
        return {};
    }

    // ── rate ──
    function allow() {
        const t = now();
        while (stamps.length && stamps[0] <= t - RATE_MS) stamps.shift();
        if (stamps.length >= RATE_MAX) return false;
        stamps.push(t);
        return true;
    }

    // ── windows ──
    const allWindows = () => { const w = win32.windows(); return Array.isArray(w) ? w : []; };

    /** A window by its id, compared as pc-win32 compares them (G11: '0101' is window 101; junk is no window). */
    const findById = (id) => {
        const key = windowKey(id);
        return key === null ? null : allWindows().find((x) => windowKey(x.id) === key) || null;
    };

    function findWindow(t) {
        const want = need(t.window, 'window');
        const id = want === 'foreground' ? win32.foreground() : want;
        const w = id == null ? null : findById(id);
        if (!w) throw err('not_running', 'That window is not open');
        return w;
    }

    function monitorOf(w, mons) {
        const m = mons.find((x) => x.id === w.monitor) || mons.find((x) => x.primary) || mons[0];
        if (!m || !m.work) throw err('failed', 'No screen found');
        return m;
    }
    const monitorList = () => { const m = win32.monitors(); return Array.isArray(m) ? m : []; };
    const workOf = (w) => monitorOf(w, monitorList()).work;

    /**
     * The window in its normal state, read again: a minimised window is restored (its minimised rectangle is off-screen),
     * and a maximised one is restored to its normal rectangle (G3, G4: a maximised window's rectangle is the whole screen,
     * so its centre and its size say nothing). A minimised window that was maximised comes back maximised: restored once
     * more. seen.maximised: whether it was (or came back) maximised, set as soon as that is known, also when a later
     * step throws (window.monitor maximises it again on the new screen; a failure maximises it again, keepMaximised).
     * seen.minimised (G12): whether it was minimised when the command began (a failure minimises it again).
     */
    function normal(w, seen = {}) {
        seen.maximised = w.state === 'maximised';
        seen.minimised = w.state === 'minimised';
        for (let i = 0; i < 2 && (w.state === 'minimised' || w.state === 'maximised'); i++) {
            must(win32.show(w.id, 'restore'), 'Windows did not restore the window');
            const again = findById(w.id);
            if (!again) throw err('not_running', 'That window is not open');
            w = again;
            if (w.state === 'maximised') seen.maximised = true;
        }
        must(w.state !== 'minimised' && w.state !== 'maximised', 'Windows did not restore the window');
        return w;
    }

    /**
     * fn(seen) for a window that normal() may restore: when anything in it throws (a refused restore half-way, the
     * place refused, the rectangle unreadable) a window that was maximised is maximised again, best effort (its answer
     * ignored), and the first error is the answer: a refused command never leaves the owner's window shrunk. G12: a window
     * that was minimised when the command began is minimised again the same way (after the maximise, so a window minimised
     * from maximised keeps "maximised" as the state it comes back to).
     */
    function keepMaximised(w, fn) {
        const seen = { maximised: false, minimised: false };
        try {
            return fn(seen);
        } catch (e) {
            if (seen.maximised) { try { win32.show(w.id, 'maximise'); } catch { /* best effort */ } }
            if (seen.minimised) { try { win32.show(w.id, 'minimise'); } catch { /* best effort */ } }
            throw e;
        }
    }

    const rectOf = (w) => {
        const r = w.rect;
        if (!r || ![r.x, r.y, r.w, r.h].every(Number.isFinite)) throw err('failed', 'Windows did not say where the window is');
        return r;
    };

    function place(w, rect) {
        must(win32.place(w.id, rect), 'Windows did not move the window');
        return {};
    }

    function show(t, how) {
        const w = findWindow(t);
        must(win32.show(w.id, how), `Windows did not ${how} the window`);
        return {};
    }

    function side(t) {
        if (t.side == null) return null;
        if (!SIDES.has(t.side)) throw err('bad_params', 'Say left, right, top or bottom');
        return t.side;
    }

    // ── apps ──
    /** The open windows of an app: those of its program (from its shortcut), else those whose program is named like it. */
    function appWindows(appId) {
        const proc = lists.appProcess?.(appId) || null;
        if (proc) {
            let sharing = [];
            try { sharing = lists.appsOfProcess?.(proc) || []; } catch { sharing = []; }
            if (Array.isArray(sharing) && sharing.length > 1) throw err('ambiguous', 'More than one app runs as that program; say the window instead');
            return { proc: lower(proc), wins: allWindows().filter((w) => lower(w.process) === lower(proc)) };
        }
        let words = [];
        try { words = (lists.lists?.().apps || []).find((a) => a.id === appId)?.words || []; } catch { words = []; }
        const named = (w) => {
            const base = lower(w.process).replace(/\.exe$/, '');
            return !!base && words.some((x) => lower(x).replace(/ /g, '') === base);
        };
        return { proc: null, wins: words.length ? allWindows().filter(named) : [] };
    }

    // ── starting things ──
    async function open(p) {
        const r = await shell.openPath(p);
        if (typeof r === 'string' && r) throw err('failed', r);
        return {};
    }

    /** R20b: the app starts it (launch); answered within SPAWN_WAIT_MS or failed. */
    async function startInApp(file, args) {
        let timer = null;
        try {
            await Promise.race([
                Promise.resolve().then(() => launch({ file, args })),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(err('failed', 'the program did not start')), SPAWN_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
        } catch (e) {
            throw err(e?.code === 'protected' ? 'protected' : 'failed', e?.message || String(e));
        } finally {
            clearTimeout(timer);
        }
    }

    function start(file, args) {
        if (typeof launch === 'function') return startInApp(file, args);
        return new Promise((resolve, reject) => {
            let child;
            try { child = spawnImpl(file, args, { ...SPAWN_OPTS }); } catch (e) { reject(err('failed', e?.message || String(e))); return; }
            // no child process to watch: no proof it started, so not done (G2)
            if (!child || typeof child.once !== 'function' || typeof child.on !== 'function') {
                try { child?.unref?.(); } catch { /* ignore */ }
                reject(err('failed', 'the program did not start'));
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
            child.on('error', (e) => finish(e || new Error('could not start'))); // also keeps a late error from crashing Studio
            child.once('spawn', () => finish(null));
            timer = setTimeout(() => finish(new Error('the program did not start')), SPAWN_WAIT_MS);
            timer.unref?.();
            try { child.unref?.(); } catch { /* ignore */ }
        });
    }

    /**
     * A shortcut target's real, long path (G7): an 8.3 name (POWERS~1.EXE) or a link resolved by Windows
     * (fs.promises.realpath: GetFinalPathNameByHandleW), asynchronously, so the runner check sees the program's real name.
     */
    async function longPath(target) {
        if (!FULL_PATH_RE.test(target)) throw err('protected', 'Studio opens files only in a program named by its full path');
        let timer = null;
        try {
            const real = await Promise.race([
                Promise.resolve().then(() => realpath(target)),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(err('failed', 'Windows did not say where that program is')), REALPATH_WAIT_MS);
                    timer.unref?.();
                }),
            ]);
            if (typeof real !== 'string' || !FULL_PATH_RE.test(real)) throw err('failed', 'Windows did not say where that program is');
            return real;
        } catch (e) {
            if (CODES.has(e?.code)) throw e;
            if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') throw err('not_found', 'That app\'s program is not there');
            throw err('failed', 'Windows did not say where that program is');
        } finally {
            clearTimeout(timer);
        }
    }

    async function selection(t) {
        const sel = {};
        for (const k of SELECT_KEYS) if (t[k] !== undefined) sel[k] = t[k];
        const paths = await files.select(sel);
        if (!Array.isArray(paths) || !paths.length) throw err('not_found', 'No file like that');
        if (!paths.every((p) => typeof p === 'string' && path.isAbsolute(p))) throw err('failed', 'The file list was not paths');
        return paths;
    }

    // ── audio ──
    const level = (r) => {
        const out = {};
        if (r && Number.isFinite(r.volume)) out.volume = r.volume;
        if (r && typeof r.muted === 'boolean') out.muted = r.muted;
        // L1 (R49): the master volume says where it went; through Voicemeeter, the strip and its read-back gain (dB)
        if (r && (r.via === 'voicemeeter' || r.via === 'windows')) out.via = r.via;
        if (r && Number.isInteger(r.strip)) out.strip = r.strip;
        if (r && Number.isFinite(r.gain)) out.gain = r.gain;
        return out;
    };
    const master = async (op, n) => level(await (op === 'set' ? audio.master(op, n) : audio.master(op)));
    const app = async (t, op) => {
        const program = need(t.program, 'program');
        return level(await (op === 'set' ? audio.app(program, op, t.number) : audio.app(program, op)));
    };
    const mic = async (op) => level(await audio.mic(op));
    const key = (name) => { must(win32.key(name), 'Windows did not take the key'); return {}; };

    /** A Store app's AUMID from the lists, checked again here; null for a desktop app. */
    function aumidOf(appId) {
        const a = lists.appAumid?.(appId) ?? null;
        if (a == null || a === '') return null;
        if (!isAumid(a)) throw err('bad_params', 'That app cannot be opened');
        return a;
    }

    const HANDLERS = {
        'app.open': (t) => {
            const appId = need(t.app, 'app');
            const aumid = aumidOf(appId);
            if (aumid) {
                // Windows' own Explorer, by its full path: never one found in the current folder or on PATH (F1)
                const explorer = windowsPath(env, 'explorer.exe');
                if (!explorer) throw err('failed', NO_SYSTEM_ROOT);
                return start(explorer, ['shell:AppsFolder\\' + aumid]).then(() => ({}));
            }
            const link = lists.appLink(appId);
            if (!link) throw err('not_found', 'That app has no shortcut');
            return open(link);
        },
        'app.close': (t) => {
            const { proc, wins } = appWindows(need(t.app, 'app'));
            if (proc && !closeable(proc)) throw err('protected', 'Studio never closes that program');
            if (!wins.length) throw err('not_running', 'That app has no window open');
            if (!wins.every((w) => closeable(w.process))) throw err('protected', 'Studio never closes that program');
            let closed = 0;
            for (const w of wins) if (win32.close(w.id)) closed += 1;
            must(closed > 0, 'No window of that app took the close');
            return { closed };
        },
        'app.focus': async (t) => {
            const { wins } = appWindows(need(t.app, 'app'));
            if (!wins.length) throw err('not_running', 'That app has no window open');
            const top = wins.reduce((a, b) => (Number(b.z) < Number(a.z) ? b : a));
            must(await win32.focus(top.id), 'Windows kept another window in front');
            return {};
        },
        'window.focus': async (t) => {
            const w = findWindow(t);
            must(await win32.focus(w.id), 'Windows kept another window in front');
            return {};
        },
        'window.minimise': (t) => show(t, 'minimise'),
        'window.maximise': (t) => show(t, 'maximise'),
        'window.restore': (t) => show(t, 'restore'),
        'window.snap': (t) => {
            const s = side(t);
            if (!s) throw err('bad_params', 'Say left, right, top or bottom');
            const w = findWindow(t);
            return place(w, snapRect(workOf(w), s));
        },
        'window.half': (t) => {
            const s = side(t);
            let w = findWindow(t);
            if (s) return place(w, halfRect(workOf(w), s));
            return keepMaximised(w, (seen) => {
                const n = normal(w, seen);  // the half its centre is in: from its normal rectangle (not minimised, not maximised)
                const r = rectOf(n);
                const work = workOf(n);
                return place(n, halfRect(work, r.x + r.w / 2 < work.x + work.w / 2 ? 'left' : 'right'));
            });
        },
        'window.full': (t) => {
            const w = findWindow(t);
            return place(w, fullRect(workOf(w)));
        },
        'window.monitor': (t) => {
            let w = findWindow(t);
            const wanted = need(t.monitor, 'screen');
            const mons = monitorList();
            const to = mons.find((m) => m.id === wanted);
            if (!to || !to.work) throw err('not_found', 'That screen is not connected');
            return keepMaximised(w, (seen) => {
                const n = normal(w, seen);  // its normal size moves (G4), not the whole screen it is maximised on
                const from = monitorOf(n, mons);
                place(n, moveRect(rectOf(n), from.work, to.work));
                if (seen.maximised) must(win32.show(n.id, 'maximise'), 'Windows did not maximise the window again');
                return {};
            });
        },
        'window.showDesktop': () => key('showDesktop'),
        'window.close': (t) => {
            const w = findWindow(t);
            if (!closeableWindow(w)) throw err('protected', 'Studio never closes that window');
            must(win32.close(w.id), 'The window did not take the close');
            return {};
        },
        'volume.masterSet': (t) => master('set', t.number),
        'volume.masterUp': () => master('up'),
        'volume.masterDown': () => master('down'),
        'volume.masterMute': () => master('mute'),
        'volume.masterUnmute': () => master('unmute'),
        'volume.appSet': (t) => app(t, 'set'),
        'volume.appUp': (t) => app(t, 'up'),
        'volume.appDown': (t) => app(t, 'down'),
        'volume.appMute': (t) => app(t, 'mute'),
        'volume.appUnmute': (t) => app(t, 'unmute'),
        'mic.mute': () => mic('mute'),
        'mic.unmute': () => mic('unmute'),
        'media.playPause': () => key('playPause'),
        'media.next': () => key('next'),
        'media.previous': () => key('previous'),
        'folder.open': (t) => {
            // "go to my Downloads" fills targets.to ("go to {folder}": a {folder} after "to"); "open my Downloads" targets.folder
            const p = lists.folderPath(need(t.folder ?? t.to, 'folder'));
            if (!p) throw err('not_found', 'That folder is not in the list');
            return open(p);
        },
        'file.openIn': async (t) => {
            const appId = need(t.app, 'app');
            let storeApp = false;
            try { storeApp = !!lists.appAumid?.(appId); } catch { storeApp = false; }
            if (storeApp) throw err('not_allowed', 'Opening files is only possible in desktop programs');
            if (!approved(appId)) throw err('not_allowed', 'Add the program under Open files with on the Voice tab first');
            const target = lists.appTarget(appId);
            if (!target || typeof target.target !== 'string' || !target.target) throw err('not_found', 'That app has no program to open files with');
            const runsFiles = () => err('protected', 'Studio never hands a file to a program that runs it');
            if (!opensFiles(target.target, target.args)) throw runsFiles();
            // the real, long name (G7: POWERS~1.EXE is powershell.exe) passes the same check, and is what is started
            const real = await longPath(cleanTarget(target.target));
            if (!opensFiles(real, target.args)) throw runsFiles();
            // Update.exe (Squirrel: Discord, Slack, Teams) starts the app without the file (G8): refused, never opened without it
            if (fileName(real) === 'update.exe' || fileName(cleanTarget(target.target)) === 'update.exe') {
                throw err('not_allowed', 'That program starts through its updater and cannot be handed a file');
            }
            const paths = await selection(t);
            const file = paths[paths.length - 1];
            if (!isData(file)) throw err('protected', 'Studio opens only video, audio, pictures and documents in a program');
            await start(real, [...splitArgs(target.args), file]);
            return {};
        },
        // pc-files is asynchronous (a copy of a big clip must not stall Studio): awaited here
        'file.move': async (t) => {
            const to = need(t.to, 'folder');
            const r = await files.move(await selection(t), to);
            return { moved: Array.isArray(r?.moved) ? r.moved.length : 0 };
        },
        'file.copy': async (t) => {
            const to = need(t.to, 'folder');
            const r = await files.copy(await selection(t), to);
            return { copied: Array.isArray(r?.copied) ? r.copied.length : 0 };
        },
        'pc.undo': async () => {
            const r = await files.undo();
            if (!(r?.undone > 0)) throw err('not_found', 'Nothing to undo');
            return { undone: r.undone };
        },
        'pc.help': async () => {
            if (typeof onHelp !== 'function') throw err('failed', 'The command list cannot be shown');
            await onHelp();
            return {};
        },
        'studio.show': async () => {
            if (typeof onShowStudio !== 'function') throw err('failed', 'The Studio window cannot be shown');
            await onShowStudio();
            return {};
        },
        // voice browser (Task 6): web = the website resolver (web-resolve), browser = the chosen browser (web-browser)
        'web.go': async (t) => {
            const { web, browser } = browserParts();
            const site = need(t.site, 'site');
            const r = await web.resolve(site);
            if (!r?.ok) {
                if (r?.code === 'live') throw err('not_allowed', LIVE_SITES);
                throw err('bad_params', 'Say which site');
            }
            // a second check behind the resolver: while live only steps 0, 1 and 2 (said as an address, a nickname, a
            // built-in site) may open (§5.7, R4)
            if (liveLocked() && ![0, 1, 2].includes(r.step)) throw err('not_allowed', LIVE_SITES);
            await browser.open(r.url, { allowHttp: r.step === 1 });
            remember(site);
            return { step: r.step, url: r.url };
        },
        'web.goOn': async (t) => {
            const { browser } = browserParts();
            const url = handleUrl(t.platform, t.handle);
            if (!url) throw err('bad_params', 'Say a handle and a site');
            await browser.open(url, { allowHttp: false });
            remember(`${String(t.handle)} ${String(t.platform)}`);
            return { step: 2, url };
        },
        'web.search': async (t) => {
            const { browser } = browserParts();
            if (liveLocked()) throw err('not_allowed', LIVE_SEARCH);
            const url = searchUrl(need(t.topic, 'topic'));
            await browser.open(url, { allowHttp: false });
            return { step: 6, url };
        },
        // "wrong site": the tab just opened is closed (only when the browser is in front) and the same words are searched
        'web.wrong': async () => {
            const { browser } = browserParts();
            if (liveLocked()) throw err('not_allowed', LIVE_SEARCH);
            const last = lastSite;
            if (!last || now() - last.at > WRONG_MS) throw err('not_found', 'There is no site to correct');
            if (browser.isFront()) {
                // tab() answers { ok: false, code } rather than throwing: a refused close is logged (its code only), the search still opens
                let c;
                try { c = await browser.tab('closeTab'); } catch (e) { c = { ok: false, code: e?.code }; }
                if (!c?.ok) log('info', 'close refused', { code: c?.code });
            }
            const url = searchUrl(last.words);
            await browser.open(url, { allowHttp: false });
            if (lastSite === last) lastSite = null;   // forgotten once the search opened (a failed open keeps the words)
            return { step: 6, url };
        },
        'tab.new': () => tabKeys('newTab'),
        'tab.close': () => tabKeys('closeTab'),
        'tab.reopen': () => tabKeys('reopenTab'),
        'tab.refresh': () => tabKeys('refresh'),
        'tab.next': () => tabKeys('nextTab'),
        'tab.previous': () => tabKeys('previousTab'),
        'web.back': () => tabKeys('back'),
        'web.forward': () => tabKeys('forward'),
    };

    function precheck(intent) {
        try {
            const action = intent && typeof intent === 'object' ? intent.action : null;
            const t = intent?.targets && typeof intent.targets === 'object' ? intent.targets : {};
            const no = (error) => ({ ok: false, code: 'protected', error });
            if (action === 'app.close') {
                const { proc, wins } = appWindows(need(t.app, 'app'));
                if (proc && !closeable(proc)) return no('Studio never closes that program');
                if (wins.length && !wins.every((w) => closeable(w.process))) return no('Studio never closes that program');
            } else if (action === 'window.close') {
                if (!closeableWindow(findWindow(t))) return no('Studio never closes that window');
            }
        } catch { /* cannot tell now: the run after "confirm" decides */ }
        return null;
    }

    async function run(intent, opts) {
        const action = intent && typeof intent === 'object' && typeof intent.action === 'string' ? intent.action : null;
        if (!action) return { ok: false, code: 'bad_params', error: 'Not a command' };
        if (!Object.prototype.hasOwnProperty.call(HANDLERS, action)) {
            log('info', 'refused: unknown action', { code: 'bad_params' });
            return { ok: false, code: 'bad_params', error: 'Unknown action' };
        }
        const targets = intent.targets == null ? {} : intent.targets;
        if (typeof targets !== 'object' || Array.isArray(targets)) return { ok: false, code: 'bad_params', error: 'Not a command' };
        if (SAFETY.get(action) !== 'safe' && opts?.confirmed !== true) {
            log('info', 'refused: not confirmed', { action, code: 'refused' });
            return { ok: false, code: 'refused', error: 'That needs "confirm" first' };
        }
        if (!allow()) {
            log('info', 'refused', { action, code: 'rate' });
            return { ok: false, code: 'rate', error: `At most ${RATE_MAX} PC commands a minute` };
        }
        try {
            const detail = await HANDLERS[action](targets);
            log('info', 'done', { action });
            return { ok: true, ...(detail && typeof detail === 'object' ? detail : {}) };
        } catch (e) {
            const code = CODES.has(e?.code) ? e.code : 'failed';
            log('info', 'refused', { action, code });
            return { ok: false, code, error: String(e?.message || e || code) };
        }
    }

    return { run, precheck };
}

module.exports = { createPcRun, splitArgs, opensFiles, isData, RATE_MAX, RATE_MS, SPAWN_OPTS, RUNNERS, RUNNER_RES, DATA_EXT };
