'use strict';
/*
 * Voice browser: web-browser.js (start the chosen browser on an address, send tab keys to it). Everything runs against
 * fakes: a fake win32 over an in-memory list of windows, a fake spawn, a fake file system and registry. No real browser,
 * no real SendInput.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWebBrowser } = require('../src/main/web-browser');

const PF = 'C:\\Program Files';
const FIREFOX = `${PF}\\Mozilla Firefox\\firefox.exe`;
const CHROME = `${PF}\\Google\\Chrome\\Application\\chrome.exe`;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const LOCAL = 'C:\\Users\\x\\AppData\\Local';
const BRAVE = `${LOCAL}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`;
const VIVALDI = `${LOCAL}\\Vivaldi\\Application\\vivaldi.exe`;
const OPERA = `${LOCAL}\\Programs\\Opera\\opera.exe`;
const OPERA_GX = `${LOCAL}\\Programs\\Opera GX\\opera.exe`;
const ENV = { ProgramFiles: PF, 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };

// A fake win32: windows top first (z = index), a foreground, focus that obeys or refuses, a log of every call in order.
function fakeWin32(opts = {}) {
    const state = {
        windows: opts.windows || [
            { id: '2001', title: 'Some Game', process: 'game.exe' },
            { id: '3001', title: 'Mozilla Firefox', process: 'firefox.exe' },
            { id: '3002', title: 'Old Firefox', process: 'firefox.exe' },
        ],
        foreground: opts.foreground === undefined ? '2001' : opts.foreground,
        policy: opts.policy || 'obey',
        comboResult: opts.comboResult === undefined ? true : opts.comboResult,
        untitled: new Set(opts.untitled || []),   // windows Windows has but windows() leaves out (no title)
        held: opts.held || (() => false),
        log: [],
    };
    const key = (id) => String(Number(id));
    const win32 = {
        windows: () => state.windows.map((w, z) => ({ ...w, z, monitor: 'm-0', rect: { x: 0, y: 0, w: 1, h: 1 }, state: w.state || 'normal' })),
        foreground: () => state.foreground,
        className: (id) => (state.windows.some((w) => key(w.id) === key(id)) || state.untitled.has(key(id)) ? 'SomeClass' : null),
        keysHeld: () => state.held(),
        async focus(id) {
            state.log.push(['focus', id]);
            if (state.policy === 'obey' && (state.windows.some((w) => w.id === String(id)) || state.untitled.has(String(id)))) { state.foreground = String(id); return true; }
            return false;
        },
        combo(name) { state.log.push(['combo', name]); return state.comboResult; },
    };
    return { win32, state };
}
function fakeSpawn() {
    const calls = [];
    const spawnImpl = (file, args, opts) => {
        calls.push([file, args, opts]);
        const child = { on() {}, once(ev, cb) { if (ev === 'spawn') setImmediate(cb); }, unref() {} };
        return child;
    };
    return { spawnImpl, calls };
}
function make(opts = {}) {
    const w = opts.win || fakeWin32(opts.winOpts);
    const sp = fakeSpawn();
    const have = new Set(opts.have || [FIREFOX]);
    const b = createWebBrowser({
        win32: w.win32, spawnImpl: sp.spawnImpl, exists: (p) => have.has(p), readRegistry: opts.readRegistry || (() => null),
        getChoice: () => opts.choice || 'firefox', getDefault: opts.getDefault || (() => opts.default || null), env: ENV, settleMs: 0, launch: opts.launch || null,
        frontWaitMs: opts.frontWaitMs ?? 0, frontPollMs: opts.frontPollMs ?? 1,
    });
    return { b, w, sp };
}
const thrown = async (fn) => { try { await fn(); } catch (e) { return e; } return null; };

test('found(): only the browsers whose exe exists, one entry per id, with their full path', () => {
    const { b } = make({ have: [FIREFOX, CHROME, EDGE, BRAVE, VIVALDI, OPERA, OPERA_GX] });
    assert.deepEqual(b.found().map((x) => [x.id, x.name, x.exe]), [
        ['firefox', 'Firefox', FIREFOX], ['chrome', 'Chrome', CHROME], ['brave', 'Brave', BRAVE], ['vivaldi', 'Vivaldi', VIVALDI],
        ['opera', 'Opera', OPERA], ['operagx', 'Opera GX', OPERA_GX], ['edge', 'Edge', EDGE],
    ]);
    assert.deepEqual(make({ have: [CHROME] }).b.found().map((x) => x.id), ['chrome']);
    assert.deepEqual(make({ have: [] }).b.found(), []);
});

test('found(): the App Paths value wins, then Program Files, Program Files (x86), LocalAppData', () => {
    const reg = 'D:\\Apps\\Firefox\\firefox.exe';
    const asked = [];
    const { b } = make({ have: [reg, FIREFOX], readRegistry: (exe) => { asked.push(exe); return exe === 'firefox.exe' ? `"${reg}"` : null; } });
    assert.equal(b.found().find((x) => x.id === 'firefox').exe, reg);
    assert.deepEqual([...new Set(asked)].sort(), ['brave.exe', 'chrome.exe', 'firefox.exe', 'msedge.exe', 'opera.exe', 'vivaldi.exe']);
    // a registry path that does not exist, is not a drive path, or names another program is ignored
    for (const bad of ['D:\\gone\\firefox.exe', 'firefox.exe', '\\\\server\\share\\firefox.exe', 'D:\\Apps\\evil.exe', '']) {
        const { b: b2 } = make({ have: bad === 'D:\\gone\\firefox.exe' ? [FIREFOX] : [bad, FIREFOX], readRegistry: () => bad });
        assert.equal(b2.found()[0].exe, FIREFOX, bad);
    }
    // x86 and LocalAppData fallbacks
    assert.equal(make({ have: ['C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe'] }).b.found()[0].exe, 'C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe');
    assert.equal(make({ have: ['C:\\Users\\x\\AppData\\Local\\Mozilla Firefox\\firefox.exe'] }).b.found().length, 1);
    // a registry reader that throws, and a missing env, do not break found()
    const { b: b3 } = make({ have: [FIREFOX], readRegistry: () => { throw new Error('reg'); } });
    assert.equal(b3.found().length, 1);
});

test('open: firefox starts by full path with -new-tab and the address, no shell', async () => {
    const { b, sp } = make();
    await b.open('https://youtube.com/');
    assert.equal(sp.calls.length, 1);
    const [file, args, opts] = sp.calls[0];
    assert.equal(file, FIREFOX);
    assert.deepEqual(args, ['-new-tab', 'https://youtube.com/']);
    assert.equal(opts.shell, false);
    assert.equal(opts.detached, true);
});

test('open: a Chromium browser gets the address alone', async () => {
    const { b, sp } = make({ choice: 'edge', have: [EDGE, FIREFOX] });
    await b.open('https://youtube.com/');
    assert.deepEqual(sp.calls[0].slice(0, 2), [EDGE, ['https://youtube.com/']]);
});

test('open: anything but a clean https address is refused as bad_params, nothing spawned', async () => {
    const { b, sp } = make();
    for (const bad of ['-profile x', 'file:///C:/x', 'https://a b', 'http://a.com/', 'javascript:alert(1)', '', null, undefined, 42,
        'https://', 'https://a.com/\tb', 'https://a.com/\nb', 'https://a.com/"x', ' https://a.com/', 'ftp://a.com/', '--new-window https://a.com/']) {
        const e = await thrown(() => b.open(bad));
        assert.equal(e?.code, 'bad_params', String(bad));
    }
    assert.equal(sp.calls.length, 0);
});

test('open: http only with allowHttp (a saved nickname)', async () => {
    const { b, sp } = make();
    assert.equal((await thrown(() => b.open('http://nas.local/'))).code, 'bad_params');
    await b.open('http://nas.local/', { allowHttp: true });
    assert.deepEqual(sp.calls[0][1], ['-new-tab', 'http://nas.local/']);
    assert.equal((await thrown(() => b.open('http://a b/', { allowHttp: true }))).code, 'bad_params');
    assert.equal((await thrown(() => b.open('file:///x', { allowHttp: true }))).code, 'bad_params');
});

test('open: a saved browser that is not on this PC: the page opens in the automatic one', async () => {
    for (const [choice, have, def, want] of [
        ['firefox', [CHROME, EDGE], null, CHROME],            // the first one found
        ['brave', [CHROME, EDGE], EDGE, EDGE],                // Windows' default
        ['brave', [CHROME, EDGE, BRAVE], EDGE, BRAVE],        // it is there: the choice counts, whatever Windows says
    ]) {
        const { b, sp } = make({ choice, have, default: def });
        await b.open('https://youtube.com/');
        assert.deepEqual(sp.calls.map((c) => c[0]), [want], `${choice}, default ${def}`);
    }
});

test('open: none of the browsers on this PC is not_found; nothing spawned', async () => {
    const { b, sp } = make({ have: [] });
    const e = await thrown(() => b.open('https://youtube.com/'));
    assert.deepEqual([e.code, e.message], ['not_found', 'Studio found none of the browsers it knows on this PC']);
    assert.equal(sp.calls.length, 0);
    assert.equal(b.auto(), null);
});

test('automatic: the default browser of Windows when Studio knows it and it is there, else the first one found', async () => {
    const ALL = [FIREFOX, CHROME, EDGE, BRAVE, VIVALDI, OPERA, OPERA_GX];
    const of = (def, have = ALL, choice = 'auto') => make({ choice, have, default: def }).b.auto();
    for (const [def, want] of [[EDGE, 'edge'], [BRAVE, 'brave'], [VIVALDI, 'vivaldi'], [OPERA, 'opera'], [OPERA_GX, 'operagx'], [`"${CHROME.toUpperCase()}"`, 'chrome']]) assert.equal(of(def), want, def);
    assert.equal(of('C:\\Program Files\\Zen Browser\\zen.exe'), 'firefox', 'a browser Studio does not know');
    assert.equal(of(null, [EDGE, OPERA]), 'opera', 'Edge comes last: every Windows has it');
    assert.equal(of(`${PF}\\Mozilla Firefox\\firefox.exe`, [CHROME]), 'chrome', 'named by Windows but gone');
    assert.equal(make({ choice: 'auto', have: [CHROME], getDefault: () => { throw new Error('dll'); } }).b.auto(), 'chrome');
    // no choice, a broken one, or one that throws is automatic too
    for (const choice of [undefined, 'safari', '__proto__', 'constructor']) {
        const w = fakeWin32(); const sp = fakeSpawn();
        const b = createWebBrowser({ win32: w.win32, spawnImpl: sp.spawnImpl, exists: (p) => p === EDGE, getChoice: () => choice, env: ENV, frontWaitMs: 0 });
        await b.open('https://a.com/');
        assert.equal(sp.calls[0][0], EDGE, String(choice));
    }
    // read again every time: a change in Windows' settings counts for the next page
    let def = CHROME;
    const moving = make({ choice: 'auto', have: ALL, getDefault: () => def });
    assert.equal(moving.b.auto(), 'chrome');
    def = OPERA_GX;
    await moving.b.open('https://a.com/');
    assert.deepEqual(moving.sp.calls[0].slice(0, 2), [OPERA_GX, ['https://a.com/']]);
});

test('a browser in a folder of its own is found when Windows opens web pages with it', () => {
    const own = 'D:\\Apps\\Vivaldi 7\\vivaldi.exe';
    const { b } = make({ have: [own, EDGE], default: own });
    assert.deepEqual(b.found().map((x) => [x.id, x.exe]), [['vivaldi', own], ['edge', EDGE]]);
    for (const bad of ['vivaldi.exe', '\\\\server\\share\\vivaldi.exe', 'D:\\Apps\\other.exe']) assert.deepEqual(make({ have: [bad, EDGE], default: bad }).b.found().map((x) => x.id), ['edge'], bad);
});

test('Opera and Opera GX: one file name, told apart by the folder', () => {
    // App Paths has one entry for both; it belongs to the one in its folder, the other is found where its installer puts it
    const reg = (p) => (exe) => (exe === 'opera.exe' ? `"${p}"` : null);
    assert.deepEqual(make({ have: [OPERA, OPERA_GX], readRegistry: reg(OPERA_GX) }).b.found().map((x) => [x.id, x.exe]), [['opera', OPERA], ['operagx', OPERA_GX]]);
    assert.deepEqual(make({ have: [OPERA_GX], readRegistry: reg(OPERA_GX) }).b.found().map((x) => x.id), ['operagx'], 'Opera GX alone is not Opera');
    assert.deepEqual(make({ have: [OPERA], readRegistry: reg(OPERA) }).b.found().map((x) => x.id), ['opera']);
    // older versions: a launcher.exe beside a folder per version; and an installation for all users
    const old = `${LOCAL}\\Programs\\Opera\\launcher.exe`;
    const all = `${PF}\\Opera GX\\opera.exe`;
    assert.deepEqual(make({ have: [old, all] }).b.found().map((x) => [x.id, x.exe]), [['opera', old], ['operagx', all]]);
    const versioned = `${LOCAL}\\Programs\\Opera GX\\142.0.1.2\\opera.exe`;
    assert.equal(make({ choice: 'auto', have: [versioned, OPERA], default: versioned }).b.auto(), 'operagx');
});

test('Opera and Opera GX open side by side: the keys go to the chosen one', async () => {
    const paths = { 5001: OPERA_GX, 5002: `${LOCAL}\\Programs\\Opera\\opera.exe` };
    const windows = [{ id: '5001', title: 'YouTube - Opera', process: 'opera.exe' }, { id: '5002', title: 'Mail - Opera', process: 'opera.exe' }];
    const run = async (choice, foreground, exePath = (id) => paths[id] || '') => {
        const w = fakeWin32({ windows, foreground });
        if (exePath) w.win32.exePath = exePath;
        const { b } = make({ win: w, choice, have: [OPERA, OPERA_GX] });
        return [b.isFront(), await b.tab('refresh'), w.state.log];
    };
    assert.deepEqual(await run('opera', '5001'), [false, { ok: true }, [['focus', '5002'], ['combo', 'refresh'], ['focus', '5001']]]);
    assert.deepEqual(await run('operagx', '5001'), [true, { ok: true }, [['combo', 'refresh']]]);
    // Windows does not say which program it is: the file name decides, as for every other browser
    assert.deepEqual(await run('opera', '5001', () => ''), [true, { ok: true }, [['combo', 'refresh']]]);
    assert.deepEqual(await run('opera', '5001', null), [true, { ok: true }, [['combo', 'refresh']]]);
});

test('open: through launch when given, otherwise spawn; a failing launch or spawn is failed', async () => {
    const launched = [];
    const { b, sp } = make({ launch: async (x) => { launched.push(x); } });
    await b.open('https://youtube.com/');
    assert.deepEqual(launched, [{ file: FIREFOX, args: ['-new-tab', 'https://youtube.com/'] }]);
    assert.equal(sp.calls.length, 0);
    const { b: b2 } = make({ launch: async () => { throw new Error('nope'); } });
    assert.equal((await thrown(() => b2.open('https://a.com/'))).code, 'failed');
    const { b: b3 } = make({ launch: async () => { throw Object.assign(new Error('p'), { code: 'protected' }); } });
    assert.equal((await thrown(() => b3.open('https://a.com/'))).code, 'failed');
    const w = fakeWin32();
    const b4 = createWebBrowser({ win32: w.win32, spawnImpl: () => { throw new Error('boom'); }, exists: () => true, getChoice: () => 'firefox', env: ENV });
    assert.equal((await thrown(() => b4.open('https://a.com/'))).code, 'failed');
});

test('tab: game in front: focus the browser, send the keys, give the game its focus back, in that order', async () => {
    const { b, w } = make();
    assert.deepEqual(await b.tab('refresh'), { ok: true });
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh'], ['focus', '2001']]);
    assert.equal(w.state.foreground, '2001');
});

test('tab: the browser window is the topmost of its windows (lowest z), by exe name in any case', async () => {
    const { b, w } = make({ winOpts: { windows: [
        { id: '2001', title: 'g', process: 'game.exe' }, { id: '3002', title: 'b', process: 'FireFox.EXE' }, { id: '3001', title: 'a', process: 'firefox.exe' },
    ] } });
    await b.tab('nextTab');
    assert.deepEqual(w.state.log[0], ['focus', '3002']);
});

test('tab: focus refused (the game stays in front): refused, no combo, no second focus', async () => {
    const { b, w } = make({ winOpts: { policy: 'refuse' } });
    const r = await b.tab('refresh');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'refused');
    assert.equal(typeof r.error, 'string');
    assert.deepEqual(w.state.log, [['focus', '3001']]);
});

test('tab: focus says true but another program is in front: refused, no combo', async () => {
    const w = fakeWin32();
    w.win32.focus = async (id) => { w.state.log.push(['focus', id]); return true; };   // claims success; foreground stays the game
    const { b } = make({ win: w });
    assert.equal((await b.tab('closeTab')).code, 'refused');
    assert.ok(!w.state.log.some((x) => x[0] === 'combo'));
});

test('tab: the browser already in front: keys sent, no focus calls at all', async () => {
    const { b, w } = make({ winOpts: { foreground: '3002' } });
    assert.deepEqual(await b.tab('back'), { ok: true });
    assert.deepEqual(w.state.log, [['combo', 'back']]);
});

test('tab: the window in front before has gone: no focus back', async () => {
    const w = fakeWin32();
    const orig = w.win32.combo;
    w.win32.combo = (n) => { const r = orig(n); w.state.windows = w.state.windows.filter((x) => x.id !== '2001'); return r; };
    const { b } = make({ win: w });
    assert.deepEqual(await b.tab('forward'), { ok: true });
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'forward']]);
});

test('tab: window ids compare as numbers (a leading zero is the same window)', async () => {
    const { b, w } = make({ winOpts: { foreground: '02001' } });
    await b.tab('refresh');
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh'], ['focus', '2001']]);   // the listed id is used
});

test('tab: nothing in front before (no foreground): keys sent, no focus back', async () => {
    const { b, w } = make({ winOpts: { foreground: null } });
    assert.deepEqual(await b.tab('refresh'), { ok: true });
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh']]);
});

test('tab: a failed focus back is ignored (the keys were sent)', async () => {
    const w = fakeWin32();
    const orig = w.win32.focus;
    w.win32.focus = async (id) => (id === '2001' ? false : orig(id));
    const { b } = make({ win: w });
    assert.deepEqual(await b.tab('refresh'), { ok: true });
});

test('tab: SendInput not taken: refused, and the window in front before still gets its focus back', async () => {
    const { b, w } = make({ winOpts: { comboResult: false } });
    const r = await b.tab('refresh');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'refused');
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh'], ['focus', '2001']]);
});

test('tab: browser not running: newTab starts the exe with no arguments; every other tab command is not_running', async () => {
    const { b, sp, w } = make({ winOpts: { windows: [{ id: '2001', title: 'g', process: 'game.exe' }] } });
    assert.deepEqual(await b.tab('newTab'), { ok: true });
    assert.deepEqual(sp.calls[0].slice(0, 2), [FIREFOX, []]);
    for (const name of ['closeTab', 'reopenTab', 'refresh', 'nextTab', 'previousTab', 'back', 'forward']) {
        const r = await b.tab(name);
        assert.deepEqual([r.ok, r.code], [false, 'not_running'], name);
    }
    assert.equal(sp.calls.length, 1);
    assert.deepEqual(w.state.log, []);
});

test('tab: newTab with no window and no browser installed: not_found, never throws', async () => {
    const { b } = make({ have: [], winOpts: { windows: [] } });
    const r = await b.tab('newTab');
    assert.deepEqual([r.ok, r.code], [false, 'not_found']);
});

test('tab: an unknown name is bad_params and sends nothing; a throwing win32 is failed, never thrown', async () => {
    const { b, w } = make();
    for (const bad of ['nope', 'playPause', '', undefined, 'toString']) assert.equal((await b.tab(bad)).code, 'bad_params', String(bad));
    assert.deepEqual(w.state.log, []);
    const w2 = fakeWin32();
    w2.win32.windows = () => { throw new Error('dll'); };
    const r = await make({ win: w2 }).b.tab('refresh');
    assert.deepEqual([r.ok, r.code], [false, 'failed']);
    const w3 = fakeWin32();
    w3.win32.focus = async () => { throw new Error('x'); };
    assert.equal((await make({ win: w3 }).b.tab('refresh')).code, 'failed');
});

test('tab: uses the chosen browser\'s exe (chrome), not Firefox', async () => {
    const { b, w } = make({ choice: 'chrome', have: [CHROME], winOpts: { windows: [
        { id: '2001', title: 'g', process: 'game.exe' }, { id: '3001', title: 'f', process: 'firefox.exe' }, { id: '4001', title: 'c', process: 'chrome.exe' },
    ] } });
    await b.tab('refresh');
    assert.deepEqual(w.state.log[0], ['focus', '4001']);
});

// ── final fix wave ──
test('final fix 3: open brings the browser window to the front once, sends no keys, ignores the answer', async () => {
    const { b, w, sp } = make();
    await b.open('https://youtube.com/');
    assert.equal(sp.calls.length, 1);
    assert.deepEqual(w.state.log, [['focus', '3001']], 'one focus of the top browser window, no combo');
    // the window is not there at once (the browser was not running): polled until it is, then focused once
    const late = fakeWin32({ windows: [{ id: '2001', title: 'Some Game', process: 'game.exe' }] });
    let asked = 0;
    const list = late.win32.windows;
    late.win32.windows = () => { asked += 1; if (asked === 3) late.state.windows.push({ id: '3005', title: 'Mozilla Firefox', process: 'firefox.exe' }); return list(); };
    const r2 = make({ win: late, frontWaitMs: 200, frontPollMs: 5 });
    await r2.b.open('https://a.com/');
    assert.deepEqual(late.state.log, [['focus', '3005']]);
    // Windows refusing the focus is ignored; open still resolves
    const refuse = make({ winOpts: { policy: 'refuse' } });
    await refuse.b.open('https://a.com/');
    assert.deepEqual(refuse.w.state.log, [['focus', '3001']]);
    // no browser window ever: given up after frontWaitMs, no focus, no keys
    const none = make({ winOpts: { windows: [{ id: '2001', title: 'g', process: 'game.exe' }] }, frontWaitMs: 40, frontPollMs: 5 });
    const t0 = Date.now();
    await none.b.open('https://a.com/');
    assert.ok(Date.now() - t0 < 40 + 200, `took ${Date.now() - t0}ms`);
    assert.deepEqual(none.w.state.log, []);
    // a throwing win32 never fails the open
    const bad = fakeWin32();
    bad.win32.windows = () => { throw new Error('dll'); };
    await make({ win: bad }).b.open('https://a.com/');
});

test('final fix 3: the default wait is about 1.5 s, polled', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/main/web-browser'), 'utf8');
    assert.match(src, /frontWaitMs = 1500/);
});

test('final fix 7: a held Shift/Ctrl/Alt/Windows key refuses a tab command before any focus change', async () => {
    const { b, w } = make({ winOpts: { held: () => true } });
    assert.deepEqual(await b.tab('closeTab'), { ok: false, code: 'refused', error: 'Let go of the keys and try again' });
    assert.deepEqual(w.state.log, [], 'no focus, no combo');
    // pressed between the focus and the keys: refused, nothing sent, the game gets its focus back
    let n = 0;
    const late = make({ winOpts: { held: () => { n += 1; return n > 1; } } });
    assert.deepEqual(await late.b.tab('closeTab'), { ok: false, code: 'refused', error: 'Let go of the keys and try again' });
    assert.deepEqual(late.w.state.log, [['focus', '3001'], ['focus', '2001']]);
});

test('final fix 9: an untitled window in front before still gets its focus back', async () => {
    const { b, w } = make({ winOpts: { foreground: '7001', untitled: ['7001'] } });
    assert.deepEqual(await b.tab('refresh'), { ok: true });
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh'], ['focus', '7001']]);
    // an untitled window that has gone (no class any more): no focus back
    const gone = make({ winOpts: { foreground: '7002' } });
    assert.deepEqual(await gone.b.tab('refresh'), { ok: true });
    assert.deepEqual(gone.w.state.log, [['focus', '3001'], ['combo', 'refresh']]);
});

test('final fix 9: a combo that throws still gives the window in front before its focus back', async () => {
    const w = fakeWin32();
    w.win32.combo = (name) => { w.state.log.push(['combo', name]); throw new Error('SendInput blew up'); };
    const { b } = make({ win: w });
    const r = await b.tab('refresh');
    assert.deepEqual([r.ok, r.code], [false, 'failed']);
    assert.deepEqual(w.state.log, [['focus', '3001'], ['combo', 'refresh'], ['focus', '2001']]);
});

test('final fix 17: the tab keys go to the main browser window: Picture-in-Picture, Library and minimised windows come last', async () => {
    const wins = [
        { id: '2001', title: 'Some Game', process: 'game.exe' },
        { id: '3001', title: 'Picture-in-Picture', process: 'firefox.exe' },
        { id: '3002', title: 'Library', process: 'firefox.exe' },
        { id: '3003', title: 'Old tab - Mozilla Firefox', process: 'firefox.exe', state: 'minimised' },
        { id: '3004', title: 'YouTube - Mozilla Firefox', process: 'firefox.exe' },
    ];
    const { b, w } = make({ winOpts: { windows: wins } });
    await b.tab('closeTab');
    assert.deepEqual(w.state.log[0], ['focus', '3004'], 'the most recent normal main window');
    // only a minimised main window: it is used
    const min = make({ winOpts: { windows: wins.filter((x) => x.id !== '3004') } });
    await min.b.tab('closeTab');
    assert.deepEqual(min.w.state.log[0], ['focus', '3003']);
    // Picture-in-Picture in front is not "the browser in front": the main window is focused for the keys
    const pip = make({ winOpts: { windows: wins, foreground: '3001' } });
    assert.deepEqual(await pip.b.tab('nextTab'), { ok: true });
    assert.deepEqual(pip.w.state.log.slice(0, 2), [['focus', '3004'], ['combo', 'nextTab']]);
    // only Picture-in-Picture and Library open: no browser window for tabs
    const only = make({ winOpts: { windows: wins.slice(0, 3) } });
    assert.equal((await only.b.tab('closeTab')).code, 'not_running');
    assert.deepEqual(only.w.state.log, []);
});

test('residual (b): a Picture in picture window of a Chromium browser never gets the tab keys', async () => {
    for (const [choice, exe, file] of [['chrome', 'chrome.exe', CHROME], ['edge', 'msedge.exe', EDGE], ['brave', 'brave.exe', BRAVE], ['vivaldi', 'vivaldi.exe', VIVALDI], ['operagx', 'opera.exe', OPERA_GX]]) {
        for (const title of ['Picture in picture', 'Picture-in-Picture', 'picture in-picture', ' PICTURE-IN PICTURE ']) {
            const wins = [
                { id: '4001', title, process: exe },   // topmost: lowest z
                { id: '4002', title: 'YouTube - Google Chrome', process: exe },
            ];
            const x = make({ choice, have: [file], winOpts: { windows: wins, foreground: '4001' } });
            assert.deepEqual(await x.b.tab('nextTab'), { ok: true }, `${choice} ${title}`);
            assert.deepEqual(x.w.state.log.slice(0, 2), [['focus', '4002'], ['combo', 'nextTab']], `${choice} ${title}`);
            const only = make({ choice, have: [file], winOpts: { windows: wins.slice(0, 1) } });
            assert.equal((await only.b.tab('closeTab')).code, 'not_running', `${choice} ${title}: no window for tabs`);
        }
    }
    // a page whose title merely contains the words is still a main window
    const page = make({ choice: 'chrome', have: [CHROME], winOpts: { windows: [{ id: '4003', title: 'Picture in picture - YouTube - Google Chrome', process: 'chrome.exe' }] } });
    assert.deepEqual(await page.b.tab('closeTab'), { ok: true });
});

test('isFront: whether the window in front is the chosen browser (case-insensitive), false on any error', () => {
    assert.equal(make().b.isFront(), false);
    assert.equal(make({ winOpts: { foreground: '3001' } }).b.isFront(), true);
    assert.equal(make({ winOpts: { foreground: '03002' } }).b.isFront(), true);
    assert.equal(make({ winOpts: { foreground: null } }).b.isFront(), false);
    assert.equal(make({ choice: 'chrome', have: [CHROME, FIREFOX], winOpts: { foreground: '3001' } }).b.isFront(), false);
    const w = fakeWin32();
    w.win32.foreground = () => { throw new Error('x'); };
    assert.equal(make({ win: w }).b.isFront(), false);
});
