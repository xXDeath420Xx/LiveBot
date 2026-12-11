'use strict';
/*
 * Task 2.2: the stdio link between studio-engine and the app's bridge (src/engine/host-link.js). One JSON handshake line,
 * then frames: 4-byte LE length N, 1-byte type, N-1 bytes. Type 1 is UTF-8 JSON, type 2 a mic PCM frame (float32 level +
 * 512 Int16 samples, N = 1029). A length over 1 MiB is refused and the link closes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const {
    encodeFrame, encodeJson, encodePcm, decodePcm, createFrameDecoder, readHandshake, createHostLink,
    TYPE_JSON, TYPE_PCM, MAX_FRAME, PCM_SAMPLES,
} = require('../src/engine/host-link');

function collect() {
    const frames = [];
    const errors = [];
    const dec = createFrameDecoder({ onFrame: (type, payload) => frames.push({ type, payload: Buffer.from(payload) }), onError: (e) => errors.push(e) });
    return { dec, frames, errors };
}

/** A bridge on the other end of a PassThrough pair: what the engine writes, decoded, and a way to write frames to it. */
function pair(opts = {}) {
    const toEngine = new PassThrough();
    const fromEngine = [];
    const { dec, frames } = collect();
    const link = createHostLink({ input: toEngine, write: (buf, cb) => { fromEngine.push(buf); dec.push(buf); if (cb) setImmediate(cb); return true; }, ...opts });
    const sent = () => frames.filter((f) => f.type === TYPE_JSON).map((f) => JSON.parse(f.payload.toString('utf8')));
    return { link, toEngine, sent, fromEngine };
}
const tick = () => new Promise((r) => setImmediate(r));

test('constants match the protocol', () => {
    assert.equal(TYPE_JSON, 0x01);
    assert.equal(TYPE_PCM, 0x02);
    assert.equal(MAX_FRAME, 1024 * 1024);
    assert.equal(PCM_SAMPLES, 512);
});

test('type 1 (JSON) frames round-trip', () => {
    const msg = { id: 7, method: 'sound.play', params: { id: 's1', src: 'https://x.test/a.mp3', volume: 0.5, text: 'héllo ✓' } };
    const buf = encodeJson(msg);
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    assert.equal(buf.readUInt32LE(0), body.length + 1, 'N counts the type byte');
    assert.equal(buf[4], TYPE_JSON);
    const { dec, frames, errors } = collect();
    dec.push(buf);
    assert.deepEqual(errors, []);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, TYPE_JSON);
    assert.deepEqual(JSON.parse(frames[0].payload.toString('utf8')), msg);
});

test('type 2 (PCM) frames round-trip: float32 level then 512 Int16 LE samples, N = 1+4+1024', () => {
    const samples = new Int16Array(PCM_SAMPLES);
    for (let i = 0; i < samples.length; i++) samples[i] = (i * 97) % 65536 - 32768;
    const buf = encodePcm(0.25, samples);
    assert.equal(buf.readUInt32LE(0), 1 + 4 + 1024);
    assert.equal(buf.length, 4 + 1 + 4 + 1024);
    assert.equal(buf[4], TYPE_PCM);
    const { dec, frames } = collect();
    dec.push(buf);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, TYPE_PCM);
    const pcm = decodePcm(frames[0].payload);
    assert.equal(pcm.level, 0.25);
    assert.equal(pcm.samples.length, 1024);
    const back = new Int16Array(pcm.samples.buffer, pcm.samples.byteOffset, PCM_SAMPLES);
    assert.deepEqual([...back], [...samples]);
});

test('a partial frame is buffered until it is complete, and two frames in one chunk both arrive', () => {
    const a = encodeJson({ event: 'sound.started', data: { id: 'a' } });
    const b = encodePcm(0.5, new Int16Array(PCM_SAMPLES));
    const c = encodeJson({ event: 'sound.ended', data: { id: 'a' } });
    const all = Buffer.concat([a, b, c]);
    const { dec, frames, errors } = collect();
    // split inside the first length header, inside a payload, and across the frame boundary
    dec.push(all.subarray(0, 2));
    assert.equal(frames.length, 0);
    dec.push(all.subarray(2, 9));
    assert.equal(frames.length, 0);
    dec.push(all.subarray(9, a.length - 1));
    assert.equal(frames.length, 0, 'still one byte short');
    dec.push(all.subarray(a.length - 1, a.length + 3));
    assert.equal(frames.length, 1);
    dec.push(all.subarray(a.length + 3));
    assert.equal(frames.length, 3);
    assert.deepEqual(errors, []);
    assert.deepEqual(frames.map((f) => f.type), [TYPE_JSON, TYPE_PCM, TYPE_JSON]);
    assert.equal(JSON.parse(frames[2].payload.toString()).event, 'sound.ended');
});

test('a length over 1 MiB is refused (no frame), and so is a zero length', () => {
    for (const n of [MAX_FRAME + 1, 0xffffffff, 0]) {
        const { dec, frames, errors } = collect();
        const head = Buffer.alloc(5);
        head.writeUInt32LE(n >>> 0, 0);
        head[4] = TYPE_JSON;
        dec.push(head);
        dec.push(Buffer.alloc(64));
        assert.equal(frames.length, 0);
        assert.equal(errors.length, 1, `length ${n}`);
        assert.equal(errors[0].code, 'bad_frame_length');
    }
    // exactly 1 MiB is allowed
    const { dec, frames, errors } = collect();
    dec.push(encodeFrame(TYPE_JSON, Buffer.alloc(MAX_FRAME - 1, 0x20)));
    assert.deepEqual(errors, []);
    assert.equal(frames.length, 1);
});

test('decodePcm accepts exactly 1028 payload bytes; the link ignores any other PCM frame', async () => {
    const good = Buffer.alloc(1028);
    good.writeFloatLE(0.75, 0);
    assert.equal(decodePcm(good).level, 0.75);
    for (const n of [0, 4, 1026, 1027, 1030, 2052]) assert.throws(() => decodePcm(Buffer.alloc(n)), (e) => e.code === 'bad_pcm_frame', `${n} bytes`);

    const warnings = [];
    const { link, toEngine } = pair({ logger: { warn: (m) => warnings.push(m) } });
    const got = [];
    link.onPcm((f) => got.push(f.level));
    toEngine.write(encodeFrame(TYPE_PCM, Buffer.alloc(1030)));
    toEngine.write(encodeFrame(TYPE_PCM, good));
    await tick();
    assert.deepEqual(got, [0.75], 'only the well-formed frame arrives');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /PCM frame must carry 1028 bytes/);
    assert.equal(link.closed, false, 'a malformed PCM frame does not close the link');
});

test('an outgoing frame over 1 MiB is never written: an engine.log error without its contents instead', async () => {
    const { link, toEngine, sent, fromEngine } = pair({ onRequest: async () => ({ huge: 'r'.repeat(MAX_FRAME) }) });
    const SECRETISH = 'payload-marker-';
    link.notify('voice-log', { text: SECRETISH + 'x'.repeat(MAX_FRAME) });
    await assert.rejects(link.request('tray.set', { items: [{ label: SECRETISH + 'y'.repeat(MAX_FRAME) }] }), (e) => e.code === 'too_large');
    toEngine.write(encodeJson({ id: 5, method: 'test.invoke', params: {} }));
    await tick();
    await tick();
    assert.ok(fromEngine.every((b) => b.length - 4 <= MAX_FRAME), 'no frame over the cap was written');
    assert.ok(!Buffer.concat(fromEngine).includes(SECRETISH), 'the contents never went out');
    const logs = sent().filter((m) => m.event === 'engine.log');
    assert.equal(logs.length, 3);
    assert.ok(logs.every((l) => l.data.level === 'error'));
    assert.match(logs[0].data.message, /voice-log message of \d+ bytes is over the 1048576-byte frame limit/);
    assert.match(logs[1].data.message, /tray\.set message/);
    assert.match(logs[2].data.message, /reply message/);
    assert.deepEqual(sent().find((m) => m.id === 5), { id: 5, error: { message: 'the answer is too large to send', code: 'too_large' } }, 'the bridge still gets an answer');
    assert.equal(link.closed, false);
});

test('the link closes on an oversized frame: pending requests fail and nothing more is written', async () => {
    const { link, toEngine, fromEngine } = pair();
    let closed = null;
    link.on('close', (reason) => { closed = reason; });
    const p = assert.rejects(link.request('dialog.open', { title: 't' }, { timeoutMs: 0 }), (e) => e.code === 'link_closed');
    await tick();
    const head = Buffer.alloc(5);
    head.writeUInt32LE(MAX_FRAME + 1, 0);
    toEngine.write(head);
    await tick();
    assert.equal(closed, 'bad_frame_length');
    assert.equal(link.closed, true);
    await p;
    const before = fromEngine.length;
    link.notify('engine.log', { level: 'info', message: 'late' });
    await assert.rejects(link.request('clipboard.write', { text: 'x' }), (e) => e.code === 'link_closed');
    assert.equal(fromEngine.length, before, 'nothing written after close');
});

test('requests get replies (result and error), events and PCM are dispatched, bridge requests are answered', async () => {
    const { link, toEngine, sent } = pair({ onRequest: async (method, params) => { if (method === 'echo') return params; throw Object.assign(new Error('nope'), { code: 'unknown_method' }); } });
    const events = [];
    link.onEvent('hotkey.pressed', (d) => events.push(['hotkey.pressed', d]));
    const pcm = [];
    link.onPcm((f) => pcm.push(f));

    const ok = link.request('sound.devices', { kind: 'audiooutput' });
    const bad = link.request('mic.start', { deviceId: 'Mic' });
    await tick();
    const [r1, r2] = sent();
    assert.equal(r1.method, 'sound.devices');
    assert.deepEqual(r1.params, { kind: 'audiooutput' });
    assert.notEqual(r1.id, r2.id);
    toEngine.write(encodeJson({ id: r1.id, result: [{ id: 'd1', label: 'Speakers' }] }));
    toEngine.write(encodeJson({ id: r2.id, error: { message: 'no such source', code: 'source_missing' } }));
    assert.deepEqual(await ok, [{ id: 'd1', label: 'Speakers' }]);
    await assert.rejects(bad, (e) => e.message === 'no such source' && e.code === 'source_missing');

    toEngine.write(encodeJson({ event: 'hotkey.pressed', data: { id: 'k1' } }));
    toEngine.write(encodePcm(0.5, new Int16Array(PCM_SAMPLES).fill(3)));
    toEngine.write(encodeJson({ id: 99, method: 'echo', params: { a: 1 } }));
    toEngine.write(encodeJson({ id: 100, method: 'whatever', params: {} }));
    await tick();
    await tick();
    assert.deepEqual(events, [['hotkey.pressed', { id: 'k1' }]]);
    assert.equal(pcm.length, 1);
    assert.equal(pcm[0].level, 0.5);
    assert.equal(pcm[0].samples.readInt16LE(0), 3);
    const replies = sent().filter((m) => m.id === 99 || m.id === 100);
    assert.deepEqual(replies.find((m) => m.id === 99), { id: 99, result: { a: 1 } });
    assert.deepEqual(replies.find((m) => m.id === 100), { id: 100, error: { message: 'nope', code: 'unknown_method' } });

    link.notify('engine.ready', { httpPort: 0 });
    await tick();
    assert.deepEqual(sent().at(-1), { event: 'engine.ready', data: { httpPort: 0 } });
});

test('a request with no reply times out', async () => {
    const { link } = pair();
    await assert.rejects(link.request('sound.play', {}, { timeoutMs: 30 }), (e) => e.code === 'timeout');
});

test('the link closes when its input ends', async () => {
    const { link, toEngine } = pair();
    const closed = new Promise((r) => link.on('close', r));
    toEngine.end();
    assert.equal(await closed, 'input_ended');
});

test('flush resolves once everything written has been handed on', async () => {
    const toEngine = new PassThrough();
    const callbacks = [];
    const link = createHostLink({ input: toEngine, write: (buf, cb) => { callbacks.push(cb); return true; } });
    link.notify('engine.log', { level: 'info', message: 'one' });
    let flushed = false;
    const f = link.flush().then(() => { flushed = true; });
    await tick();
    assert.equal(flushed, false);
    callbacks.forEach((cb) => cb());
    await f;
    assert.equal(flushed, true);
    await link.flush();   // nothing pending: at once
});

test('readHandshake reads one JSON line and hands back the bytes after it', async () => {
    const input = new PassThrough();
    const hs = { v: 1, userData: 'C:\\x', obs: { port: 4455, password: '' }, token: 't', httpPort: 0 };
    const p = readHandshake(input);
    const frame = encodeJson({ event: 'host.quit', data: {} });
    const line = Buffer.from(JSON.stringify(hs) + '\n');
    input.write(line.subarray(0, 10));
    input.write(Buffer.concat([line.subarray(10), frame.subarray(0, 3)]));
    const { handshake, rest } = await p;
    assert.deepEqual(handshake, hs);
    assert.deepEqual(rest, frame.subarray(0, 3));
    // the rest of the frame is not lost: a link built on the same input receives the whole event
    const got = [];
    const link = createHostLink({ input, write: () => true, initial: rest });
    link.onEvent('host.quit', () => got.push('quit'));
    input.write(frame.subarray(3));
    await tick();
    assert.deepEqual(got, ['quit']);
});

test('readHandshake refuses bad JSON, an over-long line and input that ends first', async () => {
    const bad = new PassThrough();
    const p1 = readHandshake(bad);
    bad.write('{not json\n');
    await assert.rejects(p1, (e) => e.code === 'bad_handshake');

    const long = new PassThrough();
    const p2 = readHandshake(long, { maxBytes: 100 });
    long.write('x'.repeat(200));
    await assert.rejects(p2, (e) => e.code === 'bad_handshake');

    const ended = new PassThrough();
    const p3 = readHandshake(ended);
    ended.end('{"v":1');
    await assert.rejects(p3, (e) => e.code === 'no_handshake');
});
