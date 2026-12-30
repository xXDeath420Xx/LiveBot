'use strict';
/*
 * Voice browser: where Windows says each browser is (App Paths). web-browser.found() is synchronous, so the registry is read
 * once ahead of time (refresh()) and read() answers from that cache.
 *
 *   createRegistryReader({ execFile = child_process.execFile, env = process.env, logger = null, timeoutMs = 3000 })
 *     refresh() -> Promise<void>   never rejects. For the exe of every browser in web-browser.js (each name once: Opera and
 *                    Opera GX share theirs) and for HKLM, then
 *                    HKCU: %SystemRoot%\System32\reg.exe query "<hive>\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\<exe>" /ve
 *                    (full path by win-paths, an argument list, no shell, hidden window, timeoutMs). The first hive that gives
 *                    a full drive path (C:\... after %VAR% expansion, quotes dropped) wins: an empty key ("(value not set)")
 *                    or any other value is passed over, so an empty HKLM key never hides HKCU. No trustworthy %SystemRoot%:
 *                    nothing is started.
 *     read(exeName) -> string | null   the cached App Paths value (null before the first refresh, for any other exe, and for
 *                    anything that could not be read). The caller (web-browser) still demands a full drive path whose file name
 *                    is the browser's exe and that exists.
 *   parseDefault(text, env) -> string | null   the default value of a `reg query ... /ve` answer: REG_SZ, or REG_EXPAND_SZ with
 *                    %VAR% taken from env (an unknown variable: null). Quotes are dropped. Anything else: null.
 *
 * Only these fixed names are ever asked for; nothing heard reaches reg.exe.
 */
const { execFile: nodeExecFile } = require('node:child_process');
const { windowsPath } = require('./win-paths');
const { BROWSERS } = require('./web-browser');

const EXES = Object.freeze([...new Set(Object.values(BROWSERS).map((b) => b.exe))]);
const HIVES = Object.freeze(['HKLM', 'HKCU']);
const KEY = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths';
const DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;

/** %VAR% from env (names compared without case, as Windows does); null when one is unknown or the result still has a %. */
function expand(value, env) {
    let missing = false;
    const out = value.replace(/%([^%\\/]+)%/g, (_, name) => {
        const k = Object.keys(env || {}).find((x) => x.toLowerCase() === name.toLowerCase());
        if (k === undefined || typeof env[k] !== 'string' || !env[k]) { missing = true; return ''; }
        return env[k];
    });
    return missing || out.includes('%') ? null : out;
}

function parseDefault(text, env = process.env) {
    if (typeof text !== 'string') return null;
    // `reg query <key> /ve` prints the key, then one value line: (Default) (a name localised by Windows), its type, its
    // value. Only that first value line is read: a value of another type never falls through to a later line.
    const line = text.split(/\r?\n/).find((l) => /^[ \t]+\S/.test(l));
    const m = line ? /^[ \t]+\S.*?[ \t]{2,}(REG_SZ|REG_EXPAND_SZ)[ \t]{2,}(.+?)[ \t]*$/.exec(line) : null;
    if (!m) return null;
    let value = m[2].trim();
    if (m[1] === 'REG_EXPAND_SZ') value = expand(value, env);
    if (!value) return null;
    value = value.replace(/^"+|"+$/g, '').trim();
    return value || null;
}

function createRegistryReader({ execFile = nodeExecFile, env = process.env, logger = null, timeoutMs = 3000 } = {}) {
    const cache = new Map();
    const log = (m, meta) => { try { logger?.info?.(`[web-registry] ${m}`, meta); } catch { /* logging must not break */ } };

    const query = (reg, key) => new Promise((resolve) => {
        try {
            execFile(reg, ['query', key, '/ve'], { timeout: timeoutMs, windowsHide: true, shell: false, encoding: 'utf8', maxBuffer: 64 * 1024 },
                (e, stdout) => resolve(e ? null : parseDefault(String(stdout ?? ''), env)));
        } catch { resolve(null); }
    });

    async function refresh() {
        const reg = windowsPath(env, 'System32', 'reg.exe');
        if (!reg) { log('no SystemRoot: the registry is not read'); return; }
        const next = new Map();
        for (const exe of EXES) {
            for (const hive of HIVES) {
                const v = await query(reg, `${hive}\\${KEY}\\${exe}`);
                if (v && DRIVE_PATH_RE.test(v)) { next.set(exe, v); break; }
            }
        }
        cache.clear();
        for (const [k, v] of next) cache.set(k, v);
    }

    const read = (exeName) => (typeof exeName === 'string' && cache.has(exeName.toLowerCase()) ? cache.get(exeName.toLowerCase()) : null);
    return { refresh, read };
}

module.exports = { createRegistryReader, parseDefault };
