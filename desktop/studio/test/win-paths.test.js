'use strict';
/*
 * Cleanup F1 (fix round 1): every Windows PowerShell Studio starts runs by its full path inside %SystemRoot%
 * (src/main/win-paths.js), never by its bare name; when %SystemRoot% cannot be trusted nothing is started and the caller
 * fails cleanly. Every spawn here is a fake: nothing starts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { systemRoot, windowsPath, powershellPath, NO_SYSTEM_ROOT } = require('../src/main/win-paths');
const { createPcAudio } = require('../src/main/pc-audio');
const { createOcr, createOcrWorker } = require('../src/main/ocr');
const { createDefaultPlayback } = require('../src/main/audio-endpoint');
const { createVoice } = require('../src/main/voice');
const { buildAppCommand, createAppControl } = require('../src/main/winapps');

const GOOD = { SystemRoot: 'D:\\Win' };
const PS = 'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const BAD = [{}, { SystemRoot: '' }, { SystemRoot: 'Windows' }, { SystemRoot: '.\\Windows' }, { SystemRoot: '\\\\evil\\share\\Windows' },
    { SystemRoot: 'C:\\Windows\\..\\Users\\x' }, { SystemRoot: '\\\\?\\C:\\Windows' }, { windir: 'C:\\Windows' }];

/** A spawn that records the file and never really starts anything (the child says nothing and ends at once, code 1). */
function recorder() {
    const files = [];
    const spawn = (file, args, opts) => {
        files.push(file);
        const c = new EventEmitter();
        c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
        c.kill = () => {};
        setImmediate(() => { c.emit('exit', 1); c.emit('close', 1); });
        return c;
    };
    return { files, spawn };
}

test('win-paths: only a plain drive %SystemRoot%; powershellPath is the Windows PowerShell inside it', () => {
    assert.equal(systemRoot({ SystemRoot: 'C:\\Windows' }), 'C:\\Windows');
    assert.equal(windowsPath(GOOD, 'explorer.exe'), 'D:\\Win\\explorer.exe');
    assert.equal(powershellPath(GOOD), PS);
    for (const env of BAD) assert.equal(powershellPath(env), null, JSON.stringify(env));
    assert.equal(typeof NO_SYSTEM_ROOT, 'string');
});

test('F1: no quoted "powershell.exe" is left in src/main outside the name lists and win-paths itself', () => {
    const dir = path.join(__dirname, '..', 'src', 'main');
    // the program-name lists (never started from): pc-lists HOST_EXES, pc-run RUNNERS, winapps PROTECTED, programs SHELLS
    // (Task 2.10b: shells the app refuses to start); and the one place the full path is built (win-paths powershellPath)
    const lists = /const (?:HOST_EXES|RUNNERS|PROTECTED|SHELLS) = (?:new Set|Object\.freeze)\(\[[^\]]*\]\);|const powershellPath = [^;]*;/g;
    let seen = 0;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        seen += (src.match(lists) || []).length;
        assert.doesNotMatch(src.replace(lists, ''), /['"`]powershell\.exe['"`]/i, f);
    }
    assert.equal(seen, 5, 'the five allowed places were found (the check would be empty otherwise)');
});

test('pc-audio: Windows PowerShell by its full path; an untrusted %SystemRoot% fails the call and starts nothing', async () => {
    const r = recorder();
    const a = createPcAudio({ spawnImpl: r.spawn, env: GOOD, readyTimeoutMs: 20 });
    await assert.rejects(a.master('get'));
    assert.deepEqual(r.files, [PS]);
    for (const env of BAD) {
        const b = recorder();
        const x = createPcAudio({ spawnImpl: b.spawn, env });
        await assert.rejects(x.master('get'), (e) => e.code === 'failed' && e.message === NO_SYSTEM_ROOT, JSON.stringify(env));
        assert.deepEqual(b.files, [], JSON.stringify(env));
    }
});

test('ocr worker and one-shot reader: full path; untrusted %SystemRoot%: failed, nothing started (no picture left behind)', async () => {
    const r = recorder();
    const w = createOcrWorker({ spawnImpl: r.spawn, env: GOOD, readyTimeoutMs: 20 });
    await assert.rejects(w.recognize(Buffer.from('png').toString('base64')));
    assert.deepEqual(r.files, [PS]);
    const obs = { call: async () => ({ imageData: Buffer.from('png').toString('base64') }) };
    for (const env of BAD) {
        const b = recorder();
        const x = createOcrWorker({ spawnImpl: b.spawn, env });
        await assert.rejects(x.recognize(Buffer.from('png').toString('base64')), (e) => e.code === 'failed' && e.message === NO_SYSTEM_ROOT);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-f1-'));
        const o = createOcr({ obs, enabled: () => true, spawnImpl: b.spawn, tmpDir: tmp, env });
        await assert.rejects(o.read({ source: 'Game' }), (e) => e.code === 'failed' && e.message === NO_SYSTEM_ROOT);
        assert.deepEqual(b.files, [], JSON.stringify(env));
        assert.deepEqual(fs.readdirSync(tmp), [], 'the picture is deleted');
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    const g = recorder();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-f1-'));
    const one = createOcr({ obs, enabled: () => true, spawnImpl: g.spawn, tmpDir: tmp, env: GOOD });
    await assert.rejects(one.read({ source: 'Game' }));        // it ends at once: failed, but it was started by its full path
    assert.deepEqual(g.files, [PS]);
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('audio-endpoint: full path; untrusted %SystemRoot%: null, nothing started', async () => {
    const r = recorder();
    const ok = createDefaultPlayback({ spawnImpl: r.spawn, env: GOOD });
    assert.equal(await ok.get(), null);
    assert.deepEqual(r.files, [PS]);
    for (const env of BAD) {
        const b = recorder();
        assert.equal(await createDefaultPlayback({ spawnImpl: b.spawn, env }).get(), null);
        assert.deepEqual(b.files, [], JSON.stringify(env));
    }
});

test('voice (Windows speech helper): full path; untrusted %SystemRoot%: state error, nothing started', () => {
    for (const [env, want] of [[GOOD, [PS]], ...BAD.map((e) => [e, []])]) {
        const b = recorder();
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-f1-'));
        const v = createVoice({ helperPath: 'C:\\x\\speech-helper.ps1', spawnImpl: b.spawn, tmpDir: tmp, env });
        v.setPhrases(['start the raid']);
        v.start();
        assert.deepEqual(b.files, want, JSON.stringify(env));
        if (!want.length) assert.deepEqual([v.status().state, v.status().error], ['error', NO_SYSTEM_ROOT]);
        v.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('winapps (automation app control): full path; untrusted %SystemRoot%: failed, nothing started', async () => {
    assert.equal(buildAppCommand({ kind: 'window', program: 'spotify.exe', action: 'focus' }, { env: GOOD }).file, PS);
    assert.equal(buildAppCommand({ kind: 'volume', program: 'spotify.exe', action: 'mute' }, { env: GOOD }).file, PS);
    for (const env of BAD) {
        assert.throws(() => buildAppCommand({ kind: 'volume', program: 'spotify.exe', action: 'mute' }, { env }), { code: 'failed' });
        const b = recorder();
        const a = createAppControl({ enabled: () => true, spawnImpl: b.spawn, env });
        await assert.rejects(a.run('volume', { program: 'spotify.exe', action: 'mute' }), { code: 'failed' });
        assert.deepEqual(b.files, [], JSON.stringify(env));
    }
});

// ── cleanup H16: tasklist.exe, taskkill.exe, icacls.exe and mode.com by their full System32 path too ──

const SYS = (f) => `D:\\Win\\System32\\${f}`;

test('H16: system32Path is the file inside %SystemRoot%\\System32, null when %SystemRoot% cannot be trusted', () => {
    const { system32Path } = require('../src/main/win-paths');
    assert.equal(system32Path('tasklist.exe', GOOD), SYS('tasklist.exe'));
    assert.equal(system32Path('mode.com', GOOD), SYS('mode.com'));
    for (const env of BAD) assert.equal(system32Path('taskkill.exe', env), null, JSON.stringify(env));
});

test('H16: no Windows tool is started by its bare name anywhere in src/main', () => {
    const dir = path.join(__dirname, '..', 'src', 'main');
    const bare = /\b(?:execFileSync|execFile|spawnImpl|spawn|execFileImpl)\(\s*['"`](?:tasklist|taskkill|icacls|mode|nvidia-smi|powershell|explorer|cmd)(?:\.exe|\.com)?['"`]/i;
    const named = /['"`](?:tasklist|taskkill|icacls)(?:\.exe)?['"`]|['"`]mode\.com['"`]/i;
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.doesNotMatch(src, bare, f);
        // the only quoted names left are the ones handed to system32Path
        const left = src.replace(/system32Path\(\s*['"`][^'"`]+['"`]/g, '');
        assert.doesNotMatch(left, named, f);
    }
});

test('H16: local-key icacls: full path; untrusted %SystemRoot%: not started, logged, not fatal', () => {
    const { restrictToUser } = require('../src/main/local-key');
    const calls = [];
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-h16-'));
    const file = path.join(tmp, 'k.bin');
    fs.writeFileSync(file, 'x');
    assert.equal(restrictToUser(file, { platform: 'win32', user: 'T', env: GOOD, execFileSync: (cmd, args) => { calls.push(cmd); } }), true);
    assert.deepEqual(calls, [SYS('icacls.exe')]);
    for (const env of BAD) {
        const warns = [];
        assert.equal(restrictToUser(file, { platform: 'win32', user: 'T', env, logger: { warn: (m, meta) => warns.push(meta) }, execFileSync: (cmd) => { calls.push(cmd); } }), false);
        assert.equal(warns.length, 1);
    }
    assert.equal(calls.length, 1, 'never started without a trusted %SystemRoot%');
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('H16: obs-docks isObsRunning: full tasklist path; untrusted %SystemRoot%: "cannot tell" (null), not started', async () => {
    const { isObsRunning } = require('../src/main/obs-docks');
    const calls = [];
    const ef = (out) => (cmd, args, opts, cb) => { calls.push(cmd); setImmediate(() => cb(null, out, '')); };
    assert.equal(await isObsRunning({ env: GOOD, execFile: ef('"obs64.exe","1"\r\n') }), true);
    assert.equal(await isObsRunning({ env: GOOD, execFile: ef('"explorer.exe","1"\r\n') }), false);
    assert.deepEqual(calls, [SYS('tasklist.exe'), SYS('tasklist.exe')]);
    for (const env of BAD) assert.equal(await isObsRunning({ env, execFile: ef('') }), null);
    assert.equal(calls.length, 2);
});

test('H16: obs-sources closeApps: tasklist and taskkill by full path; untrusted %SystemRoot%: failed, nothing started', async () => {
    const { closeApps } = require('../src/main/obs-sources');
    const calls = [];
    const up = { 'Firebot v5.exe': true };
    const execFile = (cmd, args, opts, cb) => {
        calls.push(cmd);
        let out;
        if (cmd === SYS('tasklist.exe')) { const img = args[1].replace('IMAGENAME eq ', ''); out = up[img] ? `"${img}","1"\r\n` : 'INFO: none\r\n'; }
        else if (cmd === SYS('taskkill.exe')) { up[args[1]] = false; out = ''; }
        else throw new Error(`started ${cmd}`);
        setImmediate(() => cb(null, out, ''));
    };
    const r = await closeApps({ apps: ['firebot'] }, { execFile, platform: 'win32', wait: async () => {}, settleMs: 0, env: GOOD });
    assert.equal(r.apps[0].closed, true);
    assert.deepEqual(calls, [SYS('tasklist.exe'), SYS('taskkill.exe'), SYS('tasklist.exe')]);
    for (const env of BAD) await assert.rejects(closeApps({ apps: ['firebot'] }, { execFile, platform: 'win32', env }), (e) => e.code === 'failed' && e.message === NO_SYSTEM_ROOT);
    assert.equal(calls.length, 3);
});

test('H16: printers: mode.com by full path; untrusted %SystemRoot%: mode.com is not started (the port is still tried)', async () => {
    const { createPrinters } = require('../src/main/printers');
    const fakeFs = { open: (p, m, cb) => cb(null, 7), write: (fd, buf, o, l, pos, cb) => cb(null), close: (fd, cb) => cb() };
    for (const [env, want] of [[GOOD, [SYS('mode.com')]], ...BAD.map((e) => [e, []])]) {
        const b = recorder();
        const p = createPrinters({ getList: () => [{ id: 's', name: 'Sign', kind: 'serial', com: 'COM3', baud: 9600 }], enabled: () => true, fsImpl: fakeFs, spawnImpl: b.spawn, env });
        assert.equal((await p.send({ device: 'Sign', text: 'ON' })).bytes, 3, JSON.stringify(env));
        assert.deepEqual(b.files, want, JSON.stringify(env));
    }
});

test('H16: processes tasklist: full path; untrusted %SystemRoot%: rejected, nothing started', async () => {
    const { tasklist } = require('../src/main/processes');
    const seen = [];
    const execFile = (file, args, opts, cb) => { seen.push(file); cb(null, '"obs64.exe","1"\r\n'); };
    assert.deepEqual([...(await tasklist({ env: GOOD, execFile }))], ['obs64.exe']);
    assert.deepEqual(seen, [SYS('tasklist.exe')]);
    for (const env of BAD) await assert.rejects(tasklist({ env, execFile }), { message: NO_SYSTEM_ROOT });
    assert.equal(seen.length, 1);
});

test('H16: winapps close: taskkill by full path; untrusted %SystemRoot%: failed, nothing started', async () => {
    assert.deepEqual(buildAppCommand({ kind: 'window', program: 'discord.exe', action: 'close' }, { env: GOOD }), { file: SYS('taskkill.exe'), args: ['/IM', 'discord.exe'], env: {}, close: true });
    for (const env of BAD) {
        assert.throws(() => buildAppCommand({ kind: 'window', program: 'discord.exe', action: 'close' }, { env }), (e) => e.code === 'failed' && e.message === NO_SYSTEM_ROOT);
        const b = recorder();
        const a = createAppControl({ enabled: () => true, spawnImpl: b.spawn, env });
        await assert.rejects(a.run('window', { program: 'discord.exe', action: 'close' }), { code: 'failed' });
        assert.deepEqual(b.files, []);
    }
});
