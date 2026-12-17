'use strict';
/*
 * PC voice commands (0.2.31): the lists (src/main/pc-lists.js). A fake file tree, a fake shortcut reader and a fake win32:
 * nothing reads the real Start menu or the real windows.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPcLists, defaultListStartApps, parseStartApps, MAX_LINKS, FOLDER_TTL_MS, START_APPS_SCRIPT, START_APPS_MS, isAumid, HOST_EXES,
    SCAN_YIELD_EVERY, SCAN_LSTAT_AT_ONCE, systemRoot, windowsPath, storeNameFits, splitWinArgs, isDocumentLink } = require('../src/main/pc-lists');
const { parse, normaliseNumbers } = require('../src/main/pc-match');

const SM = path.join('C:', 'Menu', 'Programs');
const USER_SM = path.join('C:', 'UserMenu', 'Programs');
const P = (...a) => path.join(...a);

// tree: { dirPath: { name: 'dir' | 'file' | 'link' } }; calls counts every fs call (sync and promises); hang: paths
// whose promises.stat never answers (an offline NAS)
function fakeFs(tree, existing = [], { calls = { n: 0, sync: 0, stat: 0 }, hang = [] } = {}) {
    const dirs = new Map(Object.entries(tree).map(([k, v]) => [path.normalize(k), v]));
    const exist = new Set(existing.map((p) => path.normalize(p)));
    const kind = (p) => {
        const n = path.normalize(p);
        const e = dirs.get(path.dirname(n));
        if (e && e[path.basename(n)]) return e[path.basename(n)];      // what the parent says first (a link has a dir entry too)
        return dirs.has(n) ? 'dir' : undefined;
    };
    const hung = new Set(hang.map((p) => path.normalize(p)));
    const sync = () => { calls.n += 1; calls.sync += 1; };
    return {
        calls,
        readdirSync(d) { sync(); const e = dirs.get(path.normalize(d)); if (!e) throw new Error('ENOENT'); return Object.keys(e); },
        lstatSync(p) {
            sync();
            const k = kind(p);
            if (!k) throw new Error('ENOENT');
            return { isDirectory: () => k === 'dir', isFile: () => k === 'file', isSymbolicLink: () => k === 'link' };
        },
        existsSync: (p) => { sync(); return exist.has(path.normalize(p)) || kind(p) !== undefined; },
        statSync: () => { sync(); throw new Error('no statSync in the lists'); },
        promises: {
            readdir(d) {
                calls.n += 1;
                const e = dirs.get(path.normalize(d));
                return e ? Promise.resolve(Object.keys(e)) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
            },
            lstat(p) {
                calls.n += 1;
                const k = kind(p);
                if (!k) return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
                return Promise.resolve({ isDirectory: () => k === 'dir', isFile: () => k === 'file', isSymbolicLink: () => k === 'link' });
            },
            stat(p) {
                calls.n += 1; calls.stat += 1;
                if (hung.has(path.normalize(p))) return new Promise(() => {});
                const k = exist.has(path.normalize(p)) ? 'dir' : kind(p);
                return k ? Promise.resolve({ isDirectory: () => k === 'dir' }) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
            },
        },
    };
}

const TREE = {
    [SM]: { 'Google Chrome.lnk': 'file', 'Discord.lnk': 'file', 'Uninstall Foo.lnk': 'file', 'Readme.lnk': 'file', 'Bar Help.lnk': 'file',
        'Vendor Website.lnk': 'file', Tools: 'dir', Loop: 'link', 'notes.txt': 'file', 'Broken App.lnk': 'file' },
    [P(SM, 'Tools')]: { 'Visual Studio Code.lnk': 'file', 'Discord.lnk': 'file' },
    [P(SM, 'Loop')]: { 'Never.lnk': 'file' },
    [USER_SM]: { 'Spotify.lnk': 'file' },
};
const SHORTCUTS = {
    [P(SM, 'Google Chrome.lnk')]: { target: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', args: '--profile-directory=Default' },
    [P(SM, 'Discord.lnk')]: { target: 'C:\\Users\\x\\Update.exe', args: '--processStart Discord.exe' },
    [P(SM, 'Tools', 'Visual Studio Code.lnk')]: { target: 'C:\\Code\\Code.exe', args: '' },
    [P(USER_SM, 'Spotify.lnk')]: { target: 'C:\\Spotify\\Spotify.exe', args: '' },
};
const readShortcut = (p) => { if (!(p in SHORTCUTS)) throw new Error('broken link'); return SHORTCUTS[p]; };

const WINDOWS = [
    { id: '101', title: 'Docs - Google Chrome', process: 'chrome.exe', z: 2, monitor: 'm-0', rect: {}, state: 'normal' },
    { id: '102', title: 'Twitch - Google Chrome', process: 'chrome.exe', z: 0, monitor: 'm-0', rect: {}, state: 'normal' },
    { id: '103', title: 'Spotify Premium', process: 'spotify.exe', z: 1, monitor: 'm-1', rect: {}, state: 'minimised' },
    { id: '104', title: 'secret.txt - Notepad', process: 'notepad.exe', z: 3, monitor: 'm-0', rect: {}, state: 'normal' },
];
const MONITORS = [{ id: 'm-0', name: 'left screen', work: {}, primary: true }, { id: 'm-1', name: 'right screen', work: {}, primary: false }];
const fakeWin32 = (over = {}) => ({ windows: () => WINDOWS, monitors: () => MONITORS, foreground: () => '103', ...over });

const HOME = P('C:', 'Users', 'x');
const KNOWN = ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos'].map((n) => ({ name: n, path: P(HOME, n) }));

// Get-StartApps with no Store app in it: only a desktop app (path-like AppID), which the .lnk files already cover
const NO_STORE = async () => [{ name: 'Desktop Only', appId: '{6D809377-6AF0-444B-8957-A3773F02200E}\\x\\a.exe' }];

function make(over = {}, fsOpts = {}) {
    const tree = { ...TREE, ...KNOWN.reduce((a, k) => ({ ...a, [k.path]: {} }), {}), [P(HOME, 'Pictures')]: { Screenshots: 'dir' }, [P(HOME, 'Pictures', 'Screenshots')]: {} };
    return createPcLists({
        win32: fakeWin32(), fsImpl: fakeFs(tree, ['D:\\Clips'], fsOpts), readShortcut, startMenuDirs: [USER_SM, SM],
        getSettings: () => ({ pc: { leadWord: 'computer', nicknames: [{ name: 'browser', app: 'Google Chrome' }, { name: 'music', app: 'a-spotify' }, { name: 'ghost', app: 'Nothing' }],
            folders: [{ name: 'Clips', path: 'D:\\Clips' }, { name: 'Gone', path: 'D:\\Gone' }, { name: 'downloads', path: 'D:\\Dup' }] } }),
        knownFolders: () => KNOWN, now: () => 1234, listStartApps: NO_STORE, ...over,
    });
}
/** make(), then the Start menu scanned (the scan is asynchronous: F5). */
async function ready(over, fsOpts) {
    const p = make(over, fsOpts);
    await p.refreshApps();
    return p;
}

test('apps: names cleaned, uninstallers skipped, first duplicate wins, links never followed', async () => {
    const l = (await ready()).lists();
    assert.deepEqual(l.apps.map((a) => a.id).sort(), ['a-broken-app', 'a-discord', 'a-google-chrome', 'a-spotify', 'a-visual-studio-code']);
    const chrome = l.apps.find((a) => a.id === 'a-google-chrome');
    assert.equal(chrome.name, 'Google Chrome');
    assert.ok(chrome.words.includes('google chrome') && chrome.words.includes('chrome'));
    assert.ok(!l.apps.some((a) => /never|uninstall|readme|help|website/.test(a.id)), 'junction not followed, skipped names gone');
});

test('nicknames add words to their own app (by name or id), no separate app', async () => {
    const l = (await ready()).lists();
    assert.ok(l.apps.find((a) => a.id === 'a-google-chrome').words.includes('browser'));
    assert.ok(l.apps.find((a) => a.id === 'a-spotify').words.includes('music'));
    assert.equal(l.apps.some((a) => a.name === 'browser' || a.words.includes('ghost')), false);
    assert.equal(l.apps.length, 5);
});

test('appTarget / appLink: shortcut data, null for a broken link or unknown id', async () => {
    const p = await ready();
    assert.deepEqual(p.appTarget('a-google-chrome'), { target: SHORTCUTS[P(SM, 'Google Chrome.lnk')].target, args: '--profile-directory=Default' });
    assert.equal(p.appTarget('a-broken-app'), null);
    assert.equal(p.appTarget('a-nope'), null);
    assert.equal(p.appLink('a-spotify'), P(USER_SM, 'Spotify.lnk'));
    assert.equal(p.appLink('a-discord'), P(SM, 'Discord.lnk'), 'the first Discord link wins');
    assert.equal(p.appLink('a-nope'), null);
});

test('appProcess: the program an app runs as (Update.exe apps: their own program), null when unknown', async () => {
    const p = await ready();
    assert.equal(p.appProcess('a-google-chrome'), 'chrome.exe');
    assert.equal(p.appProcess('a-visual-studio-code'), 'code.exe');
    assert.equal(p.appProcess('a-discord'), 'discord.exe');
    assert.equal(p.appProcess('a-broken-app'), null, 'no shortcut target');
    assert.equal(p.appProcess('a-nope'), null);
});

test('windows and programs: words are the app name and the process name, never the title', async () => {
    const l = (await ready()).lists();
    const w = Object.fromEntries(l.windows.map((x) => [x.id, x]));
    assert.deepEqual(w['101'].words, ['google chrome', 'chrome']);
    assert.deepEqual(w['103'].words, ['spotify']);
    assert.deepEqual(w['104'].words, ['notepad'], 'no Start-menu app: just the process name');
    assert.equal(w['102'].z, 0);
    for (const x of l.windows) for (const word of x.words) assert.ok(!/docs|twitch|premium|secret/.test(word), 'no title words');
    assert.deepEqual(l.programs.map((p) => p.process), ['chrome.exe', 'spotify.exe', 'notepad.exe']);
    assert.deepEqual(l.programs[0].words, ['google chrome', 'chrome']);
});

test('monitors: name, side word, screen n and monitor n', () => {
    const m = make().lists().monitors;
    assert.deepEqual(m[0], { id: 'm-0', name: 'left screen', words: ['left screen', 'left', 'screen 1', 'monitor 1'] });
    assert.ok(m[1].words.includes('screen 2') && m[1].words.includes('monitor 2') && m[1].words.includes('right'));
});

test('folders: known + Screenshots + owner, missing skipped, first slug wins, ids stable, path carried', async () => {
    const p = make();
    await p.refreshFolders();
    const a = p.lists().folders;
    const b = p.lists().folders;
    assert.deepEqual(a.map((f) => f.id), b.map((f) => f.id));
    assert.deepEqual(a.map((f) => f.id), ['f-desktop', 'f-documents', 'f-downloads', 'f-music', 'f-pictures', 'f-videos', 'f-screenshots', 'f-clips']);
    assert.equal(a.find((f) => f.id === 'f-downloads').path, P(HOME, 'Downloads'), 'the known Downloads wins over the owner one');
    assert.equal(p.folderPath('f-clips'), 'D:\\Clips');
    assert.equal(p.folderPath('f-gone'), null);
    assert.equal(p.folderPath('f-screenshots'), P(HOME, 'Pictures', 'Screenshots'));
    assert.deepEqual(a.find((f) => f.id === 'f-videos').words, ['videos']);
});

test('no Screenshots directory: no Screenshots folder', async () => {
    const p = createPcLists({ win32: fakeWin32(), fsImpl: fakeFs({ ...TREE, [P(HOME, 'Pictures')]: {} }), readShortcut, startMenuDirs: [SM],
        getSettings: () => ({}), knownFolders: () => KNOWN.filter((k) => k.name === 'Pictures') });
    await p.refreshFolders();
    assert.deepEqual(p.lists().folders.map((f) => f.id), ['f-pictures']);
});

test('promptWords: lead word, foreground app, other windows, folders, then apps short first, no duplicates', async () => {
    const p = await ready();
    await p.refreshFolders();
    const w = p.promptWords();
    assert.equal(w[0], 'computer');
    assert.equal(w[1], 'Spotify', 'foreground window 103');
    assert.deepEqual(w.slice(2, 5), ['Google Chrome', 'notepad', 'Desktop'], 'other windows by z-order, one per app, then folders');
    assert.ok(w.indexOf('Clips') > w.indexOf('Desktop') && w.indexOf('Clips') < w.indexOf('Discord'));
    const apps = w.slice(w.indexOf('Clips') + 1 + 6);   // after the folders: the six platform names (Twitch ... GitHub)
    assert.deepEqual(w.slice(w.indexOf('Clips') + 1, w.indexOf('Clips') + 7), ['Twitch', 'YouTube', 'Kick', 'TikTok', 'Instagram', 'GitHub']);
    assert.deepEqual(apps, ['Discord', 'Broken App', 'Visual Studio Code'].filter((x) => apps.includes(x)).sort((a, b) => a.length - b.length || a.localeCompare(b)));
    assert.equal(new Set(w.map((x) => x.toLowerCase())).size, w.length);
});

test('promptWords uses the owner lead word', () => {
    assert.equal(make({ getSettings: () => ({ pc: { leadWord: 'jarvis' } }) }).promptWords()[0], 'jarvis');
});

test('win32 throwing: apps and folders still come back, empty windows/monitors/programs, logged once', async () => {
    const logs = [];
    const boom = () => { throw new Error('dll missing'); };
    const p = await ready({ win32: { windows: boom, monitors: boom, foreground: boom }, logger: (m) => logs.push(m) });
    await p.refreshFolders();
    const l = p.lists();
    assert.equal(l.apps.length, 5);
    assert.equal(l.folders.length, 8);
    assert.deepEqual([l.windows, l.monitors, l.programs], [[], [], []]);
    p.lists();
    assert.equal(p.promptWords()[0], 'computer');
    assert.equal(logs.length, 1);
});

test('refreshApps rescans; stats shows the count and time; the module schedules nothing', async () => {
    const tree = { [SM]: { 'A.lnk': 'file' } };
    let t = 1;
    const p = createPcLists({ win32: fakeWin32(), fsImpl: fakeFs(tree), readShortcut: () => ({ target: 'C:\\a.exe', args: '' }), startMenuDirs: [SM], now: () => t,
        listStartApps: async () => [] });
    assert.deepEqual(p.stats(), { apps: 0, lastScan: null });
    await p.refreshApps();
    assert.deepEqual(p.stats(), { apps: 1, lastScan: 1 });
    tree[SM]['B.lnk'] = 'file';
    assert.equal(p.lists().apps.length, 1, 'no rescan on its own');
    t = 2;
    await p.refreshApps();
    assert.deepEqual(p.stats(), { apps: 2, lastScan: 2 });
});

test('at most MAX_LINKS shortcuts', async () => {
    const files = {};
    for (let i = 0; i < MAX_LINKS + 50; i++) files[`App ${i}.lnk`] = 'file';
    const p = createPcLists({ win32: fakeWin32(), fsImpl: fakeFs({ [SM]: files }), readShortcut: () => ({ target: '', args: '' }), startMenuDirs: [SM],
        listStartApps: NO_STORE });
    await p.refreshApps();
    assert.equal(p.lists().apps.length, MAX_LINKS);
});

test('the lists parse with pc-match', async () => {
    const p = await ready();
    await p.refreshFolders();
    const l = p.lists();
    const a = parse(normaliseNumbers('minimise chrome'), l);
    assert.equal(a.action, 'window.minimise');
    assert.deepEqual(a.targets, { window: '102' }, 'the top Chrome window');
    const f = parse(normaliseNumbers('open my downloads folder'), l);
    assert.equal(f.action, 'folder.open');
    assert.deepEqual(f.targets, { folder: 'f-downloads' });
    assert.equal(parse(normaliseNumbers('open browser'), l).targets.app, 'a-google-chrome', 'nickname');
});

test('apps started through Update.exe map to their own program', async () => {
    const DISCORD = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    const lnk = P(SM, 'Discord.lnk');
    for (const args of ['--processStart Discord.exe', '--processStart "Discord.exe"']) {
        SHORTCUTS[lnk] = { target: DISCORD, args };
        const win = { id: '900', title: 'general - Discord', process: 'discord.exe', z: 0, monitor: 'm-0', rect: {}, state: 'normal' };
        const p = await ready({ win32: fakeWin32({ windows: () => [win, ...WINDOWS] }) });
        const l = p.lists();
        const app = l.apps.find((a) => a.id === 'a-discord');
        assert.ok(app.words.includes('discord') && !app.words.includes('update'), args);
        assert.deepEqual(l.windows.find((w) => w.id === '900').words, ['discord']);
        assert.deepEqual(p.appTarget('a-discord'), { target: DISCORD, args }, 'opening is unchanged');
        const r = parse(normaliseNumbers('minimise discord'), l);
        assert.deepEqual(r && r.targets, { window: '900' });
    }
    SHORTCUTS[lnk] = { target: DISCORD, args: '' };
    assert.ok(!(await ready()).lists().apps.find((a) => a.id === 'a-discord').words.includes('update'), 'no processStart: no word');
    SHORTCUTS[lnk] = { target: 'C:\\Users\\x\\Update.exe', args: '--processStart Discord.exe' };
});

// ── final review I5: no disk access per utterance; an offline folder never blocks ──

test('I5: after the first fill, lists() / promptWords() / folders() / folderPath() make no fs call at all', async () => {
    const calls = { n: 0, sync: 0, stat: 0 };
    let t = 1000;
    const p = make({ now: () => t }, { calls });
    await p.refreshApps();                           // the Start menu scan (its own schedule) out of the way
    await p.refreshFolders();
    assert.equal(p.folderPath('f-clips'), 'D:\\Clips');
    calls.n = 0; calls.sync = 0; calls.stat = 0;
    for (let i = 0; i < 20; i++) {
        t += 1000;                                   // speech every second for 20 s
        p.lists(); p.promptWords(); p.folders(); p.folderPath('f-videos');
    }
    assert.deepEqual(calls, { n: 0, sync: 0, stat: 0 }, 'nothing touched the disk');
    // after a minute the cache is refreshed, in the background: still no synchronous call
    t += FOLDER_TTL_MS;
    p.lists();
    await p.refreshFolders();
    assert.equal(calls.sync, 0);
    assert.ok(calls.stat > 0, 'checked again asynchronously');
});

test('I5: an offline folder (its stat never answers) is skipped without blocking; the others are listed', async () => {
    const calls = { n: 0, sync: 0, stat: 0 };
    const p = make({ folderTimeoutMs: 30 }, { calls, hang: ['D:\\Clips'] });
    const t0 = Date.now();
    const l = p.lists();                             // nothing is known yet: answers at once, starts the check
    assert.ok(Date.now() - t0 < 25, 'lists() did not wait');
    assert.deepEqual(l.folders, [], 'no folder before the first check');
    await p.refreshFolders();                        // the check under way: done after the 30 ms give-up
    const ids = p.lists().folders.map((f) => f.id);
    assert.ok(ids.includes('f-videos') && ids.includes('f-screenshots'));
    assert.ok(!ids.includes('f-clips'), 'the offline folder is left out');
    assert.equal(p.folderPath('f-clips'), null);
    // the hanging stat is not asked again while it still hangs
    const before = calls.stat;
    await p.refreshFolders();
    // 10 paths (6 known folders, Screenshots, the owner's Clips, Gone and D:\\Dup): all but the hanging one again
    assert.equal(calls.stat - before, 9, 'every folder but the hanging one is checked again');
});

test('I5: a changed folder list (settings) is checked at once, in the background', async () => {
    const settings = { pc: { folders: [] } };
    const p = make({ getSettings: () => settings }, { calls: { n: 0, sync: 0, stat: 0 } });
    await p.refreshFolders();
    assert.equal(p.folderPath('f-clips'), null);
    settings.pc.folders = [{ name: 'Clips', path: 'D:\\Clips' }];
    p.lists();                                       // sees the new list: a refresh starts
    await p.refreshFolders();
    assert.equal(p.folderPath('f-clips'), 'D:\\Clips');
});

// ── final review I7: several shortcuts share one program ──

test('I7: appsOfProcess lists every app of a program; window and program words prefer the plain program, else the shortest name', async () => {
    const EDGE = 'C:\\Edge\\msedge.exe';
    const tree = { [SM]: { 'YouTube.lnk': 'file', 'Microsoft Edge.lnk': 'file', 'Twitch Web App.lnk': 'file', 'Teams (work).lnk': 'file', 'Teams.lnk': 'file' } };
    const links = {
        [P(SM, 'YouTube.lnk')]: { target: EDGE, args: '--profile-directory=Default --app-id=yt' },   // scanned first (A to Z: M, T, Y)
        [P(SM, 'Microsoft Edge.lnk')]: { target: EDGE, args: '' },
        [P(SM, 'Twitch Web App.lnk')]: { target: EDGE, args: '--app-id=tw' },
        [P(SM, 'Teams (work).lnk')]: { target: 'C:\\x\\Update.exe', args: '--processStart ms-teams.exe --profile=work' },
        [P(SM, 'Teams.lnk')]: { target: 'C:\\y\\Update.exe', args: '--processStart ms-teams.exe --profile=home' },
    };
    const wins = [{ id: '1', title: 'YouTube', process: 'msedge.exe', z: 0 }, { id: '2', title: 'Chat', process: 'ms-teams.exe', z: 1 }];
    const p = createPcLists({ win32: fakeWin32({ windows: () => wins }), fsImpl: fakeFs(tree), readShortcut: (f) => links[f], startMenuDirs: [SM],
        listStartApps: NO_STORE });
    await p.refreshApps();
    assert.deepEqual(p.appsOfProcess('msedge.exe').sort(), ['a-microsoft-edge', 'a-twitch-web-app', 'a-youtube']);
    assert.deepEqual(p.appsOfProcess('MSEDGE.EXE').length, 3);
    assert.deepEqual(p.appsOfProcess('notepad.exe'), []);
    const l = p.lists();
    assert.deepEqual(l.windows.find((w) => w.id === '1').words, ['microsoft edge', 'msedge'], 'the plain program names the window, not the first web app');
    assert.deepEqual(l.programs.find((x) => x.process === 'msedge.exe').words, ['microsoft edge', 'msedge']);
    assert.deepEqual(l.windows.find((w) => w.id === '2').words, ['teams', 'ms teams'], 'no plain link: the shortest name');
    assert.equal(p.promptWords()[1], 'Microsoft Edge');
});

// ── ruling R37: Store (packaged) apps from Get-StartApps ──

const START = [
    { name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' },
    { name: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
    { name: 'Terminal', appId: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' },
    { name: 'Paint', appId: 'Microsoft.Paint_8wekyb3d8bbwe!App' },
    { name: 'Media Player', appId: 'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic' },
    { name: 'VLC media player', appId: '{6D809377-6AF0-444B-8957-A3773F02200E}\\VideoLAN\\VLC\\vlc.exe' },   // a desktop app: its .lnk covers it
    { name: 'Spotify', appId: 'SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify' },                            // a .lnk Spotify exists: it wins
    { name: 'Bad Space', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App x' },
    { name: 'Bad Amp', appId: 'Foo_8wekyb3d8bbwe!App&calc' },
    { name: 'Bad Short', appId: 'Foo_SHORT!App' },
    { name: 'Bad Dots', appId: 'Foo.._8wekyb3d8bbwe!App' },
    { name: 'Bad Path', appId: 'C:\\Windows\\System32\\cmd.exe' },
    { name: 'Bad Slash', appId: '..\\x_8wekyb3d8bbwe!App' },
    { name: 'Get Help', appId: 'Microsoft.GetHelp_8wekyb3d8bbwe!App' },                                     // skipped name
    { name: '', appId: 'Microsoft.Empty_8wekyb3d8bbwe!App' },
    { name: 'No Id' },
    null,
];
const STORE_WINDOWS = [
    { id: '201', title: 'PowerShell', process: 'WindowsTerminal.exe', z: 0, monitor: 'm-0', rect: {}, state: 'normal' },
    { id: '202', title: 'Calculator', process: 'CalculatorApp.exe', z: 1, monitor: 'm-0', rect: {}, state: 'normal' },
    { id: '203', title: 'Untitled - Paint', process: 'mspaint.exe', z: 2, monitor: 'm-0', rect: {}, state: 'normal' },
    { id: '204', title: 'Song', process: 'Microsoft.Media.Player.exe', z: 4, monitor: 'm-0', rect: {}, state: 'normal' },
    ...WINDOWS,   // 104: notepad.exe
];

async function makeStore(over = {}) {
    const p = make({ listStartApps: async () => START, win32: fakeWin32({ windows: () => STORE_WINDOWS }), ...over });
    await p.refreshApps();
    return p;
}

test('R37: Store apps join the apps with their AUMID; desktop and malformed ids skipped; a .lnk with the same name wins', async () => {
    const p = await makeStore();
    const l = p.lists();
    const ids = l.apps.map((a) => a.id);
    for (const id of ['a-notepad', 'a-calculator', 'a-terminal', 'a-paint', 'a-media-player']) assert.ok(ids.includes(id), id);
    assert.equal(p.appAumid('a-notepad'), 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App');
    assert.equal(p.appAumid('a-calculator'), 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App');
    assert.equal(p.appAumid('a-terminal'), 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App');
    assert.ok(!ids.includes('a-vlc-media-player'), 'a path-like AppID is a desktop app: skipped');
    for (const bad of ['a-bad-space', 'a-bad-amp', 'a-bad-short', 'a-bad-dots', 'a-bad-path', 'a-bad-slash', 'a-get-help', 'a-no-id']) assert.ok(!ids.includes(bad), bad);
    assert.equal(ids.filter((id) => id === 'a-spotify').length, 1);
    assert.equal(p.appAumid('a-spotify'), null, 'the .lnk Spotify wins');
    assert.equal(p.appLink('a-spotify'), P(USER_SM, 'Spotify.lnk'));
    assert.equal(p.appLink('a-notepad'), null);
    assert.equal(p.appTarget('a-notepad'), null);
    assert.equal(p.appAumid('a-google-chrome'), null);
    assert.equal(p.appAumid('a-nope'), null);
    const np = l.apps.find((a) => a.id === 'a-notepad');
    assert.deepEqual(np, { id: 'a-notepad', name: 'Notepad', words: ['notepad'], store: true });
    assert.equal(l.apps.find((a) => a.id === 'a-google-chrome').store, undefined, 'a link is not marked');
    assert.deepEqual(l.apps.find((a) => a.id === 'a-media-player').words, ['media player']);
    assert.equal(p.stats().apps, 10, '5 links + 5 Store apps');
    assert.ok(p.promptWords().includes('Calculator'));
});

test('R37: Store apps get nicknames like links do', async () => {
    const p = await makeStore({ getSettings: () => ({ pc: { nicknames: [{ name: 'shell', app: 'a-terminal' }, { name: 'sums', app: 'Calculator' }] } }) });
    const l = p.lists();
    assert.deepEqual(l.apps.find((a) => a.id === 'a-terminal').words, ['terminal', 'shell']);
    assert.deepEqual(l.apps.find((a) => a.id === 'a-calculator').words, ['calculator', 'sums']);
});

test('R37: a failing or timed-out Get-StartApps keeps the .lnk apps (and the last good Store apps), logged once', async () => {
    const logs = [];
    let answer = () => Promise.reject(new Error('powershell timed out'));
    const p = make({ listStartApps: () => answer(), logger: (m) => logs.push(m) });
    await p.refreshApps();                            // never rejects
    assert.deepEqual(p.lists().apps.map((a) => a.id).sort(), ['a-broken-app', 'a-discord', 'a-google-chrome', 'a-spotify', 'a-visual-studio-code']);
    await p.refreshApps();
    assert.equal(logs.length, 1, 'logged once');
    assert.match(logs[0], /Store apps/);
    answer = async () => START;
    await p.refreshApps();
    assert.equal(p.appAumid('a-notepad'), 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App');
    answer = async () => { throw new Error('again'); };
    await p.refreshApps();
    assert.equal(p.appAumid('a-notepad'), 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'the last good answer is kept');
    answer = async () => 'not a list';
    await p.refreshApps();
    assert.equal(p.lists().apps.length, 10);
    // a listStartApps that throws synchronously
    const q = make({ listStartApps: () => { throw new Error('sync'); } });
    await q.refreshApps();
    assert.equal(q.lists().apps.length, 5);
});

test('R37: windows / programs of a process no link starts get the Store app\'s words (longest name inside the process name)', async () => {
    const p = await makeStore();
    const l = p.lists();
    const w = Object.fromEntries(l.windows.map((x) => [x.id, x]));
    assert.deepEqual(w['201'].words, ['terminal', 'windowsterminal'], 'terminal ⊂ windowsterminal');
    assert.deepEqual(w['202'].words, ['calculator', 'calculatorapp'], 'calculator ⊂ calculatorapp');
    assert.deepEqual(w['203'].words, ['paint', 'mspaint'], 'paint ⊂ mspaint');
    assert.deepEqual(w['104'].words, ['notepad'], 'notepad = notepad');
    assert.deepEqual(w['204'].words, ['media player', 'microsoft media player'], 'dots in the process name are ignored');
    assert.deepEqual(w['101'].words, ['google chrome', 'chrome'], 'a link\'s program is unchanged');
    assert.deepEqual(l.programs.find((x) => x.process === 'windowsterminal.exe').words, ['terminal', 'windowsterminal']);
    // several Store apps inside one process name: the longest
    const q = make({ listStartApps: async () => [{ name: 'Paint', appId: 'Microsoft.Paint_8wekyb3d8bbwe!App' },
        { name: 'Paint 3D', appId: 'Microsoft.MSPaint_8wekyb3d8bbwe!Microsoft.MSPaint' }, { name: 'Ab', appId: 'X.Ab_8wekyb3d8bbwe!App' }],
    win32: fakeWin32({ windows: () => [{ id: '1', title: 'x', process: 'PaintStudio.View.Paint3D.exe', z: 0 }, { id: '2', title: 'y', process: 'tabtip.exe', z: 1 }] }) });
    await q.refreshApps();
    const ql = q.lists();
    assert.deepEqual(ql.windows[0].words, ['paint 3d', 'paintstudio view paint3d']);
    assert.deepEqual(ql.windows[1].words, ['tabtip'], 'a 2-letter Store app name never maps a process');
    assert.deepEqual(q.appsOfProcess('paintstudio.view.paint3d.exe'), ['a-paint-3d']);
});

test('R37: appProcess of a Store app is the process of its open window; none open: null (not_running in pc-run)', async () => {
    const p = await makeStore();
    assert.equal(p.appProcess('a-terminal'), 'windowsterminal.exe');
    assert.equal(p.appProcess('a-calculator'), 'calculatorapp.exe');
    assert.equal(p.appProcess('a-notepad'), 'notepad.exe');
    assert.deepEqual(p.appsOfProcess('windowsterminal.exe'), ['a-terminal'], 'one app: not ambiguous');
    assert.equal(p.appProcess('a-google-chrome'), 'chrome.exe', 'links unchanged');
    const q = await makeStore({ win32: fakeWin32({ windows: () => WINDOWS }) });
    assert.equal(q.appProcess('a-terminal'), null, 'no Terminal window open');
    assert.equal(q.appProcess('a-calculator'), null);
});

test('R37: the lists parse with pc-match: "open notepad" opens the Store app, "minimise terminal" finds its window', async () => {
    const p = await makeStore({ win32: fakeWin32({ windows: () => STORE_WINDOWS.filter((w) => w.process !== 'notepad.exe') }) });
    await p.refreshFolders();
    const l = p.lists();
    const o = parse(normaliseNumbers('open notepad'), l);
    assert.equal(o.action, 'app.open');
    assert.deepEqual(o.targets, { app: 'a-notepad' });
    assert.deepEqual(parse(normaliseNumbers('open calculator'), l).targets, { app: 'a-calculator' });
    const m = parse(normaliseNumbers('minimise terminal'), l);
    assert.equal(m.action, 'window.minimise');
    assert.deepEqual(m.targets, { window: '201' });
});

test('R37: isAumid takes only family name _ publisher id ! app id', () => {
    for (const ok of ['Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'Microsoft.ZuneMusic_8wekyb3d8bbwe!Microsoft.ZuneMusic', '5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App']) {
        assert.equal(isAumid(ok), true, ok);
    }
    for (const bad of ['', 'App', 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App ', ' Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'a_8wekyb3d8bbwe!App&calc',
        'a.._8wekyb3d8bbwe!App', 'a_8wekyb3d8bbwe!..', 'a\\b_8wekyb3d8bbwe!App', 'a/b_8wekyb3d8bbwe!App', 'a_8WEKYB3D8BBWE!App', 'a_8wekyb3d8bbw!App',
        'a_8wekyb3d8bbwe!App!x', 'a_8wekyb3d8bbwe!App\nb', 'Microsoft.Windows.Explorer', '{6D809377-6AF0-444B-8957-A3773F02200E}\\VideoLAN\\VLC\\vlc.exe',
        `${'a'.repeat(300)}_8wekyb3d8bbwe!App`, null, 42, {}]) {
        assert.equal(isAumid(bad), false, String(bad));
    }
});

test('R37: the default listStartApps runs one fixed PowerShell (nothing put into it) and parses its JSON', async () => {
    assert.equal(typeof START_APPS_SCRIPT, 'string');
    assert.match(START_APPS_SCRIPT, /Get-StartApps \| Select-Object Name, AppID \| ConvertTo-Json -Compress$/);
    assert.ok(!/\$/.test(START_APPS_SCRIPT), 'no PowerShell variable or $(...) in it');
    assert.ok(!/[`"'<>&|;]\s*\$|\$\{|%[A-Za-z]/.test(START_APPS_SCRIPT));
    const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'src', 'main', 'pc-lists.js'), 'utf8');
    assert.match(src, /const START_APPS_SCRIPT = '[^'$`]*';/, 'a plain string constant, no template');
    const calls = [];
    const fakeExec = (out, e = null) => (file, args, opts, cb) => { calls.push([file, args, opts]); process.nextTick(() => cb(e, out, '')); };
    const ENV = { SystemRoot: 'C:\\Windows' };
    const one = await defaultListStartApps({ platform: 'win32', env: ENV, execFile: fakeExec('{"Name":"Notepad","AppID":"Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"}') });
    assert.deepEqual(one, [{ name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }], 'a single object');
    assert.deepEqual(calls[0], ['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', START_APPS_SCRIPT],
        { windowsHide: true, timeout: START_APPS_MS, maxBuffer: 4 * 1024 * 1024 }]);
    assert.equal(START_APPS_MS, 15000);
    const two = await defaultListStartApps({ platform: 'win32', env: ENV, execFile: fakeExec('\uFEFF[{"Name":"A","AppID":"x"},{"Name":"B","AppID":"y"}]\r\n') });
    assert.deepEqual(two, [{ name: 'A', appId: 'x' }, { name: 'B', appId: 'y' }], 'an array');
    assert.deepEqual(await defaultListStartApps({ platform: 'win32', env: ENV, execFile: fakeExec('') }), [], 'nothing');
    await assert.rejects(defaultListStartApps({ platform: 'win32', env: ENV, execFile: fakeExec('', new Error('timed out')) }), /timed out/);
    await assert.rejects(defaultListStartApps({ platform: 'win32', env: ENV, execFile: fakeExec('{oops') }));
    calls.length = 0;
    assert.deepEqual(await defaultListStartApps({ platform: 'linux', execFile: fakeExec('[]') }), []);
    assert.equal(calls.length, 0, 'off Windows nothing runs');
    assert.deepEqual(parseStartApps('[{"Name":"A","AppID":"x"},null,7]'), [{ name: 'A', appId: 'x' }]);
});

test('R37: the real Get-StartApps (read only) answers on Windows', { skip: !(process.platform === 'win32' && process.env.CF_TEST_STARTAPPS === '1') && 'set CF_TEST_STARTAPPS=1 on Windows to run' }, async () => {
    const list = await defaultListStartApps();
    assert.ok(Array.isArray(list) && list.length > 0);
    assert.ok(list.every((e) => typeof e.name === 'string' && typeof e.appId === 'string'));
    assert.ok(list.some((e) => isAumid(e.appId)), 'at least one Store app');
});

// ── cleanup batch F ──

test('F1: Windows PowerShell and Windows programs only from a plain-drive %SystemRoot%; anything else starts nothing', async () => {
    assert.equal(systemRoot({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows');
    assert.equal(systemRoot({ SystemRoot: 'D:\\WINDOWS\\' }), 'D:\\WINDOWS');
    assert.equal(systemRoot({ SystemRoot: 'C:/Windows' }), 'C:\\Windows');
    for (const bad of [undefined, '', '   ', 'Windows', '.\\Windows', '\\Windows', '\\\\server\\share\\Windows', '\\\\?\\C:\\Windows', '\\\\.\\C:\\Windows',
        'C:Windows', 'C:\\Windows\\..\\Temp', 'C:\\..\\x', 'C:\\Windows\\.', 'C:\\Win"dows', 'C:\\Windows|x', 42]) {
        assert.equal(systemRoot({ SystemRoot: bad }), null, String(bad));
    }
    assert.equal(systemRoot({}), null, 'missing');
    assert.equal(systemRoot({ windir: 'C:\\Windows' }), null, 'only %SystemRoot% counts');
    assert.equal(windowsPath({ SystemRoot: 'C:\\Windows' }, 'explorer.exe'), 'C:\\Windows\\explorer.exe');
    assert.equal(windowsPath({ SystemRoot: 'Windows' }, 'explorer.exe'), null);
    const calls = [];
    const exec = (...a) => { calls.push(a); a[3](null, '[]', ''); };
    for (const env of [{}, { SystemRoot: 'Windows' }, { SystemRoot: '\\\\evil\\share' }]) {
        await assert.rejects(defaultListStartApps({ platform: 'win32', env, execFile: exec }), /SystemRoot/, JSON.stringify(env));
    }
    assert.equal(calls.length, 0, 'no PowerShell started by a bare name or from a share');
    await defaultListStartApps({ platform: 'win32', env: { SystemRoot: 'E:\\Win' }, execFile: exec });
    assert.equal(calls[0][0], 'E:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'src', 'main', 'pc-lists.js'), 'utf8');
    assert.ok(!/execFile\('powershell\.exe'/.test(src), 'never by its bare name');
});

test('F2: an empty Get-StartApps answer keeps the last good Store apps (logged once); the first empty answer lists none', async () => {
    const logs = [];
    let answer = async () => START;
    const p = make({ listStartApps: () => answer(), logger: (m) => logs.push(m) });
    await p.refreshApps();
    assert.equal(p.appAumid('a-notepad'), 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App');
    answer = async () => [];
    await p.refreshApps();
    assert.equal(p.appAumid('a-notepad'), 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App', 'kept');
    assert.equal(p.lists().apps.length, 10);
    await p.refreshApps();
    assert.equal(logs.filter((m) => /Store apps/.test(m)).length, 1, 'logged once');
    assert.match(logs.find((m) => /Store apps/.test(m)), /no apps/);
    const q = make({ listStartApps: async () => [] });
    await q.refreshApps();
    assert.equal(q.lists().apps.length, 5, 'the links only');
});

test('F3: Store apps are marked store: true in lists().apps (the Open files with picker leaves them out); links are not', async () => {
    const p = await makeStore();
    const apps = p.lists().apps;
    assert.deepEqual(apps.filter((a) => a.store).map((a) => a.id).sort(), ['a-calculator', 'a-media-player', 'a-notepad', 'a-paint', 'a-terminal']);
    assert.ok(apps.filter((a) => !a.store).every((a) => p.appLink(a.id)), 'every unmarked app is a shortcut');
});

test('H17: Squirrel apps (a link to Update.exe) are marked squirrel: true in lists().apps (left out of Open files with); others are not', async () => {
    const p = await ready();
    const apps = p.lists().apps;
    assert.deepEqual(apps.filter((a) => a.squirrel).map((a) => a.id), ['a-discord']);
    assert.equal(apps.find((a) => a.id === 'a-discord').squirrel, true);
    for (const id of ['a-google-chrome', 'a-spotify', 'a-visual-studio-code', 'a-broken-app']) assert.equal(apps.find((a) => a.id === id).squirrel, undefined, id);
    // any case, any folder; a program merely named like it is not one
    const saved = { ...SHORTCUTS };
    try {
        SHORTCUTS[P(SM, 'Discord.lnk')] = { target: 'D:\\Apps\\Slack\\UPDATE.EXE', args: '--processStart=slack.exe' };
        SHORTCUTS[P(USER_SM, 'Spotify.lnk')] = { target: 'C:\\Spotify\\SpotifyUpdate.exe', args: '' };
        const q = (await ready()).lists().apps;
        assert.equal(q.find((a) => a.id === 'a-discord').squirrel, true);
        assert.equal(q.find((a) => a.id === 'a-spotify').squirrel, undefined);
    } finally {
        for (const k of Object.keys(SHORTCUTS)) delete SHORTCUTS[k];
        Object.assign(SHORTCUTS, saved);
    }
});

test('F4: a Store app name fits only the last whole parts of a program name (or the last part with ms/windows/system... before, app after)', () => {
    const fits = (name, proc) => storeNameFits(name.toLowerCase().replace(/[^a-z0-9]/g, ''), proc);
    // the owner's real Store apps and their programs (read-only survey, 2026-12-10)
    for (const [name, proc] of [['Notepad', 'notepad.exe'], ['Calculator', 'calculatorapp.exe'], ['Terminal', 'windowsterminal.exe'], ['Paint', 'mspaint.exe'],
        ['Media Player', 'microsoft.media.player.exe'], ['Camera', 'windowscamera.exe'], ['Settings', 'systemsettings.exe'], ['Snipping Tool', 'snippingtool.exe'],
        ['Maps', 'maps.exe'], ['News', 'microsoft.msn.news.exe'], ['Quick Assist', 'quickassist.exe'],
        ['Unity Hub', 'unity hub.exe'], ['Game Bar', 'gamebar.exe'], ['3D Viewer', '3dviewer.exe'], ['Paint 3D', 'paintstudio.view.paint3d.exe']]) {
        assert.equal(fits(name, proc), true, `${name} ⊂ ${proc}`);
    }
    for (const [name, proc] of [['Terminal', 'msi.terminalserver.exe'], ['Photos', 'photoshop.exe'], ['Mail', 'gmail.exe'], ['Paint', 'paintstudio.view.exe'],
        ['Maps', 'roadmaps.exe'], ['Clock', 'clockify.exe'], ['News', 'newsreader.exe'], ['Spotify', 'spotifymigrator.exe'], ['Camera', 'obscamera2.exe'],
        ['Notepad', 'notepad++.exe'], ['Notepad', 'notepad++_x.exe'], ['Paint', 'paint.net.exe'], ['Clock', 'clock-in.exe'], ['Notepad', 'notepad.helper.exe'],
        ['Copilot', 'copilotapp_proxy.exe'], ['Calculator', 'calc#ulator.exe'], ['Ab', 'tabtip.exe'], ['Sky', 'mssky.exe'], ['Terminal', 'terminals.exe']]) {
        assert.equal(fits(name, proc), false, `${name} not in ${proc}`);
    }
    assert.equal(fits('Sky', 'sky.exe'), true, 'a 3-letter name: the whole part only');
});

test('F4: unrelated programs keep their own words; Notepad / Calculator / Terminal / Paint still name their windows', async () => {
    const wins = [
        { id: '1', title: 't', process: 'msi.terminalserver.exe', z: 0 }, { id: '2', title: 'p', process: 'photoshop.exe', z: 1 },
        { id: '3', title: 'm', process: 'gmail.exe', z: 2 }, { id: '4', title: 'x', process: 'paintstudio.view.exe', z: 3 },
        { id: '5', title: 's', process: 'systemsettings.exe', z: 4 }, ...STORE_WINDOWS,
    ];
    const list = [...START, { name: 'Photos', appId: 'Microsoft.Windows.Photos_8wekyb3d8bbwe!App' }, { name: 'Mail', appId: 'microsoft.windowscommunicationsapps_8wekyb3d8bbwe!microsoft.windowslive.mail' },
        { name: 'Settings', appId: 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel' }];
    const p = await makeStore({ listStartApps: async () => list, win32: fakeWin32({ windows: () => wins }) });
    const w = Object.fromEntries(p.lists().windows.map((x) => [x.id, x.words]));
    assert.deepEqual(w['1'], ['msi terminalserver'], 'not Terminal');
    assert.deepEqual(w['2'], ['photoshop'], 'not Photos');
    assert.deepEqual(w['3'], ['gmail'], 'not Mail');
    assert.deepEqual(w['4'], ['paintstudio view'], 'Paint 3D\'s real program is not Paint');
    assert.deepEqual(w['5'], ['settings', 'systemsettings']);
    assert.deepEqual(w['201'], ['terminal', 'windowsterminal']);
    assert.deepEqual(w['202'], ['calculator', 'calculatorapp']);
    assert.deepEqual(w['203'], ['paint', 'mspaint']);
    assert.deepEqual(w['104'], ['notepad']);
    assert.deepEqual(p.appsOfProcess('msi.terminalserver.exe'), []);
    assert.equal(p.appProcess('a-terminal'), 'windowsterminal.exe');
});

test('F4/F7: links that open a document in notepad.exe ("readme", "license.txt") never take the Store Notepad\'s windows', async () => {
    const NOTEPAD_EXE = 'C:\\Windows\\notepad.exe';
    const tree = { [SM]: { 'copying.lnk': 'file', 'smartd.conf (view).lnk': 'file', 'Lua documentation.lnk': 'file' } };
    const links = { [P(SM, 'copying.lnk')]: { target: NOTEPAD_EXE, args: '"C:\\x\\COPYING.txt"' },
        [P(SM, 'smartd.conf (view).lnk')]: { target: NOTEPAD_EXE, args: 'C:\\x\\smartd.conf' }, [P(SM, 'Lua documentation.lnk')]: { target: NOTEPAD_EXE, args: 'C:\\lua\\doc.txt' } };
    const wins = [{ id: '7', title: 'COPYING.txt - Notepad', process: 'notepad.exe', z: 0 }];
    const p = createPcLists({ win32: fakeWin32({ windows: () => wins }), fsImpl: fakeFs(tree), readShortcut: (f) => links[f], startMenuDirs: [SM],
        listStartApps: async () => [{ name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }] });
    await p.refreshApps();
    const l = p.lists();
    assert.deepEqual(l.windows[0].words, ['notepad'], 'the Store Notepad, not "copying"');
    assert.equal(p.promptWords()[1], 'Notepad');
    assert.equal(p.appProcess('a-notepad'), 'notepad.exe', 'focus / close Notepad find its window');
    assert.deepEqual(l.apps.find((a) => a.id === 'a-copying').words, ['copying'], 'no "notepad" word for a document link');
    assert.deepEqual(p.appsOfProcess('notepad.exe'), ['a-notepad'], 'document links do not share the program (fix round 1)');
    assert.equal(p.appProcess('a-copying'), null, 'a document link is no program\'s app');
});

test('F5: the Start-menu scan makes no synchronous fs call; lists() before it answers at once and starts it in the background', async () => {
    const calls = { n: 0, sync: 0, stat: 0 };
    const p = make({}, { calls });
    const first = p.lists();
    assert.deepEqual(first.apps, [], 'nothing scanned yet');
    assert.equal(p.stats().lastScan, null);
    await p.refreshApps();                            // joins the scan lists() started
    assert.equal(calls.sync, 0, 'readdir / lstat only through fs.promises');
    assert.equal(p.lists().apps.length, 5);
    assert.equal(p.stats().lastScan, 1234);
    // two refreshes at once: one scan
    let reads = 0;
    const q = make({ readShortcut: (f) => { reads += 1; return readShortcut(f); } });
    await Promise.all([q.refreshApps(), q.refreshApps(), Promise.resolve(q.lists())]);
    assert.equal(reads, 5, 'each shortcut read once (Chrome, Discord, VS Code, Spotify and the broken one)');
});

test('F5: a big Start menu gives the event loop room while it is read (shortcuts are read synchronously in Electron)', async () => {
    const files = {};
    for (let i = 0; i < 400; i++) files[`App ${i}.lnk`] = 'file';
    let inScan = false;
    let ticks = 0;
    const p = createPcLists({ win32: fakeWin32(), fsImpl: fakeFs({ [SM]: files }), startMenuDirs: [SM], listStartApps: NO_STORE,
        readShortcut: () => { inScan = true; return { target: 'C:\\x\\a.exe', args: '' }; } });
    let done = false;
    const tick = () => { if (done) return; if (inScan) ticks += 1; setImmediate(tick); };
    setImmediate(tick);
    await p.refreshApps();
    done = true;
    assert.equal(p.lists().apps.length, 400);
    assert.ok(ticks >= Math.floor(400 / SCAN_YIELD_EVERY) - 1, `other work ran during the scan (${ticks} turns)`);
});

test('F5: host programs (explorer, cmd, rundll32...) never give a window or an app words, and are no app\'s program', async () => {
    for (const h of ['explorer.exe', 'cmd.exe', 'rundll32.exe', 'mmc.exe', 'conhost.exe', 'powershell.exe', 'wscript.exe']) assert.ok(HOST_EXES.has(h), h);
    const tree = { [SM]: { 'File Explorer.lnk': 'file', 'Control Panel.lnk': 'file', 'Command Prompt.lnk': 'file', 'Dev Prompt.lnk': 'file', 'FFdshow.lnk': 'file' } };
    const links = {
        [P(SM, 'File Explorer.lnk')]: { target: 'C:\\Windows\\explorer.exe', args: '' },
        [P(SM, 'Control Panel.lnk')]: { target: 'C:\\Windows\\explorer.exe', args: 'shell:::{26EE0668-A00A-44D7-9371-BEB064C98683}' },
        [P(SM, 'Command Prompt.lnk')]: { target: 'C:\\Windows\\System32\\cmd.exe', args: '' },
        [P(SM, 'Dev Prompt.lnk')]: { target: 'C:\\Windows\\System32\\cmd.exe', args: '/k vsdevcmd.bat' },
        [P(SM, 'FFdshow.lnk')]: { target: 'C:\\Windows\\System32\\rundll32.exe', args: 'ffdshow.ax,configure' },
    };
    const wins = [{ id: '1', title: 'Downloads', process: 'explorer.exe', z: 0 }, { id: '2', title: 'C:\\', process: 'cmd.exe', z: 1 },
        { id: '3', title: 'cfg', process: 'rundll32.exe', z: 2 }];
    const p = createPcLists({ win32: fakeWin32({ windows: () => wins }), fsImpl: fakeFs(tree), readShortcut: (f) => links[f], startMenuDirs: [SM], listStartApps: NO_STORE });
    await p.refreshApps();
    const l = p.lists();
    assert.deepEqual(l.windows.map((w) => w.words), [['explorer'], ['cmd'], ['rundll32']], 'just the process names');
    assert.deepEqual(l.programs.map((x) => x.words), [['explorer'], ['cmd'], ['rundll32']]);
    for (const a of l.apps) assert.ok(!a.words.some((w) => /explorer$|^cmd$|rundll32/.test(w) && w !== 'file explorer'), `${a.id}: ${a.words}`);
    assert.deepEqual(l.apps.find((a) => a.id === 'a-file-explorer').words, ['file explorer']);
    for (const id of ['a-file-explorer', 'a-control-panel', 'a-command-prompt', 'a-dev-prompt', 'a-ffdshow']) assert.equal(p.appProcess(id), null, id);
    for (const h of ['explorer.exe', 'cmd.exe', 'rundll32.exe']) assert.deepEqual(p.appsOfProcess(h), [], h);
    assert.equal(p.appLink('a-command-prompt'), P(SM, 'Command Prompt.lnk'), 'still opens');
    assert.deepEqual(p.promptWords().slice(1, 4), ['explorer', 'cmd', 'rundll32']);
});

test('F5: the app entries are cached until the next scan (one array, frozen); a nickname change rebuilds them', async () => {
    const settings = { pc: { nicknames: [] } };
    const p = await ready({ getSettings: () => settings });
    const a = p.lists().apps;
    assert.equal(p.lists().apps, a, 'the same entries, not rebuilt per utterance');
    assert.ok(Object.isFrozen(a) && Object.isFrozen(a[0]) && Object.isFrozen(a[0].words));
    settings.pc.nicknames = [{ name: 'browser', app: 'a-google-chrome' }];
    const b = p.lists().apps;
    assert.notEqual(b, a);
    assert.ok(b.find((x) => x.id === 'a-google-chrome').words.includes('browser'));
    assert.equal(p.lists().apps, b);
    await p.refreshApps();
    assert.notEqual(p.lists().apps, b, 'a new scan, new entries');
});

test('F6: names with no Latin letter or digit are skipped and counted in the local log (when the count changes)', async () => {
    const logs = [];
    const tree = { [SM]: { '日本語.lnk': 'file', 'Ελληνικά.lnk': 'file', 'Chrome.lnk': 'file', '日本語 2.lnk': 'file' } };
    let store = [{ name: '计算器', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' }, { name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }];
    const p = createPcLists({ win32: fakeWin32(), fsImpl: fakeFs(tree), readShortcut: () => ({ target: 'C:\\c\\chrome.exe', args: '' }), startMenuDirs: [SM],
        listStartApps: async () => store, logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`warn ${m}`) } });
    await p.refreshApps();
    assert.deepEqual(p.lists().apps.map((a) => a.id).sort(), ['a-2', 'a-chrome', 'a-notepad'], '"日本語 2" still has a digit to say');
    const notes = () => logs.filter((m) => /no Latin letter or digit/.test(m));
    assert.equal(notes().length >= 1, true);
    assert.match(notes()[notes().length - 1], /skipped 2 Start-menu shortcut\(s\) and 1 Store app\(s\)/);
    assert.ok(!notes().some((m) => /日本語|Ελληνικά|计算器/.test(m)), 'counts only, no names');
    const before = notes().length;
    await p.refreshApps();
    assert.equal(notes().length, before, 'the same count is not logged again');
    store = [{ name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }];
    await p.refreshApps();
    assert.equal(notes().length, before + 1);
    assert.match(notes()[notes().length - 1], /skipped 2 Start-menu shortcut\(s\) and 0 Store app\(s\)/);
});

test('F7: several shortcuts to one program: the same owner whatever the scan order (plain, shortest, A to Z); only it gets the program word', async () => {
    const EDGE = 'C:\\Edge\\msedge.exe';
    const owner = async (dirs, names) => {
        const tree = Object.fromEntries(dirs.map((d) => [d, {}]));
        const links = {};
        names.forEach(([dir, name, args]) => { tree[dir][`${name}.lnk`] = 'file'; links[P(dir, `${name}.lnk`)] = { target: EDGE, args }; });
        const p = createPcLists({ win32: fakeWin32({ windows: () => [{ id: '1', title: 'x', process: 'msedge.exe', z: 0 }] }), fsImpl: fakeFs(tree),
            readShortcut: (f) => links[f], startMenuDirs: dirs, listStartApps: NO_STORE });
        await p.refreshApps();
        const l = p.lists();
        return { win: l.windows[0].words[0], withWord: l.apps.filter((a) => a.words.includes('msedge')).map((a) => a.id) };
    };
    // no plain link; two names of equal length: A to Z, whichever folder is read first
    const set = [['Zeta', '--app-id=z'], ['Beta', '--app-id=b'], ['YouTube Music', '--app-id=y']];
    const a = await owner([USER_SM, SM], set.map(([n, x], i) => [i % 2 ? SM : USER_SM, n, x]));
    const b = await owner([SM, USER_SM], set.map(([n, x], i) => [i % 2 ? USER_SM : SM, n, x]).reverse());
    assert.deepEqual(a, { win: 'beta', withWord: ['a-beta'] });
    assert.deepEqual(b, a, 'the same answer in another scan order');
    // a plain link wins over a shorter one with arguments
    assert.deepEqual(await owner([SM], [[SM, 'Microsoft Edge', ''], [SM, 'Bing', '--app-id=b']]), { win: 'microsoft edge', withWord: ['a-microsoft-edge'] });
});

// ── batch F fix round 1 ──

test('fix round 1: splitWinArgs follows CommandLineToArgvW (quotes, backslashes before quotes, "" inside quotes)', () => {
    const cases = [
        ['', []], ['   ', []], ['a b\tc', ['a', 'b', 'c']], ['"C:\\Program Files\\x.txt"', ['C:\\Program Files\\x.txt']],
        ['a"b c"d', ['ab cd']], ['"a\\"b"', ['a"b']], ['a\\\\"b c"', ['a\\b c']], ['a\\\\\\"b', ['a\\"b']], ['a\\b', ['a\\b']],
        ['"x""y"', ['x"y']], ['""', ['']], ['"" x', ['', 'x']], ['C:\\dir\\', ['C:\\dir\\']], ['"C:\\dir\\\\"', ['C:\\dir\\']],
    ];
    for (const [s, want] of cases) assert.deepEqual(splitWinArgs(s), want, s);
});

test('fix round 1: isDocumentLink: exactly one non-switch token that is a URL or a non-runnable file / path', () => {
    const N = 'C:\\Windows\\notepad.exe';
    for (const args of ['"C:\\x\\COPYING.txt"', 'C:\\x\\smartd.conf', 'license.txt', '"C:\\Program Files\\Lua\\doc\\readme.html"', 'C:\\x\\COPYING',
        'https://example.com/page', '"D:\\clips\\a clip.mp4"',
        // the owner's real Start menu: unquoted paths with spaces (WinHTTrack), a .ps1 opened in Notepad to edit (smartmontools)
        'C:\\Program Files\\WinHTTrack\\history.txt', 'C:\\Program Files\\WinHTTrack\\readme', '"C:\\Program Files\\smartmontools\\bin\\smartd_mailer.conf.ps1"']) {
        assert.equal(isDocumentLink({ target: N, args }), true, args);
    }
    // a script handed to a program that runs scripts is a launcher; a program or shortcut always is
    assert.equal(isDocumentLink({ target: 'C:\\AHK\\AutoHotkey64.exe', args: '"C:\\m\\macro.ahk"' }), false);
    assert.equal(isDocumentLink({ target: 'C:\\Windows\\System32\\wscript.exe', args: 'C:\\x\\a.vbs' }), false);
    assert.equal(isDocumentLink({ target: 'C:\\g\\launcher.exe', args: 'C:\\g\\game.exe' }), false);
    assert.equal(isDocumentLink({ target: N, args: 'C:\\Program Files\\x\\a.txt /p' }), false, 'an unquoted path followed by a switch');
    for (const args of ['', '   ', '--app-id=yt', '/k vsdevcmd.bat', '-x', 'a.txt b.txt', '--profile-directory=Default --app-id=x',
        'C:\\x\\tool.exe', 'C:\\x\\a.lnk', 'shortcut.url', 'compmgmt.msc', 'onecheck', '"C:\\x\\setup.MSI  "']) {
        assert.equal(isDocumentLink({ target: N, args }), false, args);
    }
    for (const args of ['C:\\x\\run.bat', 'script.ps1', 'x.cmd', 'start.vbs', 'C:\\x\\y.js', '"C:\\x\\run.BAT  "']) {
        assert.equal(isDocumentLink({ target: 'C:\\Windows\\System32\\cmd.exe', args }), false, `cmd.exe ${args}`);
        assert.equal(isDocumentLink({ target: N, args }), true, `notepad.exe ${args}: a script opened to edit`);
    }
    assert.equal(isDocumentLink({ target: 'C:\\x\\Update.exe', args: 'C:\\x\\a.txt' }), false, 'Update.exe links keep their own rule');
});

test('fix round 2: an unquoted runnable path followed by more words is never a document link (every prefix and word checked)', () => {
    // reproduced by the reviewer: the whole string's last dot hid the runnable part
    for (const [target, args] of [
        ['C:\\AHK\\AutoHotkey64.exe', 'C:\\m\\macro.ahk C:\\x\\arg.txt'],
        ['C:\\w\\wrap.exe', 'C:\\Program Files\\App\\app.exe C:\\x\\data.cfg'],
        ['C:\\w\\wrap.exe', 'C:\\Games\\Game.exe windowed'],
        ['C:\\w\\wrap.exe', 'C:\\x\\a.txt C:\\Tools\\run.lnk'],
        ['C:\\Python\\python3.12.exe', 'C:\\Program Files\\x\\tool.py data.txt'],
        ['C:\\e\\electron.exe', 'C:\\Program Files\\x\\main.js notes.txt'],
    ]) {
        assert.equal(isDocumentLink({ target, args }), false, `${target} ${args}`);
    }
    // still documents: the owner's WinHTTrack links, a script opened in Notepad with a space in its folder
    assert.equal(isDocumentLink({ target: 'C:\\Windows\\notepad.exe', args: 'C:\\Program Files\\WinHTTrack\\history.txt' }), true);
    assert.equal(isDocumentLink({ target: 'C:\\Windows\\notepad.exe', args: 'C:\\Program Files\\x\\setup.ps1' }), true);
});

test('fix round 2: python3.x, electron, nw, git-bash and mintty run scripts: a script handed to them is a launcher', () => {
    for (const exe of ['python3.exe', 'python3.12.exe', 'python3w.exe', 'electron.exe', 'nw.exe', 'git-bash.exe', 'mintty.exe']) {
        assert.equal(isDocumentLink({ target: `C:\\x\\${exe}`, args: '"C:\\x\\main.js"' }), false, exe);
    }
});

test('fix round 1: a Store app shares a program in appsOfProcess only when no plain link owns it (as ownerOf)', async () => {
    const tree = { [SM]: { 'Paint.lnk': 'file', 'Paint Docs.lnk': 'file' } };
    const links = { [P(SM, 'Paint.lnk')]: { target: 'C:\\Windows\\System32\\mspaint.exe', args: '' }, [P(SM, 'Paint Docs.lnk')]: { target: 'C:\\Windows\\System32\\mspaint.exe', args: '/pt x' } };
    // a plain link and a link with arguments, no Store app: both share mspaint.exe (I7)
    const p = createPcLists({ win32: fakeWin32({ windows: () => [] }), fsImpl: fakeFs(tree), readShortcut: (f) => links[f], startMenuDirs: [SM], listStartApps: NO_STORE });
    await p.refreshApps();
    // a plain link and a Store app that fits the program ('mspaint' fits mspaint.exe): the plain link owns it alone
    const q = createPcLists({ win32: fakeWin32({ windows: () => [] }), fsImpl: fakeFs({ [SM]: { 'Paint.lnk': 'file' } }), readShortcut: (f) => links[f], startMenuDirs: [SM],
        listStartApps: async () => [{ name: 'MS Paint', appId: 'Microsoft.Paint_8wekyb3d8bbwe!App' }] });
    await q.refreshApps();
    assert.deepEqual(q.appsOfProcess('mspaint.exe'), ['a-paint'], 'the plain link owns it: the Store app does not count');
    assert.deepEqual(p.appsOfProcess('mspaint.exe').sort(), ['a-paint', 'a-paint-docs'], 'links with arguments still share it (I7)');
    // no plain link: the Store app counts
    const r = createPcLists({ win32: fakeWin32({ windows: () => [] }), fsImpl: fakeFs({ [SM]: { 'Paint Docs.lnk': 'file' } }), readShortcut: (f) => links[f], startMenuDirs: [SM],
        listStartApps: async () => [{ name: 'MS Paint', appId: 'Microsoft.Paint_8wekyb3d8bbwe!App' }] });
    await r.refreshApps();
    assert.deepEqual(r.appsOfProcess('mspaint.exe'), ['a-paint-docs', 'a-ms-paint']);
});

test('fix round 1: at most SCAN_LSTAT_AT_ONCE lstat calls of a big folder run at once; the order is kept', async () => {
    const files = {};
    for (let i = 0; i < 200; i++) files[`App ${String(i).padStart(3, '0')}.lnk`] = 'file';
    const base = fakeFs({ [SM]: files });
    let now = 0;
    let most = 0;
    const fsImpl = { ...base, promises: { ...base.promises,
        lstat: (p) => { now += 1; most = Math.max(most, now); return new Promise((res) => setImmediate(() => { now -= 1; res(base.promises.lstat(p)); })); } } };
    const p = createPcLists({ win32: fakeWin32(), fsImpl, readShortcut: () => ({ target: 'C:\\a.exe', args: '' }), startMenuDirs: [SM], listStartApps: NO_STORE });
    await p.refreshApps();
    assert.equal(SCAN_LSTAT_AT_ONCE, 16);
    assert.ok(most <= SCAN_LSTAT_AT_ONCE && most > 1, `at most 16 at once (${most})`);
    const ids = p.lists().apps.map((a) => a.id);
    assert.equal(ids.length, 200);
    assert.deepEqual(ids, [...ids].sort(), 'in name order');
});

// ── cleanup batch G6: every spelling of Update.exe's processStart ──

test('G6: an Update.exe link maps to its program whatever the processStart spelling (-, --, /; = : or a space; a path)', async () => {
    const lnk = P(SM, 'Discord.lnk');
    const DISCORD = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    const saved = SHORTCUTS[lnk];
    try {
    for (const args of ['/processStart Discord.exe', '-processStart Discord.exe', '--processStart:Discord.exe', '/processStart:"Discord.exe"',
        '-processStartAndWait=Discord.exe', '--processStart "C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0\\Discord.exe"']) {
        SHORTCUTS[lnk] = { target: DISCORD, args };
        const win = { id: '900', title: 'general - Discord', process: 'discord.exe', z: 0, monitor: 'm-0', rect: {}, state: 'normal' };
        const p = await ready({ win32: fakeWin32({ windows: () => [win, ...WINDOWS] }) });
        assert.equal(p.appProcess('a-discord'), 'discord.exe', args);
        assert.deepEqual(p.appsOfProcess('discord.exe'), ['a-discord'], args);
        const app = p.lists().apps.find((a) => a.id === 'a-discord');
        assert.ok(app.words.includes('discord') && !app.words.includes('update'), args);
        assert.deepEqual(p.lists().windows.find((w) => w.id === '900').words, ['discord'], args);
    }
    } finally {
        SHORTCUTS[lnk] = saved;
    }
});

test('G fix round 1: Update.exe links - the last processStart wins (Mono.Options), an empty one names no program; plain() strips processStart only for Update.exe', () => {
    const { processStarts } = require('../src/main/pc-lists');
    assert.deepEqual(processStarts('--processStart= /processStart: --processStart ""').programs, [undefined, undefined, undefined]);
    assert.deepEqual(processStarts('--processStart a.exe /processStart:b.exe').programs, ['a.exe', 'b.exe']);
});

test('G fix round 1: exeOf / plain through the lists: the last processStart names the program; another program\'s "--processStart" argument is an argument', async () => {
    const lnk = P(SM, 'Discord.lnk');
    const saved = SHORTCUTS[lnk];
    const UPDATE = 'C:\\Users\\x\\AppData\\Local\\Discord\\Update.exe';
    try {
        SHORTCUTS[lnk] = { target: UPDATE, args: '--processStart Old.exe --processStart Discord.exe' };
        assert.equal((await ready()).appProcess('a-discord'), 'discord.exe', 'the last one wins');
        for (const args of ['--processStart Discord.exe --processStart=', '--processStart ""', '/processStart:']) {
            SHORTCUTS[lnk] = { target: UPDATE, args };
            assert.equal((await ready()).appProcess('a-discord'), null, `${args}: no program named`);
        }
    } finally {
        SHORTCUTS[lnk] = saved;
    }
    // plain(): for a program that is not Update.exe, "--processStart x" is an ordinary argument, so the link is not plain
    const EDGE = 'C:\\Edge\\msedge.exe';
    const tree = { [SM]: { 'A Edge.lnk': 'file', 'Microsoft Edge.lnk': 'file' } };
    const links = { [P(SM, 'A Edge.lnk')]: { target: EDGE, args: '--processStart x.exe' }, [P(SM, 'Microsoft Edge.lnk')]: { target: EDGE, args: '' } };
    const wins = [{ id: '1', title: 'News', process: 'msedge.exe', z: 0 }];
    const p = createPcLists({ win32: fakeWin32({ windows: () => wins }), fsImpl: fakeFs(tree), readShortcut: (f) => links[f], startMenuDirs: [SM], listStartApps: NO_STORE });
    return p.refreshApps().then(() => {
        assert.deepEqual(p.lists().windows.find((w) => w.id === '1').words, ['microsoft edge', 'msedge'], 'the plain link names the program, not "A Edge"');
    });
});

test('final fix 6: apps() is lists().apps without reading a window, a monitor or the foreground (user32 is never loaded)', async () => {
    const touched = [];
    const win32 = { windows: () => { touched.push('windows'); return WINDOWS; }, monitors: () => { touched.push('monitors'); return MONITORS; }, foreground: () => { touched.push('foreground'); return '103'; } };
    const p = await ready({ win32 });
    const apps = p.apps();
    assert.deepEqual(touched, [], 'no window, monitor or foreground read');
    assert.equal(p.stats().apps, apps.length);
    assert.deepEqual(apps, p.lists().apps, 'the same entries as lists()');
    assert.ok(touched.length > 0, 'lists() does read them (the reason main.js uses apps() / stats())');
});

// ── cleanup K2: ruling R44, File Explorer folder windows get their folder name as window words ──

test('K2 (R44): a folder window (explorer.exe, class CabinetWClass) gets its folder name as folderWords; nothing else does', async () => {
    const wins = [
        { id: '1', title: 'studio test - File Explorer', process: 'explorer.exe', z: 0 },
        { id: '2', title: 'Downloads', process: 'explorer.exe', z: 1 },                        // Windows 10: no suffix
        { id: '3', title: 'Program Manager', process: 'explorer.exe', z: 2 },                  // the desktop (Progman)
        { id: '4', title: 'Clips — File Explorer', process: 'explorer.exe', z: 3 },
        { id: '5', title: 'C:\\Users\\x\\Game Saves - File Explorer', process: 'explorer.exe', z: 4 }, // full path in the title bar
        { id: '6', title: 'Secret Plans - File Explorer', process: 'notepad.exe', z: 5 },       // not explorer.exe
        { id: '7', title: 'C:\\ - File Explorer', process: 'explorer.exe', z: 6 },              // a drive: no name left
        { id: '8', title: 'Pictures - Explorer', process: 'explorer.exe', z: 7 },
    ];
    const classes = { 1: 'CabinetWClass', 2: 'CabinetWClass', 3: 'Progman', 4: 'CabinetWClass', 5: 'CabinetWClass', 6: 'CabinetWClass',
        7: 'CabinetWClass', 8: 'CabinetWClass' };
    const asked = [];
    const p = await ready({ win32: fakeWin32({ windows: () => wins, className: (id) => { asked.push(id); return classes[id] ?? null; } }) });
    const w = Object.fromEntries(p.lists().windows.map((x) => [x.id, x]));
    assert.deepEqual(w['1'].folderWords, ['studio test'], "' - File Explorer' dropped");
    assert.deepEqual(w['2'].folderWords, ['downloads']);
    assert.equal(w['3'].folderWords, undefined, 'the desktop is no folder window');
    assert.deepEqual(w['4'].folderWords, ['clips'], 'a dash of another kind');
    assert.deepEqual(w['5'].folderWords, ['game saves'], 'the last part of a full path');
    assert.equal(w['6'].folderWords, undefined, 'only explorer.exe windows: never another program\'s title');
    assert.equal(w['7'].folderWords, undefined);
    assert.deepEqual(w['8'].folderWords, ['pictures']);
    for (const x of Object.values(w)) assert.deepEqual(x.words, [x.process.replace(/\.exe$/, '')], 'program words unchanged');
    assert.ok(!asked.includes('6'), 'the class is asked only of explorer.exe windows');
    assert.deepEqual(p.lists().programs.map((x) => x.words), [['explorer'], ['notepad']], 'no program gets a folder name');
    assert.ok(!p.promptWords().some((x) => /studio test|game saves|secret/i.test(x)), 'titles stay out of the prompt words');
});

test('K2 (R44): no className, or one that throws or says nothing: no folder words (and lists() still answers)', async () => {
    const wins = [{ id: '1', title: 'Downloads - File Explorer', process: 'explorer.exe', z: 0 }];
    for (const className of [undefined, () => { throw new Error('gone'); }, () => null, () => 'cabinetwclass']) {
        const p = await ready({ win32: fakeWin32({ windows: () => wins, ...(className ? { className } : {}) }) });
        const l = p.lists();
        assert.equal(l.windows.length, 1);
        assert.equal(l.windows[0].folderWords, undefined);
    }
});

test('K2 (R44): through pc-match: "close the studio test window" asks to close that window; two of the same name are ambiguous', async () => {
    const wins = [{ id: '11', title: 'studio test - File Explorer', process: 'explorer.exe', z: 1 },
        { id: '12', title: 'Docs - Google Chrome', process: 'chrome.exe', z: 0 }];
    const cls = (id) => (id === '12' ? 'Chrome_WidgetWin_1' : 'CabinetWClass');
    const p = await ready({ win32: fakeWin32({ windows: () => wins, className: cls }) });
    assert.deepEqual(parse(normaliseNumbers('close the studio test window'), p.lists()),
        { action: 'window.close', safety: 'confirm', targets: { window: '11' } });
    const q = await ready({ win32: fakeWin32({ windows: () => [...wins, { id: '13', title: 'studio test', process: 'explorer.exe', z: 2 }], className: cls }) });
    assert.deepEqual(parse(normaliseNumbers('close the studio test window'), q.lists()), { ambiguous: ['explorer.exe', 'explorer.exe'] });
    assert.deepEqual(parse(normaliseNumbers('close the explorer window'), q.lists()).targets, { window: '11' }, '"explorer": the top folder window, as before');
});

test('K fix round 1: Windows 11 tabbed Explorer titles ("Downloads and 2 more tabs - File Explorer") give the folder name', () => {
    const { folderTitleName } = require('../src/main/pc-lists');
    assert.equal(folderTitleName('Downloads and 2 more tabs - File Explorer'), 'Downloads');
    assert.equal(folderTitleName('studio test and 1 more tab - File Explorer'), 'studio test');
    assert.equal(folderTitleName('C:\\Users\\x\\Game Saves and 3 more tabs - File Explorer'), 'Game Saves');
    assert.equal(folderTitleName('Ships and more tabs - File Explorer'), 'Ships and more tabs', 'only "and <n> more tab(s)"');
    assert.equal(folderTitleName('Downloads - File Explorer'), 'Downloads');
});

test('voice browser: lists().sites from the site nicknames, promptWords has them and the platform names', async () => {
    const p = await ready({ getSettings: () => ({ pc: { leadWord: 'computer', nicknames: [], folders: [], sites: [{ name: 'KumaBot', url: 'https://orsokuma.com' }, { name: '!!!', url: 'https://a.com' }, { name: 'kumabot', url: 'https://b.com' }, { bad: 1 }] } }) });
    assert.deepEqual(p.lists().sites, [{ name: 'KumaBot', words: ['kumabot'] }]);
    const words = p.promptWords();
    assert.ok(words.includes('KumaBot'));
    for (const n of ['Twitch', 'YouTube', 'Kick', 'TikTok', 'Instagram', 'GitHub']) assert.ok(words.includes(n), n);
    assert.ok(!words.includes('X'));
    assert.deepEqual((await ready()).lists().sites, []);
});
