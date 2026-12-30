'use strict';
/*
 * PC voice commands (0.2.31): windows, monitors and keys through user32 (koffi). Windows only; no admin needed.
 *
 *   const w = createWin32({ koffi?, arch? })   the DLLs are loaded on the first call, once per koffi instance; a load
 *                   that fails part-way leaves nothing bound, so the next call tries again (C3). 64-bit Windows only
 *                   (arch = process.arch: x64 or arm64, where INPUT is 40 bytes and GetWindowLongPtrW exists); anything
 *                   else throws a clear error on the first call, before any DLL is loaded (C6). Every Win32 BOOL is
 *                   declared int (4 bytes), never koffi's 1-byte bool (C2).
 *     windows()   → [{ id, title, process, z, monitor, rect, state }]
 *                   id: the HWND as a decimal string; only visible, titled, non-tool-window, uncloaked top-level
 *                   windows; process: exe basename, lower-case ('' when Windows will not say); z: 0 = top of the
 *                   z-order (EnumWindows order); monitor: 'm-<index>' of monitors(); rect: the visible frame;
 *                   state: 'normal' | 'minimised' | 'maximised'
 *     foreground() → id | null
 *     show(id, 'minimise'|'maximise'|'restore') → true when the window is in that state afterwards; restoring a
 *                   minimised window counts when it is no longer minimised (one that was maximised comes back maximised)
 *     place(id, rect) → restores a maximised/minimised window (twice for minimised-from-maximised; false if it stays
 *                   so), then SetWindowPos (no z-order change, no activation);
 *                   the invisible resize borders are added so the visible frame lands on rect. When the window ended up
 *                   on another monitor (whose DPI may differ: the app rescales itself and its borders change width),
 *                   the frame is read again and, if any edge is more than EDGE_SLACK px off, set once more with the
 *                   new borders (C7). Once: never a loop; a window that cannot take the size still counts as placed.
 *     focus(id)   → a zero-distance mouse move (SendInput; never a key: a lone Alt opens menus and reaches games),
 *                   SetForegroundWindow; true only when GetForegroundWindow() is that window afterwards (Windows may
 *                   refuse: never assumed). No AllowSetForegroundWindow (C1: it would widen foreground rights for every
 *                   process). When SendInput takes nothing the answer is false and nothing else is tried, not even
 *                   restoring a minimised window (C4). The documented cause of a 0 is input blocked by another thread
 *                   (BlockInput); a locked or secure desktop has been seen to do the same, but that is not documented.
 *                   UIPI blocking (an elevated window in front) does not show in the return value at all, so the
 *                   foreground check stays the honest answer.
 *     close(id)   → PostMessageW(WM_CLOSE): the app's own close, never forced
 *     exePath(id) → the full path of the window's program, or '' (gone, no id, Windows will not say). For telling apart two
 *                   programs whose files have the same name (Opera and Opera GX); never logged and never in windows().
 *     className(id) → the window class (GetClassNameW, at most 256 chars), or null for a window that has gone / no id.
 *                   Read-only, so a hung window still answers. (For batch G9: folder windows are 'CabinetWClass'.)
 *     monitors()  → [{ id: 'm-<index>', name, work, primary }] in EnumDisplayMonitors order; with 2 or 3 screens side
 *                   by side they are named 'left screen' / 'middle screen' / 'right screen', otherwise 'screen <n>'
 *     key(name)   → playPause, next, previous, volumeUp, volumeDown, volumeMute (media keys: one SendInput of the
 *                   extended key down and up; true only when SendInput took both, C4). It can still be true for keys
 *                   that never arrive: when an elevated window is in front, UIPI drops the input silently and SendInput
 *                   still counts it as taken (UIPI does not show in its return value). showDesktop is no key at
 *                   all: WM_COMMAND 419 ("minimise all") posted to the taskbar (FindWindowW('Shell_TrayWnd')), so a
 *                   game that blocks the Windows key never gets a stray "D" (final review I8); false without a taskbar
 *   combo(name) -> the eight browser tab keys, one SendInput each (modifiers down, key down, key up, modifiers up in
 *                   reverse; true only when SendInput took every record, C4): newTab Ctrl+T, closeTab Ctrl+W, reopenTab
 *                   Ctrl+Shift+T, refresh F5, nextTab Ctrl+PageDown, previousTab Ctrl+PageUp, back Alt+Left, forward
 *                   Alt+Right (arrows and PageUp/PageDown carry KEYEVENTF_EXTENDEDKEY). Any other name: false, nothing
 *                   sent. It goes to whatever window is in front, so the caller (web-browser.js) brings the browser to the
 *                   front and checks it first; like key(), UIPI can drop it silently while SendInput still counts it.
 *                   A modifier held by the person (keysHeld) would change the combo (Shift + Ctrl+W closes the window;
 *                   Alt+Shift switches the keyboard language): false, nothing sent. When SendInput takes some records
 *                   but not all, a modifier may be left down: key-ups for the key and every modifier of the combo are sent
 *                   at once (their answer ignored) and the answer is false.
 *   keysHeld() -> true while Shift, Ctrl, Alt or a Windows key is down (GetAsyncKeyState). web-browser.js asks it before
 *                   it moves the focus, so a held key refuses a tab command before anything changes.
 *   A window that has gone, or is not responding (IsHungAppWindow), is left alone: show/place/focus/close answer false,
 *   so Studio never waits on a hung window.
 *   Window ids are compared as numbers (C5): '01006' is window 1006; all zeros, or a number past a 64-bit handle, is none.
 *   windowKey(id) → that rule as a canonical id string, or null (exported: pc-run finds windows by it, G11).
 *
 * Pure helpers (Rect = { x, y, w, h }):
 *   snapRect(work, 'left'|'right'|'top'|'bottom')   the half of the work area on that side
 *   halfRect(work, which)                           the same as snapRect ("make Chrome half size" uses a side too)
 *   fullRect(work)                                  the whole work area
 *   moveRect(rect, from, to)                        the same relative place on another work area, size kept when it
 *                                                   fits (shrunk when not), clamped inside `to`
 *
 * Callbacks (EnumWindows, EnumDisplayMonitors) are koffi transient callbacks: they live only while that call runs, so
 * no callback slot is registered and none can leak. The callbacks only collect handles; all other calls run after.
 */
const path = require('node:path');

const SW = { minimise: 6, maximise: 3, restore: 9 };
const GWL_EXSTYLE = -20;
const WS_EX_TOOLWINDOW = 0x00000080;
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
const DWMWA_CLOAKED = 14;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const MONITOR_DEFAULTTONEAREST = 2;
const MONITORINFOF_PRIMARY = 1;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const WM_CLOSE = 0x0010;
const KEYEVENTF_EXTENDEDKEY = 0x0001;
const KEYEVENTF_KEYUP = 0x0002;
const INPUT_MOUSE = 0;
const INPUT_KEYBOARD = 1;
const MOUSEEVENTF_MOVE = 0x0001;
const CLASS_MAX = 256;      // the longest window class name Windows allows
const EDGE_SLACK = 2;       // px a placed frame may be off before the one DPI correction (C7)
const MAX_HANDLE = (1n << 63n) - 1n;   // intptr_t on 64-bit Windows
const WM_COMMAND = 0x0111;
const TRAY_MIN_ALL = 419;   // the taskbar's "minimise all windows" command (0x01A3)
const MEDIA_KEYS = { playPause: 0xB3, next: 0xB0, previous: 0xB1, volumeUp: 0xAF, volumeDown: 0xAE, volumeMute: 0xAD };
const VK_CONTROL = 0x11, VK_SHIFT = 0x10, VK_MENU = 0x12, VK_LWIN = 0x5B, VK_RWIN = 0x5C;
const HELD_KEYS = Object.freeze([VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]);   // keysHeld(): any of these down
const VK_PRIOR = 0x21, VK_NEXT = 0x22, VK_LEFT = 0x25, VK_RIGHT = 0x27, VK_F5 = 0x74;
// The browser tab keys (combo): modifiers, the key, and whether it is an extended key.
const COMBOS = Object.freeze({
    newTab: { mods: [VK_CONTROL], vk: 0x54, ext: false },
    closeTab: { mods: [VK_CONTROL], vk: 0x57, ext: false },
    reopenTab: { mods: [VK_CONTROL, VK_SHIFT], vk: 0x54, ext: false },
    refresh: { mods: [], vk: VK_F5, ext: false },
    nextTab: { mods: [VK_CONTROL], vk: VK_NEXT, ext: true },
    previousTab: { mods: [VK_CONTROL], vk: VK_PRIOR, ext: true },
    back: { mods: [VK_MENU], vk: VK_LEFT, ext: true },
    forward: { mods: [VK_MENU], vk: VK_RIGHT, ext: true },
});
const ID_RE = /^\d{1,20}$/;

/**
 * A window id as one canonical string (C5; pc-run compares with it too, G11): a decimal string, leading zeros allowed
 * ('01006' is '1006'). Anything else, all zeros, or a number past a 64-bit handle: null (no window).
 */
function windowKey(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return null;
    const h = BigInt(id);
    return h > 0n && h <= MAX_HANDLE ? String(h) : null;
}

// INPUT for SendInput (C6). On 64-bit Windows (x64 and arm64: LLP64, 8-byte pointers) it is a DWORD type, 4 bytes
// padding, then the union at 8; MOUSEINPUT (dx, dy, mouseData, dwFlags, time, pad, ULONG_PTR dwExtraInfo = 32 bytes) is
// the largest member, so sizeof(INPUT) = 40. In the union, MOUSEINPUT.dwFlags is at 12 and KEYBDINPUT is wVk at 0,
// wScan 2, dwFlags 4. 32-bit Windows (INPUT 28, union at 4) is refused instead: user32 has no GetWindowLongPtrW there,
// and Studio ships x64 only.
const INPUT_LAYOUTS = { x64: { size: 40, union: 8 }, arm64: { size: 40, union: 8 } };
const inputLayout = (arch) => (Object.prototype.hasOwnProperty.call(INPUT_LAYOUTS, arch) ? INPUT_LAYOUTS[arch] : null);

// ---- pure rectangles ----------------------------------------------------------------------------------------------
function snapRect(work, side) {
    const { x, y, w, h } = work;
    const lw = Math.floor(w / 2);
    const th = Math.floor(h / 2);
    switch (side) {
        case 'left': return { x, y, w: lw, h };
        case 'right': return { x: x + lw, y, w: w - lw, h };
        case 'top': return { x, y, w, h: th };
        case 'bottom': return { x, y: y + th, w, h: h - th };
        default: return null;
    }
}

const halfRect = (work, which) => snapRect(work, which);
const fullRect = (work) => ({ x: work.x, y: work.y, w: work.w, h: work.h });

function moveRect(rect, from, to) {
    const w = Math.min(rect.w, to.w);
    const h = Math.min(rect.h, to.h);
    const rx = from.w > 0 ? (rect.x - from.x) / from.w : 0;
    const ry = from.h > 0 ? (rect.y - from.y) / from.h : 0;
    const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
    return {
        x: clamp(to.x + Math.round(rx * to.w), to.x, to.x + to.w - w),
        y: clamp(to.y + Math.round(ry * to.h), to.y, to.y + to.h - h),
        w,
        h,
    };
}

// ---- the DLL binding ----------------------------------------------------------------------------------------------
// koffi.proto() names are global to a koffi instance (a second proto() of a name throws), so each callback type is
// made once per instance and kept even when a later step fails; the binding itself is stored only when every step
// worked (C3: all or nothing, so a failed first call can be retried).
const bindings = new WeakMap();
const protoMade = new WeakMap();      // koffi → Set of callback type names already declared
const PROTOS = {
    CfPcEnumWindowsProc: 'int __stdcall CfPcEnumWindowsProc(intptr_t hwnd, intptr_t lParam)',
    CfPcMonitorEnumProc: 'int __stdcall CfPcMonitorEnumProc(intptr_t hMonitor, intptr_t hdc, void *rect, intptr_t lParam)',
};

function bind(koffi) {
    if (bindings.has(koffi)) return bindings.get(koffi);
    if (!protoMade.has(koffi)) protoMade.set(koffi, new Set());
    const made = protoMade.get(koffi);
    for (const [name, def] of Object.entries(PROTOS)) {
        if (made.has(name)) continue;
        koffi.proto(def);
        made.add(name);
    }
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const dwmapi = koffi.load('dwmapi.dll');
    const u = (p) => user32.func(p);
    // BOOL is a 4-byte int: declared int everywhere (koffi's bool is 1 byte).
    const api = {
        EnumWindows: u('int __stdcall EnumWindows(CfPcEnumWindowsProc *cb, intptr_t lParam)'),
        IsWindow: u('int __stdcall IsWindow(intptr_t hwnd)'),
        IsWindowVisible: u('int __stdcall IsWindowVisible(intptr_t hwnd)'),
        GetWindowTextLengthW: u('int __stdcall GetWindowTextLengthW(intptr_t hwnd)'),
        GetWindowTextW: u('int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ void *buf, int maxCount)'),
        GetWindowLongPtrW: u('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)'),
        GetWindowThreadProcessId: u('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ void *pid)'),
        MonitorFromWindow: u('intptr_t __stdcall MonitorFromWindow(intptr_t hwnd, uint32_t flags)'),
        EnumDisplayMonitors: u('int __stdcall EnumDisplayMonitors(intptr_t hdc, void *clip, CfPcMonitorEnumProc *cb, intptr_t lParam)'),
        GetMonitorInfoW: u('int __stdcall GetMonitorInfoW(intptr_t hMonitor, _Inout_ void *info)'),
        GetWindowRect: u('int __stdcall GetWindowRect(intptr_t hwnd, _Out_ void *rect)'),
        IsZoomed: u('int __stdcall IsZoomed(intptr_t hwnd)'),
        IsIconic: u('int __stdcall IsIconic(intptr_t hwnd)'),
        IsHungAppWindow: u('int __stdcall IsHungAppWindow(intptr_t hwnd)'),
        ShowWindow: u('int __stdcall ShowWindow(intptr_t hwnd, int cmd)'),
        SetWindowPos: u('int __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
        SendInput: u('uint32_t __stdcall SendInput(uint32_t count, void *inputs, int size)'),
        SetForegroundWindow: u('int __stdcall SetForegroundWindow(intptr_t hwnd)'),
        GetForegroundWindow: u('intptr_t __stdcall GetForegroundWindow()'),
        GetAsyncKeyState: u('int16_t __stdcall GetAsyncKeyState(int vKey)'),
        PostMessageW: u('int __stdcall PostMessageW(intptr_t hwnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)'),
        FindWindowW: u('intptr_t __stdcall FindWindowW(const char16_t *cls, const char16_t *name)'),
        GetClassNameW: u('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ void *buf, int maxCount)'),
        OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
        QueryFullProcessImageNameW: kernel32.func('int __stdcall QueryFullProcessImageNameW(intptr_t hProcess, uint32_t flags, _Out_ void *buf, _Inout_ void *size)'),
        CloseHandle: kernel32.func('int __stdcall CloseHandle(intptr_t h)'),
        DwmGetWindowAttribute: dwmapi.func('int32_t __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32_t attr, _Out_ void *value, uint32_t size)'),
    };
    bindings.set(koffi, api);
    return api;
}

// ---- the win32 object ---------------------------------------------------------------------------------------------
// K3: SetForegroundWindow returns before the switch lands; GetForegroundWindow reads NULL mid-switch (seen 4/4 live, the
// window was in front within 20 ms). So the check is polled: FOCUS_POLL_MS apart, at most FOCUS_WAIT_MS in all.
const FOCUS_POLL_MS = 15;
const FOCUS_WAIT_MS = 200;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createWin32({ koffi = null, arch = process.arch, sleep = realSleep, focusPollMs = FOCUS_POLL_MS, focusWaitMs = FOCUS_WAIT_MS } = {}) {
    const layout = inputLayout(arch);
    let api = null;
    const lib = () => {
        if (!layout) throw new Error(`PC control needs 64-bit Windows (x64 or arm64); this Studio runs as ${arch}`);
        if (!api) api = bind(koffi || require('koffi'));
        return api;
    };

    const readRect = (buf, off = 0) => {
        const l = buf.readInt32LE(off), t = buf.readInt32LE(off + 4), r = buf.readInt32LE(off + 8), b = buf.readInt32LE(off + 12);
        return { x: l, y: t, w: r - l, h: b - t };
    };
    // A window id from the outside: a decimal string (leading zeros allowed: compared as a number, C5). Anything else,
    // zero, or past a 64-bit handle is no window.
    const handle = (id) => { const k = windowKey(id); return k === null ? null : BigInt(k); };
    const idOf = (h) => (h && String(h) !== '0' ? String(BigInt(h)) : null);

    function title(a, h) {
        const n = a.GetWindowTextLengthW(h);
        if (!(n > 0)) return '';
        const buf = Buffer.alloc((n + 2) * 2);
        const got = a.GetWindowTextW(h, buf, n + 2);
        return got > 0 ? buf.toString('utf16le', 0, got * 2) : '';
    }

    function cloaked(a, h) {
        const buf = Buffer.alloc(4);
        return a.DwmGetWindowAttribute(h, DWMWA_CLOAKED, buf, 4) === 0 && buf.readUInt32LE(0) !== 0;
    }

    function programPath(a, pid) {
        if (!pid) return '';
        const hp = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if (!hp) return '';
        try {
            const buf = Buffer.alloc(2048);
            const size = Buffer.alloc(4);
            size.writeUInt32LE(1024, 0);
            if (!a.QueryFullProcessImageNameW(hp, 0, buf, size)) return '';
            return buf.toString('utf16le', 0, size.readUInt32LE(0) * 2);
        } finally {
            a.CloseHandle(hp);
        }
    }

    function pidOf(a, h) {
        const buf = Buffer.alloc(4);
        return a.GetWindowThreadProcessId(h, buf) ? buf.readUInt32LE(0) : 0;
    }

    function windowRect(a, h) {
        const buf = Buffer.alloc(16);
        return a.GetWindowRect(h, buf) ? readRect(buf) : null;
    }

    // The visible frame: the window rectangle without the invisible resize borders of Windows 10/11.
    function frameRect(a, h) {
        const buf = Buffer.alloc(16);
        return a.DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, buf, 16) === 0 ? readRect(buf) : windowRect(a, h);
    }

    function monitorList(a) {
        const handles = [];
        a.EnumDisplayMonitors(0, null, (hm) => { handles.push(hm); return 1; }, 0);
        const out = [];
        handles.forEach((hm, i) => {
            const buf = Buffer.alloc(40);
            buf.writeUInt32LE(40, 0);
            if (!a.GetMonitorInfoW(hm, buf)) return;
            out.push({ h: String(hm), id: `m-${i}`, work: readRect(buf, 20), full: readRect(buf, 4), primary: (buf.readUInt32LE(36) & MONITORINFOF_PRIMARY) !== 0 });
        });
        // Names: side by side (2 or 3 screens with different left edges) by position, otherwise by number.
        const xs = new Set(out.map((m) => m.full.x));
        if ((out.length === 2 || out.length === 3) && xs.size === out.length) {
            const order = [...out].sort((p, q) => p.full.x - q.full.x);
            const names = out.length === 2 ? ['left screen', 'right screen'] : ['left screen', 'middle screen', 'right screen'];
            order.forEach((m, i) => { m.name = names[i]; });
        } else {
            out.forEach((m, i) => { m.name = `screen ${i + 1}`; });
        }
        return out;
    }

    function windows() {
        const a = lib();
        const handles = [];
        a.EnumWindows((h) => { handles.push(h); return 1; }, 0);
        const mons = monitorList(a);
        const monId = new Map(mons.map((m) => [m.h, m.id]));
        const names = new Map();       // pid → process name, once per call
        const out = [];
        for (const h of handles) {
            if (!a.IsWindowVisible(h)) continue;
            const t = title(a, h);
            if (!t) continue;
            if (Number(a.GetWindowLongPtrW(h, GWL_EXSTYLE)) & WS_EX_TOOLWINDOW) continue;
            if (cloaked(a, h)) continue;
            const pid = pidOf(a, h);
            if (!names.has(pid)) names.set(pid, path.win32.basename(programPath(a, pid)).toLowerCase());
            const state = a.IsIconic(h) ? 'minimised' : (a.IsZoomed(h) ? 'maximised' : 'normal');
            out.push({
                id: String(h),
                title: t,
                process: names.get(pid),
                z: out.length,
                monitor: monId.get(String(a.MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST))) || null,
                rect: frameRect(a, h),
                state,
            });
        }
        return out;
    }

    function monitors() {
        return monitorList(lib()).map(({ id, name, work, primary }) => ({ id, name, work, primary }));
    }

    function foreground() {
        return idOf(lib().GetForegroundWindow());
    }

    // A window we may act on: it exists and is answering messages.
    function usable(a, id) {
        const h = handle(id);
        if (h === null || !a.IsWindow(h) || a.IsHungAppWindow(h)) return null;
        return h;
    }

    function show(id, how) {
        const a = lib();
        const cmd = SW[how];
        if (!cmd) return false;
        const h = usable(a, id);
        if (h === null) return false;
        const wasIconic = !!a.IsIconic(h);
        a.ShowWindow(h, cmd);
        if (how === 'minimise') return !!a.IsIconic(h);
        if (how === 'maximise') return !!a.IsZoomed(h);
        // From minimised, Windows brings a window back as it was (maximised if it was): not minimised is restored.
        return wasIconic ? !a.IsIconic(h) : !a.IsIconic(h) && !a.IsZoomed(h);
    }

    function place(id, rect) {
        const a = lib();
        if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w < 1 || rect.h < 1) return false;
        const h = usable(a, id);
        if (h === null) return false;
        // A minimised window that was maximised comes back maximised from the first restore: restore at most twice.
        for (let i = 0; i < 2 && (a.IsIconic(h) || a.IsZoomed(h)); i++) a.ShowWindow(h, SW.restore);
        if (a.IsIconic(h) || a.IsZoomed(h)) return false;
        const want = { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h) };
        // Margins between the window rectangle and its visible frame (the invisible resize borders), as they are now.
        const setFrame = () => {
            const win = windowRect(a, h);
            const frame = frameRect(a, h);
            const m = win && frame
                ? { l: frame.x - win.x, t: frame.y - win.y, r: (win.x + win.w) - (frame.x + frame.w), b: (win.y + win.h) - (frame.y + frame.h) }
                : { l: 0, t: 0, r: 0, b: 0 };
            return !!a.SetWindowPos(h, 0, want.x - m.l, want.y - m.t, want.w + m.l + m.r, want.h + m.t + m.b, SWP_NOZORDER | SWP_NOACTIVATE);
        };
        const monBefore = String(a.MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST));
        if (!setFrame()) return false;
        // C7: on another monitor the DPI may differ: the app rescales itself (WM_DPICHANGED) and its borders change.
        // Read the frame again and correct once with the new borders; never a loop.
        if (String(a.MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST)) !== monBefore) {
            const got = frameRect(a, h);
            if (got && offBy(got, want) > EDGE_SLACK) setFrame();
        }
        return true;
    }

    const offBy = (r, want) => Math.max(
        Math.abs(r.x - want.x), Math.abs(r.y - want.y),
        Math.abs((r.x + r.w) - (want.x + want.w)), Math.abs((r.y + r.h) - (want.y + want.h)));

    // INPUT records for SendInput, in the layout of this architecture (C6); all fields not written are zero.
    function inputs(list) {
        const buf = Buffer.alloc(layout.size * list.length);
        list.forEach((x, i) => {
            const o = i * layout.size;
            const u = o + layout.union;
            if (x.mouse) {
                buf.writeUInt32LE(INPUT_MOUSE, o);
                buf.writeUInt32LE(x.flags, u + 12);          // MOUSEINPUT.dwFlags (dx, dy, mouseData stay 0)
            } else {
                buf.writeUInt32LE(INPUT_KEYBOARD, o);
                buf.writeUInt16LE(x.vk, u);                  // KEYBDINPUT.wVk
                buf.writeUInt32LE(x.flags, u + 4);           // KEYBDINPUT.dwFlags
            }
        });
        return buf;
    }
    const sendCount = (a, list) => Number(a.SendInput(list.length, inputs(list), layout.size));
    const send = (a, list) => sendCount(a, list) === list.length;

    async function focus(id) {
        const a = lib();
        const h = usable(a, id);
        if (h === null) return false;
        // Windows lets the process that sent the last input take the foreground. A zero-distance mouse move is input
        // nothing reacts to (a lone Alt would open menus or key tips, and reach a game as a real key). Input that is not
        // taken means no focus, and nothing else is tried (C4). Documented cause of a 0: input blocked by another thread
        // (BlockInput); a locked or secure desktop has been seen to do it too (observed, not documented).
        if (!send(a, [{ mouse: true, flags: MOUSEEVENTF_MOVE }])) return false;
        if (a.IsIconic(h)) a.ShowWindow(h, SW.restore);
        a.SetForegroundWindow(h);
        // Review Focus 2: Windows may keep another window in front. Report what happened, never assume (C5: as numbers).
        // K3: the answer is read until it is the window or the wait is used up (a NULL mid-switch is not a refusal yet).
        const want = String(h);
        if (idOf(a.GetForegroundWindow()) === want) return true;
        for (let waited = 0; waited < focusWaitMs; waited += focusPollMs) {
            await sleep(focusPollMs);
            if (idOf(a.GetForegroundWindow()) === want) return true;
        }
        return false;
    }

    function close(id) {
        const a = lib();
        const h = handle(id);
        if (h === null || !a.IsWindow(h)) return false;
        return !!a.PostMessageW(h, WM_CLOSE, 0, 0);
    }

    function exePath(id) {
        const a = lib();
        const h = handle(id);
        return h === null ? '' : programPath(a, pidOf(a, h));
    }

    function className(id) {
        const a = lib();
        const h = handle(id);
        if (h === null || !a.IsWindow(h)) return null;
        const buf = Buffer.alloc((CLASS_MAX + 1) * 2);
        const got = a.GetClassNameW(h, buf, CLASS_MAX + 1);
        return got > 0 ? buf.toString('utf16le', 0, got * 2) : null;
    }

    function key(name) {
        if (name !== 'showDesktop' && !Object.prototype.hasOwnProperty.call(MEDIA_KEYS, name)) return false;
        const a = lib();
        if (name === 'showDesktop') {
            // no Win+D: the taskbar's own "minimise all" command, posted (no key reaches the game in front)
            const tray = a.FindWindowW('Shell_TrayWnd', null);
            if (!tray || String(tray) === '0') return false;
            return !!a.PostMessageW(tray, WM_COMMAND, TRAY_MIN_ALL, 0);
        }
        const vk = MEDIA_KEYS[name];
        // C4: one SendInput of down and up, so the answer says whether Windows took them (keybd_event cannot say).
        return send(a, [{ vk, flags: KEYEVENTF_EXTENDEDKEY }, { vk, flags: KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP }]);
    }

    // GetAsyncKeyState answers a SHORT whose high bit is set while the key is down
    const held = (a) => HELD_KEYS.some((vk) => (Number(a.GetAsyncKeyState(vk)) & 0x8000) !== 0);
    function keysHeld() {
        return held(lib());
    }

    function combo(name) {
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(COMBOS, name)) return false;
        const a = lib();
        if (held(a)) return false;   // a held modifier would make it another combo: nothing sent
        const { mods, vk, ext } = COMBOS[name];
        const e = ext ? KEYEVENTF_EXTENDEDKEY : 0;
        const list = [
            ...mods.map((m) => ({ vk: m, flags: 0 })),
            { vk, flags: e }, { vk, flags: e | KEYEVENTF_KEYUP },
            ...[...mods].reverse().map((m) => ({ vk: m, flags: KEYEVENTF_KEYUP })),
        ];
        const taken = sendCount(a, list);
        if (taken === list.length) return true;
        // part taken: a modifier (or the key) may be down now; release them all, whatever Windows answers
        if (taken > 0) sendCount(a, [{ vk, flags: e | KEYEVENTF_KEYUP }, ...mods.map((m) => ({ vk: m, flags: KEYEVENTF_KEYUP }))]);
        return false;
    }

    return { windows, foreground, show, place, focus, close, exePath, className, monitors, key, combo, keysHeld };
}

module.exports = { FOCUS_POLL_MS, FOCUS_WAIT_MS, createWin32, snapRect, halfRect, fullRect, moveRect, windowKey, MEDIA_KEYS, COMBOS };
