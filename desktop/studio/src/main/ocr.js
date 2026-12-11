'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #62): read the text in an OBS source (step obs.ocr, capability 'ocr'). Studio asks OBS for a
 * screenshot of the source (GetSourceScreenshot, PNG, kept in memory and in one temporary file that is deleted at once) and
 * reads it with Windows' own text recognition (Windows.Media.Ocr, part of Windows 10 and 11, offline). The picture never
 * leaves the PC. The text goes back to the automation ({args.<name>}) only because the step asks for it. Off until the
 * streamer ticks "Let automations read text from OBS sources" (Tools tab).
 *
 *   validateOcr(p) → { ok, value, error }   p = { source, language ('' = Windows' own languages, or a tag such as en-US), width (0 = as is) }
 *   OCR_SCRIPT                              fixed PowerShell text; the file and the language reach it only as CF_OCR_FILE / CF_OCR_LANG
 *   parseOcr(stdout) → text                 throws no_language when Windows has no text recognition for that language
 *   createOcr({ obs, enabled, spawnImpl, fsImpl, tmpDir, now, env })  .read(params) → { value, lines, ms }
 *   (both start Windows PowerShell by its full path from env's %SystemRoot%, win-paths.js; untrusted: failed, nothing started)
 *     codes: off, bad_params, obs_not_connected, source_not_found, no_language, failed, rate (10 a minute)
 *
 * 0.2.30: a long-lived reader for the privacy guard (privacy-guard.js), which reads a source every few seconds: one
 * PowerShell started once (OCR_WORKER_SCRIPT, sent as -EncodedCommand) that answers one request per line instead of a new
 * PowerShell per picture. The picture goes over stdin as base64 and is read from memory, never written to disk; the text
 * comes back as one JSON line. Started on the first read, started again on the next read if it died, and stopped by stop().
 *   createOcrWorker({ spawnImpl, timeoutMs, readyTimeoutMs, logger, timers, env })   logger: local log only (why a worker did not start)
 *     recognize(pngBase64) -> text   one request at a time (queued); codes: no_language, failed
 *     stop()                         ends the PowerShell (pending reads fail)
 *     stats() -> { running, spawns }
 */
const fsMod = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { stderrTail } = require('./worker-stderr');
const { powershellPath, NO_SYSTEM_ROOT } = require('./win-paths');

const err = (code, message) => Object.assign(new Error(message || code), { code });

const OCR_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]',
    '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
    '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]',
    '$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]',
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    'function Wait-Op($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }',
    '$file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:CF_OCR_FILE)) ([Windows.Storage.StorageFile])',
    '$stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    '$decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '$bmp = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    'if ($env:CF_OCR_LANG) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($env:CF_OCR_LANG)) } else { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }',
    "if ($null -eq $engine) { Write-Output 'NO_LANGUAGE'; exit 0 }",
    '$res = Wait-Op ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])',
    '$stream.Dispose()',
    "Write-Output 'TEXT'",
    'foreach ($l in $res.Lines) { Write-Output $l.Text }',
].join('\n');

function validateOcr(p = {}) {
    const source = String(p.source ?? '').trim().slice(0, 256);
    if (!source) return { ok: false, error: 'Name the OBS source to read.' };
    const language = String(p.language ?? '').trim();
    if (language && !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,2}$/.test(language)) return { ok: false, error: 'The language is a tag such as en-US, or empty for Windows\' own.' };
    const w = p.width === '' || p.width == null ? 0 : Number(p.width);
    if (!Number.isInteger(w) || (w !== 0 && (w < 8 || w > 4096))) return { ok: false, error: 'The width is 8 to 4096 pixels, or 0 for the source\'s own size.' };
    return { ok: true, value: { source, language, width: w } };
}

function parseOcr(out) {
    const lines = String(out || '').replace(/^﻿/, '').split(/\r?\n/);
    const i = lines.findIndex((l) => l.trim() === 'TEXT' || l.trim() === 'NO_LANGUAGE');
    if (i < 0) throw err('failed', 'Windows did not read the picture');
    if (lines[i].trim() === 'NO_LANGUAGE') throw err('no_language', 'Windows has no text recognition for that language (Settings, Time and language, Language: add it)');
    return lines.slice(i + 1).map((l) => l.trim()).filter(Boolean).join('\n').slice(0, 4000);
}

function createOcr({ obs, enabled = () => false, spawnImpl = spawn, fsImpl = fsMod, tmpDir = os.tmpdir(), now = () => Date.now(), timeoutMs = 30000,
    env: sysEnv = process.env } = {}) {
    let runs = [];
    function runPs(env) {
        return new Promise((resolve, reject) => {
            let out = '';
            let errText = '';
            // Windows PowerShell by its full path (cleanup F1); nothing starts when %SystemRoot% cannot be trusted
            const exe = powershellPath(sysEnv);
            if (!exe) { reject(err('failed', NO_SYSTEM_ROOT)); return; }
            const c = spawnImpl(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', OCR_SCRIPT],
                { windowsHide: true, shell: false, env: { ...process.env, ...env } });
            const t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } reject(err('failed', 'Windows took too long to read the picture')); }, timeoutMs);
            t.unref?.();
            c.stdout?.on('data', (b) => { out += b.toString('utf8'); if (out.length > 64000) out = out.slice(-64000); });
            c.stderr?.on('data', (b) => { errText += b; if (errText.length > 4000) errText = errText.slice(-4000); });
            c.on('error', (e) => { clearTimeout(t); reject(err('failed', e.message)); });
            c.on('close', (code) => { clearTimeout(t); if (code !== 0) reject(err('failed', String(errText || 'PowerShell failed').trim().split(/\r?\n/)[0].slice(0, 160))); else resolve(out); });
        });
    }
    return {
        async read(params = {}) {
            if (!enabled()) throw err('off', 'Reading text from OBS sources is off in Studio (Tools tab)');
            const check = validateOcr(params);
            if (!check.ok) throw err('bad_params', check.error);
            const v = check.value;
            const t = now();
            runs = runs.filter((x) => t - x < 60_000);
            if (runs.length >= 10) throw err('rate', 'At most 10 reads a minute');
            runs.push(t);
            let shot;
            try {
                shot = await obs.call('GetSourceScreenshot', { sourceName: v.source, imageFormat: 'png', ...(v.width ? { imageWidth: v.width } : {}) });
            } catch (e) {
                if (e.code === 'obs_not_connected') throw e;
                throw err('source_not_found', `OBS could not take a picture of ${v.source}`);
            }
            const b64 = String(shot?.imageData || '').replace(/^data:image\/png;base64,/, '');
            if (!b64) throw err('failed', 'OBS sent no picture');
            const file = path.join(tmpDir, `certifried-ocr-${crypto.randomBytes(6).toString('hex')}.png`);
            fsImpl.writeFileSync(file, Buffer.from(b64, 'base64'));
            try {
                const text = parseOcr(await runPs({ CF_OCR_FILE: file, CF_OCR_LANG: v.language }));
                return { value: text, lines: text ? text.split('\n').length : 0, ms: now() - t };
            } finally {
                try { fsImpl.unlinkSync(file); } catch { /* already gone */ }
            }
        },
    };
}

// One request per stdin line: "<id> <png as base64>". One answer per stdout line: {"id","ok","text"} or {"id","ok":false,"error"}.
// The first line is {"ready":true}, or {"ready":false,"error":"no_language"} when Windows has no text recognition language.
const OCR_WORKER_SCRIPT = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
    '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]',
    '$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]',
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    'function Wait-Op($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); [void]$task.Wait(-1); $task.Result }',
    '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    "if ($null -eq $engine) { [Console]::Out.WriteLine('{\"ready\":false,\"error\":\"no_language\"}'); [Console]::Out.Flush(); exit 0 }",
    "[Console]::Out.WriteLine('{\"ready\":true}'); [Console]::Out.Flush()",
    '$reader = [Console]::In',
    'while ($true) {',
    '  $line = $reader.ReadLine()',
    '  if ($null -eq $line) { break }',
    "  $sp = $line.IndexOf(' ')",
    '  if ($sp -lt 1) { continue }',
    '  $id = $line.Substring(0, $sp)',
    '  try {',
    '    $bytes = [Convert]::FromBase64String($line.Substring($sp + 1))',
    '    $ms = New-Object System.IO.MemoryStream(,$bytes)',
    '    $ras = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($ms)',
    '    $decoder = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '    $bmp = Wait-Op ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '    $res = Wait-Op ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])',
    '    $text = (@($res.Lines | ForEach-Object { $_.Text }) -join "`n")',
    '    $bmp.Dispose(); $ras.Dispose(); $ms.Dispose()',
    '    $out = @{ id = $id; ok = $true; text = [string]$text } | ConvertTo-Json -Compress',
    '  } catch {',
    '    $out = @{ id = $id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress',
    '  }',
    '  [Console]::Out.WriteLine($out); [Console]::Out.Flush()',
    '}',
].join('\n');
const OCR_WORKER_ENCODED = Buffer.from(OCR_WORKER_SCRIPT, 'utf16le').toString('base64');

function createOcrWorker({ spawnImpl = spawn, timeoutMs = 20000, readyTimeoutMs = 45000, logger = null, timers = { setTimeout, clearTimeout }, env = process.env } = {}) {
    const setTimer = timers.setTimeout;     // injectable so a test can fire a timer that was already due when cleared (D4)
    const clearTimer = timers.clearTimeout;
    // 0.2.31 (cleanup D1): the same worker identity rules as pc-audio.js. Each worker has its own read buffer; a ready line,
    // an answer, an exit or an error counts only for the worker it came from, so a replaced worker's late exit never fails
    // the new one and an old worker's answer never resolves a read sent to the new one (an old empty answer must never
    // become a clean privacy check). A worker that fails to start is ended, never reused.
    // Cleanup D3: why a worker did not start (ready false, no ready in time, gone before ready) goes to the local log with
    // the last lines it wrote to stderr; never into the error, which reaches the window.
    let child = null;
    let ready = null;
    let readyWait = null;   // { c, settle } for the worker whose ready line is awaited
    let seq = 0;
    let spawns = 0;
    let lastNotReady = null;   // the reason last logged; logged again only when it changes or after a worker started
    let queue = Promise.resolve();
    const pending = new Map();   // id -> { c, resolve, reject }

    // Fails what waits on worker c (every worker when c is omitted).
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
        try { m = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if ('ready' in m) {
            if (readyWait?.c !== c) return;
            if (m.ready === true) readyWait.settle(null);
            else if (m.error === 'no_language') readyWait.settle(err('no_language', 'Windows has no text recognition language (Settings, Time and language, Language: add one)'), true);
            else readyWait.settle(err('failed', 'The text reader could not start'), true);
            return;
        }
        const p = pending.get(String(m.id));
        if (!p || p.c !== c) return;
        pending.delete(String(m.id));
        if (m.ok === true) p.resolve(String(m.text ?? '')); else p.reject(err('failed', 'Windows could not read the picture'));
    }
    function start(exe) {
        if (readyWait) readyWait.settle(err('failed', 'The text reader stopped'));
        spawns++;
        let buf = '';
        const c = spawnImpl(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', OCR_WORKER_ENCODED],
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
                        errs.whenDone((stderr) => { try { logger?.warn?.('[ocr] the text reader did not start', { reason: e.message, stderr }); } catch { /* ignore */ } });
                    }
                },
            };
        });
        ready.catch(() => {});
        timer = setTimer(() => { if (readyWait?.c === c) readyWait.settle(err('failed', 'The text reader did not start in time'), true); }, readyTimeoutMs);
        timer.unref?.();
        c.stdout?.on('data', (b) => {
            buf += b.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(c, line); }
            if (buf.length > 1_000_000) buf = '';
        });
        c.stdin?.on('error', () => {});
        const gone = () => {
            if (child === c) { child = null; ready = null; }
            if (readyWait?.c === c) readyWait.settle(err('failed', 'The text reader stopped'), true);
            failAll(err('failed', 'The text reader stopped'), c);
        };
        c.on('error', gone);
        c.on('exit', gone);
    }
    async function one(b64) {
        if (!child) {
            const exe = powershellPath(env);
            if (!exe) throw err('failed', NO_SYSTEM_ROOT);
            start(exe);
        }
        const c = child;
        try {
            await ready;
        } catch (e) {
            if (child === c) kill();   // a failed start is never reused: the next read starts afresh
            throw e;
        }
        if (!c || child !== c) throw err('failed', 'The text reader stopped');
        const id = String(++seq);
        return new Promise((resolve, reject) => {
            const t = setTimer(() => { pending.delete(id); reject(err('failed', 'Windows took too long to read the picture')); if (child === c) kill(); }, timeoutMs);
            t.unref?.();
            pending.set(id, { c, resolve: (v) => { clearTimer(t); resolve(v); }, reject: (e) => { clearTimer(t); reject(e); } });
            try { c.stdin.write(`${id} ${b64}\n`); } catch (e) { pending.delete(id); clearTimer(t); reject(err('failed', e.message)); }
        });
    }
    return {
        recognize(pngBase64) {
            const b64 = String(pngBase64 || '').replace(/^data:image\/[a-z]+;base64,/, '');
            if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return Promise.reject(err('failed', 'No picture to read'));
            const run = queue.then(() => one(b64));
            queue = run.catch(() => {});
            return run;
        },
        stop() { kill(); failAll(err('failed', 'The text reader was stopped')); },
        stats: () => ({ running: !!child, spawns }),
    };
}

module.exports = { OCR_SCRIPT, OCR_WORKER_SCRIPT, validateOcr, parseOcr, createOcr, createOcrWorker };
