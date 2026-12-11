'use strict';
/*
 * studio-engine's link to the app's bridge (Task 2.2). The bridge starts `node engine-main.js` and talks to it over the
 * child's stdin and stdout:
 *
 *   1. One handshake line on stdin: UTF-8 JSON ending in '\n' (readHandshake).
 *   2. Then frames in both directions: a 4-byte little-endian length N, a 1-byte type, then N-1 bytes.
 *        type 0x01  UTF-8 JSON
 *        type 0x02  a mic PCM frame (bridge to engine only): float32 LE level, then 512 Int16 LE samples (N = 1+4+1024)
 *      N is at most MAX_FRAME (1 MiB); a bigger (or zero) length is refused and the link closes.
 *
 * JSON messages: requests {id, method, params}; replies {id, result} or {id, error: {message, code}}; events {event, data}.
 * stdout carries only frames: engine-main sends console output to stderr.
 *
 *   encodeFrame(type, payload) / encodeJson(obj) / encodePcm(level, samples) -> Buffer   one whole frame
 *   decodePcm(payload)        -> { level, samples: Buffer (512 Int16 LE) }; throws unless payload is exactly 1028 bytes
 *                                (the link logs and ignores such a frame)
 *   createFrameDecoder({ onFrame(type, payload), onError(err), maxFrame? }) -> { push(chunk) }
 *                                after an error it ignores everything (the stream cannot be trusted again)
 *   readHandshake(input, { maxBytes?, timeoutMs? }) -> Promise<{ handshake, rest }>   rest: the bytes after the line;
 *                                input is left paused for createHostLink
 *   createHostLink({ input, write(buf, cb), initial?, onRequest?(method, params), maxFrame?, requestTimeoutMs?, logger? })
 *     request(method, params, { timeoutMs }?) -> Promise<result>   rejects with err.code: the bridge's code, 'timeout',
 *                                'link_closed', 'too_large'. timeoutMs 0 = no limit (a person answering a dialog)
 *                                Outgoing frames obey MAX_FRAME too: a bigger one is never written (engine.log error)
 *     notify(event, data)        an engine event (engine.ready, engine.log)
 *     onEvent(name, fn(data))    a bridge event
 *     onPcm(fn({ level, samples }))
 *     on('close', fn(reason))    reason: 'input_ended' | 'bad_frame_length' | 'output_error' | ...
 *     flush() -> Promise         resolves when every write so far has been handed to the OS
 *     close(reason), closed
 *   onRequest answers the bridge's own requests ({id, method}); without one they get error code 'unknown_method'.
 */
const { EventEmitter } = require('node:events');

const TYPE_JSON = 0x01;
const TYPE_PCM = 0x02;
const MAX_FRAME = 1024 * 1024;
const PCM_SAMPLES = 512;
const PCM_BYTES = 4 + PCM_SAMPLES * 2;

function encodeFrame(type, payload) {
    const b = Buffer.allocUnsafe(5 + payload.length);
    b.writeUInt32LE(payload.length + 1, 0);
    b[4] = type;
    payload.copy(b, 5);
    return b;
}

const encodeJson = (obj) => encodeFrame(TYPE_JSON, Buffer.from(JSON.stringify(obj), 'utf8'));

function encodePcm(level, samples) {
    const p = Buffer.alloc(PCM_BYTES);
    p.writeFloatLE(Number(level) || 0, 0);
    const src = Buffer.isBuffer(samples) ? samples : Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    src.copy(p, 4, 0, Math.min(src.length, PCM_SAMPLES * 2));
    return encodeFrame(TYPE_PCM, p);
}

/** Exactly PCM_BYTES (1028): a float32 level and 512 Int16 samples. Anything else throws (code 'bad_pcm_frame'). */
function decodePcm(payload) {
    if (payload.length !== PCM_BYTES) throw codeError('bad_pcm_frame', `a PCM frame must carry ${PCM_BYTES} bytes, not ${payload.length}`);
    return { level: payload.readFloatLE(0), samples: Buffer.from(payload.subarray(4)) };
}

function codeError(code, message) {
    return Object.assign(new Error(message || code), { code });
}

function createFrameDecoder({ onFrame, onError, maxFrame = MAX_FRAME }) {
    let buf = Buffer.alloc(0);
    let broken = false;
    return {
        push(chunk) {
            if (broken || !chunk?.length) return;
            buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
            while (buf.length >= 4) {
                const n = buf.readUInt32LE(0);
                if (n === 0 || n > maxFrame) {
                    broken = true;
                    buf = Buffer.alloc(0);
                    onError(codeError('bad_frame_length', `frame length ${n} refused`));
                    return;
                }
                if (buf.length < 4 + n) return;
                const type = buf[4];
                const payload = buf.subarray(5, 4 + n);
                buf = buf.subarray(4 + n);
                onFrame(type, payload);
                if (broken) return;
            }
        },
    };
}

function readHandshake(input, { maxBytes = 64 * 1024, timeoutMs = 0 } = {}) {
    return new Promise((resolve, reject) => {
        let got = Buffer.alloc(0);
        let timer = null;
        const done = (err, value) => {
            input.pause();
            input.removeListener('data', onData);
            input.removeListener('end', onEnd);
            input.removeListener('error', onEnd);
            if (timer) clearTimeout(timer);
            if (err) reject(err); else resolve(value);
        };
        function onData(chunk) {
            got = Buffer.concat([got, chunk]);
            const nl = got.indexOf(0x0a);
            if (nl < 0) {
                if (got.length > maxBytes) done(codeError('bad_handshake', 'the handshake line is too long'));
                return;
            }
            if (nl > maxBytes) return done(codeError('bad_handshake', 'the handshake line is too long'));
            let handshake;
            try { handshake = JSON.parse(got.subarray(0, nl).toString('utf8')); } catch { return done(codeError('bad_handshake', 'the handshake is not JSON')); }
            if (!handshake || typeof handshake !== 'object' || Array.isArray(handshake)) return done(codeError('bad_handshake', 'the handshake is not an object'));
            done(null, { handshake, rest: Buffer.from(got.subarray(nl + 1)) });
        }
        function onEnd() { done(codeError('no_handshake', 'the input ended before the handshake')); }
        if (timeoutMs > 0) timer = setTimeout(() => done(codeError('no_handshake', 'no handshake in time')), timeoutMs);
        input.on('data', onData);
        input.on('end', onEnd);
        input.on('error', onEnd);
        input.resume();
    });
}

function createHostLink({ input, write, initial = null, onRequest = null, maxFrame = MAX_FRAME, requestTimeoutMs = 15000, logger = null }) {
    const link = new EventEmitter();
    const pending = new Map();
    const eventFns = new Map();
    const pcmFns = [];
    let nextId = 1;
    let unflushed = 0;
    let flushWaiters = [];
    link.closed = false;

    function settleFlush() {
        if (unflushed > 0) return;
        const w = flushWaiters;
        flushWaiters = [];
        for (const r of w) r();
    }
    /** 'sent' | 'closed' | 'too_large' | 'unencodable'. A frame over maxFrame is never written: an engine.log error says
     *  which message it was (its method, event or 'reply'; never its contents) and how big. */
    function send(obj) {
        if (link.closed) return 'closed';
        let buf;
        try { buf = encodeJson(obj); } catch (e) { logger?.warn?.(`host link: a message could not be encoded (${e.message})`); return 'unencodable'; }
        if (buf.length - 4 > maxFrame) {
            const what = typeof obj.method === 'string' ? obj.method : typeof obj.event === 'string' ? obj.event : 'reply';
            logger?.warn?.(`host link: ${what} (${buf.length - 4} bytes) is over the frame limit; not sent`);
            send({ event: 'engine.log', data: { level: 'error', message: `a ${what} message of ${buf.length - 4} bytes is over the ${maxFrame}-byte frame limit and was not sent` } });
            return 'too_large';
        }
        unflushed++;
        let called = false;
        const cb = () => { if (called) return; called = true; unflushed--; settleFlush(); };
        try { write(buf, cb); } catch { cb(); link.close('output_error'); return 'closed'; }
        return 'sent';
    }
    /** A reply to the bridge; one too big to send becomes an error reply, so the bridge is not left waiting. */
    function reply(id, body) {
        if (send({ id, ...body }) === 'too_large') send({ id, error: { message: 'the answer is too large to send', code: 'too_large' } });
    }

    function onMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (typeof msg.event === 'string') {
            for (const fn of eventFns.get(msg.event) || []) {
                try { fn(msg.data); } catch (e) { logger?.warn?.('host link: an event handler failed', { event: msg.event, error: e.message }); }
            }
            return;
        }
        if (typeof msg.method === 'string' && msg.id != null) {
            const id = msg.id;
            Promise.resolve()
                .then(() => (onRequest ? onRequest(msg.method, msg.params) : Promise.reject(codeError('unknown_method', `unknown method ${msg.method}`))))
                .then((result) => reply(id, { result: result === undefined ? null : result }),
                    (e) => reply(id, { error: { message: e?.message || 'failed', code: e?.code || 'failed' } }));
            return;
        }
        if (msg.id != null && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (p.timer) clearTimeout(p.timer);
            if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'the app refused'), { code: msg.error.code || 'failed' }));
            else p.resolve(msg.result);
        }
    }

    const decoder = createFrameDecoder({
        maxFrame,
        onError: (e) => link.close(e.code),
        onFrame: (type, payload) => {
            if (type === TYPE_JSON) {
                let msg;
                try { msg = JSON.parse(payload.toString('utf8')); } catch { logger?.warn?.('host link: a frame was not JSON'); return; }
                onMessage(msg);
            } else if (type === TYPE_PCM) {
                let f;
                try { f = decodePcm(payload); } catch (e) { logger?.warn?.(`host link: ${e.message}; frame ignored`); return; }
                for (const fn of pcmFns) { try { fn(f); } catch { /* one listener's failure is not the link's */ } }
            }
        },
    });

    link.request = (method, params, { timeoutMs = requestTimeoutMs } = {}) => new Promise((resolve, reject) => {
        if (link.closed) return reject(codeError('link_closed', 'the app is not connected'));
        const id = nextId++;
        const p = { resolve, reject, timer: null };
        if (timeoutMs > 0) p.timer = setTimeout(() => { pending.delete(id); reject(codeError('timeout', `${method}: no answer from the app`)); }, timeoutMs);
        pending.set(id, p);
        const r = send({ id, method, params: params === undefined ? null : params });
        if (r !== 'sent') {
            pending.delete(id);
            if (p.timer) clearTimeout(p.timer);
            reject(r === 'too_large' ? codeError('too_large', `${method}: the message is too large to send`)
                : r === 'unencodable' ? codeError('unencodable', `${method}: the message could not be encoded`)
                    : codeError('link_closed', 'the app is not connected'));
        }
    });
    link.notify = (event, data) => { send({ event, data: data === undefined ? null : data }); };
    link.onEvent = (name, fn) => {
        if (!eventFns.has(name)) eventFns.set(name, []);
        eventFns.get(name).push(fn);
    };
    link.onPcm = (fn) => { pcmFns.push(fn); };
    link.flush = () => new Promise((resolve) => { flushWaiters.push(resolve); settleFlush(); });
    link.close = (reason = 'closed') => {
        if (link.closed) return;
        link.closed = true;
        input.removeListener('data', onData);
        for (const [, p] of pending) { if (p.timer) clearTimeout(p.timer); p.reject(codeError('link_closed', 'the app is not connected')); }
        pending.clear();
        link.emit('close', reason);
    };

    function onData(chunk) { decoder.push(chunk); }
    if (initial?.length) decoder.push(initial);
    input.on('data', onData);
    input.once('end', () => link.close('input_ended'));
    input.once('close', () => link.close('input_ended'));
    input.on('error', () => link.close('input_error'));
    input.resume();
    return link;
}

module.exports = {
    encodeFrame, encodeJson, encodePcm, decodePcm, createFrameDecoder, readHandshake, createHostLink,
    TYPE_JSON, TYPE_PCM, MAX_FRAME, PCM_SAMPLES,
};
