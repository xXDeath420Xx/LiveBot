'use strict';
/*
 * Studio 0.2.31: the last few lines a long-lived PowerShell helper (ocr.js createOcrWorker, pc-audio.js createPcAudio)
 * wrote to stderr, kept per helper so the local log can say why one did not start. They are never put into an error
 * message (those reach the window and can reach the voice log) and never sent anywhere.
 *
 *   stderrTail(stream, { keep = 5, width = 200, timers }) -> { lines(), whenDone(fn, waitMs = 2000) }
 *     timers              { setTimeout, clearTimeout }, the helper's own (injectable in tests, as in D4)
 *     lines()             the last `keep` non-empty lines, each cut to `width` characters
 *     whenDone(fn, ms)    fn(lines()) once the stream has ended (a process's last words can arrive after its exit event),
 *                         or after ms at the latest; fn runs once and its errors are swallowed
 */
const { StringDecoder } = require('node:string_decoder');

function stderrTail(stream, { keep = 5, width = 200, max = 8000, timers = { setTimeout, clearTimeout } } = {}) {
    let text = '';
    const decoder = new StringDecoder('utf8');   // a character split across two chunks stays whole
    let ended = !stream || typeof stream.on !== 'function';
    const waiting = [];
    const add = (s) => { text += s; if (text.length > max) text = text.slice(-max); };
    const end = () => {
        if (!ended) add(decoder.end());   // H12: bytes of a last character cut off by the exit show as one U+FFFD
        ended = true;
        while (waiting.length) waiting.shift()();
    };
    if (!ended) {
        stream.on('data', (b) => { add(typeof b === 'string' ? b : decoder.write(b)); });
        stream.on('end', end);
        stream.on('close', end);
        stream.on('error', end);
    }
    const lines = () => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-keep).map((l) => l.slice(0, width));
    return {
        lines,
        whenDone(fn, waitMs = 2000) {
            let done = false;
            let t = null;
            const go = () => {
                if (done) return;
                done = true;
                timers.clearTimeout(t);
                try { fn(lines()); } catch { /* a log line must never break the helper */ }
            };
            if (ended) { go(); return; }
            waiting.push(go);
            t = timers.setTimeout(go, waitMs);
            t.unref?.();
        },
    };
}

module.exports = { stderrTail };
