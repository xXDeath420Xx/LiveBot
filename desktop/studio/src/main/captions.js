'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #62): live captions on this PC. The microphone the Voice tab uses goes through the same voice
 * detector (Silero, voice-vad.js) and the same Whisper (whisper.cpp on 127.0.0.1, whisper-engine.js) as voice commands, and
 * each finished stretch of speech becomes a caption line on Studio's local captions page (local-overlay.js), which OBS shows
 * as a browser source. Nothing is sent anywhere: not the audio, not the words.
 *
 *   shareRecogniser(engine) → { user(name) }   one Whisper for voice commands and captions: a user's start() only starts the
 *                                              engine when it is not running yet, and stop() only stops it when no other
 *                                              user still needs it
 *   createCaptions({ vad, recogniser, onText, onStatus, segmenter, now, logger })
 *     start() / stop()  feed(buf 16 kHz 16-bit mono)  status() { state: off | starting | on | error, error, lines }
 *     onText({ text, at, ms })      each caption line (empty lines, and Whisper's "[BLANK_AUDIO]" style notes, are dropped)
 *   cleanCaption(text) → string     what is kept of Whisper's text
 */
const { createSegmenter, FRAME } = require('./voice-vad');

function shareRecogniser(engine) {
    const users = new Set();
    let starting = null;
    return {
        user(name) {
            return {
                status: () => engine.status(),
                transcribe: (samples, opts) => engine.transcribe(samples, opts),
                async start(opts) {
                    users.add(name);
                    if (engine.status().state === 'ready') return engine.status();
                    if (!starting) starting = Promise.resolve().then(() => engine.start(opts)).finally(() => { starting = null; });
                    return starting;
                },
                stop() {
                    users.delete(name);
                    if (!users.size) engine.stop();
                },
                get users() { return [...users]; },
            };
        },
    };
}

function cleanCaption(text) {
    return String(text ?? '')
        .replace(/\[[^\]]{0,40}\]|\([^)]{0,40}\)|\*[^*]{0,40}\*/g, ' ')   // [BLANK_AUDIO], (music), *laughs*
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
}

function createCaptions({ vad, recogniser, onText = () => {}, onStatus = () => {}, segmenter = {}, now = () => Date.now(), logger = null } = {}) {
    // Captions want shorter pieces than commands: a line every few seconds even while the talking goes on.
    const seg = createSegmenter({ minSpeechMs: 300, minSilenceMs: 450, maxSpeechMs: 6000, minMeanProb: 0.6, ...segmenter });
    let state = 'off';
    let error = null;
    let carry = new Float32Array(0);
    let feeding = Promise.resolve();
    let lines = 0;
    let lastStart = 0;
    const set = (s, e = null) => { state = s; error = e; try { onStatus(status()); } catch { /* ignore */ } };
    const status = () => ({ state, error, lines });

    async function startEngine() {
        lastStart = now();
        set('starting');
        try {
            await vad.load();
            await recogniser.start({ prefer: 'auto' });
            if (state === 'starting') set('on');
        } catch (e) {
            set('error', String(e?.message || 'Whisper could not start').slice(0, 200));
        }
    }

    async function handle(r) {
        if (r?.type !== 'segment') return;
        try {
            const t0 = now();
            const out = await recogniser.transcribe(r.samples, {});
            if (out?.noSpeech != null && out.noSpeech > 0.8) return;
            const text = cleanCaption(out?.text);
            if (!text) return;
            lines++;
            onText({ text, at: now(), ms: now() - t0 });
        } catch (e) {
            if (e?.code === 'not_ready' && state === 'on' && now() - lastStart > 15000) { logger?.info?.('[captions] Whisper stopped; starting it again'); startEngine(); }
        }
    }

    async function onFrame(f, at) {
        const p = await vad.prob(f);
        const r = seg.push(f, p, at);
        if (r) handle(r);   // not awaited: speech keeps being detected while Whisper writes the last piece
    }

    return {
        start() { if (state === 'on' || state === 'starting') return; seg.reset(); vad.reset?.(); startEngine(); },
        stop() { if (state === 'off') return; set('off'); seg.reset(); carry = new Float32Array(0); try { recogniser.stop(); } catch { /* ignore */ } },
        feed(chunk) {
            if (state !== 'on' || !chunk || chunk.length < 2) return false;
            const at = now();
            const n = Math.floor(chunk.length / 2);
            const f = new Float32Array(carry.length + n);
            f.set(carry, 0);
            for (let i = 0; i < n; i++) f[carry.length + i] = chunk.readInt16LE(i * 2) / 32768;
            let off = 0;
            const frames = [];
            while (off + FRAME <= f.length) { frames.push(f.slice(off, off + FRAME)); off += FRAME; }
            carry = f.slice(off);
            feeding = feeding.then(async () => { for (const fr of frames) { if (state !== 'on') return; await onFrame(fr, at); } }).catch((e) => logger?.warn?.('[captions] voice detector failed', { error: e?.message }));
            return true;
        },
        status,
        async idle() { await feeding; },
    };
}

module.exports = { shareRecogniser, createCaptions, cleanCaption };
