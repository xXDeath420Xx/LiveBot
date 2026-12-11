'use strict';
/*
 * PC voice commands (0.2.31): volume and mute through one long-lived PowerShell (src/main/pc-audio.js).
 * Every behaviour test runs against a fake spawned worker (PassThrough stdin/stdout) that keeps a pretend mixer in memory:
 * nothing here changes the PC's real volume or mute. The one real-Windows test only reads (master and mic 'get'), and only
 * when CF_TEST_AUDIO=1.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
// cleanup F1: Windows PowerShell is started by its full path inside %SystemRoot% (a fixed one off Windows)
if (!process.env.SystemRoot) process.env.SystemRoot = 'C:\\Windows';
const PS_EXE = require('../src/main/win-paths').powershellPath();
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createPcAudio, PC_AUDIO_SCRIPT } = require('../src/main/pc-audio');
const { AUDIO_CS } = require('../src/main/winapps');

// ---- a fake worker over a pretend mixer -------------------------------------------------------------------------
function fakeWorker(opts = {}) {
    const mixer = {
        master: { volume: 30, muted: false },
        mic: { muted: false },
        apps: { 'spotify.exe': { sessions: 2, volume: 50, muted: false }, 'discord.exe': { sessions: 1, volume: 5, muted: false } },
        ...(opts.mixer || {}),
    };
    const w = { mixer, children: [], requests: [], spawns: 0, args: [] };
    const base = (q) => {
        if (q.target === 'master') {
            const m = mixer.master;
            if (q.op === 'set') m.volume = q.value; else if (q.op === 'mute') m.muted = true; else if (q.op === 'unmute') m.muted = false;
            return `OK ${m.volume} ${m.muted ? 'muted' : 'on'}`;
        }
        if (q.target === 'mic') {
            if (q.op === 'mute') mixer.mic.muted = true; else if (q.op === 'unmute') mixer.mic.muted = false;
            return `OK ${mixer.mic.muted ? 'muted' : 'on'}`;
        }
        if (q.target === 'device') {
            const d = opts.device === undefined ? { name: 'Speakers', iface: 'Realtek USB Audio' } : opts.device;
            return d ? `OK ${d.name}\t${d.iface}` : 'NO_DEVICE';
        }
        if (q.target === 'app') {
            const a = mixer.apps[q.name];
            if (!a) return 'NOT_RUNNING';
            if (q.op === 'set') a.volume = q.value; else if (q.op === 'mute') a.muted = true; else if (q.op === 'unmute') a.muted = false;
            return `OK ${a.sessions} ${a.volume} ${a.muted ? 'muted' : 'on'}`;
        }
        return 'BAD';
    };
    const answer = opts.answer || base;
    w.spawn = (file, args, o) => {
        w.spawns++;
        w.args.push(args);
        assert.equal(file, PS_EXE);
        assert.equal(o.shell, false);
        assert.equal(o.windowsHide, true);
        const c = new EventEmitter();
        c.stdin = new PassThrough();
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        c.n = w.children.length;
        // lateExit: kill() does not emit 'exit'; the test emits it later (a replaced worker that is slow to go).
        c.kill = () => { c.killed = true; c.stdin.end(); if (!opts.lateExit) setImmediate(() => c.emit('exit', 1)); };
        w.children.push(c);
        readline.createInterface({ input: c.stdin }).on('line', (line) => {
            const q = JSON.parse(line);
            w.requests.push(q);
            let out = answer(q, w, c);
            if (out === undefined) out = base(q);                       // undefined: the pretend mixer answers
            if (out === null) return;                                   // never answers
            const reply = typeof out === 'object' ? { id: q.id, ...out } : { id: q.id, ok: true, out };
            setImmediate(() => c.stdout.write(`${JSON.stringify(reply)}\r\n`));
        });
        if (opts.ready !== null) setImmediate(() => c.stdout.write(opts.ready || '{"ready":true}\r\n'));
        return c;
    };
    return w;
}
const strip = (reqs) => reqs.map(({ id, ...rest }) => rest);
// Promises whose only pending work is an unref'd timer need something holding the event loop open.
async function holdingLoop(fn) {
    const keep = setInterval(() => {}, 1000);
    try { return await fn(); } finally { clearInterval(keep); }
}

test('round trip: one PowerShell, one JSON request per line, answers parsed into { volume, muted } / { muted } / { sessions, volume, muted }', async () => {
    const w = fakeWorker();
    const a = createPcAudio({ spawnImpl: w.spawn });
    assert.deepEqual(a.stats(), { running: false, spawns: 0 }, 'nothing starts until the first call');
    assert.deepEqual(await a.master('get'), { volume: 30, muted: false });
    assert.deepEqual(await a.master('set', 40), { volume: 40, muted: false });
    assert.deepEqual(await a.master('mute'), { volume: 40, muted: true });
    assert.deepEqual(await a.master('unmute'), { volume: 40, muted: false });
    assert.deepEqual(await a.mic('get'), { muted: false });
    assert.deepEqual(await a.mic('mute'), { muted: true });
    assert.deepEqual(await a.mic('unmute'), { muted: false });
    assert.deepEqual(await a.app('Spotify.exe', 'set', 25), { sessions: 2, volume: 25, muted: false });
    assert.deepEqual(await a.app('spotify.exe', 'mute'), { sessions: 2, volume: 25, muted: true });
    assert.deepEqual(await a.app('spotify.exe', 'get'), { sessions: 2, volume: 25, muted: true });
    // Queued: several at once still go one at a time, in order, to the same worker.
    const all = await Promise.all([a.master('set', 10), a.mic('get'), a.app('discord.exe', 'unmute')]);
    assert.deepEqual(all, [{ volume: 10, muted: false }, { muted: false }, { sessions: 1, volume: 5, muted: false }]);
    assert.deepEqual(a.stats(), { running: true, spawns: 1 }, 'one PowerShell for every call');
    assert.deepEqual(strip(w.requests), [
        { target: 'master', op: 'get' },
        { target: 'master', op: 'set', value: 40 },
        { target: 'master', op: 'mute' },
        { target: 'master', op: 'unmute' },
        { target: 'mic', op: 'get' },
        { target: 'mic', op: 'mute' },
        { target: 'mic', op: 'unmute' },
        { target: 'app', op: 'set', value: 25, name: 'spotify.exe' },
        { target: 'app', op: 'mute', name: 'spotify.exe' },
        { target: 'app', op: 'get', name: 'spotify.exe' },
        { target: 'master', op: 'set', value: 10 },
        { target: 'mic', op: 'get' },
        { target: 'app', op: 'unmute', name: 'discord.exe' },
    ]);
    assert.equal(new Set(w.requests.map((q) => q.id)).size, w.requests.length, 'every request has its own id');
    a.stop();
});

test('the script is fixed text sent as -EncodedCommand; values reach it only inside the JSON request line', async () => {
    const w = fakeWorker();
    const a = createPcAudio({ spawnImpl: w.spawn });
    await a.app('spotify.exe', 'set', 42);
    const args = w.args[0];
    const i = args.indexOf('-EncodedCommand');
    assert.ok(i > 0);
    assert.equal(Buffer.from(args[i + 1], 'base64').toString('utf16le'), PC_AUDIO_SCRIPT);
    assert.ok(!args.some((x) => /spotify|42/i.test(x)), 'no value on the command line');
    assert.ok(!/spotify/i.test(PC_AUDIO_SCRIPT));
    // The script carries winapps' sessions code for apps and IAudioEndpointVolume for the default devices.
    assert.ok(PC_AUDIO_SCRIPT.includes(AUDIO_CS.trim()), 'reuses winapps AUDIO_CS');
    assert.match(PC_AUDIO_SCRIPT, /5CDF2C82-841E-4546-9722-0CF74078229A/i, 'IAudioEndpointVolume');
    assert.match(PC_AUDIO_SCRIPT, /GetDefaultAudioEndpoint/);
    assert.match(PC_AUDIO_SCRIPT, /SetMasterVolumeLevelScalar/);
    a.stop();
});

test('up and down move 10 points from the current volume, held inside 0-100', async () => {
    const w = fakeWorker({ mixer: { master: { volume: 95, muted: false } } });
    const a = createPcAudio({ spawnImpl: w.spawn });
    assert.deepEqual(await a.master('up'), { volume: 100, muted: false });
    assert.deepEqual(await a.master('up'), { volume: 100, muted: false });
    assert.deepEqual(await a.master('down'), { volume: 90, muted: false });
    assert.deepEqual(await a.app('discord.exe', 'down'), { sessions: 1, volume: 0, muted: false }, '5 - 10 stops at 0');
    assert.deepEqual(await a.app('spotify.exe', 'up'), { sessions: 2, volume: 60, muted: false });
    assert.deepEqual(strip(w.requests), [
        { target: 'master', op: 'get' }, { target: 'master', op: 'set', value: 100 },
        { target: 'master', op: 'get' }, { target: 'master', op: 'set', value: 100 },
        { target: 'master', op: 'get' }, { target: 'master', op: 'set', value: 90 },
        { target: 'app', op: 'get', name: 'discord.exe' }, { target: 'app', op: 'set', value: 0, name: 'discord.exe' },
        { target: 'app', op: 'get', name: 'spotify.exe' }, { target: 'app', op: 'set', value: 60, name: 'spotify.exe' },
    ]);
    // An app that is not running: the get says so and nothing is set.
    await assert.rejects(a.app('obs64.exe', 'up'), { code: 'not_running' });
    assert.equal(w.requests.at(-1).op, 'get');
    a.stop();
});

test('set 140 and other bad values or ops are bad_params, and nothing is spawned', async () => {
    const w = fakeWorker();
    const a = createPcAudio({ spawnImpl: w.spawn });
    await assert.rejects(a.master('set', 140), { code: 'bad_params' });
    for (const v of [-1, 101, 40.5, NaN, Infinity, undefined, null, '', 'forty', '40abc', true, [40]]) {
        await assert.rejects(a.master('set', v), { code: 'bad_params' }, `master set ${String(v)}`);
        await assert.rejects(a.app('spotify.exe', 'set', v), { code: 'bad_params' }, `app set ${String(v)}`);
    }
    for (const op of ['boost', '', undefined, 'toggle_mute', 'SET']) {
        await assert.rejects(a.master(op), { code: 'bad_params' }, `master ${String(op)}`);
        await assert.rejects(a.app('spotify.exe', op), { code: 'bad_params' }, `app ${String(op)}`);
    }
    for (const op of ['set', 'up', 'down', 'boost']) await assert.rejects(a.mic(op, 40), { code: 'bad_params' }, `mic ${op}`);
    assert.equal(w.spawns, 0, 'never spawned');
    assert.deepEqual(a.stats(), { running: false, spawns: 0 });
    // 0 and 100 are fine, and a number said as digits ("40") too.
    assert.deepEqual(await a.master('set', 0), { volume: 0, muted: false });
    assert.deepEqual(await a.master('set', 100), { volume: 100, muted: false });
    assert.deepEqual(await a.master('set', '40'), { volume: 40, muted: false });
    a.stop();
});

test("app('svchost.exe', 'mute') is protected, a name that is not a plain .exe is bad_params, neither spawns", async () => {
    const w = fakeWorker();
    const a = createPcAudio({ spawnImpl: w.spawn });
    await assert.rejects(a.app('svchost.exe', 'mute'), { code: 'protected' });
    await assert.rejects(a.app('SvcHost.EXE', 'get'), { code: 'protected' });
    await assert.rejects(a.app('CertiFried Studio.exe', 'set', 10), { code: 'protected' });
    for (const name of ['spotify', '..\\x.exe', 'C:\\Windows\\x.exe', 'a*.exe', '', undefined, 'x.exe; calc']) {
        await assert.rejects(a.app(name, 'mute'), { code: 'bad_params' }, String(name));
    }
    assert.equal(w.spawns, 0);
});

test('a worker that dies is started again on the next call; what was waiting fails', async () => {
    const w = fakeWorker({ answer: (q, ww) => (q.op === 'mute' && ww.children.length === 1 ? null : `OK 30 ${q.op === 'mute' ? 'muted' : 'on'}`) });
    const a = createPcAudio({ spawnImpl: w.spawn });
    assert.deepEqual(await a.master('get'), { volume: 30, muted: false });
    const waiting = a.master('mute');               // never answered by the first worker...
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    w.children[0].emit('exit', 1);                   // ...which dies
    await assert.rejects(waiting, { code: 'failed' });
    assert.equal(a.stats().running, false);
    assert.deepEqual(await a.master('mute'), { volume: 30, muted: true });
    assert.deepEqual(a.stats(), { running: true, spawns: 2 }, 'started again on the next call');
    a.stop();
    assert.equal(w.children[1].killed, true);
    assert.equal(a.stats().running, false);
});

test('a request with no answer fails with failed after timeoutMs, and the stuck worker is replaced', async () => {
    let silent = true;
    const w = fakeWorker({ answer: () => (silent ? null : 'OK 30 on') });
    const a = createPcAudio({ spawnImpl: w.spawn, timeoutMs: 60 });
    const t0 = Date.now();
    await holdingLoop(() => assert.rejects(a.master('get'), { code: 'failed' }));
    assert.ok(Date.now() - t0 >= 50, 'waited for timeoutMs');
    assert.equal(w.children[0].killed, true, 'the stuck PowerShell is ended');
    silent = false;
    assert.deepEqual(await a.master('get'), { volume: 30, muted: false });
    assert.equal(a.stats().spawns, 2);
    a.stop();
});

test('a worker that never says ready fails after readyTimeoutMs; one that cannot start says failed', async () => {
    const w = fakeWorker({ ready: null });
    const a = createPcAudio({ spawnImpl: w.spawn, readyTimeoutMs: 60 });
    await holdingLoop(() => assert.rejects(a.master('get'), { code: 'failed' }));
    assert.equal(w.children[0].killed, true);
    a.stop();
    const bw = fakeWorker({ ready: '{"ready":false}\n' });
    const bad = createPcAudio({ spawnImpl: bw.spawn });
    await assert.rejects(bad.mic('get'), { code: 'failed' });
    assert.equal(bw.children[0].killed, true, 'a worker that could not start is ended, not kept');
    await assert.rejects(bad.mic('get'), { code: 'failed' });
    assert.equal(bw.spawns, 2, 'the next call starts a fresh one instead of reusing a failed start');
    bad.stop();
});

test("a stale ready timer from an earlier worker never blocks a later one", async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const w = fakeWorker({ ready: null });
    const a = createPcAudio({ spawnImpl: w.spawn, readyTimeoutMs: 1500 });
    await holdingLoop(async () => {
        const first = a.master('get');
        await sleep(1000);
        w.children[0].emit('exit', 1);               // c1 dies while starting; its 1500 ms ready timer is still set
        await assert.rejects(first, { code: 'failed' });
        const second = a.master('get');                // c2 starts at about 1000 ms
        await sleep(1000);                               // c1's timer (about 1500 ms) would have fired, c2's (about 2500 ms) has not: 500 ms either side
        w.children[1].stdout.write('{"ready":true}\n');
        assert.deepEqual(await second, { volume: 30, muted: false });
        assert.deepEqual(await a.master('set', 20), { volume: 20, muted: false });
        assert.deepEqual(a.stats(), { running: true, spawns: 2 });
    });
    a.stop();
});

// Cleanup D4: the test above passes through either defence (the ready timer is cleared when its worker is answered, and a
// timer only answers for its own worker). Fake timers whose clear is only recorded (as if the callback were already due)
// leave the guard as the only defence, and show the clear separately.
function lateTimers() {
    const list = [];
    return {
        list,
        setTimeout(fn, ms) { const h = { fn, ms, cleared: false, unref() { return h; } }; list.push(h); return h; },
        clearTimeout(h) { if (h) h.cleared = true; },
    };
}
test('D4: a stale ready timer that fires anyway (already due when cleared) never answers a later worker\'s start', async () => {
    const timers = lateTimers();
    const w = fakeWorker({ ready: null });
    const a = createPcAudio({ spawnImpl: w.spawn, readyTimeoutMs: 1000, timers });
    const first = a.master('get');
    await new Promise((r) => setImmediate(r));
    const t1 = timers.list.find((h) => h.ms === 1000);
    w.children[0].emit('exit', 1);                     // c1 dies while starting
    await assert.rejects(first, { code: 'failed' });
    assert.equal(t1.cleared, true, 'defence 1: the ready timer is cleared once its worker is answered');
    const second = a.master('get');                    // c2 starts
    await new Promise((r) => setImmediate(r));
    assert.equal(timers.list.filter((h) => h.ms === 1000).length, 2);
    t1.fn();                                           // c1's timer fires anyway
    w.children[1].stdout.write('{"ready":true}\n');
    assert.deepEqual(await second, { volume: 30, muted: false }, 'defence 2: a timer only answers for its own worker');
    assert.equal(w.children[1].killed, undefined);
    a.stop();
});

// Cleanup D2: these held since 8c6444c (per-worker buffer, ready lines tied to their worker); pinned here.
test('D2: each worker has its own read buffer: a replaced worker\'s half line never spoils the new worker\'s ready line', async () => {
    const w = fakeWorker({ lateExit: true, ready: null, answer: (q, ww, c) => (c.n === 0 ? null : undefined) });
    const a = createPcAudio({ spawnImpl: w.spawn, timeoutMs: 60, readyTimeoutMs: 400 });
    await holdingLoop(async () => {
        const first = a.master('get');
        await new Promise((r) => setImmediate(r));
        w.children[0].stdout.write('{"ready":true}\n');
        await assert.rejects(first, { code: 'failed' });          // c1 never answered: timed out and killed (exit comes later)
        const second = a.master('get');
        await new Promise((r) => setImmediate(r));
        w.children[0].stdout.write('{"id":"1","ok":true,"ou');    // c1 (replaced) writes half a line
        w.children[1].stdout.write('{"ready":true}\n');           // c2's ready line
        assert.deepEqual(await second, { volume: 30, muted: false });
    });
    a.stop();
});

test('D2: a ready line from a replaced worker never answers the new worker\'s start', async () => {
    const w = fakeWorker({ lateExit: true, ready: null, answer: (q, ww, c) => (c.n === 0 ? null : undefined) });
    const a = createPcAudio({ spawnImpl: w.spawn, timeoutMs: 2000, readyTimeoutMs: 5000 });
    await holdingLoop(async () => {
        const first = a.master('get');
        await new Promise((r) => setImmediate(r));
        w.children[0].stdout.write('{"ready":true}\n');
        await new Promise((r) => setImmediate(r));
        a.stop();                                                   // c1 stopped (its exit comes later)
        await assert.rejects(first, { code: 'failed' });
        const second = a.master('get');
        await new Promise((r) => setImmediate(r));
        w.children[0].stdout.write('{"ready":true}\n');            // the old worker's ready line...
        await new Promise((r) => setImmediate(r));
        w.children[1].stdout.write('{"ready":false}\n');           // ...and the new one cannot start
        const t0 = Date.now();
        await assert.rejects(second, (e) => e.code === 'failed' && /could not start/.test(e.message));
        assert.ok(Date.now() - t0 < 1000, 'failed at once, not after the request timeout');
        assert.equal(w.children[1].killed, true);
    });
    a.stop();
});

test('D2: an answer from a replaced worker never resolves a request sent to the new worker', async () => {
    const w = fakeWorker({ lateExit: true, answer: () => null });
    const a = createPcAudio({ spawnImpl: w.spawn, timeoutMs: 80 });
    await holdingLoop(async () => {
        await assert.rejects(a.master('get'), { code: 'failed' });  // c1 timed out and was killed, still writing
        const second = a.master('get');
        while (w.requests.length < 2) await new Promise((r) => setImmediate(r));
        const id = w.requests[1].id;
        w.children[0].stdout.write(`${JSON.stringify({ id, ok: true, out: 'OK 99 muted' })}\n`);   // the old worker
        await new Promise((r) => setImmediate(r));
        w.children[1].stdout.write(`${JSON.stringify({ id, ok: true, out: 'OK 30 on' })}\n`);      // the one asked
        assert.deepEqual(await second, { volume: 30, muted: false });
    });
    a.stop();
});

// ---- D3: why the helper did not start, in the local log only ----------------------------------------------------
function fakeLogger() {
    const lines = [];
    const at = (level) => (m, meta) => lines.push({ level, m, meta });
    return { lines, info: at('info'), warn: at('warn'), error: at('error') };
}
async function until(fn, ms = 2000) {
    const t0 = Date.now();
    while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 5)); }
}

test('D3: the script says on stderr why the audio code could not be compiled; that reason goes to the local log, never into the error', async () => {
    assert.match(PC_AUDIO_SCRIPT, /\} catch \{ \[Console\]::Error\.WriteLine\(\[string\]\$_\.Exception\.Message\); \[Console\]::Out\.WriteLine\('\{"ready":false\}'\)/);
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const a = createPcAudio({ spawnImpl: w.spawn, logger });
    const first = a.master('get');
    await new Promise((r) => setImmediate(r));
    const c = w.children[0];
    c.stdout.write('{"ready":false}\n');
    c.stderr.write('c:\\Users\\x\\AppData\\Local\\Temp\\abc.0.cs(12) : error CS0246: The type IAudioSessionControl2 could not be found\r\n');
    const e = await first.catch((x) => x);
    assert.equal(e.code, 'failed');
    assert.doesNotMatch(e.message, /CS0246|AppData/, 'stderr (it can hold paths) never goes into the error message');
    c.stderr.end();
    await until(() => logger.lines.length);
    assert.equal(logger.lines.length, 1);
    assert.equal(logger.lines[0].level, 'warn');
    assert.match(logger.lines[0].m, /audio helper did not start/);
    assert.equal(logger.lines[0].meta.reason, e.message);
    assert.deepEqual(logger.lines[0].meta.stderr, ['c:\\Users\\x\\AppData\\Local\\Temp\\abc.0.cs(12) : error CS0246: The type IAudioSessionControl2 could not be found']);
    a.stop();
});

test('D3: a helper that exits before ready is logged with stderr that arrives after the exit; one that started, or stop(), is not', async () => {
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const a = createPcAudio({ spawnImpl: w.spawn, logger });
    const first = a.master('get');
    await new Promise((r) => setImmediate(r));
    w.children[0].emit('exit', 1);
    await assert.rejects(first, { code: 'failed' });
    w.children[0].stderr.end('Add-Type : boom\n');
    await until(() => logger.lines.length);
    assert.deepEqual(logger.lines[0].meta, { reason: 'The Windows audio helper stopped', stderr: ['Add-Type : boom'] });
    // Started fine, then died: not a "did not start".
    const ok = fakeWorker();
    const b = createPcAudio({ spawnImpl: ok.spawn, logger });
    await b.master('get');
    ok.children[0].stderr.end('late noise\n');
    ok.children[0].emit('exit', 1);
    // stop() while it starts: not logged either.
    const s = fakeWorker({ ready: null });
    const c = createPcAudio({ spawnImpl: s.spawn, logger });
    const p = c.master('get');
    await new Promise((r) => setImmediate(r));
    c.stop();
    await assert.rejects(p, { code: 'failed' });
    s.children[0].stderr.end('bye\n');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(logger.lines.length, 1);
    a.stop(); b.stop();
});

test('review: a reason the helper did not start is logged once; again only when the reason changes or after a helper started', async () => {
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const a = createPcAudio({ spawnImpl: w.spawn, logger });
    const attempt = async (line) => {
        const p = a.master('get');
        while (w.children.length === 0 || w.children.at(-1).answered) await new Promise((r) => setImmediate(r));
        const c = w.children.at(-1);
        c.answered = true;
        if (line) c.stdout.write(`${line}\n`); else c.emit('exit', 1);
        c.stderr.end();
        return p.catch((e) => e);
    };
    for (let i = 0; i < 3; i++) assert.equal((await attempt('{"ready":false}')).code, 'failed');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(logger.lines.length, 1);
    await attempt(null);                                     // gone before ready: another reason
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(logger.lines.length, 2);
    assert.deepEqual(await attempt('{"ready":true}'), { volume: 30, muted: false });
    w.children.at(-1).emit('exit', 1);
    await attempt(null);                                     // after a start, the same reason is news again
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(logger.lines.length, 3);
    a.stop();
});

test('answers the worker gives for trouble become codes: not_running, failed, bad_params', async () => {
    const replies = {
        'app:get:spotify.exe': 'NOT_RUNNING',
        'app:get:discord.exe': 'NO_AUDIO',
        'master:get': 'NO_DEVICE',
        'mic:get': 'NO_DEVICE',
        'master:mute': { ok: false, error: 'COM said no' },
        'master:unmute': 'garbage',
        'master:set': 'BAD_VALUE',
    };
    const w = fakeWorker({ answer: (q) => replies[[q.target, q.op, q.name].filter(Boolean).join(':')] });
    const a = createPcAudio({ spawnImpl: w.spawn });
    await assert.rejects(a.app('spotify.exe', 'get'), { code: 'not_running' });
    await assert.rejects(a.app('discord.exe', 'get'), { code: 'not_running' });
    await assert.rejects(a.master('get'), { code: 'failed' });
    await assert.rejects(a.mic('get'), { code: 'failed' });
    await assert.rejects(a.master('mute'), { code: 'failed' });
    await assert.rejects(a.master('unmute'), { code: 'failed' });
    await assert.rejects(a.master('set', 50), { code: 'bad_params' });
    assert.equal(a.stats().spawns, 1, 'a refused request does not restart the worker');
    a.stop();
});

test('stop() ends the PowerShell; a call after stop starts a new one', async () => {
    const w = fakeWorker();
    const a = createPcAudio({ spawnImpl: w.spawn });
    a.stop();                                        // nothing running: harmless
    assert.deepEqual(await a.mic('get'), { muted: false });
    a.stop();
    assert.equal(w.children[0].killed, true);
    assert.deepEqual(a.stats(), { running: false, spawns: 1 });
    assert.deepEqual(await a.mic('get'), { muted: false });
    assert.deepEqual(a.stats(), { running: true, spawns: 2 });
    a.stop();
});

test('L1 defaultPlayback(): the default playback device\'s name and its driver\'s interface name, read only', async () => {
    const w = fakeWorker({ device: { name: 'Voicemeeter Input', iface: '2- VB-Audio Voicemeeter VAIO' } });
    const a = createPcAudio({ spawnImpl: w.spawn });
    assert.deepEqual(await a.defaultPlayback(), { name: 'Voicemeeter Input', iface: '2- VB-Audio Voicemeeter VAIO' });
    // queued with the volume calls, one worker
    const [d, m] = await Promise.all([a.defaultPlayback(), a.master('get')]);
    assert.equal(d.name, 'Voicemeeter Input');
    assert.deepEqual(m, { volume: 30, muted: false });
    assert.deepEqual(strip(w.requests), [{ target: 'device' }, { target: 'device' }, { target: 'master', op: 'get' }]);
    assert.equal(w.spawns, 1);
    a.stop();
    const none = fakeWorker({ device: null });
    const b = createPcAudio({ spawnImpl: none.spawn });
    assert.equal(await b.defaultPlayback(), null, 'no default playback device: null');
    b.stop();
    const odd = fakeWorker({ answer: (q) => (q.target === 'device' ? 'WHAT' : undefined) });
    const c = createPcAudio({ spawnImpl: odd.spawn });
    await assert.rejects(c.defaultPlayback(), { code: 'failed' });
    c.stop();
    // the script reads the names through the property store (PKEY_Device_DeviceDesc, PKEY_DeviceInterface_FriendlyName)
    assert.match(PC_AUDIO_SCRIPT, /886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99/i, 'IPropertyStore');
    assert.match(PC_AUDIO_SCRIPT, /a45c254e-df1c-4efd-8020-67d146a850e0/i);
    assert.match(PC_AUDIO_SCRIPT, /026e516e-b814-414b-83cd-856d6fef4822/i);
    assert.match(PC_AUDIO_SCRIPT, /\$q\.target -eq 'device'/);
});

// Read-only on purpose: 'get' only, never set / up / down / mute / unmute against the real PC.
test('real Windows (read-only): master and mic get', { skip: !(process.platform === 'win32' && process.env.CF_TEST_AUDIO === '1') && 'set CF_TEST_AUDIO=1 on Windows to run' }, async () => {
    const a = createPcAudio({ timeoutMs: 15000, readyTimeoutMs: 60000 });
    try {
        const m = await a.master('get');
        assert.ok(Number.isInteger(m.volume) && m.volume >= 0 && m.volume <= 100, JSON.stringify(m));
        const d = await a.defaultPlayback();   // L1: the name only (read)
        assert.ok(d === null || (typeof d.name === 'string' && typeof d.iface === 'string'), JSON.stringify(d));
        assert.equal(typeof m.muted, 'boolean');
        const mic = await a.mic('get').catch((e) => e);
        if (mic instanceof Error) assert.equal(mic.code, 'failed', 'no microphone is the only allowed failure');
        else assert.equal(typeof mic.muted, 'boolean');
        assert.equal(a.stats().spawns, 1);
    } finally {
        a.stop();
    }
});
