'use strict';
/*
 * Studio 0.2.30: the Windows default playback device's endpoint id ({0.0.0.00000000}.{guid}, the same form OBS stores in
 * a capture's device_id and in the profile's MonitoringDeviceId), for VOD-safe music's monitoring loop check (vod-safe.js)
 * when one side says "default" and the other names a device. Read only: one small PowerShell that asks Windows' own
 * MMDeviceEnumerator (GetDefaultAudioEndpoint, render, console role: the device OBS means by "default"), only when it is
 * needed, and the answer (or the failure) is kept for ttlMs (60 s) so a check every minute runs it at most once a minute.
 * Spawned without a shell; nothing from outside goes into the command.
 *
 *   ENDPOINT_SCRIPT                fixed PowerShell text, sent as -EncodedCommand (no quoting on the command line)
 *   parseEndpoint(stdout) → id | null
 *   createDefaultPlayback({ spawnImpl, now, ttlMs, timeoutMs, platform, env })  .get() → Promise<id | null>  (never rejects)
 *     Windows PowerShell by its full path from env's %SystemRoot% (win-paths.js); untrusted: null, nothing started (F1)
 */
const childProcess = require('node:child_process');
const { powershellPath } = require('./win-paths');

const ENDPOINT_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'namespace CertiFriedAudio {',
    '  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator { }',
    '  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDeviceEnumerator {',
    '    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);',
    '    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);',
    '  }',
    '  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  interface IMMDevice {',
    '    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, out IntPtr iface);',
    '    [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);',
    '    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);',
    '  }',
    '  public static class Endpoint {',
    '    public static string DefaultPlayback() {',
    '      IMMDeviceEnumerator e = (IMMDeviceEnumerator)(new MMDeviceEnumerator());',
    '      IMMDevice d;',
    '      if (e.GetDefaultAudioEndpoint(0, 0, out d) != 0 || d == null) return "";',
    '      string id;',
    '      if (d.GetId(out id) != 0 || id == null) return "";',
    '      return id;',
    '    }',
    '  }',
    '}',
    "'@",
    "Write-Output ('ENDPOINT ' + [CertiFriedAudio.Endpoint]::DefaultPlayback())",
].join('\n');

const ENCODED = Buffer.from(ENDPOINT_SCRIPT, 'utf16le').toString('base64');
const ID = /\{[0-9.]+\}\.\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}/i;

function parseEndpoint(out) {
    const line = String(out || '').split(/\r?\n/).find((l) => l.startsWith('ENDPOINT '));
    const m = line ? ID.exec(line) : null;
    return m ? m[0].toLowerCase() : null;
}

function createDefaultPlayback({ spawnImpl = null, now = () => Date.now(), ttlMs = 60_000, timeoutMs = 15_000, platform = process.platform, env = process.env } = {}) {
    let cache = null;     // { at, value }
    let inflight = null;
    function ask() {
        return new Promise((resolve) => {
            let out = '';
            let done = false;
            let t = null;
            const finish = (v) => { if (!done) { done = true; clearTimeout(t); resolve(v); } };
            const exe = powershellPath(env);
            if (!exe) { resolve(null); return; }
            let c;
            try {
                c = (spawnImpl || childProcess.spawn)(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', ENCODED],
                    { windowsHide: true, shell: false });
            } catch { resolve(null); return; }
            t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } finish(null); }, timeoutMs);
            t.unref?.();
            c.stdout?.on('data', (b) => { out += b.toString('utf8'); if (out.length > 16000) out = out.slice(-16000); });
            c.stderr?.on('data', () => {});
            c.on('error', () => finish(null));
            c.on('close', () => finish(parseEndpoint(out)));
        });
    }
    return {
        async get() {
            if (!spawnImpl && platform !== 'win32') return null;
            if (cache && now() - cache.at < ttlMs) return cache.value;
            if (!inflight) {
                inflight = ask().then((value) => { cache = { at: now(), value }; return value; }).finally(() => { inflight = null; });
            }
            return inflight;
        },
    };
}

module.exports = { ENDPOINT_SCRIPT, parseEndpoint, createDefaultPlayback };
