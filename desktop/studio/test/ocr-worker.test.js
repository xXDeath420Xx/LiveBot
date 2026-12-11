'use strict';
/*
 * Studio 0.2.31 cleanup D1/D3/D4: the privacy guard's long-lived text reader (ocr.js createOcrWorker) when workers die,
 * hang or are replaced. Every test runs against a fake spawned PowerShell (PassThrough stdin/stdout/stderr): the fake
 * "reads" a picture by upper-casing the base64-decoded bytes, so a test knows which worker answered what.
 *
 * The privacy guard depends on this reader: a dead or replaced worker must never leave a read hanging, never break the
 * worker that replaced it, and never answer a read it was not asked (an old worker's empty answer must not become a
 * clean check).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
// cleanup F1: Windows PowerShell is started by its full path inside %SystemRoot% (a fixed one off Windows)
if (!process.env.SystemRoot) process.env.SystemRoot = 'C:\\Windows';
const PS_EXE = require('../src/main/win-paths').powershellPath();
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createOcrWorker, OCR_WORKER_SCRIPT } = require('../src/main/ocr');
const { createPrivacyGuard } = require('../src/main/privacy-guard');

const b = (s) => Buffer.from(s).toString('base64');
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Promises whose only pending work is an unref'd timer need something holding the event loop open.
async function holdingLoop(fn) {
    const keep = setInterval(() => {}, 1000);
    try { return await fn(); } finally { clearInterval(keep); }
}

/**
 * opts.ready: the first stdout line (default ready), or null for none.
 * opts.answer(text, w, c) -> reply text, or null for no answer.
 * opts.lateExit: kill() does not emit 'exit' (the test emits it later, "late").
 */
function fakeWorker(opts = {}) {
    const w = { children: [], requests: [], spawns: 0 };
    w.spawn = (file, args, o) => {
        w.spawns++;
        assert.equal(file, PS_EXE);
        assert.equal(o.shell, false);
        assert.equal(Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le'), OCR_WORKER_SCRIPT);
        const c = new EventEmitter();
        c.stdin = new PassThrough();
        c.stdout = new PassThrough();
        c.stderr = new PassThrough();
        c.n = w.children.length;
        c.kill = () => { c.killed = true; c.stdin.end(); if (!opts.lateExit) setImmediate(() => c.emit('exit', 1)); };
        w.children.push(c);
        readline.createInterface({ input: c.stdin }).on('line', (line) => {
            const sp = line.indexOf(' ');
            const id = line.slice(0, sp);
            const text = Buffer.from(line.slice(sp + 1), 'base64').toString('utf8');
            w.requests.push({ worker: c.n, id, text });
            const out = opts.answer ? opts.answer(text, w, c) : text.toUpperCase();
            if (out === null) return;
            setImmediate(() => c.stdout.write(`${JSON.stringify({ id, ok: true, text: out })}\r\n`));
        });
        if (opts.ready !== null) setImmediate(() => c.stdout.write(opts.ready || '{"ready":true}\r\n'));
        return c;
    };
    return w;
}

test('D1: a replaced worker\'s late exit never fails the new worker while it starts, nor breaks it for later reads', async () => {
    let first = true;
    const w = fakeWorker({ lateExit: true, ready: null, answer: (t) => (first ? null : t.toUpperCase()) });
    const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 60, readyTimeoutMs: 5000 });
    await holdingLoop(async () => {
        const a = r.recognize(b('one'));
        await tick();
        w.children[0].stdout.write('{"ready":true}\n');
        await assert.rejects(a, { code: 'failed' });          // c1 never answered: timed out, killed (its exit comes later)
        assert.equal(w.children[0].killed, true);
        first = false;
        const second = r.recognize(b('two'));                  // c2 starts
        await tick();
        assert.equal(w.spawns, 2);
        w.children[0].emit('exit', 1);                          // c1's late exit while c2 is still starting
        w.children[1].stdout.write('{"ready":true}\n');
        assert.equal(await second, 'TWO', 'the new worker was not failed by the old one\'s exit');
        assert.equal(await r.recognize(b('three')), 'THREE', 'and it keeps working');
        assert.deepEqual(r.stats(), { running: true, spawns: 2 });
    });
    r.stop();
});

test('D1: a replaced worker\'s late exit or error never fails a read the new worker is answering', async () => {
    for (const late of ['exit', 'error']) {
        let hold = true;
        const w = fakeWorker({ lateExit: true, answer: (t, ww, c) => (c.n === 0 || hold ? null : t.toUpperCase()) });
        const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 80, readyTimeoutMs: 5000 });
        await holdingLoop(async () => {
            await assert.rejects(r.recognize(b('one')), { code: 'failed' });   // c1 hangs on it: timed out and killed
            const second = r.recognize(b('two'));                                // c2 gets it and does not answer yet
            while (w.requests.length < 2) await tick();
            if (late === 'exit') w.children[0].emit('exit', 1); else w.children[0].emit('error', new Error('EPIPE'));
            await tick();
            hold = false;
            w.children[1].stdout.write(`${JSON.stringify({ id: w.requests[1].id, ok: true, text: 'TWO' })}\n`);
            assert.equal(await second, 'TWO', `c1's late ${late} did not fail c2's read`);
            assert.equal(r.stats().running, true);
        });
        r.stop();
    }
});

test('D1: an old worker\'s answer never resolves a read sent to the new worker (no false clean check)', async () => {
    const w = fakeWorker({ lateExit: true, answer: () => null });
    const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 80, readyTimeoutMs: 5000 });
    await holdingLoop(async () => {
        await assert.rejects(r.recognize(b('one')), { code: 'failed' });   // c1 timed out and was killed, still writing
        const second = r.recognize(b('john smith'));
        while (w.requests.length < 2) await tick();
        const id = w.requests[1].id;
        assert.equal(w.requests[1].worker, 1);
        // The old worker (now replaced) writes an empty answer carrying the new read's id...
        w.children[0].stdout.write(`${JSON.stringify({ id, ok: true, text: '' })}\n`);
        await tick();
        // ...and the worker that was asked answers for real.
        w.children[1].stdout.write(`${JSON.stringify({ id, ok: true, text: 'JOHN SMITH' })}\n`);
        assert.equal(await second, 'JOHN SMITH');
    });
    r.stop();
});

test('D1/D2: each worker has its own read buffer: an old worker\'s half line never spoils the new worker\'s ready line', async () => {
    const w = fakeWorker({ lateExit: true, ready: null, answer: (t, ww, c) => (c.n === 0 ? null : t.toUpperCase()) });
    const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 60, readyTimeoutMs: 400 });
    await holdingLoop(async () => {
        const a = r.recognize(b('one'));
        await tick();
        w.children[0].stdout.write('{"ready":true}\n');
        await assert.rejects(a, { code: 'failed' });
        const second = r.recognize(b('two'));
        await tick();
        w.children[0].stdout.write('{"id":"1","ok":true,"te');   // c1 (replaced) writes half a line
        w.children[1].stdout.write('{"ready":true}\n');           // c2's ready line
        assert.equal(await second, 'TWO');
    });
    r.stop();
});

test('D1: a ready line from an old worker never answers the new worker\'s start', async () => {
    const w = fakeWorker({ lateExit: true, ready: null, answer: (t, ww, c) => (c.n === 0 ? null : t.toUpperCase()) });
    const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 2000, readyTimeoutMs: 5000 });
    await holdingLoop(async () => {
        const a = r.recognize(b('one'));
        await tick();
        w.children[0].stdout.write('{"ready":true}\n');
        await tick();
        r.stop();                                                  // c1 stopped (its exit comes later)
        await assert.rejects(a, { code: 'failed' });
        const second = r.recognize(b('two'));
        await tick();
        w.children[0].stdout.write('{"ready":true}\n');            // the old worker's ready line...
        await tick();
        w.children[1].stdout.write('{"ready":false}\n');           // ...and the new one cannot start
        const t0 = Date.now();
        await assert.rejects(second, (e) => e.code === 'failed' && /could not start/.test(e.message));
        assert.ok(Date.now() - t0 < 1000, 'failed at once, not after the read timeout');
        assert.equal(w.children[1].killed, true, 'a worker that could not start is ended');
    });
    r.stop();
});

test('D1: a stale ready timer from an earlier worker never fails a later one', async () => {
    const w = fakeWorker({ ready: null });
    const r = createOcrWorker({ spawnImpl: w.spawn, readyTimeoutMs: 1500 });
    await holdingLoop(async () => {
        const first = r.recognize(b('one'));
        await sleep(1000);
        w.children[0].emit('exit', 1);                 // c1 dies while starting; its 1500 ms ready timer was set
        await assert.rejects(first, { code: 'failed' });
        const second = r.recognize(b('two'));          // c2 starts at about 1000 ms
        await sleep(1000);                               // c1's timer (about 1500 ms) would have fired, c2's (about 2500 ms) has not: 500 ms either side
        w.children[1].stdout.write('{"ready":true}\n');
        assert.equal(await second, 'TWO');
        assert.equal(await r.recognize(b('three')), 'THREE');
        assert.deepEqual(r.stats(), { running: true, spawns: 2 });
    });
    r.stop();
});

test('D1: a worker that dies fails its waiting reads at once (no waiting for the read timeout), and the next read starts afresh', async () => {
    const w = fakeWorker({ answer: (t, ww, c) => (c.n === 0 ? null : t.toUpperCase()) });
    const r = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 60_000 });
    await holdingLoop(async () => {
        const waiting = r.recognize(b('one'));
        const queued = r.recognize(b('two'));          // queued behind it on the same worker
        while (w.requests.length < 1) await tick();
        const t0 = Date.now();
        w.children[0].emit('exit', 1);
        await assert.rejects(waiting, { code: 'failed' });
        assert.ok(Date.now() - t0 < 1000);
        assert.equal(await queued, 'TWO', 'the queued read went to a fresh worker');
        assert.equal(w.spawns, 2);
    });
    r.stop();
});

test('D1: a worker that cannot start (ready false, or no ready in time) is ended and never reused', async () => {
    const bad = fakeWorker({ ready: '{"ready":false}\n' });
    const r = createOcrWorker({ spawnImpl: bad.spawn });
    await assert.rejects(r.recognize(b('x')), (e) => e.code === 'failed' && /could not start/.test(e.message));
    assert.equal(bad.children[0].killed, true);
    await assert.rejects(r.recognize(b('x')), { code: 'failed' });
    assert.equal(bad.spawns, 2, 'the next read starts a fresh worker');
    r.stop();
    const none = fakeWorker({ ready: '{"ready":false,"error":"no_language"}\n' });
    const n = createOcrWorker({ spawnImpl: none.spawn });
    await assert.rejects(n.recognize(b('x')), { code: 'no_language' });
    assert.equal(none.children[0].killed, true);
    n.stop();
    const slow = fakeWorker({ ready: null });
    const s = createOcrWorker({ spawnImpl: slow.spawn, readyTimeoutMs: 60 });
    await holdingLoop(() => assert.rejects(s.recognize(b('x')), (e) => e.code === 'failed' && /in time/.test(e.message)));
    assert.equal(slow.children[0].killed, true);
    s.stop();
});

test('D1: stop() while a worker starts or reads fails what waits at once', async () => {
    const w = fakeWorker({ ready: null });
    const r = createOcrWorker({ spawnImpl: w.spawn, readyTimeoutMs: 60_000, timeoutMs: 60_000 });
    const a = r.recognize(b('one'));
    await tick();
    r.stop();
    await assert.rejects(a, { code: 'failed' });
    const w2 = fakeWorker({ answer: () => null });
    const r2 = createOcrWorker({ spawnImpl: w2.spawn, readyTimeoutMs: 60_000, timeoutMs: 60_000 });
    const c = r2.recognize(b('one'));
    while (w2.requests.length < 1) await tick();
    r2.stop();
    await assert.rejects(c, { code: 'failed' });
});

test('D1: with the real reader, a worker that keeps dying never counts as a clean check: the hidden source stays hidden', async () => {
    // Every worker dies as soon as it is asked to read: each guard check fails, none is clean.
    const w = fakeWorker({ answer: (t, ww, c) => { setImmediate(() => c.emit('exit', 1)); return null; } });
    const reader = createOcrWorker({ spawnImpl: w.spawn, timeoutMs: 60_000 });
    const SOURCE = 'Video Capture Device';
    const items = [{ sceneItemId: 1, sourceName: SOURCE, sceneItemEnabled: false }];
    const calls = [];
    const obs = {
        connected: true,
        async call(type, d) {
            calls.push(type);
            if (type === 'GetStreamStatus') return { outputActive: true };
            if (type === 'GetRecordStatus') return { outputActive: false };
            if (type === 'GetSceneList') return { currentProgramSceneName: 'S', scenes: [{ sceneName: 'S' }] };
            if (type === 'GetSceneItemList') return { sceneItems: items };
            if (type === 'GetSourceScreenshot') return { imageData: `data:image/png;base64,${b('clean text')}` };
            if (type === 'SetSceneItemEnabled') { items.find((i) => i.sceneItemId === d.sceneItemId).sceneItemEnabled = d.sceneItemEnabled; return {}; }
            return {};
        },
    };
    const settings = { enabled: true, words: ['John Smith'], sources: [SOURCE], everySec: 3, hidden: [{ scene: 'S', id: 1, source: SOURCE, group: false }] };
    const guard = createPrivacyGuard({ obs, getSettings: () => settings, ocr: reader });
    for (let i = 0; i < 5; i++) await guard.tick();
    assert.equal(items[0].sceneItemEnabled, false, 'never shown again on failed checks');
    assert.ok(!calls.includes('SetSceneItemEnabled'));
    assert.match(guard.status().error, /Could not read/);
    assert.equal(guard.status().checks, 0);
    assert.equal(w.spawns, 5, 'each check started a fresh reader');
    guard.stop();
});

// ---- D3: why a worker did not start, in the local log only --------------------------------------------------------
function fakeLogger() {
    const lines = [];
    const at = (level) => (m, meta) => lines.push({ level, m, meta });
    return { lines, info: at('info'), warn: at('warn'), error: at('error') };
}
async function until(fn, ms = 2000) {
    const t0 = Date.now();
    while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await sleep(5); }
}

test('D3: a worker that exits before ready: its last stderr lines (also ones that come after the exit) go to the local log, never into the error', async () => {
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const r = createOcrWorker({ spawnImpl: w.spawn, logger });
    const a = r.recognize(b('x'));
    await tick();
    const c = w.children[0];
    c.stderr.write('Add-Type : Cannot add type. The assembly could not be found.\r\n');
    c.emit('exit', 1);
    const e = await a.catch((x) => x);
    assert.equal(e.code, 'failed');
    assert.doesNotMatch(e.message, /Add-Type|assembly/, 'stderr never goes into the error message');
    c.stderr.write('At line:3 char:1\r\n');          // the last words arrive after the exit event
    c.stderr.end();
    await until(() => logger.lines.length);
    assert.equal(logger.lines.length, 1);
    const [l] = logger.lines;
    assert.equal(l.level, 'warn');
    assert.match(l.m, /text reader did not start/);
    assert.equal(l.meta.reason, e.message);
    assert.deepEqual(l.meta.stderr, ['Add-Type : Cannot add type. The assembly could not be found.', 'At line:3 char:1']);
    r.stop();
});

test('D3: ready false and no ready in time are logged with the stderr tail (last 5 lines, each at most 200 characters)', async () => {
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const r = createOcrWorker({ spawnImpl: w.spawn, logger, readyTimeoutMs: 60 });
    const a = r.recognize(b('x'));
    await tick();
    const c = w.children[0];
    for (let i = 1; i <= 7; i++) c.stderr.write(`line ${i}\n`);
    c.stderr.write(`${'x'.repeat(300)}\n`);
    c.stdout.write('{"ready":false}\n');
    await assert.rejects(a, /could not start/);
    c.stderr.end();
    await until(() => logger.lines.length);
    assert.deepEqual(logger.lines[0].meta.stderr, ['line 4', 'line 5', 'line 6', 'line 7', 'x'.repeat(200)]);
    assert.equal(logger.lines[0].meta.reason, 'The text reader could not start');
    // No ready line in time.
    const b2 = r.recognize(b('y'));
    await holdingLoop(() => assert.rejects(b2, /in time/));
    w.children[1].stderr.end('still loading\n');
    await until(() => logger.lines.length === 2);
    assert.deepEqual(logger.lines[1].meta, { reason: 'The text reader did not start in time', stderr: ['still loading'] });
    r.stop();
});

test('D3: a worker that started, or that stop() ended, is not logged as one that did not start', async () => {
    const w = fakeWorker();
    const logger = fakeLogger();
    const r = createOcrWorker({ spawnImpl: w.spawn, logger });
    assert.equal(await r.recognize(b('one')), 'ONE');
    w.children[0].stderr.end('something\n');
    w.children[0].emit('exit', 1);
    const s = fakeWorker({ ready: null });
    const r2 = createOcrWorker({ spawnImpl: s.spawn, logger });
    const a = r2.recognize(b('x'));
    await tick();
    r2.stop();
    await assert.rejects(a, { code: 'failed' });
    s.children[0].stderr.end('bye\n');
    await sleep(30);
    assert.deepEqual(logger.lines, []);
    r.stop();
});

test('D3: tools.js gives the privacy guard\'s reader the local logger', async () => {
    const { createTools } = require('../src/main/tools');
    const config = { get: () => ({ tools: { privacy: { enabled: false, words: [], sources: [], everySec: 3, hidden: [] } } }), update: () => {} };
    const obs = { connected: false, call: async () => ({}) };
    const w = fakeWorker({ ready: '{"ready":false}\n' });
    const logger = fakeLogger();
    const tools = createTools({ config, obs, logger, spawnImpl: w.spawn });
    await assert.rejects(tools._parts.reader.recognize(b('x')), { code: 'failed' });
    w.children[0].stderr.end('no OCR here\n');
    await until(() => logger.lines.some((l) => /text reader did not start/.test(l.m)));
    assert.deepEqual(logger.lines.find((l) => /text reader did not start/.test(l.m)).meta.stderr, ['no OCR here']);
    tools.close();
});

test('D3: stderrTail: waits for the stream to end, at most waitMs; no stream answers at once; a throwing log never escapes', async () => {
    const { stderrTail } = require('../src/main/worker-stderr');
    const open = new PassThrough();
    const t = stderrTail(open);
    open.write('a\r\n\r\nb\n');
    let got = null;
    const t0 = Date.now();
    await holdingLoop(async () => {
        t.whenDone((l) => { got = l; }, 50);
        await until(() => got);
    });
    assert.deepEqual(got, ['a', 'b']);
    assert.ok(Date.now() - t0 >= 40, 'a stream that never ends is waited for waitMs');
    let none = null;
    stderrTail(null).whenDone((l) => { none = l; });
    assert.deepEqual(none, []);
    const s = new PassThrough();
    const t2 = stderrTail(s);
    t2.whenDone(() => { throw new Error('log broke'); });
    s.end('x\n');
    await sleep(10);
});

// ---- D4: the ready-timer guard on its own --------------------------------------------------------------------------
function lateTimers() {
    const list = [];
    return {
        list,
        setTimeout(fn, ms) { const h = { fn, ms, cleared: false, unref() { return h; } }; list.push(h); return h; },
        clearTimeout(h) { if (h) h.cleared = true; },   // recorded only: the test can still fire it, as if already due
    };
}
test('D4: a stale ready timer that fires anyway (already due when cleared) never fails a later worker\'s start', async () => {
    const timers = lateTimers();
    const w = fakeWorker({ ready: null });
    const r = createOcrWorker({ spawnImpl: w.spawn, readyTimeoutMs: 1000, timers });
    const first = r.recognize(b('one'));
    await tick();
    const t1 = timers.list.find((h) => h.ms === 1000);
    w.children[0].emit('exit', 1);
    await assert.rejects(first, { code: 'failed' });
    assert.equal(t1.cleared, true, 'defence 1: the ready timer is cleared once its worker is answered');
    const second = r.recognize(b('two'));
    await tick();
    assert.equal(timers.list.filter((h) => h.ms === 1000).length, 2);
    t1.fn();                                           // c1's timer fires anyway
    w.children[1].stdout.write('{"ready":true}\n');
    assert.equal(await second, 'TWO', 'defence 2: a timer only answers for its own worker');
    assert.equal(w.children[1].killed, undefined);
    r.stop();
});

// ---- review minors ------------------------------------------------------------------------------------------------
test('review: stderrTail keeps a character whose UTF-8 bytes are split across chunks', async () => {
    const { stderrTail } = require('../src/main/worker-stderr');
    const s = new PassThrough();
    const t = stderrTail(s);
    const bytes = Buffer.from('Fehler: Gerät nicht gefunden € ✓\n', 'utf8');
    const cut = bytes.indexOf(Buffer.from('€', 'utf8')) + 1;   // in the middle of the euro sign
    s.write(bytes.subarray(0, cut));
    s.write(bytes.subarray(cut));
    s.end();
    let got = null;
    t.whenDone((l) => { got = l; });
    await until(() => got);
    assert.deepEqual(got, ['Fehler: Gerät nicht gefunden € ✓']);
});

test('H12: stderrTail flushes its decoder when the stream ends (a last, cut-off character is not dropped)', async () => {
    const { stderrTail } = require('../src/main/worker-stderr');
    const s = new PassThrough();
    const t = stderrTail(s);
    const euro = Buffer.from('€', 'utf8');
    s.write(Buffer.concat([Buffer.from('Fehler 42 ', 'utf8'), euro.subarray(0, 2)]));   // the helper died mid-character
    s.end();
    let got = null;
    t.whenDone((l) => { got = l; });
    await until(() => got);
    assert.deepEqual(got, ['Fehler 42 �'], 'the cut-off bytes show as one replacement character');
    // 'end' and 'close' both arrive: flushed once, nothing doubled
    s.emit('close');
    assert.deepEqual(t.lines(), ['Fehler 42 �']);
});

test('review: stderrTail waits with the injected timers', () => {
    const { stderrTail } = require('../src/main/worker-stderr');
    const timers = lateTimers();
    const s = new PassThrough();
    const t = stderrTail(s, { timers });
    s.write('x\n');
    let got = null;
    t.whenDone((l) => { got = l; }, 2000);
    const h = timers.list.find((x) => x.ms === 2000);
    assert.ok(h, 'the wait went through the injected setTimeout');
    h.fn();
    assert.deepEqual(got, ['x']);
});

test('review: a reason a worker did not start is logged once; again only when the reason changes or after a worker started', async () => {
    const w = fakeWorker({ ready: null });
    const logger = fakeLogger();
    const r = createOcrWorker({ spawnImpl: w.spawn, logger });
    const attempt = async (line) => {
        const p = r.recognize(b('x'));
        while (w.children.length === 0 || w.children.at(-1).answered) await tick();
        const c = w.children.at(-1);
        c.answered = true;
        c.stdout.write(`${line}\n`);
        c.stderr.end();
        return p.catch((e) => e);
    };
    const NO_LANG = '{"ready":false,"error":"no_language"}';
    for (let i = 0; i < 4; i++) assert.equal((await attempt(NO_LANG)).code, 'no_language');   // every check, every 3 s
    await sleep(20);
    assert.equal(logger.lines.length, 1, 'the same reason is logged once');
    await attempt('{"ready":false}');                                                         // another reason
    await sleep(20);
    assert.equal(logger.lines.length, 2);
    assert.equal(await attempt('{"ready":true}'), 'X');                                       // a worker started...
    w.children.at(-1).emit('exit', 1);
    await attempt(NO_LANG);                                                                   // ...so it is news again
    await sleep(20);
    assert.equal(logger.lines.length, 3);
    assert.deepEqual(logger.lines.map((l) => l.meta.reason.slice(0, 22)), ['Windows has no text re', 'The text reader could ', 'Windows has no text re']);
    r.stop();
});
