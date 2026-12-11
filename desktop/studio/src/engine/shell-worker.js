'use strict';
/*
 * studio-engine's shell thread (Task 2.2, fix rounds 1-2): "open" for shell.openPath / shell.openExternal runs here, off
 * the engine's event loop. Opening a target can take a while (a sleeping network share, a slow file association), and the
 * engine's main thread carries the app link and Studio itself. One thread is kept, with COM set up once
 * (apartment-threaded, no OLE1 DDE), which the shell needs for its extensions; koffi's own .async calls run on pool threads
 * where that cannot be guaranteed.
 *
 * ShellExecuteExW with SEE_MASK_FLAG_NO_UI (Windows never shows an error dialog: this thread has no message pump to run
 * one) and SEE_MASK_NOASYNC (the call is finished when it returns).
 *
 * Messages in:  { id, target }
 *   out: { id, ok: true } | { id, ok: false, seCode, lastError }   seCode: hInstApp (an SE_ERR_* value, <= 32) on failure
 *        { id, error }                                             the call itself could not be made
 * Tests only (workerData.testHooks): { id, sleepMs } posts { id, started: true }, then blocks this thread in kernel32 Sleep,
 * as a dead network share would.
 */
const { parentPort, workerData } = require('node:worker_threads');

const SEE_MASK_NOASYNC = 0x00000100;
const SEE_MASK_FLAG_NO_UI = 0x00000400;

let api = null;
let setupError = null;
try {
    const koffi = require(workerData?.koffiPath || 'koffi');
    const SEI = koffi.struct('CF_SHELLEXECUTEINFOW', {
        cbSize: 'uint32_t', fMask: 'uint32_t', hwnd: 'void *', lpVerb: 'str16', lpFile: 'str16', lpParameters: 'str16', lpDirectory: 'str16',
        nShow: 'int', hInstApp: 'intptr_t', lpIDList: 'void *', lpClass: 'str16', hkeyClass: 'void *', dwHotKey: 'uint32_t', hIcon: 'void *', hProcess: 'void *',
    });
    const shell32 = koffi.load('shell32.dll');
    const ole32 = koffi.load('ole32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const coInit = ole32.func('int32_t __stdcall CoInitializeEx(void *reserved, uint32_t coinit)');
    api = {
        size: koffi.sizeof(SEI),
        execute: shell32.func('int __stdcall ShellExecuteExW(_Inout_ CF_SHELLEXECUTEINFOW *info)'),
        lastError: kernel32.func('uint32_t __stdcall GetLastError()'),
        sleep: workerData?.testHooks ? kernel32.func('void __stdcall Sleep(uint32_t ms)') : null,
    };
    coInit(null, 0x2 /* COINIT_APARTMENTTHREADED */ | 0x4 /* COINIT_DISABLE_OLE1DDE */);
} catch (e) {
    setupError = e?.message || 'shell32 could not be loaded';
}

function open(target) {
    const info = {
        cbSize: api.size, fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI, hwnd: null, lpVerb: 'open', lpFile: String(target), lpParameters: null,
        lpDirectory: null, nShow: 1 /* SW_SHOWNORMAL */, hInstApp: 0, lpIDList: null, lpClass: null, hkeyClass: null, dwHotKey: 0, hIcon: null, hProcess: null,
    };
    const ok = api.execute(info);
    const lastError = ok ? 0 : api.lastError();   // koffi keeps the Win32 last error intact between the two calls
    return ok ? { ok: true } : { ok: false, seCode: Number(info.hInstApp), lastError };
}

parentPort.on('message', ({ id, target, sleepMs }) => {
    if (setupError) { parentPort.postMessage({ id, error: setupError }); return; }
    try {
        if (sleepMs != null && api.sleep) { parentPort.postMessage({ id, started: true }); api.sleep(Number(sleepMs)); parentPort.postMessage({ id, ok: true }); return; }
        parentPort.postMessage({ id, ...open(target) });
    } catch (e) {
        parentPort.postMessage({ id, error: e?.message || 'ShellExecuteExW failed' });
    }
});
