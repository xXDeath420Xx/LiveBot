'use strict';
/*
 * Voicemeeter (VB-Audio) through its Remote API, VoicemeeterRemote64.dll, loaded with koffi.
 *
 *   const vm = createVoicemeeter({ logger, binding?, locate?, loadBinding?, record?, documentsDir, enabled? })
 *     configure({ enabled })   off by default. Turning it on logs in; turning it off logs out and unloads. Nothing is
 *                              loaded until it is turned on, or detect() is called (the Detect button).
 *     detect()                 → { installed, dllPath, running, type: 'basic'|'banana'|'potato'|null, version,
 *                                  strips: [{ index, label, name, isVirtual }], buses: [{ index, label, name }],
 *                                  macroButtons: bool, profiles: [file names] }
 *                              Works while turned off (logs in for the read, then out again and unloads).
 *     run(action, params)      one of VOICEMEETER_ACTIONS; resolves with the result or throws Error with .code
 *     session(fn)              PC control (cleanup L1, R49): fn(s) runs logged in, also while turned off (like detect():
 *                              logged out and unloaded again afterwards, so the integration keeps its off state; turning
 *                              it off during a session logs out when the session ends; overlapping sessions and detect()
 *                              calls share one login, ended after the last). Throws voicemeeter_not_installed (with
 *                              loadFailed: true when the DLL is there but will not load) / voicemeeter_not_running /
 *                              voicemeeter_error before fn runs. Never starts Voicemeeter.
 *                              s = { type, hwStrips, strips: [as detect()], read(target) → Promise<{ gain, muted }>,
 *                                    run(action, params) for 'voicemeeter.gain' and 'voicemeeter.mute' only (recorded as run()) }
 *                              s works only while fn runs. Resolves with fn's result.
 *     handlers()               { 'voicemeeter.mute': fn(params), ... } for the router's `extra`
 *     status()                 { enabled, loaded, loggedIn, dllPath }
 *     close()                  logs out and unloads
 *
 * Actions:
 *   voicemeeter.mute    { target: 'strip:<i>'|'bus:<i>', state: 'mute'|'unmute'|'toggle' }              → { target, muted }
 *   voicemeeter.gain    { target, mode: 'set'|'adjust', gain (set -60..12 dB, adjust -72..72), fadeMs 0-5000 } → { target, gain }
 *                       fadeMs > 0 sends `Strip[i].FadeTo = (dB, ms);` (or Bus[i]) through VBVMR_SetParameters
 *   voicemeeter.profile { profile: '<file name>.xml' }  only files directly in <documentsDir>\Voicemeeter\ → { profile }
 *   voicemeeter.macro   { button 0-79, state: 'press'|'on'|'off'|'toggle' }                             → { button, on }
 *                       press = push then release (VBVMR_MACROBUTTON_MODE_DEFAULT, value 1 then 0), like a click
 * Errors (Error.code): voicemeeter_off, voicemeeter_not_installed, voicemeeter_not_running, bad_target, bad_params,
 *   profile_not_found, macro_unavailable, voicemeeter_error (+ message).
 *
 * The binding is a thin object over the DLL; everything above it is plain JavaScript, so tests and the device sandbox
 * use fakeVoicemeeterBinding() and never load the real DLL. Binding methods (return codes are the DLL's own):
 *   login() → rc (0 ok, 1 installed but Voicemeeter not running, -2 already logged in, -1 error)   logout() → rc
 *   getType() → { rc, value }  (1 basic, 2 banana, 3 potato; rc -2 = Voicemeeter not running)
 *   getVersion() → { rc, value }  (packed v1.v2.v3.v4, one byte each, v1 highest)
 *   isParametersDirty() → rc (polled before reads so the values are current, see "Current values" below)
 *   getFloat(name) → { rc, value }      getString(name) → { rc, value }      setFloat(name, value) → rc
 *   setParameters(script) → rc (>0 = the script line in error)
 *   hasMacro: bool; macroIsDirty() → rc; macroGetStatus(button, mode) → { rc, value }; macroSetStatus(button, value, mode) → rc
 *   unload()
 *
 * Current values (Task 2.14): the DLL answers reads from its own copy of Voicemeeter's parameters. That copy is brought up
 * to date by VBVMR_IsParametersDirty: a call that answers 1 (something changed) is not enough, the copy is current only once
 * a call answers 0. So every read first polls it until it answers 0 (DIRTY_POLL_MS apart). A value Studio itself wrote can
 * take a moment to show (Voicemeeter applies it on a later cycle): a read of that parameter within WRITE_SETTLE_MS of the
 * write keeps polling until the read shows the written value or the time is up, then answers what Voicemeeter says
 * (someone may have moved the fader since). Each read has one deadline, max(start + DIRTY_MAX_MS, write + WRITE_SETTLE_MS),
 * and no wait inside it runs past it. Without this, "mic up" then "mic down" read the gain from
 * before the "up" (2 → 5 → -1 dB instead of back to 2). Reads and writes of the actions run one at a time, so two
 * adjusts said together are two steps.
 *
 * The DLL is found from the uninstall key (read with `reg query`, no shell; never written) and then the default install
 * folder. Voicemeeter is never started from here: when it is not running, actions answer voicemeeter_not_running.
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const VOICEMEETER_ACTIONS = ['voicemeeter.mute', 'voicemeeter.gain', 'voicemeeter.profile', 'voicemeeter.macro'];
const UNINSTALL_KEY = 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VB:Voicemeeter {17359A74-1236-5467}';
const DEFAULT_DIR = 'C:\\Program Files (x86)\\VB\\Voicemeeter';
const DLL_NAME = 'VoicemeeterRemote64.dll';

// Strip and bus layout per type: hardware strips first, then virtual ones.
const TYPES = {
    1: { type: 'basic', hwStrips: 2, strips: 3, buses: ['A', 'B'] },
    2: { type: 'banana', hwStrips: 3, strips: 5, buses: ['A1', 'A2', 'A3', 'B1', 'B2'] },
    3: { type: 'potato', hwStrips: 5, strips: 8, buses: ['A1', 'A2', 'A3', 'A4', 'A5', 'B1', 'B2', 'B3'] },
};
const MACRO_MODE_DEFAULT = 0;       // VBVMR_MACROBUTTON_MODE_DEFAULT: push or release, as a click would
const MACRO_BUTTONS = 80;
const GAIN_MIN = -60;
const GAIN_MAX = 12;
const TARGET_RE = /^(strip|bus):(\d{1,2})$/;
const PROFILE_BAD = /[\\/:*?"<>|\x00-\x1f]/;
const DIRTY_POLL_MS = 5;
const DIRTY_MAX_MS = 250;
const WRITE_SETTLE_MS = 400;

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const round1 = (n) => Math.round(n * 10) / 10;

function versionString(v) {
    const n = Number(v) >>> 0;
    if (!n) return null;
    return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join('.');
}

function execFileText(file, args) {
    return new Promise((resolve, reject) => {
        childProcess.execFile(file, args, { windowsHide: true, timeout: 5000, shell: false }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
}

/** Find VoicemeeterRemote64.dll. Resolves with the full path or null. Reads the registry only. */
async function locateVoicemeeterDll({ run = execFileText, exists = fs.existsSync, platform = process.platform, env = process.env } = {}) {
    if (platform !== 'win32') return null;
    const dirs = [];
    try {
        const reg = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
        const dir = uninstallDir(await run(reg, ['query', UNINSTALL_KEY, '/v', 'UninstallString']));
        if (dir) dirs.push(dir);
    } catch { /* no key: not installed with the official installer; try the default folder */ }
    dirs.push(DEFAULT_DIR);
    for (const d of dirs) {
        const p = path.win32.join(d, DLL_NAME);
        try { if (exists(p)) return p; } catch { /* ignore */ }
    }
    return null;
}

/** The folder of the UninstallString value in `reg query` output, or null. */
function uninstallDir(regOutput) {
    const m = String(regOutput || '').match(/UninstallString\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
    if (!m) return null;
    let v = m[1].trim();
    if (v.startsWith('"')) {
        const end = v.indexOf('"', 1);
        v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
        const exe = v.match(/^(.+?\.exe)(?=\s|$)/i);
        if (exe) v = exe[1];
    }
    if (!/^[A-Za-z]:\\/.test(v)) return null;
    return path.win32.dirname(v);
}

/** Load the real DLL with koffi. Only called when the person turns Voicemeeter on or clicks Detect. */
function loadVoicemeeterDll(dllPath, { koffi = require('koffi') } = {}) {
    const lib = koffi.load(dllPath);
    const fn = (proto) => lib.func(proto);
    const Login = fn('int32_t __stdcall VBVMR_Login()');
    const Logout = fn('int32_t __stdcall VBVMR_Logout()');
    const GetType = fn('int32_t __stdcall VBVMR_GetVoicemeeterType(_Out_ int32_t *pType)');
    const GetVersion = fn('int32_t __stdcall VBVMR_GetVoicemeeterVersion(_Out_ int32_t *pVersion)');
    const IsDirty = fn('int32_t __stdcall VBVMR_IsParametersDirty()');
    const GetFloat = fn('int32_t __stdcall VBVMR_GetParameterFloat(const char *szParamName, _Out_ float *pValue)');
    const GetStringW = fn('int32_t __stdcall VBVMR_GetParameterStringW(const char *szParamName, _Out_ uint8_t *wszString)');
    const SetFloat = fn('int32_t __stdcall VBVMR_SetParameterFloat(const char *szParamName, float value)');
    const SetParams = fn('int32_t __stdcall VBVMR_SetParameters(const char *szParamScript)');
    let SetParamsW = null;
    try { SetParamsW = fn('int32_t __stdcall VBVMR_SetParametersW(const char16_t *szParamScript)'); } catch { /* older DLL */ }
    let macro = null;
    try {
        macro = {
            isDirty: fn('int32_t __stdcall VBVMR_MacroButton_IsDirty()'),
            get: fn('int32_t __stdcall VBVMR_MacroButton_GetStatus(int32_t nuLogicalButton, _Out_ float *pValue, int32_t bitmode)'),
            set: fn('int32_t __stdcall VBVMR_MacroButton_SetStatus(int32_t nuLogicalButton, float fValue, int32_t bitmode)'),
        };
    } catch { macro = null; /* a DLL from before macro buttons */ }

    const withOut = (call) => { const o = [0]; const rc = call(o); return { rc, value: o[0] }; };
    return {
        login: () => Login(),
        logout: () => Logout(),
        getType: () => withOut((o) => GetType(o)),
        getVersion: () => withOut((o) => GetVersion(o)),
        isParametersDirty: () => IsDirty(),
        getFloat: (name) => withOut((o) => GetFloat(name, o)),
        getString(name) {
            const buf = Buffer.alloc(1024);          // 512 wide characters, as the API documents
            const rc = GetStringW(name, buf);
            let s = buf.toString('utf16le');
            const z = s.indexOf('\0');
            if (z >= 0) s = s.slice(0, z);
            return { rc, value: s };
        },
        setFloat: (name, value) => SetFloat(name, value),
        // Non-ASCII text (a profile path under a non-English user name) goes through the wide version.
        setParameters: (script) => (SetParamsW && /[^\x20-\x7e]/.test(script) ? SetParamsW(script) : SetParams(script)),
        hasMacro: !!macro,
        macroIsDirty: () => (macro ? macro.isDirty() : -1),
        macroGetStatus: (button, mode) => (macro ? withOut((o) => macro.get(button, o, mode)) : { rc: -1, value: 0 }),
        macroSetStatus: (button, value, mode) => (macro ? macro.set(button, value, mode) : -1),
        unload: () => { try { lib.unload(); } catch { /* ignore */ } },
    };
}

function createVoicemeeter({
    logger = null, binding = null, locate = locateVoicemeeterDll, loadBinding = loadVoicemeeterDll,
    record = null, documentsDir = null, enabled = false, readdir = (d) => fs.readdirSync(d, { withFileTypes: true }),
    writeSettleMs = WRITE_SETTLE_MS, now = Date.now,
    sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }),        // bounded waits; not unref: a pending read must finish
} = {}) {
    let on = !!enabled;
    let vm = binding;            // the binding in use (injected, or loaded from the DLL on demand)
    const injected = !!binding;
    let dllPath = null;
    let loggedIn = false;
    let holds = 0;               // detect() calls and PC sessions in progress: while off, unloaded when the last one ends
    // Values Studio wrote and has not seen back yet: 'Strip[0].Gain' / 'macro:3' → { value, at }. At most one entry per
    // parameter written (a few dozen); dropped once read back or WRITE_SETTLE_MS old, and all of them on unload.
    const written = new Map();
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[voicemeeter] ${m}`, meta); } catch { /* ignore */ } };
    const note = (entry) => {
        try {
            if (typeof record === 'function') record({ kind: 'voicemeeter', ...entry });
            else if (Array.isArray(record)) record.push({ kind: 'voicemeeter', ...entry });
        } catch { /* recording is best effort */ }
    };

    // One load at a time (L1 fix 2): calls that arrive while the DLL is being found and loaded share that load, so it is
    // never loaded twice (a second handle would leak). A DLL that is there but will not load: voicemeeter_not_installed
    // with loadFailed = true (PC control answers failed for it; detect() still says not installed).
    let loading = null;
    function load() {
        if (vm) return Promise.resolve(vm);
        if (!loading) {
            loading = (async () => {
                if (!dllPath) dllPath = await locate();
                if (!dllPath) throw fail('voicemeeter_not_installed', 'VoicemeeterRemote64.dll was not found');
                try {
                    vm = loadBinding(dllPath);
                } catch (e) {
                    log('warn', 'could not load the Remote API', { message: e?.message });
                    throw Object.assign(fail('voicemeeter_not_installed', 'the Voicemeeter Remote API could not be loaded'), { loadFailed: true });
                }
                return vm;
            })().finally(() => { loading = null; });
        }
        return loading;
    }

    function login() {
        if (loggedIn) return;
        const rc = vm.login();
        // 1: installed but not running (calls answer -2 until it starts); -2: already logged in.
        if (rc === 0 || rc === 1 || rc === -2) { loggedIn = true; return; }
        throw fail('voicemeeter_error', `login failed (${rc})`);
    }

    function unload() {
        if (vm && loggedIn) { try { vm.logout(); } catch { /* ignore */ } }
        loggedIn = false;
        written.clear();
        if (vm && !injected) { try { vm.unload?.(); } catch { /* ignore */ } vm = null; }
    }
    /** Turned off and nothing in progress needs the login: log out and unload. */
    function release() { if (!on && holds === 0) unload(); }

    /** Voicemeeter's layout for its running type; throws voicemeeter_not_running. */
    function layout() {
        const t = vm.getType();
        if (t.rc === -2 || t.rc === -1) throw fail('voicemeeter_not_running', 'Voicemeeter is not running');
        if (t.rc !== 0) throw fail('voicemeeter_error', `type (${t.rc})`);
        const l = TYPES[t.value];
        if (!l) throw fail('voicemeeter_error', `unknown Voicemeeter type ${t.value}`);
        return l;
    }

    /** Closed (app quit) while a read waited: never call into an unloaded DLL. */
    function gone() { if (!vm || !loggedIn) throw fail('voicemeeter_off', 'Voicemeeter was closed in Studio'); }

    /** Wait DIRTY_POLL_MS, never past `deadline`. */
    const pause = (deadline) => sleep(Math.max(0, Math.min(DIRTY_POLL_MS, deadline - now())));

    /**
     * Poll a dirty flag (isParametersDirty or macroIsDirty) until it answers 0: the DLL's copy is current then. Gives up at
     * `deadline` (the caller's: a read never runs past its own deadline).
     */
    async function settleFlag(isDirty, deadline) {
        for (;;) {
            gone();
            const rc = isDirty();
            if (rc === -2) throw fail('voicemeeter_not_running', 'Voicemeeter is not running');
            if (rc !== 1 || now() >= deadline) return;      // 0: current; -1 (no macro buttons, an error): nothing to wait for
            await pause(deadline);
        }
    }
    const refresh = () => settleFlag(() => vm.isParametersDirty(), now() + DIRTY_MAX_MS);

    /**
     * Read with `read()` → { rc, value } once the copy is current. When Studio wrote `key` less than writeSettleMs ago and
     * the read does not show it yet, poll again until it does or the time is up (then what Voicemeeter says is the answer).
     * One deadline per read: max(start + DIRTY_MAX_MS, own write + writeSettleMs); every wait inside stops at it.
     */
    async function readCurrent(key, isDirty, read) {
        const start = now();
        const w0 = written.get(key);
        const w = w0 && start - w0.at < writeSettleMs ? w0 : null;      // an older write: nothing left to wait for
        if (w0 && !w) written.delete(key);
        const deadline = Math.max(start + DIRTY_MAX_MS, w ? w.at + writeSettleMs : 0);
        await settleFlag(isDirty, deadline);
        let r = read();
        if (!w) return r;
        const shows = (x) => x.rc === 0 && Math.abs(x.value - w.value) < 0.01;
        while (r.rc === 0 && !shows(r) && now() < deadline) {
            await pause(deadline);
            await settleFlag(isDirty, deadline);
            gone();
            r = read();
        }
        if (written.get(key) === w) written.delete(key);
        return r;
    }
    const readFloat = (name) => readCurrent(name, () => vm.isParametersDirty(), () => vm.getFloat(name));
    function wrote(key, value) { written.set(key, { value: Math.fround(value), at: now() }); }
    function setFloat(name, value) {
        const rc = vm.setFloat(name, value);
        if (rc === 0) wrote(name, value);
        return rc;
    }

    function check(rc, what) {
        if (rc === 0) return;
        if (rc === -2) throw fail('voicemeeter_not_running', 'Voicemeeter is not running');
        if (rc === -3) throw fail('bad_target', `${what} is not available in this Voicemeeter`);
        throw fail('voicemeeter_error', `${what} (${rc})`);
    }

    function parseTarget(target, l) {
        const m = String(target ?? '').trim().toLowerCase().match(TARGET_RE);
        if (!m) throw fail('bad_target', 'target is strip:<n> or bus:<n>');
        const i = Number(m[2]);
        const count = m[1] === 'strip' ? l.strips : l.buses.length;
        if (i >= count) throw fail('bad_target', `${m[1]} ${i} does not exist in Voicemeeter ${l.type}`);
        return { index: i, param: `${m[1] === 'strip' ? 'Strip' : 'Bus'}[${i}]`, id: `${m[1]}:${i}` };
    }

    function listProfiles() {
        if (!documentsDir) return [];
        try {
            return readdir(path.join(documentsDir, 'Voicemeeter'))
                .filter((d) => typeof d === 'string' || d.isFile())
                .map((d) => (typeof d === 'string' ? d : d.name))
                .filter((n) => /\.xml$/i.test(n))
                .sort((a, b) => a.localeCompare(b))
                .slice(0, 200);
        } catch { return []; }
    }

    // allowOff: PC control's session (it logged in for the call), never the router's actions
    async function ready(allowOff = false) {
        if (!on && !allowOff) throw fail('voicemeeter_off', 'Voicemeeter is turned off in Studio');
        await load();
        login();
        return layout();
    }

    // ---- actions --------------------------------------------------------------------------------------------------
    async function mute(p, allowOff) {
        const l = await ready(allowOff);
        const t = parseTarget(p.target, l);
        const state = String(p.state ?? 'toggle');
        if (!['mute', 'unmute', 'toggle'].includes(state)) throw fail('bad_params', 'state is mute, unmute or toggle');
        let muted;
        if (state === 'toggle') {
            const r = await readFloat(`${t.param}.Mute`);
            check(r.rc, `${t.id} mute`);
            muted = !(r.value >= 0.5);
        } else muted = state === 'mute';
        check(setFloat(`${t.param}.Mute`, muted ? 1 : 0), `${t.id} mute`);
        return { target: t.id, muted };
    }

    async function gain(p, allowOff) {
        const l = await ready(allowOff);
        const t = parseTarget(p.target, l);
        const mode = String(p.mode ?? 'set');
        if (mode !== 'set' && mode !== 'adjust') throw fail('bad_params', 'mode is set or adjust');
        const g = Number(p.gain);
        if (p.gain === '' || p.gain == null || !Number.isFinite(g)) throw fail('bad_params', 'gain is a number of dB');
        const fadeMs = clamp(Math.round(Number(p.fadeMs) || 0), 0, 5000);
        let target;
        if (mode === 'adjust') {
            const r = await readFloat(`${t.param}.Gain`);
            check(r.rc, `${t.id} gain`);
            target = clamp(r.value + clamp(g, -72, 72), GAIN_MIN, GAIN_MAX);
        } else target = clamp(g, GAIN_MIN, GAIN_MAX);
        target = round1(target);
        if (fadeMs > 0) {
            const rc = vm.setParameters(`${t.param}.FadeTo = (${target.toFixed(1)}, ${fadeMs});`);
            if (rc > 0) throw fail('voicemeeter_error', 'Voicemeeter refused the fade');
            check(rc, `${t.id} fade`);
            written.delete(`${t.param}.Gain`);      // the gain moves for fadeMs: nothing to wait for
        } else check(setFloat(`${t.param}.Gain`, target), `${t.id} gain`);
        return { target: t.id, gain: target };
    }

    async function profile(p) {
        if (!on) throw fail('voicemeeter_off', 'Voicemeeter is turned off in Studio');
        const name = String(p.profile ?? '').trim();
        if (!name || name.length > 200 || name.includes('..') || PROFILE_BAD.test(name) || !/\.xml$/i.test(name)) {
            throw fail('profile_not_found', 'a profile is a .xml file name from Documents\\Voicemeeter');
        }
        // The file exactly as listed (Windows names ignore case), never a path built from the request alone.
        const file = listProfiles().find((n) => n.toLowerCase() === name.toLowerCase());
        if (!file) throw fail('profile_not_found', `${name} is not in Documents\\Voicemeeter`);
        const full = path.join(documentsDir, 'Voicemeeter', file);
        await ready();
        const rc = vm.setParameters(`Command.Load = "${full}";`);
        if (rc > 0) throw fail('voicemeeter_error', 'Voicemeeter refused the profile');
        check(rc, 'profile');
        return { profile: file };
    }

    async function macro(p) {
        await ready();
        const button = Number(p.button);
        if (p.button === '' || p.button == null || !Number.isInteger(button) || button < 0 || button >= MACRO_BUTTONS) {
            throw fail('bad_target', 'button is 0 to 79');
        }
        const state = String(p.state ?? 'press');
        if (!['press', 'on', 'off', 'toggle'].includes(state)) throw fail('bad_params', 'state is press, on, off or toggle');
        if (!vm.hasMacro) throw fail('macro_unavailable', 'this Voicemeeter has no macro buttons');
        const key = `macro:${button}`;
        const set = (v) => {
            const rc = vm.macroSetStatus(button, v, MACRO_MODE_DEFAULT);
            if (rc === -3) throw fail('bad_target', `button ${button} does not exist`);
            if (rc !== 0) throw fail('macro_unavailable', `macro button (${rc})`);
            wrote(key, v);
        };
        let onNow;
        if (state === 'press') {
            set(1); set(0); onNow = false;
        } else if (state === 'toggle') {
            const r = await readCurrent(key, () => vm.macroIsDirty(), () => vm.macroGetStatus(button, MACRO_MODE_DEFAULT));
            if (r.rc !== 0) throw fail('macro_unavailable', `macro button (${r.rc})`);
            onNow = !(r.value >= 0.5);
            set(onNow ? 1 : 0);
        } else {
            onNow = state === 'on';
            set(onNow ? 1 : 0);
        }
        return { button, on: onNow };
    }

    const ACTIONS = { 'voicemeeter.mute': mute, 'voicemeeter.gain': gain, 'voicemeeter.profile': profile, 'voicemeeter.macro': macro };

    // One action at a time, in order: a read and its write never interleave with another action's (Task 2.14).
    let chain = Promise.resolve();
    function runAction(action, params, allowOff) {
        const fn = ACTIONS[action];
        if (!fn) return Promise.reject(fail('unsupported_action'));
        const p = params && typeof params === 'object' ? params : {};
        const run = chain.then(async () => {
            // held like a session: turning it off during the action unloads after it, not under its waits
            holds++;
            try {
                const result = await fn(p, allowOff);
                note({ action, params: p, result });
                return result;
            } finally {
                holds--;
                release();
            }
        });
        chain = run.catch(() => {});
        return run;
    }
    const run = (action, params = {}) => runAction(action, params, false);

    /** Every strip of the running layout as detect() lists it (labels read now). */
    function stripList(l) {
        const label = (param) => {
            try { const r = vm.getString(`${param}.Label`); return r.rc === 0 ? String(r.value).slice(0, 100) : ''; } catch { return ''; }
        };
        const out = [];
        for (let i = 0; i < l.strips; i++) {
            const isVirtual = i >= l.hwStrips;
            const lab = label(`Strip[${i}]`);
            const n = isVirtual ? i - l.hwStrips + 1 : i + 1;
            out.push({ index: i, label: lab, name: lab || (isVirtual ? `Virtual input ${n}` : `Hardware input ${n}`), isVirtual });
        }
        return { out, label };
    }

    const SESSION_ACTIONS = new Set(['voicemeeter.gain', 'voicemeeter.mute']);
    async function session(fn) {
        holds++;
        let live = true;
        try {
            await load();
            login();
            const l = layout();
            await refresh();
            const alive = () => { if (!live) throw fail('voicemeeter_off', 'the Voicemeeter session has ended'); };
            const s = {
                type: l.type,
                hwStrips: l.hwStrips,
                strips: stripList(l).out,
                async read(target) {
                    alive();
                    const t = parseTarget(target, l);
                    const g = await readFloat(`${t.param}.Gain`);
                    check(g.rc, `${t.id} gain`);
                    const m = await readFloat(`${t.param}.Mute`);
                    check(m.rc, `${t.id} mute`);
                    return { gain: round1(g.value), muted: m.value >= 0.5 };
                },
                async run(action, params) {
                    alive();
                    if (!SESSION_ACTIONS.has(action)) throw fail('unsupported_action');
                    return runAction(action, params, true);
                },
            };
            return await fn(s);
        } finally {
            live = false;
            holds--;
            release();
        }
    }

    async function detect() {
        const out = { installed: false, dllPath: null, running: false, type: null, version: null, strips: [], buses: [], macroButtons: false, profiles: listProfiles() };
        holds++;
        try {
            try { await load(); } catch (e) {
                if (e.code === 'voicemeeter_not_installed') return out;
                throw e;
            }
            out.installed = true;
            out.dllPath = injected ? null : dllPath;
            login();
            let l;
            try { l = layout(); } catch (e) { if (e.code === 'voicemeeter_not_running') return out; throw e; }
            out.running = true;
            out.type = l.type;
            const v = vm.getVersion();
            out.version = v.rc === 0 ? versionString(v.value) : null;
            await refresh();
            const { out: strips, label } = stripList(l);
            out.strips = strips;
            l.buses.forEach((b, i) => { const lab = label(`Bus[${i}]`); out.buses.push({ index: i, label: lab, name: lab || b }); });
            try { out.macroButtons = !!vm.hasMacro && vm.macroIsDirty() >= 0; } catch { out.macroButtons = false; }
            return out;
        } finally {
            // Detect while turned off: leave nothing loaded or logged in (once no PC session needs it either).
            holds--;
            release();
        }
    }

    function configure({ enabled: en } = {}) {
        const next = !!en;
        if (next === on) return;
        on = next;
        if (!on) { release(); log('info', 'turned off'); return; }
        log('info', 'turned on');
        load().then(() => { if (on) login(); }).catch((e) => log('info', 'not ready', { code: e.code }));
    }

    return {
        configure,
        detect,
        run,
        session,
        handlers: () => Object.fromEntries(VOICEMEETER_ACTIONS.map((a) => [a, (p) => run(a, p)])),
        status: () => ({ enabled: on, loaded: !!vm, loggedIn, dllPath: injected ? null : dllPath }),
        close: unload,
    };
}

/**
 * An in-memory Voicemeeter with the binding interface above, for tests and the device sandbox.
 *   fakeVoicemeeterBinding(record?, { type: 'basic'|'banana'|'potato', running, version: 'a.b.c.d',
 *                                     labels: { 'Strip[0]': 'Mic' }, macro: bool, lagged: bool, pushOnPoll: bool })
 * `record` (a function or an array) receives { kind: 'voicemeeter-fake', call, ... } for every write.
 * The fake's state is on `.state` (params, loads, scripts, macro, macroCalls, calls); `.state.running` can be flipped.
 * lagged (Task 2.14): reads come from a client copy, like the real DLL's. A change (Studio's own write, or
 * `.external(name, value)` / `.externalMacro(button, value)` for someone else's) makes the next dirty poll answer 1; the
 * copy is refreshed by the poll after that one. pushOnPoll (with lagged): Studio's own writes reach Voicemeeter only at
 * the next dirty poll (they show a cycle late).
 */
function fakeVoicemeeterBinding(record = null, opts = {}) {
    const typeNum = { basic: 1, banana: 2, potato: 3 }[opts.type || 'banana'] || 2;
    const l = TYPES[typeNum];
    const state = {
        running: opts.running !== false,
        loggedIn: false,
        params: {},              // 'Strip[0].Mute' → number, 'Strip[0].Label' → string
        loads: [],               // Command.Load paths
        scripts: [],
        macro: new Array(MACRO_BUTTONS).fill(0),
        macroCalls: [],
        calls: [],
    };
    for (let i = 0; i < l.strips; i++) Object.assign(state.params, { [`Strip[${i}].Mute`]: 0, [`Strip[${i}].Gain`]: 0, [`Strip[${i}].Label`]: '' });
    for (let i = 0; i < l.buses.length; i++) Object.assign(state.params, { [`Bus[${i}].Mute`]: 0, [`Bus[${i}].Gain`]: 0, [`Bus[${i}].Label`]: '' });
    for (const [k, v] of Object.entries(opts.labels || {})) state.params[`${k}.Label`] = String(v);
    const [a, b, c, d] = String(opts.version || `${typeNum}.1.1.9`).split('.').map((x) => Number(x) & 0xff);
    const packed = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    const rec = (entry) => {
        state.calls.push(entry);
        try {
            if (typeof record === 'function') record({ kind: 'voicemeeter-fake', ...entry });
            else if (Array.isArray(record)) record.push({ kind: 'voicemeeter-fake', ...entry });
        } catch { /* ignore */ }
    };
    const up = () => state.running;
    const known = (name) => Object.prototype.hasOwnProperty.call(state.params, name);
    const macroOn = opts.macro !== false;
    const lagged = !!opts.lagged;
    const pushOnPoll = lagged && !!opts.pushOnPoll;
    // One dirty flag + client copy per kind ('params', 'macro'): { changed, refresh, copy, queue }.
    const lag = {
        params: { changed: false, refresh: false, copy: { ...state.params }, queue: [], truth: () => state.params },
        macro: { changed: false, refresh: false, copy: state.macro.slice(), queue: [], truth: () => state.macro },
    };
    const snapshot = (k) => (Array.isArray(lag[k].truth()) ? lag[k].truth().slice() : { ...lag[k].truth() });
    /** A write by Studio: applied now, or at the next poll with pushOnPoll; either way seen as a change. */
    const write = (k, apply) => {
        if (!lagged) return apply();
        if (pushOnPoll) return lag[k].queue.push(apply);
        apply();
        lag[k].changed = true;
    };
    const poll = (k) => {
        const g = lag[k];
        if (!lagged) return 0;
        if (g.refresh) { g.copy = snapshot(k); g.refresh = false; }
        const answer = g.changed ? 1 : 0;
        if (g.changed) { g.changed = false; g.refresh = true; }
        if (g.queue.length) { for (const f of g.queue.splice(0)) f(); g.changed = true; }
        return answer;
    };
    const readParams = () => (lagged ? lag.params.copy : state.params);
    const readMacro = () => (lagged ? lag.macro.copy : state.macro);
    const LOAD_RE = /^Command\.Load = "(.+)";$/;
    const FADE_RE = /^((?:Strip|Bus)\[\d+\])\.FadeTo = \((-?\d+(?:\.\d+)?), (\d+)\);$/;

    return {
        state,
        /** Someone else (the Voicemeeter window, another app) changes a parameter or a macro button. */
        external(name, value) { state.params[name] = value; lag.params.changed = true; },
        externalMacro(button, value) { state.macro[button] = value ? 1 : 0; lag.macro.changed = true; },
        login() { if (state.loggedIn) return -2; state.loggedIn = true; return up() ? 0 : 1; },
        logout() { state.loggedIn = false; return 0; },
        getType: () => (up() ? { rc: 0, value: typeNum } : { rc: -2, value: 0 }),
        getVersion: () => (up() ? { rc: 0, value: packed } : { rc: -2, value: 0 }),
        isParametersDirty: () => (up() ? poll('params') : -2),
        getFloat(name) {
            if (!up()) return { rc: -2, value: 0 };
            if (!known(name) || typeof state.params[name] !== 'number') return { rc: -3, value: 0 };
            return { rc: 0, value: readParams()[name] };
        },
        getString(name) {
            if (!up()) return { rc: -2, value: '' };
            if (!known(name) || typeof state.params[name] !== 'string') return { rc: -3, value: '' };
            return { rc: 0, value: state.params[name] };
        },
        setFloat(name, value) {
            if (!up()) return -2;
            if (!known(name) || typeof state.params[name] !== 'number') return -3;
            write('params', () => { state.params[name] = Math.fround(value); });
            rec({ call: 'setFloat', name, value });
            return 0;
        },
        setParameters(script) {
            if (!up()) return -2;
            state.scripts.push(script);
            const load = script.match(LOAD_RE);
            if (load) { state.loads.push(load[1]); rec({ call: 'load', file: path.basename(load[1]) }); return 0; }
            const fade = script.match(FADE_RE);
            if (fade) {
                if (!known(`${fade[1]}.Gain`)) return 1;
                write('params', () => { state.params[`${fade[1]}.Gain`] = Number(fade[2]); });
                rec({ call: 'fade', name: `${fade[1]}.Gain`, value: Number(fade[2]), ms: Number(fade[3]) });
                return 0;
            }
            return 1;
        },
        hasMacro: macroOn,
        macroIsDirty: () => (macroOn ? (up() ? poll('macro') : -2) : -1),
        macroGetStatus(button) {
            if (!up()) return { rc: -2, value: 0 };
            if (button < 0 || button >= MACRO_BUTTONS) return { rc: -3, value: 0 };
            return { rc: 0, value: readMacro()[button] };
        },
        macroSetStatus(button, value, mode) {
            if (!up()) return -2;
            if (button < 0 || button >= MACRO_BUTTONS) return -3;
            write('macro', () => { state.macro[button] = value ? 1 : 0; });
            state.macroCalls.push({ button, value, mode });
            rec({ call: 'macro', button, value, mode });
            return 0;
        },
        unload() {},
    };
}

module.exports = {
    createVoicemeeter, fakeVoicemeeterBinding, locateVoicemeeterDll, loadVoicemeeterDll, uninstallDir, versionString,
    VOICEMEETER_ACTIONS,
};
