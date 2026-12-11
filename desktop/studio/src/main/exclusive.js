'use strict';
/*
 * Mutual exclusion between the Electron Studio and the all-in-one CertiFried Studio app (Task 2.1): a named Windows
 * mutex, through kernel32 with koffi. Both sides use Local\ names (per logon session).
 *
 *   ELECTRON_MUTEX = 'Local\\CertiFriedStudio-Electron'    APP_MUTEX = 'Local\\CertiFriedStudio-App'
 *   claim(name)   → { ok, release() }   ok is false when another process already holds the name
 *                   (GetLastError() == ERROR_ALREADY_EXISTS right after CreateMutexW). The handle is kept open until
 *                   release() (or the process ends), even when ok is false it is closed at once.
 *   isHeld(name)  → true when a mutex of that name exists (OpenMutexW with SYNCHRONIZE); false when it does not or
 *                   when Windows cannot be asked (not Windows)
 */
const ELECTRON_MUTEX = 'Local\\CertiFriedStudio-Electron';
const APP_MUTEX = 'Local\\CertiFriedStudio-App';
const ERROR_ALREADY_EXISTS = 183;
const SYNCHRONIZE = 0x00100000;

let api = null;
function bind(koffi = require('koffi')) {
    if (api) return api;
    const k32 = koffi.load('kernel32.dll');
    api = {
        CreateMutexW: k32.func('intptr_t __stdcall CreateMutexW(void *attrs, int initialOwner, str16 name)'),
        OpenMutexW: k32.func('intptr_t __stdcall OpenMutexW(uint32_t access, int inherit, str16 name)'),
        GetLastError: k32.func('uint32_t __stdcall GetLastError()'),
        CloseHandle: k32.func('int __stdcall CloseHandle(intptr_t h)'),
    };
    return api;
}

// GetLastError right after CreateMutexW is reliable through koffi: since koffi 2.6.10 it protects the Win32 last-error
// value from Node.js and V8 between the native call and the next one (installed here: 3.3.x).
function claim(name) {
    if (process.platform !== 'win32') return { ok: true, release() {} };
    const w = bind();
    const h = w.CreateMutexW(null, 0, name);
    const last = w.GetLastError();
    if (!h) return { ok: false, release() {} };
    if (last === ERROR_ALREADY_EXISTS) { w.CloseHandle(h); return { ok: false, release() {} }; }
    let open = true;
    return { ok: true, release() { if (open) { open = false; w.CloseHandle(h); } } };
}

function isHeld(name) {
    if (process.platform !== 'win32') return false;
    const w = bind();
    const h = w.OpenMutexW(SYNCHRONIZE, 0, name);
    if (!h) return false;
    w.CloseHandle(h);
    return true;
}

module.exports = { claim, isHeld, ELECTRON_MUTEX, APP_MUTEX };
