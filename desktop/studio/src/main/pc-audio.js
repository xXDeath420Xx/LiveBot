'use strict';
/*
 * Studio 0.2.31: PC voice commands, volume and mute. One long-lived PowerShell (the same pattern as ocr.js
 * createOcrWorker): started on the first call with -EncodedCommand, one JSON request per stdin line, one JSON answer per
 * stdout line, one request at a time (queued), started again on the next call if it died, ended by stop().
 *
 *   master  the default playback device (render, console role): IAudioEndpointVolume volume and mute
 *   mic     the default recording device (capture, console role): IAudioEndpointVolume mute only
 *   app     a program's audio sessions on every active playback device: winapps.js AUDIO_CS (ISimpleAudioVolume)
 *
 * The script text is fixed. Values reach it only inside the JSON request line on stdin, after the checks here: a volume is
 * an integer 0-100 (anything else is bad_params, never clamped), a program is a plain .exe file name
 * (processes.validProcessName) and never one of winapps.PROTECTED. A bad request never starts PowerShell.
 * up / down = the current volume ± 10, held inside 0-100 (a get, then a set, inside one queued turn).
 *
 *   createPcAudio({ spawnImpl, timeoutMs = 5000, readyTimeoutMs = 20000, logger, timers, env = process.env })   timers: { setTimeout, clearTimeout } (tests)
 *     env: where %SystemRoot% is read. Windows PowerShell is started by its full path (win-paths.js powershellPath); when
 *     %SystemRoot% cannot be trusted nothing is started and the call fails (cleanup F1).
 *     logger: local log only. Why a helper did not start (ready false, no ready in time, gone before ready) is logged with
 *     the last lines it wrote to stderr; never put into an error, which can reach the window and the voice log.
 *     master(op: get|set|up|down|mute|unmute, value?) -> { volume, muted }
 *     mic(op: get|mute|unmute)                        -> { muted }
 *     defaultPlayback()                               -> { name, iface } | null (no default playback device); read only.
 *       name: the device's own name (PKEY_Device_DeviceDesc, "Voicemeeter Input"); iface: its driver's interface name
 *       (PKEY_DeviceInterface_FriendlyName, "VB-Audio Voicemeeter VAIO"). Cleanup L1 (R49): pc-vm-master.js
 *     app(process, op: get|set|up|down|mute|unmute, value?) -> { sessions, volume, muted }
 *     stop()                                          ends the PowerShell (waiting calls fail)
 *     stats() -> { running, spawns }
 *   codes: bad_params, protected, not_running (program not running or not playing), failed
 */
const { spawn } = require('node:child_process');
const { validProcessName } = require('./processes');
const { AUDIO_CS, PROTECTED, parseOutput } = require('./winapps');
const { stderrTail } = require('./worker-stderr');
const { powershellPath, NO_SYSTEM_ROOT } = require('./win-paths');

const err = (code, message) => Object.assign(new Error(message || code), { code });

const MASTER_OPS = Object.freeze(['get', 'set', 'up', 'down', 'mute', 'unmute']);
const MIC_OPS = Object.freeze(['get', 'mute', 'unmute']);
const STEP = 10;

// The default devices' endpoint volume. Its own Add-Type (own assembly), so its interface declarations never meet AUDIO_CS's.
// vtables: IMMDeviceEnumerator (EnumAudioEndpoints, GetDefaultAudioEndpoint, ...), IMMDevice (Activate, ...),
// IAudioEndpointVolume (Register/UnregisterControlChangeNotify, GetChannelCount, Set/GetMasterVolumeLevel[Scalar],
// Set/GetChannelVolumeLevel[Scalar], SetMute, GetMute, ...), declared in order up to the last method used.
const ENDPOINT_CS = `
using System; using System.Runtime.InteropServices;
namespace CfEndpoint {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCo {}
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device); }
  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    [PreserveSig] int OpenPropertyStore(int access, out IPropertyStore store); }
  [StructLayout(LayoutKind.Sequential)] struct PropertyKey { public Guid fmtid; public int pid; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IPropertyStore {
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int GetAt(int index, out PropertyKey key);
    [PreserveSig] int GetValue(ref PropertyKey key, IntPtr value); }
  [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IAudioEndpointVolume {
    [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
    [PreserveSig] int GetChannelCount(out uint count);
    [PreserveSig] int SetMasterVolumeLevel(float levelDb, ref Guid ctx);
    [PreserveSig] int SetMasterVolumeLevelScalar(float level, ref Guid ctx);
    [PreserveSig] int GetMasterVolumeLevel(out float levelDb);
    [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
    [PreserveSig] int SetChannelVolumeLevel(uint channel, float levelDb, ref Guid ctx);
    [PreserveSig] int SetChannelVolumeLevelScalar(uint channel, float level, ref Guid ctx);
    [PreserveSig] int GetChannelVolumeLevel(uint channel, out float levelDb);
    [PreserveSig] int GetChannelVolumeLevelScalar(uint channel, out float level);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute); }
  public static class Volume {
    const int RENDER = 0, CAPTURE = 1, CONSOLE = 0, CLSCTX_ALL = 23;
    // This PowerShell lives for the whole session: every COM object a request creates is released before it answers.
    static void Release(object o) { if (o != null && Marshal.IsComObject(o)) Marshal.ReleaseComObject(o); }
    static IAudioEndpointVolume Open(int flow, out IMMDeviceEnumerator en, out IMMDevice dev) {
      dev = null; en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCo();
      if (en.GetDefaultAudioEndpoint(flow, CONSOLE, out dev) != 0 || dev == null) return null;
      Guid iid = typeof(IAudioEndpointVolume).GUID; object o;
      if (dev.Activate(ref iid, CLSCTX_ALL, IntPtr.Zero, out o) != 0 || o == null) { Release(o); return null; }
      return (IAudioEndpointVolume)o;
    }
    static void Check(int hr) { if (hr != 0) Marshal.ThrowExceptionForHR(hr); }
    [DllImport("ole32.dll")] static extern int PropVariantClear(IntPtr value);
    // A text property (VT_LPWSTR) of the store, "" when it has none. The PROPVARIANT is a zeroed 64-byte block (its size is
    // 16 or 24 bytes): vt at 0, the string pointer at 8; cleared and freed before this returns.
    static string Text(IPropertyStore s, string fmtid, int pid) {
      PropertyKey k = new PropertyKey(); k.fmtid = new Guid(fmtid); k.pid = pid;
      IntPtr pv = Marshal.AllocCoTaskMem(64);
      try {
        for (int i = 0; i < 64; i++) Marshal.WriteByte(pv, i, 0);
        if (s.GetValue(ref k, pv) != 0) return "";
        string r = Marshal.ReadInt16(pv) == 31 ? Marshal.PtrToStringUni(Marshal.ReadIntPtr(pv, 8)) : null;
        PropVariantClear(pv);
        return (r ?? "").Replace('\\t', ' ').Replace('\\r', ' ').Replace('\\n', ' ');
      } finally { Marshal.FreeCoTaskMem(pv); }
    }
    // Read only: the default playback device's name (PKEY_Device_DeviceDesc) and its interface's (PKEY_DeviceInterface_FriendlyName).
    public static string PlaybackName() {
      IMMDeviceEnumerator en = null; IMMDevice dev = null; IPropertyStore s = null;
      try {
        en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCo();
        if (en.GetDefaultAudioEndpoint(RENDER, CONSOLE, out dev) != 0 || dev == null) return "NO_DEVICE";
        Check(dev.OpenPropertyStore(0, out s));
        return "OK " + Text(s, "a45c254e-df1c-4efd-8020-67d146a850e0", 2) + "\\t" + Text(s, "026e516e-b814-414b-83cd-856d6fef4822", 2);
      } finally { Release(s); Release(dev); Release(en); }
    }
    public static string Master(string op, int value) {
      if (op != "get" && op != "set" && op != "mute" && op != "unmute") return "BAD_OP";
      if (op == "set" && (value < 0 || value > 100)) return "BAD_VALUE";
      IMMDeviceEnumerator en = null; IMMDevice dev = null; IAudioEndpointVolume v = null;
      try {
        v = Open(RENDER, out en, out dev); if (v == null) return "NO_DEVICE"; Guid none = Guid.Empty;
        if (op == "set") Check(v.SetMasterVolumeLevelScalar(value / 100f, ref none));
        else if (op == "mute") Check(v.SetMute(true, ref none));
        else if (op == "unmute") Check(v.SetMute(false, ref none));
        float level; bool muted; Check(v.GetMasterVolumeLevelScalar(out level)); Check(v.GetMute(out muted));
        return "OK " + (int)Math.Round(level * 100) + " " + (muted ? "muted" : "on");
      } finally { Release(v); Release(dev); Release(en); }
    }
    public static string Mic(string op) {
      if (op != "get" && op != "mute" && op != "unmute") return "BAD_OP";
      IMMDeviceEnumerator en = null; IMMDevice dev = null; IAudioEndpointVolume v = null;
      try {
        v = Open(CAPTURE, out en, out dev); if (v == null) return "NO_DEVICE"; Guid none = Guid.Empty;
        if (op == "mute") Check(v.SetMute(true, ref none));
        else if (op == "unmute") Check(v.SetMute(false, ref none));
        bool muted; Check(v.GetMute(out muted));
        return "OK " + (muted ? "muted" : "on");
      } finally { Release(v); Release(dev); Release(en); }
    }
  }
}`;

// One request per stdin line: {"id","target":"master"|"mic"|"app","op","value"?,"name"?}.
// One answer per stdout line: {"id","ok":true,"out":"OK ..."|"NOT_RUNNING"|"NO_AUDIO"|"NO_DEVICE"|...} or {"id","ok":false,"error"}.
// The first line is {"ready":true}, or {"ready":false} when the audio code could not be compiled (the reason on stderr).
const PC_AUDIO_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    'try {',
    `Add-Type -TypeDefinition @'${AUDIO_CS}\n'@`,
    `Add-Type -TypeDefinition @'${ENDPOINT_CS}\n'@`,
    "} catch { [Console]::Error.WriteLine([string]$_.Exception.Message); [Console]::Out.WriteLine('{\"ready\":false}'); [Console]::Out.Flush(); exit 0 }",
    "[Console]::Out.WriteLine('{\"ready\":true}'); [Console]::Out.Flush()",
    '$reader = [Console]::In',
    'while ($true) {',
    '  $line = $reader.ReadLine()',
    '  if ($null -eq $line) { break }',
    '  $id = $null',
    '  try {',
    '    $q = $line | ConvertFrom-Json',
    '    $id = [string]$q.id',
    '    $op = [string]$q.op',
    '    $v = [int]$q.value',
    "    if ($q.target -eq 'master') { $res = [CfEndpoint.Volume]::Master($op, $v) }",
    "    elseif ($q.target -eq 'mic') { $res = [CfEndpoint.Volume]::Mic($op) }",
    "    elseif ($q.target -eq 'device') { $res = [CfEndpoint.Volume]::PlaybackName() }",
    "    elseif ($q.target -eq 'app') {",
    "      if ($op -notin @('get', 'set', 'mute', 'unmute')) { $res = 'BAD_OP' }",
    "      elseif ($v -lt 0 -or $v -gt 100) { $res = 'BAD_VALUE' }",
    '      else {',
    '        $n = [System.IO.Path]::GetFileNameWithoutExtension([string]$q.name)',
    '        $ids = [uint32[]]@(Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })',
    "        if ($ids.Count -eq 0) { $res = 'NOT_RUNNING' } else { $res = [CfAudio.Sessions]::Apply($ids, $op, [float]($v / 100.0)) }",
    '      }',
    '    }',
    "    else { $res = 'BAD_OP' }",
    '    $out = @{ id = $id; ok = $true; out = [string]$res } | ConvertTo-Json -Compress',
    '  } catch {',
    '    $out = @{ id = $id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress',
    '  }',
    '  [Console]::Out.WriteLine($out); [Console]::Out.Flush()',
    '}',
].join('\n');
const PC_AUDIO_ENCODED = Buffer.from(PC_AUDIO_SCRIPT, 'utf16le').toString('base64');

/** An integer 0-100 (a number, or digits as text), else null. Never clamped. */
function cleanVolume(v) {
    const n = typeof v === 'string' && /^\s*\d{1,3}\s*$/.test(v) ? Number(v) : v;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 100 ? n : null;
}
function cleanOp(op, ops) {
    if (!ops.includes(op)) throw err('bad_params', `Pick one of: ${ops.join(', ')}`);
    return op;
}
function cleanSet(op, value) {
    if (op !== 'set') return undefined;
    const v = cleanVolume(value);
    if (v === null) throw err('bad_params', 'The volume is a whole number from 0 to 100');
    return v;
}
function cleanProgram(program) {
    const name = validProcessName(program);
    if (!name) throw err('bad_params', 'Name the program file, such as spotify.exe');
    if (PROTECTED.includes(name)) throw err('protected', `${name} is part of Windows or Studio and is never touched`);
    return name;
}
const stepFrom = (volume, op) => Math.max(0, Math.min(100, volume + (op === 'up' ? STEP : -STEP)));

function parseEndpoint(target, out) {
    if (out === 'NO_DEVICE') throw err('failed', target === 'mic' ? 'Windows has no default recording device' : 'Windows has no default playback device');
    if (out === 'BAD_VALUE') throw err('bad_params', 'The volume is a whole number from 0 to 100');
    if (target === 'mic') {
        const m = /^OK (muted|on)$/.exec(out);
        if (!m) throw err('failed', out.slice(0, 160) || 'no answer');
        return { muted: m[1] === 'muted' };
    }
    const m = /^OK (\d{1,3}) (muted|on)$/.exec(out);
    if (!m) throw err('failed', out.slice(0, 160) || 'no answer');
    return { volume: Number(m[1]), muted: m[2] === 'muted' };
}
/** "OK <name>\t<iface>" → { name, iface }; NO_DEVICE → null. */
function parseDevice(out) {
    if (out === 'NO_DEVICE') return null;
    const m = /^OK ([^\t]*)\t(.*)$/s.exec(out);
    if (!m) throw err('failed', out.slice(0, 160) || 'no answer');
    return { name: m[1].trim().slice(0, 200), iface: m[2].trim().slice(0, 200) };
}
function parseApp(op, out) {
    if (out === 'BAD_VALUE') throw err('bad_params', 'The volume is a whole number from 0 to 100');
    const r = parseOutput('volume', op, out);   // NOT_RUNNING / NO_AUDIO → not_running; anything else unexpected → failed
    return { sessions: r.sessions, volume: r.volume, muted: r.muted };
}

function createPcAudio({ spawnImpl = spawn, timeoutMs = 5000, readyTimeoutMs = 20000, logger = null, timers = { setTimeout, clearTimeout }, env = process.env } = {}) {
    const setTimer = timers.setTimeout;     // injectable so a test can fire a timer that was already due when cleared (D4)
    const clearTimer = timers.clearTimeout;
    let child = null;
    let ready = null;
    let readyWait = null;   // { c, settle } for the worker whose ready line is awaited
    let seq = 0;
    let spawns = 0;
    let lastNotReady = null;   // the reason last logged; logged again only when it changes or after a worker started
    let queue = Promise.resolve();
    const pending = new Map();

    // Fails what waits on worker c (every worker when c is omitted). A replaced worker's late exit never fails the new one's.
    function failAll(e, c) {
        if (readyWait && (!c || readyWait.c === c)) readyWait.settle(e);
        for (const [id, p] of pending) if (!c || p.c === c) { pending.delete(id); p.reject(e); }
    }
    function kill() {
        const c = child;
        child = null;
        ready = null;
        if (c) { try { c.stdin?.end(); } catch { /* gone */ } try { c.kill(); } catch { /* gone */ } }
    }
    function onLine(c, line) {
        let m;
        try { m = JSON.parse(line.replace(/^﻿/, '')); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if ('ready' in m) {
            if (readyWait?.c === c) readyWait.settle(m.ready === true ? null : err('failed', 'The Windows audio helper could not start'), true);
            return;
        }
        const p = pending.get(String(m.id));
        if (!p || p.c !== c) return;
        pending.delete(String(m.id));
        if (m.ok === true) p.resolve(String(m.out ?? ''));
        else p.reject(err('failed', `Windows audio refused: ${String(m.error || 'no reason given').slice(0, 160)}`));
    }
    function start(exe) {
        if (readyWait) readyWait.settle(err('failed', 'The Windows audio helper stopped'));
        spawns++;
        let buf = '';
        const c = spawnImpl(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', PC_AUDIO_ENCODED],
            { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        child = c;
        const errs = stderrTail(c.stderr, { timers });
        // Ready (e null) or not (e): answered once, by this worker's line, its own timer, its exit or stop(). The timer is
        // cleared when answered and only ever answers for this worker; a worker that failed to start is ended, never kept.
        let timer = null;
        ready = new Promise((resolve, reject) => {
            readyWait = {
                c,
                settle(e, notReady = false) {
                    if (readyWait?.c !== c) return;
                    readyWait = null;
                    clearTimer(timer);
                    if (!e) { lastNotReady = null; resolve(); return; }
                    reject(e);
                    if (child === c) kill();
                    if (notReady && e.message !== lastNotReady) {
                        lastNotReady = e.message;
                        errs.whenDone((stderr) => { try { logger?.warn?.('[pc-audio] the Windows audio helper did not start', { reason: e.message, stderr }); } catch { /* ignore */ } });
                    }
                },
            };
        });
        ready.catch(() => {});
        timer = setTimer(() => { if (readyWait?.c === c) readyWait.settle(err('failed', 'The Windows audio helper did not start in time'), true); }, readyTimeoutMs);
        timer.unref?.();
        c.stdout?.on('data', (b) => {
            buf += b.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(c, line); }
            if (buf.length > 100_000) buf = '';
        });
        c.stdin?.on('error', () => {});
        const gone = () => {
            if (child === c) { child = null; ready = null; }
            if (readyWait?.c === c) readyWait.settle(err('failed', 'The Windows audio helper stopped'), true);
            failAll(err('failed', 'The Windows audio helper stopped'), c);
        };
        c.on('error', gone);
        c.on('exit', gone);
    }
    // One request to the worker; resolves with its "out" string.
    async function send(req) {
        if (!child) {
            const exe = powershellPath(env);
            if (!exe) throw err('failed', NO_SYSTEM_ROOT);
            start(exe);
        }
        const c = child;
        try {
            await ready;
        } catch (e) {
            if (child === c) kill();   // a failed start is never reused: the next call starts afresh
            throw e;
        }
        if (!c || child !== c) throw err('failed', 'The Windows audio helper stopped');
        const id = String(++seq);
        return new Promise((resolve, reject) => {
            const t = setTimer(() => { pending.delete(id); reject(err('failed', 'Windows audio did not answer in time')); if (child === c) kill(); }, timeoutMs);
            t.unref?.();
            pending.set(id, { c, resolve: (v) => { clearTimer(t); resolve(v); }, reject: (e) => { clearTimer(t); reject(e); } });
            try { c.stdin.write(`${JSON.stringify({ id, ...req })}\n`); } catch (e) { pending.delete(id); clearTimer(t); reject(err('failed', e.message)); }
        });
    }
    function queued(job) {
        const run = queue.then(job);
        queue = run.catch(() => {});
        return run;
    }
    // get, set, mute, unmute go as they are; up / down read the volume, then set it ± 10 (held inside 0-100).
    async function apply(target, op, value, name, parse) {
        const base = name ? { target, name } : { target };
        if (op !== 'up' && op !== 'down') return parse(op, await send({ ...base, op, ...(op === 'set' ? { value } : {}) }));
        const now = parse('get', await send({ ...base, op: 'get' }));
        return parse('set', await send({ ...base, op: 'set', value: stepFrom(now.volume, op) }));
    }
    const endpoint = (target) => (op, out) => parseEndpoint(target, out);

    return {
        master(op, value) {
            try {
                const o = cleanOp(op, MASTER_OPS);
                const v = cleanSet(o, value);
                return queued(() => apply('master', o, v, null, endpoint('master')));
            } catch (e) { return Promise.reject(e); }
        },
        mic(op) {
            try {
                const o = cleanOp(op, MIC_OPS);
                return queued(() => apply('mic', o, undefined, null, endpoint('mic')));
            } catch (e) { return Promise.reject(e); }
        },
        app(program, op, value) {
            try {
                const name = cleanProgram(program);
                const o = cleanOp(op, MASTER_OPS);
                const v = cleanSet(o, value);
                return queued(() => apply('app', o, v, name, parseApp));
            } catch (e) { return Promise.reject(e); }
        },
        defaultPlayback() {
            return queued(async () => parseDevice(await send({ target: 'device' })));
        },
        stop() { kill(); failAll(err('failed', 'The Windows audio helper was stopped')); },
        stats: () => ({ running: !!child, spawns }),
    };
}

module.exports = { PC_AUDIO_SCRIPT, ENDPOINT_CS, MASTER_OPS, MIC_OPS, createPcAudio, cleanVolume };
