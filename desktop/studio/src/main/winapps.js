'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #58): Windows app control for automations. Off until the streamer ticks "Let automations
 * control apps on this PC" (Tools tab). Steps:
 *   app.window   { program (an .exe file name), action: focus | minimise | restore | close }
 *   app.volume   { program, action: set | mute | unmute | toggle_mute | get, volume (0-100, for set) }
 *
 * Nothing from CertiFried ever becomes a command line. The PowerShell scripts below are fixed text; the program name and
 * the volume reach them only as environment variables (CF_APP_NAME, CF_APP_ACTION, CF_APP_VOLUME), after the checks here:
 * the program name must be a plain .exe file name (processes.js validProcessName) and never one of PROTECTED (Windows
 * itself, Studio; OBS for close). Closing uses taskkill without /F: the program is asked to close and may refuse (unsaved
 * work). Per-app volume goes through Windows' own audio sessions (Core Audio: IAudioSessionManager2 on every active output
 * device, ISimpleAudioVolume per session of that program), compiled from the C# below by Add-Type on each run, so a call
 * takes about a second. No shell is used: spawn(file, args) only.
 *
 *   buildAppCommand({ kind: 'window' | 'volume', program, action, volume }, { env = process.env } = {}) → { file, args, env } | throws bad_params
 *     The PowerShell is Windows PowerShell by its full path from env's %SystemRoot% (win-paths.js); when %SystemRoot%
 *     cannot be trusted: throws failed, nothing is started (cleanup F1).
 *   parseOutput(kind, action, stdout) → result | throws not_running / failed
 *   createAppControl({ enabled, spawnImpl, logger, now, env })
 *     .run(kind, params) → { program, action, ... }   codes: off, bad_params, protected, not_running, failed, rate
 *   At most 20 runs a minute.
 */
const { spawn } = require('node:child_process');
const { validProcessName } = require('./processes');
const { powershellPath, system32Path, NO_SYSTEM_ROOT } = require('./win-paths');

const WINDOW_ACTIONS = Object.freeze(['focus', 'minimise', 'restore', 'close']);
const VOLUME_ACTIONS = Object.freeze(['set', 'mute', 'unmute', 'toggle_mute', 'get']);
// Never touched: Windows itself and Studio; never closed: OBS.
const PROTECTED = Object.freeze(['csrss.exe', 'wininit.exe', 'winlogon.exe', 'lsass.exe', 'services.exe', 'smss.exe', 'svchost.exe', 'dwm.exe', 'explorer.exe',
    'certifried studio.exe', 'certifried-studio.exe', 'conhost.exe', 'fontdrvhost.exe', 'sihost.exe', 'taskmgr.exe', 'powershell.exe', 'cmd.exe']);
const NO_CLOSE = Object.freeze(['obs64.exe', 'obs32.exe', 'obs.exe']);
const err = (code, message) => Object.assign(new Error(message || code), { code });

const PS_ARGS = Object.freeze(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command']);

// The window script: Win32 ShowWindow / SetForegroundWindow on the program's main windows.
const WINDOW_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -Namespace CfWin -Name U -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport(\"user32.dll\")] public static extern bool IsIconic(System.IntPtr h);'",
    '$n = [System.IO.Path]::GetFileNameWithoutExtension($env:CF_APP_NAME)',
    '$ps = @(Get-Process -Name $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [System.IntPtr]::Zero })',
    "if ($ps.Count -eq 0) { Write-Output 'NOT_RUNNING'; exit 0 }",
    '$a = $env:CF_APP_ACTION',
    "foreach ($p in $ps) { $h = $p.MainWindowHandle; if ($a -eq 'minimise') { [void][CfWin.U]::ShowWindow($h, 6) } elseif ($a -eq 'restore') { [void][CfWin.U]::ShowWindow($h, 9) } else { if ([CfWin.U]::IsIconic($h)) { [void][CfWin.U]::ShowWindow($h, 9) }; [void][CfWin.U]::SetForegroundWindow($h) } }",
    "Write-Output ('OK ' + $ps.Count)",
].join('\n');

// The volume script: Core Audio sessions of every process with that name, on every active output device.
const AUDIO_CS = `
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
namespace CfAudio {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCo {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices); }
  [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDeviceCollection {
    [PreserveSig] int GetCount(out int count); [PreserveSig] int Item(int index, out IMMDevice device); }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IAudioSessionManager2 {
    int N1(); int N2(); [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e); }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int count); [PreserveSig] int GetSession(int index, out IAudioSessionControl2 s); }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface IAudioSessionControl2 {
    int N0(); int N1(); int N2(); int N3(); int N4(); int N5(); int N6(); int N7(); int N8(); int N9(); int N10();
    [PreserveSig] int GetProcessId(out uint pid); }
  [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)] interface ISimpleAudioVolume {
    [PreserveSig] int SetMasterVolume(float level, ref Guid ctx); [PreserveSig] int GetMasterVolume(out float level);
    [PreserveSig] int SetMute(bool mute, ref Guid ctx); [PreserveSig] int GetMute(out bool mute); }
  public static class Sessions {
    // Every COM object made here is released before Apply returns (pc-audio.js runs this in a PowerShell that lives on).
    static void Release(object o) { if (o != null && Marshal.IsComObject(o)) Marshal.ReleaseComObject(o); }
    public static string Apply(uint[] pids, string action, float level) {
      var want = new HashSet<uint>(pids); int hit = 0; float last = -1; bool lastMute = false; Guid none = Guid.Empty;
      IMMDeviceEnumerator en = null; IMMDeviceCollection col = null;
      try {
        en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCo(); en.EnumAudioEndpoints(0, 1, out col);
        int dc; col.GetCount(out dc); Guid iid = typeof(IAudioSessionManager2).GUID;
        for (int d = 0; d < dc; d++) {
          IMMDevice dev = null; object o = null; IAudioSessionEnumerator se = null;
          try {
            col.Item(d, out dev); if (dev.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) continue;
            ((IAudioSessionManager2)o).GetSessionEnumerator(out se); int sc; se.GetCount(out sc);
            for (int i = 0; i < sc; i++) {
              IAudioSessionControl2 s = null;
              try {
                se.GetSession(i, out s); uint pid; s.GetProcessId(out pid); if (!want.Contains(pid)) continue;
                var v = (ISimpleAudioVolume)s; hit++;
                if (action == "set") v.SetMasterVolume(level, ref none);
                else if (action == "mute") v.SetMute(true, ref none);
                else if (action == "unmute") v.SetMute(false, ref none);
                else if (action == "toggle_mute") { bool m; v.GetMute(out m); v.SetMute(!m, ref none); }
                v.GetMasterVolume(out last); v.GetMute(out lastMute);
              } finally { Release(s); }
            }
          } finally { Release(se); Release(o); Release(dev); }
        }
      } finally { Release(col); Release(en); }
      return hit == 0 ? "NO_AUDIO" : ("OK " + hit + " " + Math.Round(last * 100) + " " + (lastMute ? "muted" : "on"));
    }
  }
}`;
const VOLUME_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'${AUDIO_CS}\n'@`,
    '$n = [System.IO.Path]::GetFileNameWithoutExtension($env:CF_APP_NAME)',
    '$ids = @(Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id })',
    "if ($ids.Count -eq 0) { Write-Output 'NOT_RUNNING'; exit 0 }",
    'Write-Output ([CfAudio.Sessions]::Apply([uint32[]]$ids, $env:CF_APP_ACTION, [float]([int]$env:CF_APP_VOLUME / 100.0)))',
].join('\n');

function cleanProgram(program, action) {
    const name = validProcessName(program);
    if (!name) throw err('bad_params', 'Name the program file, such as spotify.exe');
    if (PROTECTED.includes(name)) throw err('protected', `${name} is part of Windows or Studio and is never touched`);
    if (action === 'close' && NO_CLOSE.includes(name)) throw err('protected', 'Studio never closes OBS');
    return name;
}

function buildAppCommand({ kind, program, action, volume } = {}, { env = process.env } = {}) {
    const ps = () => {
        const file = powershellPath(env);
        if (!file) throw err('failed', NO_SYSTEM_ROOT);
        return file;
    };
    if (kind === 'window') {
        const a = WINDOW_ACTIONS.includes(action) ? action : null;
        if (!a) throw err('bad_params', 'Pick what to do with the window');
        const name = cleanProgram(program, a);
        // Closing: taskkill (no /F) asks the program to close, like clicking X; the name is one argument, no shell.
        // H16: taskkill.exe by its full System32 path; close: true marks it for run()
        if (a === 'close') {
            const file = system32Path('taskkill.exe', env);
            if (!file) throw err('failed', NO_SYSTEM_ROOT);
            return { file, args: ['/IM', name], env: {}, close: true };
        }
        return { file: ps(), args: [...PS_ARGS, WINDOW_SCRIPT], env: { CF_APP_NAME: name, CF_APP_ACTION: a } };
    }
    if (kind === 'volume') {
        const a = VOLUME_ACTIONS.includes(action) ? action : null;
        if (!a) throw err('bad_params', 'Pick what to do with the sound');
        const name = cleanProgram(program, a);
        let vol = 0;
        if (a === 'set') {
            vol = Number(volume);
            if (volume === '' || volume == null || !Number.isFinite(vol) || vol < 0 || vol > 100) throw err('bad_params', 'The volume is 0 to 100');
            vol = Math.round(vol);
        }
        return { file: ps(), args: [...PS_ARGS, VOLUME_SCRIPT], env: { CF_APP_NAME: name, CF_APP_ACTION: a, CF_APP_VOLUME: String(vol) } };
    }
    throw err('bad_params', 'unknown kind');
}

function parseOutput(kind, action, out) {
    const line = String(out || '').trim().split(/\r?\n/).pop() || '';
    if (line === 'NOT_RUNNING') throw err('not_running', 'That program is not running');
    if (line === 'NO_AUDIO') throw err('not_running', 'That program is not playing through Windows audio right now');
    const m = line.match(/^OK (\d+)(?: (-?\d+) (muted|on))?$/);
    if (!m) throw err('failed', line.slice(0, 160) || 'no answer');
    return kind === 'volume' ? { sessions: Number(m[1]), volume: Number(m[2]), muted: m[3] === 'muted' } : { windows: Number(m[1]) };
}

function createAppControl({ enabled = () => false, spawnImpl = spawn, logger = null, now = () => Date.now(), timeoutMs = 20000, env = process.env } = {}) {
    let runs = [];
    function runChild(cmd) {
        return new Promise((resolve, reject) => {
            let out = '';
            let errText = '';
            const child = spawnImpl(cmd.file, cmd.args, { windowsHide: true, shell: false, env: { ...process.env, ...cmd.env } });
            const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } reject(err('failed', 'Windows did not answer in time')); }, timeoutMs);
            t.unref?.();
            child.stdout?.on('data', (b) => { out += b; if (out.length > 20000) out = out.slice(-20000); });
            child.stderr?.on('data', (b) => { errText += b; if (errText.length > 4000) errText = errText.slice(-4000); });
            child.on('error', (e) => { clearTimeout(t); reject(err('failed', e.message)); });
            child.on('close', (code) => { clearTimeout(t); resolve({ code, out, errText }); });
        });
    }
    return {
        async run(kind, p = {}) {
            if (!enabled()) throw err('off', 'App control is off in Studio (Tools tab)');
            const cmd = buildAppCommand({ kind, program: p.program, action: p.action, volume: p.volume }, { env });
            const t = now();
            runs = runs.filter((x) => t - x < 60_000);
            if (runs.length >= 20) throw err('rate', 'At most 20 app commands a minute');
            runs.push(t);
            const r = await runChild(cmd);
            const name = cmd.env.CF_APP_NAME || validProcessName(p.program);
            if (cmd.close) {
                if (r.code === 128 || /not found/i.test(r.errText)) throw err('not_running', 'That program is not running');
                if (r.code !== 0) throw err('failed', String(r.errText || 'Windows refused').trim().slice(0, 160));
                return { program: name, action: 'close', asked: true };
            }
            if (r.code !== 0) { logger?.info?.('[apps] PowerShell failed', { code: r.code }); throw err('failed', String(r.errText || 'PowerShell failed').trim().split(/\r?\n/)[0].slice(0, 160)); }
            return { program: name, action: p.action, ...parseOutput(kind, p.action, r.out) };
        },
    };
}

module.exports = { WINDOW_ACTIONS, VOLUME_ACTIONS, PROTECTED, NO_CLOSE, AUDIO_CS, buildAppCommand, parseOutput, createAppControl, WINDOW_SCRIPT, VOLUME_SCRIPT };
