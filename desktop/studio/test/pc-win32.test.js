'use strict';
/*
 * PC voice commands (0.2.31): windows and keys through user32 (src/main/pc-win32.js).
 * Every behaviour test runs against a fake koffi whose functions act on an in-memory desktop: nothing here moves,
 * focuses, closes or sends keys to a real window. The one real-Windows test only lists windows and monitors.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { FOCUS_POLL_MS, FOCUS_WAIT_MS, createWin32, snapRect, halfRect, fullRect, moveRect, COMBOS } = require('../src/main/pc-win32');

// ---- a fake koffi over an in-memory desktop ---------------------------------------------------------------------
function fakeDesktop(opts = {}) {
    const state = {
        windows: opts.windows || [
            // EnumWindows order = top of the z-order first.
            { h: 1001, title: 'Twitch - Google Chrome', pid: 10, rect: [100, 50, 1300, 850], frame: [107, 50, 1293, 843] },
            { h: 1002, title: '', pid: 10, rect: [0, 0, 10, 10] },                                   // no title
            { h: 1003, title: 'Hidden helper', pid: 11, visible: false, rect: [0, 0, 10, 10] },       // invisible
            { h: 1004, title: 'Tool palette', pid: 11, exStyle: 0x80 | 0x8, rect: [0, 0, 10, 10] },   // WS_EX_TOOLWINDOW
            { h: 1005, title: 'Settings', pid: 12, cloaked: 2, rect: [0, 0, 10, 10] },               // cloaked (other desktop)
            { h: 1006, title: 'Discord', pid: 13, rect: [2600, 100, 3400, 700], zoomed: true },
            { h: 1007, title: 'Docs - Google Chrome', pid: 10, rect: [-2000, 100, -1000, 900], iconic: true },
        ],
        processes: opts.processes || { 10: 'C:\\Program Files\\Google\\Chrome\\Application\\CHROME.EXE', 13: 'C:\\Users\\x\\AppData\\Local\\Discord\\app-1.0\\Discord.exe' },
        monitors: opts.monitors || [
            { h: 501, monitor: [0, 0, 2560, 1440], work: [0, 0, 2560, 1400], primary: true },
            { h: 502, monitor: [2560, 0, 4480, 1080], work: [2560, 0, 4480, 1040], primary: false },
        ],
        foreground: 1001,
        tray: opts.tray === undefined ? 65552 : opts.tray,   // the taskbar window (Shell_TrayWnd)
        // How Windows answers SetForegroundWindow: 'obey' moves the focus, 'refuse' keeps the current window in front.
        focusPolicy: opts.focusPolicy || 'obey',
        hung: new Set(opts.hung || []),
        calls: [],
        loads: [],
        decls: [],                 // every function declaration handed to lib.func()
        protos: new Set(),         // koffi type names are global per instance: a second proto() of a name throws
        failLoad: { ...(opts.failLoad || {}) },   // dll name -> how many loads fail first
        failFunc: { ...(opts.failFunc || {}) },   // function name -> how many lib.func() declarations of it fail first
        sendInputResult: null,     // null: SendInput answers the count it was given
        held: new Set(opts.held || []),   // virtual keys GetAsyncKeyState reports as down
        openHandles: 0,
    };
    const win = (h) => state.windows.find((w) => w.h === Number(h));
    const rec = (name, ...args) => state.calls.push([name, ...args]);
    const writeRect = (buf, off, r) => { for (let i = 0; i < 4; i++) buf.writeInt32LE(r[i], off + i * 4); };
    const monitorOf = (w) => {
        const cx = (w.rect[0] + w.rect[2]) / 2;
        return state.monitors.find((m) => cx >= m.monitor[0] && cx < m.monitor[2]) || state.monitors[0];
    };
    // Like koffi with an int return type: a callback must answer a number (true/false throw there).
    const cbInt = (r) => { if (typeof r !== 'number') throw new TypeError(`Unexpected ${typeof r} value, expected number`); return r; };
    const fns = {
        EnumWindows(cb) { for (const w of state.windows) { if (!cbInt(cb(w.h, 0))) break; } return 1; },
        IsWindow: (h) => (win(h) ? 1 : 0),
        IsWindowVisible: (h) => (win(h) && win(h).visible !== false ? 1 : 0),
        GetWindowTextLengthW: (h) => (win(h) ? win(h).title.length : 0),
        GetWindowTextW(h, buf, n) {
            const t = (win(h)?.title || '').slice(0, n - 1);
            buf.write(t + '\0', 0, 'utf16le');
            return t.length;
        },
        GetWindowLongPtrW: (h, idx) => (idx === -20 ? (win(h)?.exStyle || 0) : 0),
        DwmGetWindowAttribute(h, attr, buf) {
            const w = win(h);
            if (!w) return -1;
            if (attr === 14) { buf.writeUInt32LE(w.cloaked || 0, 0); return 0; }
            if (attr === 9) { writeRect(buf, 0, w.frame || w.rect); return 0; }
            return -1;
        },
        GetWindowThreadProcessId(h, buf) { const w = win(h); if (!w) return 0; buf.writeUInt32LE(w.pid, 0); return 7; },
        OpenProcess(access, inherit, pid) {
            if (typeof inherit !== 'number') throw new TypeError(`Unexpected ${typeof inherit} value, expected number`);
            rec('OpenProcess', access, pid); if (!state.processes[pid]) return 0; state.openHandles++; return 9000 + pid; },
        QueryFullProcessImageNameW(hp, flags, buf, sizeBuf) {
            const p = state.processes[hp - 9000];
            if (!p) return 0;
            buf.write(p + '\0', 0, 'utf16le');
            sizeBuf.writeUInt32LE(p.length, 0);
            return 1;
        },
        CloseHandle() { state.openHandles--; return 1; },
        MonitorFromWindow: (h) => (win(h) ? monitorOf(win(h)).h : 0),
        EnumDisplayMonitors(hdc, clip, cb) { for (const m of state.monitors) { if (!cbInt(cb(m.h, 0, null, 0))) break; } return 1; },
        GetMonitorInfoW(hm, buf) {
            const m = state.monitors.find((x) => x.h === Number(hm));
            if (!m || buf.readUInt32LE(0) !== 40) return 0;
            writeRect(buf, 4, m.monitor); writeRect(buf, 20, m.work); buf.writeUInt32LE(m.primary ? 1 : 0, 36);
            return 1;
        },
        GetWindowRect(h, buf) { const w = win(h); if (!w) return 0; writeRect(buf, 0, w.rect); return 1; },
        IsZoomed: (h) => (win(h)?.zoomed && !win(h)?.iconic ? 1 : 0),   // minimised-from-maximised: zoomed again on restore
        IsIconic: (h) => (win(h)?.iconic ? 1 : 0),
        IsHungAppWindow: (h) => (state.hung.has(Number(h)) ? 1 : 0),
        ShowWindow(h, cmd) {
            rec('ShowWindow', Number(h), cmd);
            const w = win(h); if (!w) return 0;
            if (cmd === 6) { w.iconic = true; } else if (cmd === 3) { w.zoomed = true; w.iconic = false; } else if (cmd === 9) { if (w.iconic) w.iconic = false; else w.zoomed = false; }
            return 1;
        },
        SetWindowPos(h, after, x, y, cx, cy, flags) {
            rec('SetWindowPos', Number(h), Number(after), x, y, cx, cy, flags);
            const w = win(h); if (!w) return 0;
            if (w.border === undefined) { w.rect = [x, y, x + Math.max(cx, w.minW || 0), y + cy]; w.frame = null; return 1; }
            // A window with resize borders that scale with the monitor DPI. Landing on a monitor with another scale, the
            // app answers WM_DPICHANGED by scaling its size (top-left kept), and its invisible borders change width.
            const scaleBefore = monitorOf(w).scale || 1;
            w.rect = [x, y, x + Math.max(cx, w.minW || 0), y + cy];
            const scaleAfter = monitorOf(w).scale || 1;
            if (scaleAfter !== scaleBefore) {
                const k = scaleAfter / scaleBefore;
                w.rect = [x, y, x + Math.max(Math.round(cx * k), w.minW || 0), y + Math.round(cy * k)];
            }
            const b = Math.round(w.border * scaleAfter);
            w.frame = [w.rect[0] + b, w.rect[1], w.rect[2] - b, w.rect[3] - b];
            return 1;
        },
        SendInput(n, buf, cb) {
            rec('SendInput', n, cb, Buffer.from(buf));
            return state.sendInputResult === null ? n : state.sendInputResult;
        },
        SetForegroundWindow(h) {
            rec('SetForegroundWindow', Number(h));
            if (state.focusPolicy === 'obey' && win(h)) { state.foreground = Number(h); return 1; }
            return state.focusPolicy === 'lie' ? 1 : 0;      // 'lie': says yes, but another window stays in front
        },
        GetForegroundWindow: () => state.foreground,
        // SHORT: the high bit (negative as int16) when the key is down now
        GetAsyncKeyState: (vk) => (state.held.has(vk) ? -32768 : 0),
        PostMessageW(h, msg, wp, lp) { rec('PostMessageW', Number(h), msg, wp, lp); return win(h) || Number(h) === state.tray ? 1 : 0; },
        FindWindowW(cls, name) { rec('FindWindowW', cls, name); return cls === 'Shell_TrayWnd' ? state.tray : 0; },
        GetClassNameW(h, buf, n) {
            rec('GetClassNameW', Number(h), n);
            const c = win(h)?.cls;
            if (!c) return 0;
            const t = c.slice(0, n - 1);
            buf.write(t + '\0', 0, 'utf16le');
            return t.length;
        },
    };
    const koffi = {
        proto(def) {
            const name = String(def).match(/(\w+)\s*\(/)[1];
            if (state.protos.has(name)) throw new Error(`Duplicate type name '${name}'`);
            state.protos.add(name);
            return { proto: def };
        },
        load(name) {
            state.loads.push(name);
            if (state.failLoad[name] > 0) { state.failLoad[name]--; throw new Error(`Failed to load shared library ${name}`); }
            return {
                func(proto) {
                    state.decls.push(String(proto));
                    const m = String(proto).match(/(\w+)\s*\(/);
                    if (m && state.failFunc[m[1]] > 0) { state.failFunc[m[1]]--; throw new Error(`Cannot find function '${m[1]}' in shared library`); }
                    const fn = m && fns[m[1]];
                    if (!fn) throw new Error(`fake koffi: no ${m && m[1]} in ${name}`);
                    return fn;
                },
                unload() {},
            };
        },
    };
    return { koffi, state };
}

// SendInput buffers, read back. INPUT on 64-bit Windows: DWORD type, 4 bytes padding, then the union at 8:
// MOUSEINPUT { dx, dy, mouseData, dwFlags, time, (pad), dwExtraInfo } / KEYBDINPUT { wVk, wScan, dwFlags, time, (pad), dwExtraInfo }.
function decodeInputs(n, size, buf) {
    const out = [];
    for (let i = 0; i < n; i++) {
        const o = i * size;
        const type = buf.readUInt32LE(o);
        if (type === 0) out.push({ type: 'mouse', dx: buf.readInt32LE(o + 8), dy: buf.readInt32LE(o + 12), data: buf.readUInt32LE(o + 16), flags: buf.readUInt32LE(o + 20), time: buf.readUInt32LE(o + 24), extra: buf.readBigUInt64LE(o + 32) });
        else if (type === 1) out.push({ type: 'key', vk: buf.readUInt16LE(o + 8), scan: buf.readUInt16LE(o + 10), flags: buf.readUInt32LE(o + 12), time: buf.readUInt32LE(o + 16), extra: buf.readBigUInt64LE(o + 24) });
        else out.push({ type });
    }
    return out;
}
const sendInputs = (state) => state.calls.filter((c) => c[0] === 'SendInput');

// ---- pure rectangles --------------------------------------------------------------------------------------------
test('snap and half rectangles of a work area', () => {
    const work = { x: 0, y: 0, w: 2560, h: 1400 };
    assert.deepEqual(snapRect(work, 'left'), { x: 0, y: 0, w: 1280, h: 1400 });
    assert.deepEqual(snapRect(work, 'bottom'), { x: 0, y: 700, w: 2560, h: 700 });
    assert.deepEqual(snapRect(work, 'right'), { x: 1280, y: 0, w: 1280, h: 1400 });
    assert.deepEqual(snapRect(work, 'top'), { x: 0, y: 0, w: 2560, h: 700 });
    // An odd width on a monitor to the left of the primary: the right half takes the extra pixel, nothing overlaps.
    const odd = { x: -1921, y: 0, w: 1921, h: 1041 };
    assert.deepEqual(snapRect(odd, 'left'), { x: -1921, y: 0, w: 960, h: 1041 });
    assert.deepEqual(snapRect(odd, 'right'), { x: -961, y: 0, w: 961, h: 1041 });
    assert.deepEqual(halfRect(work, 'left'), snapRect(work, 'left'));
    assert.deepEqual(halfRect(work, 'bottom'), snapRect(work, 'bottom'));
    assert.deepEqual(fullRect(work), { x: 0, y: 0, w: 2560, h: 1400 });
    assert.equal(snapRect(work, 'sideways'), null);
});

test('moving to another monitor keeps the relative place and fits', () => {
    assert.deepEqual(moveRect({ x: 100, y: 100, w: 800, h: 600 }, { x: 0, y: 0, w: 2560, h: 1400 }, { x: 2560, y: 0, w: 1920, h: 1040 }), { x: 2635, y: 74, w: 800, h: 600 });
    // Too big for the smaller screen: shrunk to fit and kept inside it.
    assert.deepEqual(moveRect({ x: 0, y: 0, w: 2560, h: 1400 }, { x: 0, y: 0, w: 2560, h: 1400 }, { x: 2560, y: 0, w: 1920, h: 1040 }), { x: 2560, y: 0, w: 1920, h: 1040 });
    // Near the right edge: pulled back so it does not hang off the target screen.
    assert.deepEqual(moveRect({ x: 2400, y: 1300, w: 800, h: 600 }, { x: 0, y: 0, w: 2560, h: 1400 }, { x: -1920, y: 0, w: 1920, h: 1040 }), { x: -800, y: 440, w: 800, h: 600 });
});

// ---- the user32 object, over the fake ---------------------------------------------------------------------------
test('nothing is loaded until the first call', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.deepEqual(state.loads, []);
    w.foreground();
    assert.ok(state.loads.includes('user32.dll'));
    const n = state.loads.length;
    w.foreground(); w.windows();
    assert.equal(state.loads.length, n, 'loaded once, not per call');
});

test('windows: only visible, titled, non-tool, uncloaked windows, top first, with process and monitor', () => {
    const { koffi, state } = fakeDesktop();
    const list = createWin32({ koffi }).windows();
    assert.deepEqual(list.map((x) => x.id), ['1001', '1006', '1007']);
    assert.deepEqual(list.map((x) => x.z), [0, 1, 2]);
    assert.deepEqual(list.map((x) => x.title), ['Twitch - Google Chrome', 'Discord', 'Docs - Google Chrome']);
    assert.deepEqual(list.map((x) => x.process), ['chrome.exe', 'discord.exe', 'chrome.exe']);
    assert.deepEqual(list.map((x) => x.monitor), ['m-0', 'm-1', 'm-0']);
    assert.deepEqual(list.map((x) => x.state), ['normal', 'maximised', 'minimised']);
    // The visible frame (DWM bounds), not the window rectangle with its invisible resize borders.
    assert.deepEqual(list[0].rect, { x: 107, y: 50, w: 1186, h: 793 });
    assert.equal(state.openHandles, 0, 'every process handle is closed');
    assert.ok(state.calls.filter((c) => c[0] === 'OpenProcess').every((c) => c[1] === 0x1000), 'query-limited access only (no admin needed)');
});

test('windows: a process that cannot be read gives an empty process name, not a crash', () => {
    const { koffi } = fakeDesktop({ windows: [{ h: 7, title: 'Elevated thing', pid: 99, rect: [0, 0, 100, 100] }], processes: {} });
    assert.deepEqual(createWin32({ koffi }).windows().map((x) => [x.id, x.process]), [['7', '']]);
});

test('monitors: m-<index> in Windows order, named by position, work area and primary', () => {
    const { koffi } = fakeDesktop({
        monitors: [
            { h: 1, monitor: [0, 0, 2048, 1152], work: [0, 0, 2048, 1112], primary: true },
            { h: 2, monitor: [2560, 0, 4480, 1080], work: [2560, 0, 4480, 1080], primary: false },
            { h: 3, monitor: [-2560, 0, 0, 1440], work: [-2560, 0, 0, 1440], primary: false },
        ],
    });
    assert.deepEqual(createWin32({ koffi }).monitors(), [
        { id: 'm-0', name: 'middle screen', work: { x: 0, y: 0, w: 2048, h: 1112 }, primary: true },
        { id: 'm-1', name: 'right screen', work: { x: 2560, y: 0, w: 1920, h: 1080 }, primary: false },
        { id: 'm-2', name: 'left screen', work: { x: -2560, y: 0, w: 2560, h: 1440 }, primary: false },
    ]);
    const two = fakeDesktop();
    assert.deepEqual(createWin32({ koffi: two.koffi }).monitors().map((m) => m.name), ['left screen', 'right screen']);
    const one = fakeDesktop({ monitors: [{ h: 1, monitor: [0, 0, 1920, 1080], work: [0, 0, 1920, 1040], primary: true }] });
    assert.deepEqual(createWin32({ koffi: one.koffi }).monitors().map((m) => [m.id, m.name]), [['m-0', 'screen 1']]);
});

test('foreground: the front window id, or null', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.equal(w.foreground(), '1001');
    state.foreground = 0;
    assert.equal(w.foreground(), null);
});

test('focus reports false when Windows keeps another window in front', async () => {
    for (const policy of ['refuse', 'lie']) {
        const { koffi, state } = fakeDesktop({ focusPolicy: policy });
        assert.equal(await createWin32({ koffi, sleep: noSleep }).focus('1006'), false, policy);
        assert.equal(state.foreground, 1001);
        const names = state.calls.map((c) => c[0]);
        assert.ok(names.includes('SetForegroundWindow'), 'it did try');
    }
});

test('focus: a zero mouse move (no key), then SetForegroundWindow; true only when the window is really in front', async () => {
    const { koffi, state } = fakeDesktop();
    assert.equal(await createWin32({ koffi }).focus('1007'), true);
    assert.equal(state.foreground, 1007);
    const seq = state.calls.filter((c) => ['AllowSetForegroundWindow', 'keybd_event', 'SendInput', 'SetForegroundWindow', 'ShowWindow'].includes(c[0]))
        .map((c) => (c[0] === 'SendInput' ? ['SendInput', c[1], c[2], c[3].length, decodeInputs(c[1], c[2], c[3])] : c));
    assert.deepEqual(seq, [
        // C1: no AllowSetForegroundWindow (it widened foreground rights for every process, for no benefit).
        // A zero-distance mouse move (INPUT_MOUSE, MOUSEEVENTF_MOVE): input without a key a game or menu would see.
        ['SendInput', 1, 40, 40, [{ type: 'mouse', dx: 0, dy: 0, data: 0, flags: 0x0001, time: 0, extra: 0n }]],
        ['ShowWindow', 1007, 9],               // it was minimised: restored so it can be seen
        ['SetForegroundWindow', 1007],
    ]);
    assert.ok(!state.decls.some((d) => /AllowSetForegroundWindow/.test(d)), 'not even declared');
    assert.equal(await createWin32({ koffi }).focus('424242'), false, 'a window that has gone');
    for (const policy of ['obey', 'refuse', 'lie']) {
        const d = fakeDesktop({ focusPolicy: policy });
        await createWin32({ koffi: d.koffi, sleep: noSleep }).focus('1006');
        assert.equal(d.state.calls.filter((c) => c[0] === 'keybd_event').length, 0, `no key at all from focus (${policy}), never Alt`);
    }
});

test('show: minimise, maximise, restore; the answer is the window state afterwards', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.equal(w.show('1001', 'minimise'), true);
    assert.deepEqual(state.calls.at(-1), ['ShowWindow', 1001, 6]);
    assert.equal(w.show('1001', 'restore'), true);
    assert.equal(w.show('1001', 'maximise'), true);
    assert.deepEqual(state.calls.at(-1), ['ShowWindow', 1001, 3]);
    assert.equal(w.show('1001', 'restore'), true);
    assert.equal(w.windows()[0].state, 'normal');
    assert.equal(w.show('1001', 'explode'), false);
    assert.equal(w.show('424242', 'minimise'), false, 'a window that has gone');
});

test('a minimised window that was maximised: restore brings it back (maximised) and counts as restored', () => {
    const { koffi, state } = fakeDesktop({ windows: [{ h: 42, title: 'Game launcher', pid: 10, rect: [0, 0, 2560, 1400], zoomed: true, iconic: true }] });
    const w = createWin32({ koffi });
    assert.equal(w.windows()[0].state, 'minimised');
    assert.equal(w.show('42', 'restore'), true);
    assert.deepEqual(state.calls.filter((c) => c[0] === 'ShowWindow'), [['ShowWindow', 42, 9]]);
    assert.equal(w.windows()[0].state, 'maximised');
    // From maximised, restore means normal.
    assert.equal(w.show('42', 'restore'), true);
    assert.equal(w.windows()[0].state, 'normal');
});

test('place: a minimised window that was maximised is restored twice, then placed as a normal window', () => {
    const { koffi, state } = fakeDesktop({ windows: [{ h: 42, title: 'Game launcher', pid: 10, rect: [0, 0, 2560, 1400], zoomed: true, iconic: true }] });
    const w = createWin32({ koffi });
    assert.equal(w.place('42', { x: 0, y: 0, w: 1280, h: 1400 }), true);
    assert.deepEqual(state.calls.filter((c) => c[0] === 'ShowWindow' || c[0] === 'SetWindowPos'), [
        ['ShowWindow', 42, 9], ['ShowWindow', 42, 9], ['SetWindowPos', 42, 0, 0, 0, 1280, 1400, 0x0014],
    ]);
    assert.equal(w.windows()[0].state, 'normal');
});

test('a window that is not responding is left alone (Studio never waits on it)', () => {
    const { koffi, state } = fakeDesktop({ hung: [1001] });
    const w = createWin32({ koffi });
    assert.equal(w.show('1001', 'minimise'), false);
    assert.equal(w.place('1001', { x: 0, y: 0, w: 100, h: 100 }), false);
    assert.equal(state.calls.filter((c) => c[0] === 'ShowWindow' || c[0] === 'SetWindowPos').length, 0);
});

test('place: restores a maximised window first, then SetWindowPos without z-order or activation', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.equal(w.place('1006', { x: 2560, y: 0, w: 960, h: 1040 }), true);
    const seq = state.calls.filter((c) => c[0] === 'ShowWindow' || c[0] === 'SetWindowPos');
    assert.deepEqual(seq, [['ShowWindow', 1006, 9], ['SetWindowPos', 1006, 0, 2560, 0, 960, 1040, 0x0004 | 0x0010]]);
});

test('place: the invisible resize borders are added so the visible frame lands on the rectangle', () => {
    const { koffi, state } = fakeDesktop();
    assert.equal(createWin32({ koffi }).place('1001', { x: 0, y: 0, w: 1280, h: 1400 }), true);
    // Window rect [100,50,1300,850], frame [107,50,1293,843]: 7 px left, 0 top, 7 right, 7 bottom.
    assert.deepEqual(state.calls.at(-1), ['SetWindowPos', 1001, 0, -7, 0, 1294, 1407, 0x0014]);
    assert.equal(createWin32({ koffi }).place('1001', { x: 0, y: 0, w: 0, h: 10 }), false, 'an empty rectangle is refused');
});

test('close: posts WM_CLOSE to the window, nothing forced', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.equal(w.close('1006'), true);
    assert.deepEqual(state.calls.at(-1), ['PostMessageW', 1006, 0x0010, 0, 0]);
    assert.equal(w.close('424242'), false, 'a window that has gone');
    assert.equal(w.close('not-a-window'), false);
    assert.ok(!state.calls.some((c) => /Terminate|Destroy|EndTask/.test(c[0])));
});

test('keys: media keys as one SendInput of extended key down and up; show desktop is the taskbar\'s minimise-all, never a key', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    const expect = { playPause: 0xB3, next: 0xB0, previous: 0xB1, volumeUp: 0xAF, volumeDown: 0xAE, volumeMute: 0xAD };
    for (const [name, vk] of Object.entries(expect)) {
        state.calls.length = 0;
        assert.equal(w.key(name), true, name);
        assert.equal(state.calls.length, 1, name);
        const [, n, size, buf] = state.calls[0];
        assert.equal(state.calls[0][0], 'SendInput', name);
        assert.deepEqual([n, size, buf.length], [2, 40, 80], name);
        assert.deepEqual(decodeInputs(n, size, buf), [
            { type: 'key', vk, scan: 0, flags: 0x0001, time: 0, extra: 0n },          // KEYEVENTF_EXTENDEDKEY
            { type: 'key', vk, scan: 0, flags: 0x0001 | 0x0002, time: 0, extra: 0n }, // ... | KEYEVENTF_KEYUP
        ], name);
    }
    state.calls.length = 0;
    assert.equal(w.key('showDesktop'), true);
    // I8: WM_COMMAND 419 posted to Shell_TrayWnd; no keybd_event, no SendInput (a game blocking the Windows key gets no "D")
    assert.deepEqual(state.calls, [['FindWindowW', 'Shell_TrayWnd', null], ['PostMessageW', 65552, 0x0111, 419, 0]]);
    assert.ok(!state.calls.some((c) => c[0] === 'keybd_event' || c[0] === 'SendInput'));
    state.calls.length = 0;
    assert.equal(w.key('format c'), false);
    assert.deepEqual(state.calls, []);
});

test('combo: refresh is F5 down and up only; newTab is Ctrl down, T down, T up, Ctrl up in one SendInput', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.equal(w.combo('refresh'), true);
    assert.equal(state.calls.length, 1);
    let [, n, size, buf] = state.calls[0];
    assert.deepEqual([state.calls[0][0], n, size, buf.length], ['SendInput', 2, 40, 80]);
    assert.deepEqual(decodeInputs(n, size, buf).map((r) => [r.type, r.vk, r.flags]), [['key', 0x74, 0], ['key', 0x74, 0x0002]]);
    state.calls.length = 0;
    assert.equal(w.combo('newTab'), true);
    assert.equal(state.calls.length, 1);
    [, n, size, buf] = state.calls[0];
    assert.equal(n, 4);
    assert.deepEqual(decodeInputs(n, size, buf).map((r) => [r.vk, r.flags]), [[0x11, 0], [0x54, 0], [0x54, 0x0002], [0x11, 0x0002]]);
});

test('combo: the eight tab keys and their exact key sequences', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    const UP = 0x0002, EXT = 0x0001;
    const seq = (mods, vk, ext) => [
        ...mods.map((m) => [m, 0]), [vk, ext], [vk, ext | UP], ...[...mods].reverse().map((m) => [m, UP]),
    ];
    const want = {
        newTab: seq([0x11], 0x54, 0),
        closeTab: seq([0x11], 0x57, 0),
        reopenTab: seq([0x11, 0x10], 0x54, 0),
        refresh: seq([], 0x74, 0),
        nextTab: seq([0x11], 0x22, EXT),
        previousTab: seq([0x11], 0x21, EXT),
        back: seq([0x12], 0x25, EXT),
        forward: seq([0x12], 0x27, EXT),
    };
    assert.deepEqual(Object.keys(COMBOS).sort(), Object.keys(want).sort());
    for (const [name, keys] of Object.entries(want)) {
        state.calls.length = 0;
        assert.equal(w.combo(name), true, name);
        const [, n, size, buf] = state.calls[0];
        assert.deepEqual(decodeInputs(n, size, buf).map((r) => [r.vk, r.flags]), keys, name);
        assert.ok(decodeInputs(n, size, buf).every((r) => r.type === 'key'), name);
    }
});

test('combo: any other name sends nothing; a partial SendInput count is false', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    for (const bad of ['nope', 'playPause', 'showDesktop', '', undefined, null, 'toString', '__proto__', 'constructor']) {
        assert.equal(w.combo(bad), false, String(bad));
    }
    assert.deepEqual(state.calls, []);
    state.sendInputResult = 3;     // 3 of 4 records taken
    assert.equal(w.combo('newTab'), false);
    state.sendInputResult = 0;
    assert.equal(w.combo('refresh'), false);
    state.sendInputResult = null;
    assert.equal(w.combo('refresh'), true);
    assert.ok(!state.calls.some((c) => c[0] === 'keybd_event'));
});

test('final fix 7: keysHeld() is true while Shift, Ctrl, Alt or a Windows key is down; combo then sends nothing', () => {
    for (const vk of [0x10, 0x11, 0x12, 0x5B, 0x5C]) {
        const { koffi, state } = fakeDesktop({ held: [vk] });
        const w = createWin32({ koffi });
        assert.equal(w.keysHeld(), true, vk.toString(16));
        assert.equal(w.combo('closeTab'), false, `held ${vk.toString(16)}: not sent`);
        assert.equal(sendInputs(state).length, 0, 'no SendInput while a key is held');
    }
    const { koffi, state } = fakeDesktop({ held: [0x41] });   // an ordinary letter is not a modifier
    const w = createWin32({ koffi });
    assert.equal(w.keysHeld(), false);
    assert.equal(w.combo('closeTab'), true);
    assert.equal(sendInputs(state).length, 1);
    assert.match(state.decls.find((d) => /GetAsyncKeyState/.test(d)), /^int16_t __stdcall GetAsyncKeyState\(int \w+\)$/);
});

test('final fix 8: a SendInput that takes part of a combo is followed by key-ups for the key and every modifier', () => {
    const UP = 0x0002, EXT = 0x0001;
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    state.sendInputResult = 2;     // Ctrl+Shift down taken, the rest not: Ctrl and Shift would stay held
    assert.equal(w.combo('reopenTab'), false);
    let calls = sendInputs(state);
    assert.equal(calls.length, 2, 'the combo, then the key-ups');
    let [, n, size, buf] = calls[1];
    assert.deepEqual(decodeInputs(n, size, buf).map((r) => [r.vk, r.flags]), [[0x54, UP], [0x11, UP], [0x10, UP]]);
    // an extended key keeps its flag on the key-up
    state.calls.length = 0;
    state.sendInputResult = 1;
    assert.equal(w.combo('back'), false);
    calls = sendInputs(state);
    [, n, size, buf] = calls[1];
    assert.deepEqual(decodeInputs(n, size, buf).map((r) => [r.vk, r.flags]), [[0x25, EXT | UP], [0x12, UP]]);
    // nothing taken: nothing is held, no key-ups; everything taken: no key-ups either
    state.calls.length = 0;
    state.sendInputResult = 0;
    assert.equal(w.combo('newTab'), false);
    assert.equal(sendInputs(state).length, 1);
    state.calls.length = 0;
    state.sendInputResult = null;
    assert.equal(w.combo('newTab'), true);
    assert.equal(sendInputs(state).length, 1);
});

test('real Windows (read-only): lists windows and monitors', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
    const w = createWin32();
    const list = w.windows();
    assert.ok(Array.isArray(list));
    const mons = w.monitors();
    assert.ok(mons.length >= 1);
    assert.equal(mons.filter((m) => m.primary).length, 1);
    for (const x of list) {
        assert.match(x.id, /^\d+$/);
        assert.ok(x.title.length > 0);
        assert.equal(x.process, x.process.toLowerCase());
        assert.ok(mons.some((m) => m.id === x.monitor), `monitor of ${x.id}`);
        const cls = w.className(x.id);      // read-only (GetClassNameW); null only if the window went meanwhile
        assert.ok(cls === null || (typeof cls === 'string' && cls.length > 0 && cls.length <= 256), `class of ${x.id}`);
    }
    const fg = w.foreground();
    assert.ok(fg === null || /^\d+$/.test(fg));
});

test('I8: show desktop without a taskbar window answers false and sends nothing else', () => {
    const { koffi, state } = fakeDesktop({ tray: 0 });
    const w = createWin32({ koffi });
    assert.equal(w.key('showDesktop'), false);
    assert.deepEqual(state.calls, [['FindWindowW', 'Shell_TrayWnd', null]]);
});

// ---- cleanup wave, batch C ----------------------------------------------------------------------------------------
test('C2: every Win32 BOOL is declared int (4 bytes), never koffi bool (1 byte); OpenProcess inherit too', async () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    assert.deepEqual(w.windows().map((x) => x.id), ['1001', '1006', '1007'], 'callbacks answer numbers; OpenProcess gets a number');
    w.monitors(); await w.focus('1006'); w.key('next'); w.className('1001');
    assert.ok(state.decls.length > 10);
    for (const d of [...state.decls, ...state.protos]) assert.doesNotMatch(d, /\bbool\b/, d);
    assert.match(state.decls.find((d) => /OpenProcess/.test(d)), /\(uint32_t \w+, int \w+, uint32_t \w+\)/);
});

test('C3: a DLL that fails to load can be retried', () => {
    const { koffi, state } = fakeDesktop({ failLoad: { 'dwmapi.dll': 1 } });
    const w = createWin32({ koffi });
    assert.throws(() => w.windows(), /dwmapi/);
    assert.deepEqual(w.windows().map((x) => x.id), ['1001', '1006', '1007'], 'the second call binds');
    assert.equal(createWin32({ koffi }).foreground(), '1001', 'and a new object on the same koffi reuses it');
    const n = state.loads.length;
    w.monitors();
    assert.equal(state.loads.length, n, 'bound once it worked');
});

test('C3: a declaration that fails after the callback types exist can be retried (no duplicate type name)', () => {
    const { koffi, state } = fakeDesktop({ failFunc: { DwmGetWindowAttribute: 1 } });
    const w = createWin32({ koffi });
    assert.throws(() => w.windows(), /DwmGetWindowAttribute/);
    assert.equal(state.protos.size, 2, 'the callback types were declared before the failure');
    assert.deepEqual(w.windows().map((x) => x.id), ['1001', '1006', '1007'], 'the second call binds');
    assert.equal(createWin32({ koffi }).foreground(), '1001');
});

test('C3: a failing first load leaves nothing half-bound', () => {
    const { koffi, state } = fakeDesktop({ failLoad: { 'user32.dll': 2 } });
    const w = createWin32({ koffi });
    assert.throws(() => w.foreground(), /user32/);
    assert.throws(() => w.foreground(), /user32/);
    assert.equal(w.foreground(), '1001');
    assert.equal(state.protos.size, 2);
});

test('C4: key answers what SendInput did (both events, or false)', () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi });
    state.sendInputResult = 0;     // input blocked (e.g. another desktop)
    assert.equal(w.key('playPause'), false);
    state.sendInputResult = 1;     // only the key-down went in
    assert.equal(w.key('playPause'), false);
    state.sendInputResult = null;
    assert.equal(w.key('playPause'), true);
    assert.ok(!state.calls.some((c) => c[0] === 'keybd_event'), 'no keybd_event (it cannot report anything)');
    assert.ok(!state.decls.some((d) => /keybd_event/.test(d)));
});

test('C4: focus checks SendInput: when the input is refused nothing else is tried', async () => {
    const { koffi, state } = fakeDesktop();
    state.sendInputResult = 0;
    assert.equal(await createWin32({ koffi }).focus('1007'), false);
    assert.equal(state.foreground, 1001);
    assert.deepEqual(state.calls.filter((c) => ['ShowWindow', 'SetForegroundWindow'].includes(c[0])), [], 'the minimised window was not restored either');
});

test('C5: window ids are compared as numbers (a leading zero is the same window)', async () => {
    const { koffi, state } = fakeDesktop();
    const w = createWin32({ koffi, sleep: noSleep });
    assert.equal(await w.focus('01006'), true);
    assert.equal(state.foreground, 1006);
    state.focusPolicy = 'refuse';
    assert.equal(await w.focus('0001001'), false, 'still honest: 1006 stays in front');
    // All zeros is no window, and neither is a number past a 64-bit handle.
    state.calls.length = 0;
    assert.equal(w.close('00'), false);
    assert.equal(w.close('99999999999999999999'), false);
    assert.equal(w.show('000', 'minimise'), false);
    assert.equal(w.className('0'), null);
    assert.deepEqual(state.calls.filter((c) => ['PostMessageW', 'ShowWindow', 'GetClassNameW'].includes(c[0])), []);
});

test('C6: the INPUT layout is for 64-bit Windows; anything else is refused clearly before loading', async () => {
    for (const arch of ['x64', 'arm64']) {
        const { koffi, state } = fakeDesktop();
        assert.equal(await createWin32({ koffi, arch }).focus('1006'), true, arch);
        const [, n, size, buf] = sendInputs(state)[0];
        assert.deepEqual([n, size, buf.length], [1, 40, 40], arch);
    }
    for (const arch of ['ia32', 'arm', 'mips']) {
        const { koffi, state } = fakeDesktop();
        const w = createWin32({ koffi, arch });
        for (const call of [() => w.windows(), () => w.key('next'), () => w.className('1001'), () => w.className('nope')]) {
            assert.throws(call, (e) => /64-bit Windows/.test(e.message) && e.message.includes(arch), arch);
        }
        await assert.rejects(() => w.focus('1006'), (e) => /64-bit Windows/.test(e.message) && e.message.includes(arch), arch);
        assert.deepEqual(state.loads, [], `${arch}: nothing loaded`);
        assert.deepEqual(state.calls, [], `${arch}: nothing sent`);
    }
});

test('exePath: the full path of the window\'s program, or \'\'; the process is closed again and windows() never carries a path', () => {
    const { state, koffi } = fakeDesktop();
    const w = createWin32({ koffi, arch: 'x64' });
    assert.equal(w.exePath('1001'), 'C:\\Program Files\\Google\\Chrome\\Application\\CHROME.EXE');
    assert.equal(w.exePath('01001'), w.exePath('1001'), 'ids are numbers');
    for (const none of ['424242', 'nope', '0', null, 1001]) assert.equal(w.exePath(none), '', String(none));
    assert.equal(w.exePath('1005'), '', 'Windows will not say');
    assert.equal(state.openHandles, 0);
    assert.ok(w.windows().every((x) => !JSON.stringify(x).includes(':\\')), 'names only');
});

test('className: the window class, or null (gone / no class / not a window id)', () => {
    const { koffi, state } = fakeDesktop({
        windows: [
            { h: 31, title: 'Downloads', pid: 20, rect: [0, 0, 800, 600], cls: 'CabinetWClass' },
            { h: 32, title: 'Program Manager', pid: 20, rect: [0, 0, 2560, 1440], cls: 'Progman' },
            { h: 33, title: 'Odd', pid: 20, rect: [0, 0, 10, 10] },
        ],
        hung: [32],
    });
    const w = createWin32({ koffi });
    assert.equal(w.className('31'), 'CabinetWClass');
    assert.equal(w.className('32'), 'Progman', 'read-only: a hung window still has its class');
    assert.equal(w.className('33'), null);
    assert.equal(w.className('424242'), null, 'a window that has gone');
    assert.equal(w.className('nope'), null);
    assert.equal(w.className(31), null, 'ids are strings');
    assert.ok(state.calls.filter((c) => c[0] === 'GetClassNameW').every((c) => c[2] === 257), 'room for the longest class name (256) and its NUL');
    assert.ok(!state.calls.some((c) => ['ShowWindow', 'SetWindowPos', 'PostMessageW', 'SetForegroundWindow', 'SendInput'].includes(c[0])));
});

// C7: m-0 at 100 % with 7 px borders, m-1 at 150 % (borders 11 px). The app rescales itself on arrival (WM_DPICHANGED).
const dpiDesktop = (win) => fakeDesktop({
    windows: [{ h: 61, title: 'Notes', pid: 10, rect: [100, 100, 914, 707], frame: [107, 100, 907, 700], border: 7, ...win }],
    monitors: [
        { h: 501, monitor: [0, 0, 2560, 1440], work: [0, 0, 2560, 1400], primary: true, scale: 1 },
        { h: 502, monitor: [2560, 0, 4480, 1080], work: [2560, 0, 4480, 1040], primary: false, scale: 1.5 },
    ],
});
const placed = (state) => state.calls.filter((c) => c[0] === 'SetWindowPos');

test('C7: a move to a monitor with another DPI is re-read and corrected once, so the frame lands on the rectangle', () => {
    const { koffi, state } = dpiDesktop();
    const w = createWin32({ koffi });
    const target = { x: 2600, y: 50, w: 800, h: 600 };
    assert.equal(w.place('61', target), true);
    assert.equal(placed(state).length, 2, 'one correction');
    assert.deepEqual(w.windows()[0].rect, target);
    assert.equal(w.windows()[0].monitor, 'm-1');
});

test('C7: no correction on the same monitor, nor when the cross-monitor move already landed', () => {
    const same = dpiDesktop();
    assert.equal(createWin32({ koffi: same.koffi }).place('61', { x: 300, y: 200, w: 800, h: 600 }), true);
    assert.equal(placed(same.state).length, 1);
    assert.deepEqual(createWin32({ koffi: same.koffi }).windows()[0].rect, { x: 300, y: 200, w: 800, h: 600 });
    // Same DPI on both monitors: lands first time, re-read only.
    const flat = dpiDesktop();
    flat.state.monitors[1].scale = 1;
    assert.equal(createWin32({ koffi: flat.koffi }).place('61', { x: 2600, y: 50, w: 800, h: 600 }), true);
    assert.equal(placed(flat.state).length, 1);
});

test('C7: a window that cannot take the size is corrected once at most (no loop) and the move still counts', () => {
    const { koffi, state } = dpiDesktop({ minW: 1500 });
    assert.equal(createWin32({ koffi }).place('61', { x: 2600, y: 50, w: 800, h: 600 }), true);
    assert.equal(placed(state).length, 2);
});

// ---- K3: the foreground check is polled ---------------------------------------------------------------------------
const noSleep = async () => {};

test('K3: foreground NULL for 2 polls, then the target: focus is true', async () => {
    const { koffi, state } = fakeDesktop();
    // SetForegroundWindow lands, but GetForegroundWindow reads NULL mid-switch (observed live, 4/4).
    koffi_foreground_null_then_target(state, 1006, 2);
    const slept = [];
    const w = createWin32({ koffi, sleep: async (ms) => { slept.push(ms); } });
    assert.equal(await w.focus('1006'), true);
    assert.equal(slept.length, 2, 'two polls waited, no more');
    assert.equal(state.calls.filter((c) => c[0] === 'keybd_event').length, 0);
    assert.equal(state.calls.filter((c) => c[0] === 'SendInput').length, 1, 'one zero-distance mouse move only');
});

test('K3: another window all through the wait: false after the cap (about 200 ms)', async () => {
    const { koffi, state } = fakeDesktop({ focusPolicy: 'lie' });
    let total = 0;
    const w = createWin32({ koffi, sleep: async (ms) => { total += ms; } });
    assert.equal(await w.focus('1006'), false);
    assert.ok(total >= FOCUS_WAIT_MS && total < FOCUS_WAIT_MS + FOCUS_POLL_MS, `waited ${total} ms`);
    assert.equal(state.foreground, 1001);
});

test('K3: the target already in front: true with no wait', async () => {
    const { koffi } = fakeDesktop();
    let slept = 0;
    const w = createWin32({ koffi, sleep: async () => { slept += 1; } });
    assert.equal(await w.focus('1006'), true);
    assert.equal(slept, 0);
});

function koffi_foreground_null_then_target(state, target, nulls) {
    // The foreground only changes once SetForegroundWindow has been called (the fake assigns it there); then the first
    // `nulls` reads give NULL (mid-switch), after that the target.
    let switched = false;
    let left = nulls;
    const before = state.foreground;
    Object.defineProperty(state, 'foreground', {
        configurable: true,
        get() {
            if (!switched) return before;
            if (left > 0) { left -= 1; return 0; }
            return target;
        },
        set() { switched = true; },
    });
}
