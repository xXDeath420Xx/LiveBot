'use strict';
/*
 * Whether OBS runs on this PC, asked while Studio has no connection to it (live-state.js): an OBS that does not run cannot be
 * streaming. The CertiFried Studio app counts too: it is OBS under another name.
 *
 *   createObsRunning({ held?, list?, everyMs = 20000, onChange, logger }) → { running(), watch(on) }
 *     running()   true | false | null, at once.
 *                 true: OBS holds its "only one at a time" mutex (OBS and the app use the same name; asking takes less than a
 *                 millisecond), or the last list of programs has it. A portable OBS names its mutex after its folder, so
 *                 without the mutex the list decides: false when none is on it, null before the first list and when
 *                 Windows gave none.
 *     watch(on)   on while Studio has no connection to OBS: the list is read now and every everyMs. Off: never, and forgotten
 *     onChange()  the answer of the list is another one now (main.js shows it)
 *   programNames() → Promise<Set<string>>   the names of all running programs, lower case; rejects when Windows gives no list.
 *                 The snapshot is taken on a worker thread: with 800 programs it took 0.5 to 1.4 seconds.
 *
 * tasklist.exe (processes.js, obs-docks.js) answers the same question for a click, by starting a program each time.
 */
const { NO_CLOSE } = require('./winapps');
const { isHeld } = require('./exclusive');

const PROGRAMS = Object.freeze([...NO_CLOSE, 'certifried-studio.exe']);
const OBS_MUTEX = 'OBSStudioCore';
const TH32CS_SNAPPROCESS = 0x00000002;
// The record Windows fills in for each program (tlhelp32.h, 64-bit): its own size at 0, the file name (260 UTF-16 units) at 44, 568 bytes in all.
const ENTRY_SIZE = 568, NAME_AT = 44, NAME_UNITS = 260;

let api = null;
function lib() {
    if (api) return api;
    if (process.platform !== 'win32' || (process.arch !== 'x64' && process.arch !== 'arm64')) throw new Error('only on 64-bit Windows');
    const kernel32 = require('koffi').load('kernel32.dll');
    api = {
        CreateToolhelp32Snapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)'),
        Process32FirstW: kernel32.func('int __stdcall Process32FirstW(intptr_t snapshot, _Inout_ void *entry)'),
        Process32NextW: kernel32.func('int __stdcall Process32NextW(intptr_t snapshot, _Inout_ void *entry)'),
        CloseHandle: kernel32.func('int __stdcall CloseHandle(intptr_t h)'),
    };
    return api;
}

async function programNames() {
    const a = lib();
    const snapshot = await new Promise((resolve, reject) => {
        a.CreateToolhelp32Snapshot.async(TH32CS_SNAPPROCESS, 0, (e, h) => { if (e) reject(e); else resolve(h); });
    });
    if (Number(snapshot) === -1 || !Number(snapshot)) throw new Error('no list of programs');
    const names = new Set();
    try {
        const entry = Buffer.alloc(ENTRY_SIZE);
        entry.writeUInt32LE(ENTRY_SIZE, 0);
        for (let ok = a.Process32FirstW(snapshot, entry); ok; ok = a.Process32NextW(snapshot, entry)) {
            const raw = entry.toString('utf16le', NAME_AT, NAME_AT + NAME_UNITS * 2);
            names.add(raw.slice(0, Math.max(0, raw.indexOf('\0'))).toLowerCase());
        }
    } finally { a.CloseHandle(snapshot); }
    if (!names.size) throw new Error('an empty list of programs');
    return names;
}

function createObsRunning({ held = () => isHeld(OBS_MUTEX), list = programNames, everyMs = 20000, onChange = () => {}, logger = null } = {}) {
    let on = false;
    let listed = null;
    let reading = false;
    let timer = null;
    let told = false;   // a failure is logged once per streak

    async function read() {
        if (reading) return;
        reading = true;
        let answer = null;
        try {
            const names = new Set([...await list()].map((n) => String(n).toLowerCase()));
            answer = PROGRAMS.some((p) => names.has(p));
            told = false;
        } catch (e) {
            if (!told) { try { logger?.warn?.('[obs-running] could not list the running programs', { error: e?.message }); } catch { /* logging must not break */ } }
            told = true;
        }
        reading = false;
        if (!on || answer === listed) return;   // off: connected in the meantime, nobody needs it
        listed = answer;
        try { onChange(); } catch { /* the answer counts, whoever could not show it */ }
    }

    return {
        running() {
            try { if (held()) return true; } catch { /* the list decides */ }
            return listed;
        },
        watch(next) {
            if (!!next === on) return;
            on = !!next;
            clearInterval(timer);
            timer = null;
            listed = null;
            if (!on) return;
            timer = setInterval(read, everyMs);
            timer.unref?.();
            read();
        },
    };
}

module.exports = { createObsRunning, programNames, PROGRAMS, OBS_MUTEX };
