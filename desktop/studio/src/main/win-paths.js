'use strict';
/*
 * Studio 0.2.31: where Windows' own programs are (cleanup F1). Every Windows program Studio starts by itself
 * (Windows PowerShell, Explorer) is started by its full path inside %SystemRoot%, never by a bare name (which Windows
 * would also look for in the current folder and on PATH).
 *
 *   systemRoot(env = process.env)  -> 'C:\\Windows' | null   %SystemRoot% when it is a plain drive path; null when it is
 *                                     missing, relative, a share or device path (\\server, \\?\, \\.\), has a '.' or '..'
 *                                     part, or one of " < > | ? *. %windir% is never used instead.
 *   windowsPath(env, ...parts)     -> a path inside it | null
 *   powershellPath(env)            -> %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe | null
 *   system32Path(file, env)        -> %SystemRoot%\System32\<file> | null   (H16: tasklist.exe, taskkill.exe, icacls.exe, mode.com)
 *   NO_SYSTEM_ROOT                 the message for a caller that refuses to start anything when it is null
 */
const path = require('node:path');

const NO_SYSTEM_ROOT = 'Windows did not say where its own folder is (SystemRoot)';

function systemRoot(env = process.env) {
    const raw = typeof env?.SystemRoot === 'string' ? env.SystemRoot.trim() : '';
    if (!/^[A-Za-z]:[\\/]/.test(raw) || /(^|[\\/])\.\.?([\\/]|$)/.test(raw.slice(2)) || /[\0"<>|?*]/.test(raw)) return null;
    return path.win32.normalize(raw).replace(/\\+$/, '') || null;
}
function windowsPath(env, ...parts) {
    const root = systemRoot(env);
    return root ? path.win32.join(root, ...parts) : null;
}
const powershellPath = (env = process.env) => windowsPath(env, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const system32Path = (file, env = process.env) => windowsPath(env, 'System32', file);

module.exports = { systemRoot, windowsPath, powershellPath, system32Path, NO_SYSTEM_ROOT };
