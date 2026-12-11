'use strict';
/*
 * Process watcher (Studio 0.2.15, W3.3): a trigger when a program the streamer named starts or stops, such as a game. It only
 * reads the list of running program names (tasklist, every 5 s, no shell) while a process trigger exists, and only the
 * names on the streamer's own triggers are compared. It never starts, stops or touches any program.
 *
 *   validProcessName(n)  'EldenRing.exe' → 'eldenring.exe' | null   (a file name ending in .exe)
 *   parseTasklist(csv)   `tasklist /fo csv /nh` output → Set of lower-case image names
 *   createProcessWatch({ getNames, onEvent, list, setTimer, clearTimer, intervalMs, logger })
 *     refresh()   starts or stops polling to match getNames()
 *     close()
 *     onEvent({ type: 'process.started' | 'process.stopped', name })   the first look only records what is running
 */
const childProcess = require('node:child_process');
const { system32Path, NO_SYSTEM_ROOT } = require('./win-paths');

function validProcessName(n) {
    const s = String(n ?? '').trim().toLowerCase();
    return /^[\w .()&+-]{1,100}\.exe$/.test(s) && !s.includes('..') ? s : null;
}

function parseTasklist(text) {
    const out = new Set();
    for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.match(/^"([^"]+)"/);
        if (m) out.add(m[1].toLowerCase());
    }
    return out;
}

/** The running programs' names (H16: tasklist.exe by its full System32 path; rejected without a trusted %SystemRoot%). */
function tasklist({ env = process.env, execFile = childProcess.execFile } = {}) {
    return new Promise((resolve, reject) => {
        const exe = system32Path('tasklist.exe', env);
        if (!exe) { reject(new Error(NO_SYSTEM_ROOT)); return; }
        execFile(exe, ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10000, shell: false, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(parseTasklist(stdout))));
    });
}

function createProcessWatch({ getNames = () => [], onEvent = () => {}, list = () => tasklist(), setTimer = setTimeout, clearTimer = clearTimeout, intervalMs = 5000, logger = null } = {}) {
    let timer = null;
    let seen = null;      // name → running, for the watched names
    let busy = false;
    const watched = () => [...new Set((getNames() || []).map(validProcessName).filter(Boolean))].slice(0, 50);

    async function tick() {
        timer = null;
        const names = watched();
        if (!names.length) { seen = null; return; }
        if (!busy) {
            busy = true;
            try {
                const running = await list();
                const first = !seen;
                const next = new Map(names.map((n) => [n, running.has(n)]));
                if (!first) {
                    for (const [n, on] of next) {
                        const was = seen.get(n);
                        if (was === undefined) continue;          // newly watched: record only
                        if (on && !was) onEvent({ type: 'process.started', name: n });
                        if (!on && was) onEvent({ type: 'process.stopped', name: n });
                    }
                }
                seen = next;
            } catch (e) { try { logger?.warn?.('[processes] could not list programs', { error: e.message }); } catch { /* ignore */ } } finally { busy = false; }
        }
        if (watched().length) timer = setTimer(tick, intervalMs);
    }
    return {
        refresh() {
            if (!watched().length) { clearTimer(timer); timer = null; seen = null; return; }
            if (!timer && !busy) timer = setTimer(tick, 0);
        },
        close() { clearTimer(timer); timer = null; seen = null; },
        _tick: tick,
    };
}

module.exports = { validProcessName, parseTasklist, createProcessWatch, tasklist };
