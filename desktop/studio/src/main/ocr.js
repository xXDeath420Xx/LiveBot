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
 *   createOcr({ obs, enabled, spawnImpl, fsImpl, tmpDir, now })  .read(params) → { value, lines, ms }
 *     codes: off, bad_params, obs_not_connected, source_not_found, no_language, failed, rate (10 a minute)
 */
const fsMod = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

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

function createOcr({ obs, enabled = () => false, spawnImpl = spawn, fsImpl = fsMod, tmpDir = os.tmpdir(), now = () => Date.now(), timeoutMs = 30000 } = {}) {
    let runs = [];
    function runPs(env) {
        return new Promise((resolve, reject) => {
            let out = '';
            let errText = '';
            const c = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', OCR_SCRIPT],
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

module.exports = { OCR_SCRIPT, validateOcr, parseOcr, createOcr };
