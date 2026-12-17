'use strict';
/*
 * Studio 0.2.31: PC voice commands, the lists. Builds what the matcher (pc-match.js) fills its blanks from:
 * apps (Start menu shortcuts), windows and monitors (read live), folders (known + the owner's), programs (the processes of
 * the open windows). Nothing here acts on the PC; it only reads, and nothing heard is ever used as a path.
 *
 *   createPcLists({ win32, fsImpl = fs, readShortcut, startMenuDirs, getSettings, knownFolders, now = Date.now, logger,
 *                   folderTimeoutMs = FOLDER_STAT_MS, listStartApps = defaultListStartApps })
 *     readShortcut(p)  -> { target, args } (or a Promise of it)   Electron's shell.readShortcutLink in Studio
 *     listStartApps()  -> Promise<[{ name, appId }]>   Windows' Start apps (Get-StartApps; ruling R37). Only the packaged apps
 *                         (Store apps: Notepad, Calculator, Terminal...) are kept: an appId that is an AUMID (isAumid:
 *                         family name _ publisher id ! app id). Desktop apps (a path-like appId) are already Start-menu links.
 *     lists()          -> { apps, windows, folders, monitors, programs, sites }   (the shape pc-match.js documents; words are
 *                         voice-match normalised). Synchronous: it reads what the last scan found and never touches the
 *                         disk. Before the first scan the apps are empty and a scan starts in the background (F5).
 *                         apps:     { id: 'a-<slug>', name, words }  one per .lnk (name = file name without .lnk; names with
 *                                   uninstall / readme / help / website are skipped, and names with no Latin letter or
 *                                   digit (nothing to say) are skipped and counted in the local log (F6); first of equal
 *                                   ids wins; at most MAX_LINKS links, recursive, links / junctions are never followed).
 *                                   words = the name, the owner's nicknames (settings pc.nicknames [{ name, app }], app = an
 *                                   app id or name), and the program's file name without .exe ('chrome') for the one app
 *                                   that program belongs to (below; never a host program's: 'explorer', 'cmd').
 *                                   A link to Squirrel's Update.exe (Discord, Slack, Teams) also has squirrel: true (H17:
 *                                   pc-run never hands it a file, so the "Open files with" picker leaves it out).
 *                                   Store apps (R37) come after the links: { id: 'a-<slug>', name, words, store: true }
 *                                   (name and nicknames), kept only when no link has the same id (the link wins); same
 *                                   skipped names. store marks them: they never take a file (file.openIn, F3).
 *                                   The entries are cached until the next scan (and frozen); a nickname change rebuilds them.
 *         windows:  { id, title, process, words, folderWords?, z } straight from win32.windows(); words = the spoken name
 *                                   of the app the process belongs to + the process name without .exe. Window titles are
 *                                   never used for words, with one exception (cleanup K2, ruling R44): a File Explorer
 *                                   folder window (process explorer.exe and win32.className exactly FOLDER_CLASS,
 *                                   'CabinetWClass', as pc-run G9 closes) gets folderWords = [its folder name]: the
 *                                   title without a trailing ' - File Explorer' / ' - Explorer' (any dash) and a Windows 11
 *                                   tab count before it (' and 2 more tabs'), the last part
 *                                   of a full path, normalised; a drive letter alone gives none. Read here, locally, on
 *                                   every lists(); never logged, never in promptWords() or programs, never sent anywhere.
 *                                   No className (or it throws / says another class): no folderWords.
 *                                   The app a program belongs to (one, decided the same way every time, F7):
 *                                   1. a link that starts the plain program (no arguments; an Update.exe link's
 *                                      --processStart does not count): Edge, not the Edge web app "YouTube" (final review I7)
 *                                   2. else the Store app whose name fits the program's file name (below): Notepad, not one
 *                                      of the "readme" links that open a text file in notepad.exe
 *                                   3. else a link with arguments
 *                                   A document link (its arguments are one file, path or URL that is not runnable,
 *                                   isDocumentLink: "copying" = notepad.exe "C:\x\COPYING.txt") opens a file in a program;
 *                                   it never claims that program: no owner, no sharer, no program word, appProcess null
 *                                   (fix round 1: "close copying" must never close every Notepad window).
 *                                   Among several of one kind: the shortest name, then A to Z, then the link path.
 *                                   A host program (HOST_EXES: explorer.exe, cmd.exe, rundll32.exe, mmc.exe... they run
 *                                   other things) belongs to no app: its windows get only the process name (F5).
 *                                   A Store app's name (normalised, spaces dropped, at least MIN_STORE_NAME letters) fits a
 *                                   program when it is the last whole part(s) of the file name (parts are split at '.', '-',
 *                                   '_' and spaces only; a part with any other sign, as in notepad++, never fits):
 *                                   'notepad' = notepad.exe, 'mediaplayer' = microsoft.media.player.exe, 'news' =
 *                                   microsoft.msn.news.exe; or, for names of at least MIN_AFFIX_NAME letters, the last part
 *                                   with a fixed prefix (STORE_BEFORE: ms, microsoft, windows, win, system) and/or suffix
 *                                   (STORE_AFTER: app): 'terminal' in windowsterminal, 'calculator' in calculatorapp,
 *                                   'paint' in mspaint, 'settings' in systemsettings. Never part of a word or a leading
 *                                   part: 'terminal' is not in msi.terminalserver.exe, 'photos' not in photoshop.exe,
 *                                   'paint' not in paint.net.exe, 'clock' not in clock-in.exe (F4). Several fit: the longest.
 *                                   Known limit of the end-anchoring: a Store app whose program name ends in another part
 *                                   no longer fits it, e.g. Copilot (copilotapp_proxy.exe) and WhatsApp
 *                                   (whatsapp.root.exe): their windows get only the process name, and "close/focus
 *                                   <app>" answers not_running for them ("this window" and window.* still work).
 *         folders:  { id: 'f-<slug>', name, words, path } known folders (desktop, documents, ...), Pictures\Screenshots when
 *                                   it exists, then settings pc.folders [{ name, path }]; missing paths are skipped, the
 *                                   first of equal slugs wins. Ids are stable across calls.
 *                                   Whether a folder exists comes from a cache (final review I5): lists(), promptWords(),
 *                                   folders() and folderPath() never touch the disk. The cache is refilled in the
 *                                   background (fsImpl.promises.stat, each given up on after folderTimeoutMs: an offline
 *                                   NAS is skipped, never waited for) at most every FOLDER_TTL_MS, and at once when the
 *                                   folder list (settings, known folders) changes. Until the first fill no folder is
 *                                   listed; a path whose earlier check is still hanging is not asked again meanwhile.
 *         monitors: { id, name, words } ids from win32; words = name, name without 'screen', 'screen <n>', 'monitor <n>'
 *         programs: { process, words } one per process of the open windows
 *         sites:    { name, words: [normalise(name)] } the owner's website nicknames (settings pc.sites [{ name, url }]); no name with
 *                                   nothing to say, the first of equal words wins; the address stays in settings (web-resolve reads it)
 *       When win32 cannot load (it throws) windows / monitors / programs are empty and the failure is logged once.
 *     refreshApps()    -> Promise<void>   rescan the Start menu now (the caller schedules it: at start, every 10 minutes),
 *                         and ask listStartApps() for the Store apps, both at once. The scan is asynchronous (F5:
 *                         fsImpl.promises readdir / lstat, a pause for other work every SCAN_YIELD_EVERY shortcuts read);
 *                         a scan already running is joined, not started twice. Never rejects for the Store apps: when the
 *                         PowerShell fails, times out or answers with no apps at all (F2) the links are kept (and the
 *                         Store apps of the last good answer), logged once.
 *     refreshFolders() -> Promise<void>   check the folders now (the one already running, if any); never rejects
 *     folders()        -> the folders entries above, from the cache (pc-files' getFolders)
 *     promptWords()    -> string[]   words to bias the recogniser: the lead word, the foreground window's app, other open
 *                         windows' apps, folder names, website nicknames and platform names, Start-menu app names (short first); no case-insensitive duplicates
 *     appTarget(id)    -> { target, args } | null     from the shortcut (null when it could not be read; null for Store apps)
 *     appLink(id)      -> string | null               the .lnk path (Task 10 opens it with shell.openPath); null for Store apps
 *     appAumid(id)     -> string | null               a Store app's AUMID (pc-run opens it via explorer shell:AppsFolder)
 *     appProcess(id)   -> string | null               the program it runs as, a lower-case exe file name (Update.exe
 *                         apps: the --processStart program), as win32.windows() names it (Task 10: close / focus an app);
 *                         null for a host program or a document link (closing every cmd.exe or Notepad window for one
 *                         shortcut is never right).
 *                         A Store app: the process of its open window in front that belongs to it, null when none.
 *     appsOfProcess(process) -> [app id]               every app whose shortcut starts that program (document links do not
 *                         count), and the Store app that fits it when no plain link does (more than one: pc-run refuses
 *                         app.close / app.focus by app as ambiguous, I7); [] for a host program
 *     folderPath(id)   -> string | null
 *     stats()          -> { apps, lastScan }
 *     apps()           -> the apps entries of lists() alone (final fix 6: no window, monitor or folder is read, so
 *                         user32 is not loaded; main.js uses it for the Voice tab's app list)
 *
 *   splitWinArgs(s)  -> string[]   a shortcut's argument string split as Windows' CommandLineToArgvW does
 *   isDocumentLink(link) -> boolean
 *   systemRoot / windowsPath (F1): from win-paths.js, exported here too
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { normalise } = require('./voice-match');
const { systemRoot, windowsPath, powershellPath, NO_SYSTEM_ROOT } = require('./win-paths');

// the platform names the browser commands say (web-address SITES.platforms); "X" is left out: one letter is no hint
const PLATFORM_NAMES = Object.freeze(['Twitch', 'YouTube', 'Kick', 'TikTok', 'Instagram', 'GitHub']);
const MAX_LINKS = 2000;
const MAX_DEPTH = 8;
const FOLDER_TTL_MS = 60000;
const FOLDER_STAT_MS = 2000;
const SCAN_YIELD_EVERY = 25;         // shortcuts read (a synchronous call in Electron) between two pauses for other work
const SCAN_LSTAT_AT_ONCE = 16;       // lstat calls of one folder in flight at once
const SKIP_NAME = /uninstall|readme|help|website/i;
// A packaged (Store) app's id: package family name (name _ 13-character publisher id) ! app id. Nothing else is opened as one.
const AUMID_RE = /^[A-Za-z0-9.\-]+_[a-z0-9]{13}![A-Za-z0-9.\-]+$/;
/** Whether s is a Store app id as Windows writes it: AUMID_RE, no '..' (no package name has one), at most 256 characters. */
const isAumid = (s) => typeof s === 'string' && s.length <= 256 && AUMID_RE.test(s) && !s.includes('..');
const START_APPS_MS = 15000;
const MIN_STORE_NAME = 3;            // a Store app named in 1-2 letters would fit too many program names
const MIN_AFFIX_NAME = 4;            // a name with a prefix / suffix glued on: at least this long
const STORE_BEFORE = ['ms', 'microsoft', 'windows', 'win', 'system'];
const STORE_AFTER = ['app'];
// Programs that run, host or open other things: their windows are never named after one shortcut that starts them.
const HOST_EXES = new Set(['explorer.exe', 'cmd.exe', 'conhost.exe', 'rundll32.exe', 'mmc.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe',
    'powershell.exe', 'pwsh.exe', 'msiexec.exe', 'dllhost.exe', 'svchost.exe', 'control.exe', 'hh.exe', 'java.exe', 'javaw.exe',
    'python.exe', 'pythonw.exe', 'py.exe', 'pyw.exe', 'node.exe', 'wsl.exe', 'wslg.exe', 'wt.exe', 'runtimebroker.exe',
    'applicationframehost.exe', 'gamelaunchhelper.exe']);
// Fixed: nothing is ever put into it. UTF-8 out so names with accents survive.
const START_APPS_SCRIPT = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress';

// What a document link's one argument may not be: something that runs (then the link starts that, not a document)
// Programs and shortcuts: a link that hands one of these to its program is a launcher, never a document link.
const PROGRAM_EXT = new Set(['.exe', '.com', '.msc', '.lnk', '.url', '.scr', '.pif', '.cpl', '.msi', '.msp', '.mst', '.inf', '.scf',
    '.appref-ms', '.application', '.dll', '.sys', '.gadget', '.msix', '.appx', '.appinstaller', '.settingcontent-ms']);
// Scripts: runnable when the link's program runs scripts (SCRIPT_RUNNER); a text file when it is an editor such as Notepad
// (on the owner's PC: "smartd_mailer.conf.ps1 (create, edit)" = notepad.exe "...\\smartd_mailer.conf.ps1").
const SCRIPT_EXT = new Set(['.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.ws', '.py', '.pyw',
    '.pyc', '.hta', '.jar', '.reg', '.sh', '.ahk', '.au3', '.lua', '.rb', '.pl', '.php']);
const RUNNABLE_EXT = new Set([...PROGRAM_EXT, ...SCRIPT_EXT]);
// (a name that merely starts like one also counts: a wrong match only keeps a link sharing its program, the safe side)
const SCRIPT_RUNNER_RE = /^(autohotkey|autoit3|lua|ruby|rubyw|perl|wperl|php|php-win|bash|sh|tclsh|wish|rscript|julia|regedit|deno|bun|python3|electron|nw|git-bash|mintty)[\w.-]*\.exe$/;

/** Windows' Start apps through Windows PowerShell's Get-StartApps (read only), by its full path. [] off Windows. */
function defaultListStartApps({ execFile = childProcess.execFile, platform = process.platform, env = process.env } = {}) {
    if (platform !== 'win32') return Promise.resolve([]);
    const exe = powershellPath(env);
    if (!exe) return Promise.reject(new Error(`${NO_SYSTEM_ROOT}; Windows PowerShell was not started`));
    return new Promise((resolve, reject) => {
        execFile(exe, ['-NoProfile', '-NonInteractive', '-Command', START_APPS_SCRIPT],
            { windowsHide: true, timeout: START_APPS_MS, maxBuffer: 4 * 1024 * 1024 }, (e, stdout) => {
                if (e) { reject(e); return; }
                try { resolve(parseStartApps(stdout)); } catch (pe) { reject(pe); }
            });
    });
}
/** ConvertTo-Json's output (one object, an array, or nothing) as [{ name, appId }]. */
function parseStartApps(text) {
    const t = String(text ?? '').replace(/^\uFEFF/, '').trim();
    if (!t) return [];
    const v = JSON.parse(t);
    return (Array.isArray(v) ? v : [v]).filter((x) => x && typeof x === 'object')
        .map((x) => ({ name: x.Name ?? x.name, appId: x.AppID ?? x.AppId ?? x.appId }));
}

const slug = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const baseNoExe = (p) => String(p || '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
// The program a shortcut starts, as a lower-case exe file name ('' when unknown). Squirrel apps (Discord, Slack, Teams) link
// to ...\\Update.exe with `--processStart <name>`: the program is <name> (its file name when it is a path; every spelling
// processStarts() knows, G6), never 'update'.
function exeOf(a) {
    if (!a.target) return '';
    const file = String(a.target).replace(/^.*[\\/]/, '').toLowerCase();
    if (file === 'update.exe') {
        // the last one counts (Mono.Options: the last value wins); one with no program names none
        const prog = String(processStarts(a.args).programs.at(-1) ?? '').replace(/^.*[\\/]/, '').toLowerCase();
        return /\.exe$/.test(prog) ? prog : '';
    }
    return /\.exe$/.test(file) ? file : '';
}
// Squirrel's Update.exe reads its options with Mono.Options: '-', '--' or '/' before the name, the value after '=' or ':'
// or as the next argument (G6). Any case here: a spelling Update.exe would not take is still treated as one it takes.
const PROCESS_START_RE = /^(?:--?|\/)processstart(?:andwait)?(?:[=:]([\s\S]*))?$/i;
/**
 * An Update.exe link's arguments (split as Windows does): programs = every --processStart / --processStartAndWait
 * value in every spelling (undefined for one with no value or an empty one: --processStart=, /processStart:,
 * --processStart ""), rest = every other argument.
 */
function processStarts(args) {
    const t = splitWinArgs(args);
    const programs = [];
    const rest = [];
    for (let i = 0; i < t.length; i++) {
        const m = PROCESS_START_RE.exec(t[i]);
        if (!m) { rest.push(t[i]); continue; }
        const v = m[1] !== undefined ? m[1] : (i + 1 < t.length ? t[++i] : undefined);
        programs.push(v === undefined || !v.trim() ? undefined : v);
    }
    return { programs, rest };
}
/** A shortcut's argument string as Windows' CommandLineToArgvW splits it (the arguments after the program name). */
function splitWinArgs(s) {
    const str = String(s ?? '');
    const out = [];
    let i = 0;
    for (;;) {
        while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
        if (i >= str.length) return out;
        let cur = '';
        let quoted = false;
        while (i < str.length) {
            const ch = str[i];
            if (!quoted && (ch === ' ' || ch === '\t')) break;
            if (ch === '\\') {
                let n = 0;
                while (str[i] === '\\') { n++; i++; }
                if (str[i] === '"') {
                    cur += '\\'.repeat(n >> 1);           // 2n backslashes + " : n backslashes, the quote is a quote
                    if (n % 2) { cur += '"'; i++; }         // 2n+1 backslashes + " : n backslashes and a literal "
                } else {
                    cur += '\\'.repeat(n);                // backslashes not before a quote are literal
                }
                continue;
            }
            if (ch === '"') {
                // "" inside quotes: a literal ", and the quoted part ends (R38: what the real CommandLineToArgvW does;
                // "a""b c" d is [a"b, c d]). Not the MSVC CRT rule, which stays inside the quotes.
                if (quoted && str[i + 1] === '"') { cur += '"'; i += 2; quoted = false; continue; }
                quoted = !quoted;
                i++;
                continue;
            }
            cur += ch;
            i++;
        }
        out.push(cur);
    }
}
/**
 * Whether a shortcut only opens a document in its program: its arguments (split as Windows does) are exactly one token
 * that is not a switch (- or /) and is a URL, or a path or file name that is not runnable ("notepad.exe C:\x\COPYING.txt").
 * Also one unquoted absolute path with spaces and no switch (installers write "C:\Program Files\x\readme.txt" without
 * quotes; Notepad opens it as one file), but only when no word of it and no start of it (the words up to any one,
 * joined by spaces) is runnable: "C:\Games\Game.exe windowed" or "C:\m\macro.ahk C:\x\arg.txt" start something (fix
 * round 2). Runnable: a program or shortcut (PROGRAM_EXT) always; a script (SCRIPT_EXT) only when the link's program runs
 * scripts (HOST_EXES, SCRIPT_RUNNER_RE).
 */
function isDocumentLink(a) {
    if (!a) return false;
    const exe = String(a.target || '').replace(/^.*[\\/]/, '').toLowerCase();
    if (exe === 'update.exe') return false;
    const runsScripts = HOST_EXES.has(exe) || SCRIPT_RUNNER_RE.test(exe);
    const extOf = (s) => path.win32.extname(String(s).replace(/[. ]+$/, '')).toLowerCase();
    const runnable = (s) => { const e = extOf(s); return PROGRAM_EXT.has(e) || (SCRIPT_EXT.has(e) && runsScripts); };
    const raw = String(a.args ?? '').trim();
    const t = splitWinArgs(raw);
    let tok;
    if (t.length === 1) tok = t[0].trim();
    else if (t.length > 1 && /^(?:[A-Za-z]:\\|\\\\)[^"*?<>|]*$/.test(raw) && t.every((x) => !/^[-/]/.test(x))) {
        // the whole string is taken as one path only when nothing in it starts a program or a script
        for (let k = 0; k < t.length; k++) if (runnable(t[k]) || runnable(t.slice(0, k + 1).join(' '))) return false;
        tok = raw;
    } else return false;
    if (!tok || /^[-/]/.test(tok)) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) return true;                     // a web page opened in a browser
    if (!extOf(tok) && !/[\\/:]/.test(tok)) return false;                   // a bare word: a sub-command, not a file
    return !runnable(tok);
}
/** exeOf, but '' for a host program (HOST_EXES) and for a document link: neither claims the program. */
const ownExe = (a) => { const e = exeOf(a); return e && !HOST_EXES.has(e) && !isDocumentLink(a) ? e : ''; };
const uniq = (list) => [...new Set(list.filter(Boolean))];

// cleanup K2 (R44): a File Explorer folder window, and its title's suffix
const FOLDER_CLASS = 'CabinetWClass';
const EXPLORER_SUFFIX = /\s+[-\u2013\u2014]\s+(?:file\s+)?explorer\s*$/i;
// Windows 11 tabbed Explorer: "Downloads and 2 more tabs - File Explorer" (fix round 1)
const MORE_TABS = /\s+and\s+\d+\s+more\s+tabs?\s*$/i;
/**
 * The folder name in a folder window's title ('' when none): the Explorer suffix and a tab count dropped, the last part of
 * a full path, no bare drive.
 */
function folderTitleName(title) {
    let t = String(title || '').replace(EXPLORER_SUFFIX, '').replace(MORE_TABS, '').trim();
    if (/[\\/]/.test(t)) t = t.split(/[\\/]/).filter((x) => x.trim()).pop() || '';
    return /^[a-z]:$/i.test(t.trim()) ? '' : t.trim();
}
const squash = (s) => normalise(s).replace(/ /g, '');
const procName = (p) => String(p || '').replace(/^.*[\\/]/, '').toLowerCase();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// a link that starts the plain program: no arguments (an Update.exe link's --processStart <exe>, any spelling, does not
// count; for any other program "--processStart x" is an ordinary argument)
const isUpdateExe = (a) => String(a.target || '').replace(/^.*[\\/]/, '').toLowerCase() === 'update.exe';
const plain = (a) => (isUpdateExe(a) ? !processStarts(a.args).rest.length : !String(a.args || '').trim());
/** Which of two links a program belongs to first (F7): plain, then the shortest name, then A to Z, then the link path. */
const rank = (x, y) => (Number(plain(y)) - Number(plain(x))) || (x.name.length - y.name.length)
    || cmp(x.name.toLowerCase(), y.name.toLowerCase()) || cmp(x.name, y.name) || cmp(String(x.link), String(y.link));

/**
 * Whether a Store app's squashed name fits a program's file name: the last whole part(s), or the last part with a fixed
 * prefix / suffix. Parts are split at '.', '-', '_' and spaces only; a part with any other sign (notepad++) never fits.
 */
function storeNameFits(n, process) {
    if (n.length < MIN_STORE_NAME) return false;
    const parts = procName(process).replace(/\.exe$/, '').split(/[.\-_ ]+/).filter(Boolean);
    const ok = (p) => /^[a-z0-9]+$/.test(p);
    let run = '';
    for (let j = parts.length - 1; j >= 0 && run.length < n.length; j--) {   // the last parts, joined back to front
        if (!ok(parts[j])) return false;
        run = parts[j] + run;
        if (run === n) return true;
    }
    if (n.length < MIN_AFFIX_NAME || !parts.length) return false;
    const last = parts[parts.length - 1];
    if (!ok(last) || last.length <= n.length || !last.includes(n)) return false;
    for (const before of ['', ...STORE_BEFORE]) for (const after of ['', ...STORE_AFTER]) if (last === before + n + after) return true;
    return false;
}
/** fn over items, at most limit at once; the answers in the items' order. */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

function createPcLists({ win32, fsImpl = fs, readShortcut, startMenuDirs = [], getSettings = () => ({}), knownFolders = () => [], now = Date.now, logger,
    folderTimeoutMs = FOLDER_STAT_MS, listStartApps = defaultListStartApps } = {}) {
    let linkApps = [];                   // { id, name, link, target, args }   from the Start-menu .lnk files
    let store = [];                      // { id, name, aumid }               Store apps (R37), from the last good listStartApps()
    let apps = [];                       // links, then the Store apps no link shadows
    let lastScan = null;
    let scanning = null;                 // the Start-menu scan running now
    let warned = false;
    let storeWarned = false;
    let storeFill = null;                // the listStartApps() running now
    // what is worked out from the apps, until the next scan (F5)
    let version = 0;
    let byProcess = null;                // program file name → its links
    const owners = new Map();            // program file name → the app it belongs to (or null)
    const storeFits = new Map();         // program file name → the Store app that fits it (or null)
    let entries = null;                  // { version, key, value }   appEntries()
    // names with nothing to say (F6), noted in the local log when the count changes
    const noLatin = { links: 0, store: 0 };
    let noLatinNoted = '0/0';
    // the folder cache (I5): path → exists, for the folder list it was filled for
    let folderSeen = new Map();
    let folderKey = null;
    let folderCheckedAt = null;
    let folderFill = null;               // the refresh running now
    const statPending = new Map();       // path → its stat still running (a hung NAS is asked once at a time)

    const pc = () => { try { return getSettings()?.pc || {}; } catch { return {}; } };
    function say(level, msg) {
        try {
            if (typeof logger === 'function') logger(msg);
            else (logger?.[level] || logger?.warn || logger?.log)?.call(logger, msg);
        } catch { /* logging must not break */ }
    }
    function warn(what, err) {
        if (warned) return;
        warned = true;
        say('warn', `[pc-lists] ${what}: ${err?.message || err}`);
    }
    function noteNoLatin() {
        const k = `${noLatin.links}/${noLatin.store}`;
        if (k === noLatinNoted) return;
        noLatinNoted = k;
        if (noLatin.links + noLatin.store === 0) return;
        say('info', `[pc-lists] skipped ${noLatin.links} Start-menu shortcut(s) and ${noLatin.store} Store app(s): their names have no Latin letter or digit to say`);
    }

    // ── apps ──
    const pause = () => new Promise((resolve) => setImmediate(resolve));
    /** The Start-menu links, read asynchronously; the scan running now when there is one. */
    function scan() {
        if (scanning) return scanning;
        scanning = (async () => {
            const fsp = fsImpl.promises || fs.promises;
            const found = [];
            const seen = new Set();
            let links = 0;
            let read = 0;
            let skipped = 0;
            const walk = async (dir, depth) => {
                if (links >= MAX_LINKS || depth > MAX_DEPTH) return;
                let names;
                try { names = await fsp.readdir(dir); } catch { return; }
                const sorted = [...names].map(String).sort();
                const stats = await mapLimit(sorted, SCAN_LSTAT_AT_ONCE, (n) => Promise.resolve().then(() => fsp.lstat(path.join(dir, n))).catch(() => null));
                for (let i = 0; i < sorted.length; i++) {
                    if (links >= MAX_LINKS) return;
                    const n = sorted[i];
                    const st = stats[i];
                    if (!st) continue;
                    const full = path.join(dir, n);
                    if (st.isSymbolicLink()) continue;                          // links and junctions are never followed
                    if (st.isDirectory()) { await walk(full, depth + 1); continue; }
                    if (!st.isFile() || !/\.lnk$/i.test(n)) continue;
                    const name = n.slice(0, -4).trim();
                    const id = 'a-' + slug(name);
                    if (name && id === 'a-') { skipped++; continue; }           // no Latin letter or digit (F6)
                    if (!name || SKIP_NAME.test(name) || seen.has(id)) continue;
                    seen.add(id);
                    links++;
                    let target = '';
                    let args = '';
                    try {
                        const sc = (await readShortcut(full)) || {};
                        target = typeof sc.target === 'string' ? sc.target : '';
                        args = typeof sc.args === 'string' ? sc.args : '';
                    } catch { /* broken link: keep the app, no target */ }
                    found.push({ id, name, link: full, target, args });
                    if (++read % SCAN_YIELD_EVERY === 0) await pause();          // Electron reads a shortcut synchronously
                }
            };
            for (const d of startMenuDirs) await walk(d, 0);
            linkApps = found;
            noLatin.links = skipped;
            merge();
            lastScan = now();
            noteNoLatin();
        })().finally(() => { scanning = null; });
        return scanning;
    }
    /** Before the first scan: start one in the background (lists() never waits for the disk). */
    function ensureScanned() {
        if (lastScan !== null || scanning) return;
        scan().catch((e) => warn('Start menu', e));
    }
    /** The links, then each Store app whose id no link has (the .lnk wins). Everything worked out from them starts over. */
    function merge() {
        const ids = new Set(linkApps.map((a) => a.id));
        apps = [...linkApps, ...store.filter((s) => !ids.has(s.id))];
        version += 1;
        byProcess = null;
        owners.clear();
        storeFits.clear();
        entries = null;
    }

    /** Ask Windows for the Store apps; on failure keep what there is and log once. Never rejects. */
    function refreshStore() {
        if (storeFill) return storeFill;
        storeFill = (async () => {
            const list = await listStartApps();
            if (!Array.isArray(list)) throw new Error('Get-StartApps gave no list');
            // Windows always lists some apps: an empty answer is a failure, never "no Store apps any more" (F2)
            if (!list.length) throw new Error('Get-StartApps answered with no apps');
            const found = [];
            const seen = new Set();
            let skipped = 0;
            for (const e of list) {
                const name = typeof e?.name === 'string' ? e.name.trim() : '';
                const aumid = typeof e?.appId === 'string' ? e.appId.trim() : '';
                if (!name || !isAumid(aumid)) continue;
                const id = 'a-' + slug(name);
                if (id === 'a-') { skipped++; continue; }                       // no Latin letter or digit (F6)
                if (SKIP_NAME.test(name) || seen.has(id)) continue;
                seen.add(id);
                found.push({ id, name, aumid });
                if (found.length >= MAX_LINKS) break;
            }
            store = found;
            noLatin.store = skipped;
            merge();
            noteNoLatin();
        })().catch((e) => {
            if (storeWarned) return;
            storeWarned = true;
            say('warn', `[pc-lists] Store apps (Get-StartApps): ${e?.message || e}`);
        }).finally(() => { storeFill = null; });
        return storeFill;
    }

    // program file name → every link that starts it (several shortcuts can share one program: I7); no host program
    function processApps() {
        if (byProcess) return byProcess;
        byProcess = new Map();
        for (const a of linkApps) {
            const key = ownExe(a);
            if (!key) continue;
            if (!byProcess.has(key)) byProcess.set(key, []);
            byProcess.get(key).push(a);
        }
        for (const list of byProcess.values()) list.sort(rank);
        return byProcess;
    }
    /** The Store app whose name fits a program's file name: the longest name (F4); never a host program. */
    function storeAppOf(process) {
        const p = procName(process);
        if (storeFits.has(p)) return storeFits.get(p);
        let best = null;
        if (p && !HOST_EXES.has(p)) {
            for (const a of apps) {
                if (!a.aumid) continue;
                const n = squash(a.name);
                if ((!best || n.length > squash(best.name).length) && storeNameFits(n, p)) best = a;
            }
        }
        storeFits.set(p, best);
        return best;
    }
    /** The app a program belongs to (F7): a plain link, else the Store app that fits, else a link with arguments. */
    function ownerOf(process) {
        const p = procName(process);
        if (owners.has(p)) return owners.get(p);
        let o = null;
        if (p && !HOST_EXES.has(p)) {
            const first = (processApps().get(p) || [])[0] || null;      // sorted by rank: a plain one first
            o = first && plain(first) ? first : storeAppOf(p) || first;
        }
        owners.set(p, o);
        return o;
    }

    function appEntries() {
        ensureScanned();
        const nicks = Array.isArray(pc().nicknames) ? pc().nicknames : [];
        let key;
        try { key = JSON.stringify(nicks); } catch { key = null; }
        if (entries && key !== null && entries.version === version && entries.key === key) return entries.value;
        const value = Object.freeze(apps.map((a) => {
            const words = [normalise(a.name)];
            const exe = ownExe(a);
            if (exe && ownerOf(exe) === a) words.push(normalise(baseNoExe(exe)));   // 'chrome' only for the app chrome.exe is
            for (const nk of nicks) {
                const w = normalise(nk?.name);
                const want = String(nk?.app ?? '');
                if (w && want && (want === a.id || normalise(want) === normalise(a.name))) words.push(w);
            }
            const e = { id: a.id, name: a.name, words: Object.freeze(uniq(words)) };
            if (a.aumid) e.store = true;
            if (isUpdateExe(a)) e.squirrel = true;   // H17: started through Squirrel's Update.exe, never handed a file (G8)
            return Object.freeze(e);
        }));
        entries = { version, key, value };
        return value;
    }

    // ── windows, monitors, programs ──
    function liveWindows() {
        try { return win32.windows() || []; } catch (e) { warn('windows', e); return []; }
    }
    function liveMonitors() {
        try { return win32.monitors() || []; } catch (e) { warn('monitors', e); return []; }
    }
    function liveForeground() {
        try { return win32.foreground() ?? null; } catch (e) { warn('foreground', e); return null; }
    }
    function appNameOf(process) {
        const a = ownerOf(process);
        return a ? a.name : baseNoExe(process);
    }
    function wordsOf(process) {
        const a = ownerOf(process);
        return uniq([a ? normalise(a.name) : '', normalise(baseNoExe(process))]);
    }
    /** R44: a folder window's folder name as words, else null. The title stays here (never logged). */
    function folderWordsOf(w) {
        if (procName(w.process) !== 'explorer.exe' || typeof win32.className !== 'function') return null;
        let cls = null;
        try { cls = win32.className(w.id); } catch { cls = null; }
        if (cls !== FOLDER_CLASS) return null;
        const name = normalise(folderTitleName(w.title));
        return name ? [name] : null;
    }

    /** The folders that may be listed, in order: [{ name, path }] (no disk access). */
    function folderCandidates() {
        const out = [];
        const add = (name, p) => {
            if (typeof name !== 'string' || typeof p !== 'string' || !name.trim() || !p.trim()) return;
            out.push({ name, path: p });
        };
        let known = [];
        try { known = knownFolders() || []; } catch { known = []; }
        for (const k of known) add(k?.name, k?.path);
        const pictures = known.find((k) => String(k?.name).toLowerCase() === 'pictures');
        if (pictures && typeof pictures.path === 'string') add('Screenshots', path.join(pictures.path, 'Screenshots'));
        const owner = Array.isArray(pc().folders) ? pc().folders : [];
        for (const f of owner) add(f?.name, f?.path);
        return out;
    }
    const candidateKey = (list) => JSON.stringify(list.map((c) => [c.name, c.path]));

    /** Whether p exists, asynchronously; false when it does not answer within folderTimeoutMs. Never rejects. */
    function exists(p) {
        let probe = statPending.get(p);
        if (!probe) {
            const fsp = fsImpl.promises || fs.promises;
            try { probe = Promise.resolve(fsp.stat(p)).then(() => true, () => false); } catch { probe = Promise.resolve(false); }
            statPending.set(p, probe);
            probe.then(() => { if (statPending.get(p) === probe) statPending.delete(p); });
        } else {
            return Promise.resolve(false); // still hanging from an earlier check: offline, not asked again
        }
        let timer = null;
        // not unref'd: it is short, and a refresh being awaited must get its answer
        const late = new Promise((res) => { timer = setTimeout(() => res(false), folderTimeoutMs); });
        return Promise.race([probe, late]).finally(() => clearTimeout(timer));
    }

    function refreshFolders() {
        if (folderFill) return folderFill;
        const list = folderCandidates();
        const key = candidateKey(list);
        folderCheckedAt = now();
        folderFill = (async () => {
            const paths = [...new Set(list.map((c) => c.path))];
            const found = await Promise.all(paths.map((p) => exists(p)));
            folderSeen = new Map(paths.map((p, i) => [p, found[i]]));
            folderKey = key;
        })().catch((e) => warn('folders', e)).finally(() => { folderFill = null; });
        return folderFill;
    }

    /** Starts a background refresh when the cache is old or was filled for another folder list. */
    function maybeRefresh(key) {
        if (folderFill) return;
        if (folderCheckedAt === null || key !== folderKey || now() - folderCheckedAt >= FOLDER_TTL_MS) refreshFolders();
    }

    function folderEntries() {
        const list = folderCandidates();
        maybeRefresh(candidateKey(list));
        const out = [];
        const seen = new Set();
        for (const { name, path: p } of list) {
            const s = slug(name);
            if (!s || seen.has(s)) continue;
            if (folderSeen.get(p) !== true) continue;    // missing, offline, or not checked yet
            seen.add(s);
            out.push({ id: 'f-' + s, name: name.trim(), words: uniq([normalise(name)]), path: p });
        }
        return out;
    }

    function monitorEntries() {
        return liveMonitors().map((m, i) => {
            const idx = /^m-(\d+)$/.exec(String(m.id));
            const n = (idx ? Number(idx[1]) : i) + 1;
            const name = normalise(m.name);
            return { id: m.id, name: m.name, words: uniq([name, name.replace(/\bscreen$/, '').trim(), `screen ${n}`, `monitor ${n}`]) };
        });
    }

    function siteEntries() {
        const out = [];
        const seen = new Set();
        for (const n of Array.isArray(pc().sites) ? pc().sites : []) {
            const name = typeof n?.name === 'string' ? n.name.trim() : '';
            const w = normalise(name);
            if (!w || seen.has(w)) continue;
            seen.add(w);
            out.push({ name, words: [w] });
        }
        return out;
    }

    function lists() {
        const appList = appEntries();
        const wins = liveWindows().map((w) => {
            const e = { id: w.id, title: w.title, process: w.process, words: wordsOf(w.process), z: w.z };
            const folderWords = folderWordsOf(w);
            if (folderWords) e.folderWords = folderWords;
            return e;
        });
        const programs = [];
        const seenProc = new Set();
        for (const w of wins) {
            const p = String(w.process || '').toLowerCase();
            if (!p || seenProc.has(p)) continue;
            seenProc.add(p);
            programs.push({ process: p, words: w.words });
        }
        return { apps: appList, windows: wins, folders: folderEntries(), monitors: monitorEntries(), programs, sites: siteEntries() };
    }

    function promptWords() {
        ensureScanned();
        const wins = liveWindows().slice().sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
        const fg = liveForeground();
        const fgWin = fg != null ? wins.find((w) => String(w.id) === String(fg)) : null;
        const lead = String(pc().leadWord || 'computer');
        const out = [lead];
        if (fgWin) out.push(appNameOf(fgWin.process));
        for (const w of wins) if (w !== fgWin) out.push(appNameOf(w.process));
        for (const f of folderEntries()) out.push(f.name);
        for (const n of siteEntries()) out.push(n.name);
        out.push(...PLATFORM_NAMES);
        out.push(...apps.map((a) => a.name).sort((a, b) => a.length - b.length || a.localeCompare(b)));
        const seen = new Set();
        return out.filter((w) => {
            const k = String(w || '').trim().toLowerCase();
            if (!k || seen.has(k)) return false;
            seen.add(k);
            return true;
        });
    }

    const find = (id) => { ensureScanned(); return apps.find((x) => x.id === id); };
    return {
        lists,
        refreshApps: async () => { await Promise.all([scan(), refreshStore()]); },
        refreshFolders,
        folders: () => folderEntries(),
        promptWords,
        appTarget(id) {
            const a = find(id);
            return a && a.target ? { target: a.target, args: a.args } : null;
        },
        appLink(id) {
            return find(id)?.link ?? null;
        },
        appAumid(id) {
            return find(id)?.aumid ?? null;
        },
        appProcess(id) {
            const a = find(id);
            if (!a) return null;
            if (!a.aumid) return ownExe(a) || null;
            // a Store app: the program of its open window in front that belongs to it
            const wins = liveWindows().slice().sort((x, y) => (Number(x.z) || 0) - (Number(y.z) || 0));
            for (const w of wins) {
                const p = procName(w.process);
                if (p && ownerOf(p) === a) return p;
            }
            return null;
        },
        appsOfProcess(proc) {
            const p = procName(proc);
            if (!p || HOST_EXES.has(p)) return [];
            const links = processApps().get(p) || [];
            const ids = links.map((a) => a.id);
            // the Store app shares the program only when no plain link owns it (as ownerOf decides)
            const s = links.some(plain) ? null : storeAppOf(p);
            if (s && !ids.includes(s.id)) ids.push(s.id);
            return ids;
        },
        folderPath: (id) => folderEntries().find((f) => f.id === id)?.path ?? null,
        stats: () => ({ apps: apps.length, lastScan }),
        apps: () => appEntries(),
    };
}

module.exports = { createPcLists, defaultListStartApps, parseStartApps, MAX_LINKS, FOLDER_TTL_MS, FOLDER_STAT_MS, AUMID_RE, isAumid, START_APPS_SCRIPT,
    START_APPS_MS, HOST_EXES, FOLDER_CLASS, folderTitleName, SCAN_YIELD_EVERY, SCAN_LSTAT_AT_ONCE, systemRoot, windowsPath, storeNameFits, splitWinArgs, processStarts, isDocumentLink, RUNNABLE_EXT, PROGRAM_EXT, SCRIPT_EXT };
