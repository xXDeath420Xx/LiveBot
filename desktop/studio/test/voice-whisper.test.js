'use strict';
/*
 * Voice commands 0.2.12: Silero voice activity detection, Whisper and matching.
 *   - matching (voice-match.js): the owner's phrases as Whisper writes them, near misses, wake phrase, prompt
 *   - the segmenter (voice-vad.js) with made-up per-frame chances: clicks are dropped, speech is cut with padding
 *   - the REAL Silero model through onnxruntime-node: clicks, typing, noise, beeps and a bang never make a segment;
 *     speech from a Windows voice does (Windows only, for the voice)
 *   - the pipeline (voice-whisper.js) with a fake detector and a fake Whisper: gating, outcomes, per-command threshold and
 *     cooldown, wake word, push to talk and tap, privacy of the words, engine failure
 *   - the engine (whisper-engine.js) with a fake server and fake downloads: checksums, graphics card then processor
 *   - static checks on the page, the settings and the packaging
 * The full run with real Whisper on this PC is scripts/voice-selftest.js (see the 0.2.12 report).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { execFileSync } = require('node:child_process');

const { normalise, scorePhrase, matchCommands, stripWake, biasPrompt } = require('../src/main/voice-match');
const { createSegmenter, createSileroVad, FRAME } = require('../src/main/voice-vad');
const { createWhisperVoice, clampMatch, normaliseCommand, isStreamWhole, WAKE_WINDOW_MS, TAP_MS } = require('../src/main/voice-whisper');
const { createWhisperEngine, download, wavBytes, GPU_BACKEND, CUDA_RUNTIME, MODELS } = require('../src/main/whisper-engine');
const { readWav, playInto } = require('../src/main/voice-file');

const ROOT = path.join(__dirname, '..');
const OWNER = ["Let's Get Into The Game", "Let's Have a Chat", 'Time for a Break', 'Go Live On Stream Right Now', 'took another dab', 'Fuck, I died again', 'Reset Counters',
    'Pokeycheck', 'Run Bitch Run!', 'Kill the Counters', 'Bring back the counters', 'Toggle Discord Audio', 'Join the Discord', 'wipe it all down'].map((text, i) => ({ text, automationId: i + 1 }));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cfs-whisper-'));

// ── matching ──
// The built Windows binaries (*.exe, *.dll) are kept out of git, so GitHub's runner checks out a
// tree without them. There these checks skip; on a machine that builds Studio they still run.
const SOURCE_ONLY = !!process.env.GITHUB_ACTIONS;

test('matching: Whisper spellings of the owner\'s phrases score high, other sentences stay low', () => {
    assert.equal(normalise("  Let's  GET into the game!! "), 'lets get into the game');
    assert.equal(normalise('Uh, pokey check.'), 'pokey check');
    const best = (t) => matchCommands(t, OWNER).best;
    for (const [heard, phrase, min] of [['Pokey Check.', 'Pokeycheck', 0.99], ['Pokeycheck.', 'Pokeycheck', 0.99], ['Poke check.', 'Pokeycheck', 0.85], ['Run, bitch, run!', 'Run Bitch Run!', 0.99],
        ["Let's get into the game.", "Let's Get Into The Game", 0.99], ['Time for a break.', 'Time for a Break', 0.99], ['Okay, time for a break now.', 'Time for a Break', 0.95],
        ['Kill the counter.', 'Kill the Counters', 0.9], ['Took another dab.', 'took another dab', 0.99], ['Go live on stream right now.', 'Go Live On Stream Right Now', 0.99]]) {
        const b = best(heard);
        assert.equal(b.cmd.text, phrase, heard);
        assert.ok(b.score >= min, `${heard}: ${b.score}`);
    }
    // the sentences the old recogniser forced onto commands, and ordinary talk: under the 0.8 default
    for (const t of ['wipe the table down', 'What a lovely day', 'check the pokemon', 'Poker chips', 'I will be right there', 'Thank you.', 'lights are on now', 'run']) {
        assert.ok(best(t).score < 0.8, `${t}: ${best(t).score} (${best(t).cmd.text})`);
    }
    // a heard word pairs with one phrase word only: "run bitch" is not all of "Run Bitch Run!"
    assert.ok(scorePhrase('run bitch', 'Run Bitch Run!').score < 0.9);
    assert.equal(scorePhrase('', 'x').score, 0);
});

test('matching: the wake phrase at the start (one word before it allowed), and the bias prompt', () => {
    assert.deepEqual(stripWake('Hey Studio, pokeycheck.'), { found: true, rest: 'pokeycheck' });
    assert.deepEqual(stripWake('Hey, Studio.'), { found: true, rest: '' });
    assert.deepEqual(stripWake('OK hey studio run bitch run'), { found: true, rest: 'run bitch run' });
    assert.equal(stripWake('Pokeycheck').found, false);
    assert.equal(stripWake('I said hey studio earlier').found, false, 'not in the middle of a sentence');
    assert.deepEqual(stripWake('computer reset counters', 'computer'), { found: true, rest: 'reset counters' });
    const p = biasPrompt(['Pokeycheck', 'Run Bitch Run!', '', '  ']);
    assert.equal(p, 'Bitch, Pokeycheck.');
    assert.ok(biasPrompt(Array.from({ length: 300 }, (_, i) => `phrase number${i}`)).length <= 620, 'kept within Whisper\'s prompt size');
});

// ── the segmenter ──
function frames(n, v = 0.01) { return Array.from({ length: n }, () => new Float32Array(FRAME).fill(v)); }
function run(seg, probs, t0 = 0) {
    const out = [];
    probs.forEach((p, i) => { const r = seg.push(new Float32Array(FRAME).fill(i), p, t0 + i * 32); if (r) out.push(r); });
    return out;
}

test('segmenter: a click (one or two loud frames) is dropped as short; speech becomes one padded segment', () => {
    const seg = createSegmenter();
    // click: 2 frames over the threshold, then silence
    let out = run(seg, [0.02, 0.02, 0.9, 0.7, ...Array(15).fill(0.02)]);
    assert.equal(out.length, 1);
    assert.equal(out[0].type, 'short');
    assert.ok(out[0].speechMs < 250);
    // speech: 30 frames (~1 s), then 300 ms of silence ends it
    seg.reset();
    out = run(seg, [...Array(10).fill(0.05), ...Array(30).fill(0.9), ...Array(12).fill(0.05)], 1000);
    assert.equal(out.length, 1);
    const s = out[0];
    assert.equal(s.type, 'segment');
    assert.equal(s.speechMs, 960);
    assert.equal(s.endAt, 1000 + 39 * 32, 'latency is counted from the last voiced frame');
    // 200 ms padding before (6 frames) and after (6 of the 10 silent frames that ended it)
    assert.equal(s.samples.length / FRAME, 6 + 30 + 6);
    assert.equal(s.samples[0], 4, 'pre-roll starts 6 frames before speech');
});

test('segmenter: brief dips do not split a phrase; long talk is cut at maxSpeechMs; flush ends at once', () => {
    const seg = createSegmenter({ minSilenceMs: 300 });
    const out = run(seg, [...Array(15).fill(0.9), ...Array(5).fill(0.1), ...Array(15).fill(0.9), ...Array(12).fill(0.02)]);
    assert.equal(out.length, 1, 'a 160 ms pause between words is one phrase');
    assert.equal(out[0].speechMs, 30 * 32);
    const long = createSegmenter({ maxSpeechMs: 2000 });
    const o2 = run(long, Array(200).fill(0.9));
    assert.ok(o2.length >= 3 && o2.every((x) => x.type === 'segment'));
    const ptt = createSegmenter();
    run(ptt, Array(20).fill(0.9));
    assert.equal(ptt.active, true);
    const f = ptt.flush(5000);
    assert.equal(f.type, 'segment');
    assert.equal(f.endAt, 5000);
    assert.equal(ptt.active, false);
    assert.equal(ptt.flush(6000), null);
});

test('0.2.31: long speech is kept up to 20 s; a tap listens 20 s', () => {
    assert.equal(TAP_MS, 20000);
    const seg = createSegmenter();
    let out = null;
    for (let i = 0; i < Math.round(15000 / 32) && !out; i++) out = seg.push(new Float32Array(FRAME), 0.95, i * 32);
    assert.equal(out, null, '15 s of talk is still one stretch');
    for (let i = Math.round(15000 / 32); i < Math.round(21000 / 32) && !out; i++) out = seg.push(new Float32Array(FRAME), 0.95, i * 32);
    assert.ok(out && out.speechMs >= 19000 && out.speechMs <= 20500, 'cut at about 20 s');
});

test('segmenter: sound the model only half believes is a voice (music, a jingle) is dropped as unclear', () => {
    const seg = createSegmenter();
    const out = run(seg, [...Array(30).fill(0.55), ...Array(12).fill(0.02)]);
    assert.equal(out.length, 1);
    assert.equal(out[0].type, 'unclear');
    const strict = createSegmenter({ minMeanProb: 0 });
    assert.equal(run(strict, [...Array(30).fill(0.55), ...Array(12).fill(0.02)])[0].type, 'segment', 'the gate is a setting');
});

test('segmenter (0.2.27): a real voice the model is 70% sure of is speech (the 0.8 gate dropped it)', () => {
    assert.equal(createSegmenter().options.minMeanProb, 0.65);
    const out = run(createSegmenter(), [...Array(30).fill(0.7), ...Array(12).fill(0.02)]);
    assert.equal(out[0].type, 'segment');
    const old = createSegmenter({ minMeanProb: 0.8 });
    assert.equal(run(old, [...Array(30).fill(0.7), ...Array(12).fill(0.02)])[0].type, 'unclear');
});

// ── the real Silero model ──
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
function synth(kind, seconds) {
    const a = new Float32Array(Math.round(seconds * 16000));
    if (kind === 'click') for (let t = 0.2; t < seconds; t += 0.5) for (let i = 0; i < 200; i++) a[Math.round(t * 16000) + i] = 0.9 * (rnd() * 2 - 1) * Math.exp(-i / 24);
    if (kind === 'typing') for (let t = 0.05; t < seconds - 0.05; t += 0.06 + rnd() * 0.16) for (let i = 0; i < 190; i++) a[Math.round(t * 16000) + i] = (0.3 + rnd() * 0.6) * (rnd() * 2 - 1) * Math.exp(-i / 24);
    if (kind === 'white') for (let i = 0; i < a.length; i++) a[i] = 0.25 * (rnd() * 2 - 1);
    if (kind === 'beep') for (let i = 0; i < a.length; i++) a[i] = 0.4 * Math.sin((2 * Math.PI * 1000 * i) / 16000);
    if (kind === 'bang') { let lp = 0; for (let i = 0; i < a.length; i++) { lp += 0.08 * ((rnd() * 2 - 1) - lp); a[i] = Math.max(-1, Math.min(1, 2.8 * lp * Math.exp(-i / 2900))); } }
    return a;
}
async function vadRun(vad, samples) {
    vad.reset();
    const seg = createSegmenter();
    const out = [];
    let max = 0;
    for (let off = 0; off + FRAME <= samples.length; off += FRAME) {
        const f = samples.slice(off, off + FRAME);
        const p = await vad.prob(f);
        max = Math.max(max, p);
        const r = seg.push(f, p, off / 16);
        if (r) out.push(r);
    }
    const end = seg.flush(samples.length / 16);
    if (end) out.push(end);
    return { segments: out.filter((r) => r.type === 'segment'), short: out.filter((r) => r.type === 'short').length, max };
}

const ortOk = (() => { try { require.resolve('onnxruntime-node'); return fs.existsSync(path.join(ROOT, 'src', 'voice', 'silero_vad.onnx')); } catch { return false; } })();
const canSpeak = process.platform === 'win32' && (() => { try { return execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices().Count'], { encoding: 'utf8', windowsHide: true }).trim() !== '0'; } catch { return false; } })();

test('the real Silero VAD: clicks, typing, noise, a beep and a bang never become speech', { skip: !ortOk && 'onnxruntime-node or the model missing', timeout: 60000 }, async () => {
    const vad = createSileroVad({ modelPath: path.join(ROOT, 'src', 'voice', 'silero_vad.onnx') });
    await vad.load();
    for (const kind of ['click', 'typing', 'white', 'beep', 'bang']) {
        const r = await vadRun(vad, synth(kind, 3));
        assert.equal(r.segments.length, 0, `${kind} made a speech segment (max chance ${r.max.toFixed(2)})`);
    }
    const silent = await vadRun(vad, new Float32Array(16000));
    assert.equal(silent.segments.length + silent.short, 0);
    await vad.close();
});

test('the real Silero VAD: a Windows voice saying a command is one speech segment', { skip: !(ortOk && canSpeak) && 'needs Windows voices and onnxruntime', timeout: 60000 }, async () => {
    const dir = tmp();
    const wav = path.join(dir, 'p.wav');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'voice-synth.ps1'), '-Text', 'Time for a break', '-Out', wav], { windowsHide: true });
    const speech = readWav(wav);
    const vad = createSileroVad({ modelPath: path.join(ROOT, 'src', 'voice', 'silero_vad.onnx') });
    await vad.load();
    const pad = new Float32Array(8000);
    const all = new Float32Array(pad.length * 2 + speech.length);
    all.set(synth('typing', 0.5), 0); all.set(speech, pad.length);
    const r = await vadRun(vad, all);
    assert.equal(r.segments.length, 1);
    assert.ok(r.segments[0].speechMs >= 500, `speech ${r.segments[0].speechMs} ms`);
    await vad.close();
});

// ── the pipeline, with a fake detector and a fake Whisper ──
function fakeVad(probFor = () => 0.01) {
    return { loaded: false, async load() { this.loaded = true; }, async prob(f) { return probFor(f); }, reset() {} };
}
function fakeWhisper(answers) {
    const r = { calls: [], prompts: [], started: 0, fail: null };
    r.start = async () => { if (r.fail) throw Object.assign(new Error(r.fail), { code: 'start_failed' }); r.started += 1; return { device: 'cuda', model: 'large-v3-turbo-q5_0', gpuName: 'Test GPU' }; };
    r.transcribe = async (samples, { prompt }) => { r.calls.push(samples.length); r.prompts.push(prompt); const a = typeof answers === 'function' ? answers(r.calls.length) : answers.shift(); const o = a && typeof a === 'object' ? a : { text: a }; return { text: o.text ?? '', ms: 5, noSpeech: o.noSpeech ?? 0, avgLogprob: o.avgLogprob ?? -0.1 }; };
    r.stop = () => {};
    r.status = () => ({});
    return r;
}
// audio where the sample value says "speech" (1) or not (0): the fake VAD reads it back
function pcm(seconds, speech) { const b = Buffer.alloc(Math.round(seconds * 16000) * 2); if (speech) for (let i = 0; i < b.length; i += 2) b.writeInt16LE(16000, i); return b; }
const vadFromLevel = (f) => (f[100] > 0.3 ? 0.95 : 0.02);

async function setup(answers, settings = {}, extra = {}) {
    const logs = [];
    const fired = [];
    let t = 1_000_000;
    const s = { mode: 'always', matchThreshold: 0.8, logAllSpeech: false, ...settings };
    const rec = fakeWhisper(answers);
    const enabled = new Map();
    const v = createWhisperVoice({ vad: fakeVad(vadFromLevel), recogniser: rec, getSettings: () => s, onLog: (e) => logs.push(e), onPhrase: (p) => fired.push(p.text), isEnabled: (id) => enabled.get(id) ?? true, now: () => t, ...extra });
    v.setPhrases(OWNER.map((o) => ({ ...o, cooldownMs: 10000 })));
    v.start();
    for (let i = 0; i < 50 && v.status().state !== 'listening'; i++) await new Promise((r) => setImmediate(r));
    const say = async (speechSeconds = 1, gap = 0.5) => { v.feed(pcm(0.2, false)); v.feed(pcm(speechSeconds, true)); v.feed(pcm(gap, false)); await v.idle(); };
    return { v, logs, fired, rec, s, enabled, say, tick: (ms) => { t += ms; } };
}

test('0.2.31: a transcript with a privacy word is not acted on and its words are not logged', async () => {
    const x = await setup(['Pokeycheck John Smith.'], { logAllSpeech: true }, { isPrivate: (t) => /john smith/i.test(t) });
    await x.say();
    assert.deepEqual(x.fired, []);
    assert.equal(x.logs.at(-1).outcome, 'private');
    assert.equal(x.logs.at(-1).heard, null);
    assert.equal(x.logs.at(-1).phrase, null);
    assert.equal(x.logs.at(-1).closest, null);
});

test('0.2.31: a PC command is handled by the PC controller and never fires a stream command', async () => {
    const pc = { consider: async ({ text }) => (/^computer/i.test(text) ? { outcome: 'pc-done', action: 'window.minimise' } : null) };
    const x = await setup(['Computer, minimise Chrome.', 'Pokeycheck.'], {}, { pc, pcWords: () => ['computer', 'Chrome'] });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'pc-done'); assert.deepEqual(x.fired, []);
    await x.say(); assert.deepEqual(x.fired, ['Pokeycheck']);
});
test('0.2.31: in wake mode the lead word works without "hey studio"', async () => {
    const pc = { consider: async ({ text }) => (/^computer/i.test(text) ? { outcome: 'pc-done' } : null) };
    const x = await setup(['Computer, open Discord.', 'Pokeycheck.'], { mode: 'wake' }, { pc });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'pc-done');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'nowake', 'stream commands still need the wake phrase');
});
test('0.2.31: PC words go into the prompt after the stream words, only when PC control is on', async () => {
    const pc = { consider: async () => null };
    const off = await setup(['x'], { pc: { enabled: false } }, { pc, pcWords: () => ['computer', 'Chrome'] });
    assert.doesNotMatch(off.v.prompt(), /Chrome/);
    const on = await setup(['x'], { pc: { enabled: true } }, { pc, pcWords: () => ['computer', 'Chrome'] });
    assert.match(on.v.prompt(), /Chrome/); assert.match(on.v.prompt(), /Pokeycheck/, 'stream words kept first');
});
test('B5: when the PC words overflow the prompt cap, the stream words still come first and the PC words are what is cut', async () => {
    const { PROMPT_MAX } = require('../src/main/voice-match');
    const letters = (n) => { let o = ''; do { o = String.fromCharCode(97 + (n % 26)) + o; n = Math.floor(n / 26) - 1; } while (n >= 0); return o; };
    const many = Array.from({ length: 200 }, (_, i) => `Pcword${letters(i)}`);   // 200 distinct words, far over the cap
    const pc = { consider: async () => null };
    const x = await setup(['x'], { pc: { enabled: true } }, { pc, pcWords: () => many });
    const prompt = x.v.prompt();
    // the builder's rule (voice-match biasPrompt): each kept word costs its length + 2 and the total stays <= PROMPT_MAX;
    // the prompt is the words joined by ', ' with a final '.', so it is exactly that total - 1 long
    const words = prompt.replace(/\.$/, '').split(', ');
    assert.equal(prompt.length, words.reduce((n, w) => n + w.length + 2, 0) - 1);
    assert.ok(prompt.length + 1 <= PROMPT_MAX, `within the cap (${prompt.length})`);
    const next = many.find((w) => !words.includes(w));
    assert.ok(prompt.length + 1 + next.length + 2 > PROMPT_MAX, `full: the next PC word (${next}) would not have fitted`);
    assert.match(prompt, /\bPokeycheck\b/, 'the stream word is kept');
    assert.match(prompt, /Pcworda\b/, 'the first PC words fit');
    assert.doesNotMatch(prompt, new RegExp(`Pcword${letters(199)}\\b`), 'the last PC words were cut');
    const without = await setup(['x'], { pc: { enabled: false } }, { pc, pcWords: () => many });
    for (const w of without.v.prompt().replace(/\.$/, '').split(', ')) assert.ok(prompt.includes(w), `stream word ${w} survives the PC overflow`);
});
test('B5: a pcWords that throws logs a warning and leaves the stream prompt alone', async () => {
    const warns = [];
    const logger = { warn: (m, meta) => warns.push([m, meta]), info() {}, error() {}, debug() {} };
    const pc = { consider: async () => null };
    const x = await setup(['x'], { pc: { enabled: true } }, { pc, logger, pcWords: () => { throw new Error('lists gone'); } });
    assert.match(x.v.prompt(), /Pokeycheck/);
    assert.ok(warns.some(([m, meta]) => /pc words failed/.test(m) && meta?.error === 'lists gone'), JSON.stringify(warns));
});
test('0.2.31 (Task 12b): no PC words in the prompt while PC control is paused for the stream', async () => {
    let paused = true;
    const pc = { consider: async () => null, paused: () => paused };
    const x = await setup(['x'], { pc: { enabled: true } }, { pc, pcWords: () => ['computer', 'Chrome'] });
    assert.doesNotMatch(x.v.prompt(), /Chrome|computer/);
    assert.match(x.v.prompt(), /Pokeycheck/, 'the stream words stay');
    paused = false;
    assert.match(x.v.prompt(), /Chrome/, 'back once the stream ends');
    const broken = await setup(['x'], { pc: { enabled: true } }, { pc: { consider: async () => null, paused: () => { throw new Error('x'); } }, pcWords: () => ['Chrome'] });
    assert.doesNotMatch(broken.v.prompt(), /Chrome/, 'a paused() that throws counts as paused');
});
test('0.2.31: the PC controller gets the stretch text and timestamps, after the noise checks and the privacy check', async () => {
    const seen = [];
    const pc = { consider: async (s) => { seen.push(s); return null; } };
    const x = await setup(['Thank you.', 'John Smith computer.', 'Hello there.'], {}, { pc, isPrivate: (t) => /john smith/i.test(t) });
    await x.say(); await x.say(); await x.say();
    assert.equal(seen.length, 1, 'noise and private stretches never reach the controller');
    assert.equal(seen[0].text, 'Hello there.');
    assert.ok(Number.isFinite(seen[0].startAt) && Number.isFinite(seen[0].endAt));
    assert.equal(x.logs.at(-1).outcome, 'noise', 'a null answer carries on down the stream path');
});
test('0.2.31: PC results keep the heard words only for PC outcomes; a noise result follows logAllSpeech', async () => {
    const pc = { consider: async ({ text }) => (/^computer noise/i.test(text) ? { outcome: 'noise' } : { outcome: 'pc-refused', result: 'no_window' }) };
    const x = await setup(['Computer, close Chrome.', 'Computer noise please.'], {}, { pc });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'pc-refused'); assert.equal(x.logs.at(-1).heard, 'Computer, close Chrome.'); assert.equal(x.logs.at(-1).result, 'no_window'); assert.equal(x.logs.at(-1).phrase, null);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'noise'); assert.equal(x.logs.at(-1).heard, null);
});
test('0.2.31: a PC controller that throws is treated as "not a PC command" and warns', async () => {
    const warns = [];
    const pc = { consider: async () => { throw new Error('boom'); } };
    const x = await setup(['Pokeycheck.'], {}, { pc, logger: { warn: (m) => warns.push(m) } });
    await x.say();
    assert.deepEqual(x.fired, ['Pokeycheck']);
    assert.equal(x.logs.at(-1).outcome, 'fired');
    assert.ok(warns.some((m) => /pc/i.test(m)));
});
test('T5 minor 4: a PC action still running (a long copy) does not hold a Whisper slot: later speech is transcribed and decided', async () => {
    let releaseCopy;
    const copyGate = new Promise((r) => { releaseCopy = r; });
    let releaseAsr;
    const asrGate = new Promise((r) => { releaseAsr = r; });
    const pc = { consider: async ({ text }) => {
        if (!/^computer/i.test(text)) return null;
        await copyGate;                               // the copy takes a while
        return { outcome: 'pc-done', action: 'file.copy' };
    } };
    // Whisper: the first stretch at once; the next two are slow (both inside Whisper at the same time)
    const texts = ['Computer, copy the newest clip to Clips.', 'Pokeycheck.', 'Reset counters.', 'Time for a break.'];
    const calls = [];
    const recogniser = { start: async () => ({ device: 'cuda', model: 'm' }), stop() {}, status: () => ({}),
        async transcribe() { const n = calls.push(1); if (n === 2 || n === 3) await asrGate; return { text: texts[n - 1], ms: 5, noSpeech: 0, avgLogprob: -0.1 }; } };
    const notes = [];
    const x = await setup([], {}, { pc, recogniser, logger: { info: (m) => notes.push(m), warn: (m) => notes.push(m) } });
    const until = async (cond) => { for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 2)); assert.ok(cond()); };
    const speak = async () => { x.v.feed(pcm(0.2, false)); x.v.feed(pcm(1, true)); x.v.feed(pcm(0.5, false)); for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    await speak();
    await until(() => calls.length === 1);
    await speak(); await speak();                     // two stretches waiting in Whisper while the copy runs
    await until(() => calls.length === 3);
    await speak();                                    // a third: Whisper has a free slot (the copy does not hold one)
    await until(() => calls.length === 4);
    assert.ok(!notes.some((m) => /recogniser busy/.test(m)), 'nothing dropped as busy');
    releaseAsr();
    await until(() => x.logs.length === 3);           // all three decided while the copy is still going
    assert.deepEqual(x.fired.slice().sort(), ['Pokeycheck', 'Reset Counters', 'Time for a Break']);
    releaseCopy();
    await x.v.idle();
    assert.equal(x.logs.length, 4);
    assert.equal(x.logs.at(-1).outcome, 'pc-done', 'the copy is logged when it finishes');
});

// ── final review I6 / E1: long stretches reach PC control and the wake phrase whole (the stream matcher reads their start
// and end, ruling R36); only the logged words are cut ──
const CHATTER = 'So I was telling chat about the run yesterday and how the boss kept spawning adds in the second phase, which honestly ' +
    'felt unfair, but we got through it eventually after about forty tries and a lot of snacks. Anyway, the plan for tonight is to ' +
    'finish the side quests, maybe grind a bit, and then see where we are, so stick around. Alright everyone, ';

test('I6: a ~400-character transcript whose command is at the end still fires; the log keeps 200 characters', async () => {
    const said = `${CHATTER}pokeycheck.`;
    assert.ok(said.length > 350 && said.length < 600, `${said.length}`);
    const x = await setup([said], { logAllSpeech: true });
    await x.say(3);
    assert.deepEqual(x.fired, ['Pokeycheck']);
    assert.equal(x.logs.at(-1).outcome, 'fired');
    assert.equal(x.logs.at(-1).heard, said.slice(0, 200), 'logged words cut to 200');
    assert.equal(x.v.status().lastHeard.text.length, 200);
});

test('I6: a private word after character 200 (and after 100) is still caught', async () => {
    const said = `${CHATTER}say hi to John Smith, pokeycheck.`;
    assert.ok(said.indexOf('John Smith') > 200);
    const x = await setup([said], { logAllSpeech: true }, { isPrivate: (t) => /john smith/i.test(t) });
    await x.say(3);
    assert.deepEqual(x.fired, []);
    assert.equal(x.logs.at(-1).outcome, 'private');
    assert.equal(x.logs.at(-1).heard, null);
});

test('I6: PC control and the wake phrase see the whole text (up to 600 characters), not the 200 logged', async () => {
    const seen = [];
    const pc = { consider: async ({ text }) => { seen.push(text); return null; } };
    const said = `Hey studio, ${CHATTER}pokeycheck.`;
    const x = await setup([said, `${CHATTER}${CHATTER}`], { mode: 'wake' }, { pc });
    await x.say(3);
    assert.equal(seen[0], said, 'the controller got all of it');
    assert.deepEqual(x.fired, ['Pokeycheck'], 'wake phrase stripped from the whole text, command at the end found');
    await x.say(3);
    assert.equal(seen[1].length, 600, 'capped at 600 characters');
});

test('E1: a PC "noise" result never puts its own heard words in the log (log all speech off); PC results are cut to 200', async () => {
    const long = `Computer, ${CHATTER}`;
    const pc = { consider: async ({ text }) => (/^computer noise/i.test(text) ? { outcome: 'noise', heard: text } : { outcome: 'pc-refused', heard: text, result: 'no-match' }) };
    const x = await setup(['Computer noise please.', long], {}, { pc });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'noise'); assert.equal(x.logs.at(-1).heard, null, 'not the controller\'s heard');
    await x.say(3); assert.equal(x.logs.at(-1).outcome, 'pc-refused'); assert.equal(x.logs.at(-1).heard, long.slice(0, 200));
    const y = await setup(['Computer noise please.'], { logAllSpeech: true }, { pc });
    await y.say(); assert.equal(y.logs.at(-1).heard, 'Computer noise please.', 'kept with log all speech');
});

test('K1 (R43): isStreamWhole minScore raises each command\'s threshold (never lowers it); without it nothing changes', () => {
    const s = { matchThreshold: 0.8 };
    const game = [normaliseCommand({ text: 'Turn the game down' })];
    assert.equal(isStreamWhole('turn the volume down', game, s), true, 'a loose match at the normal threshold');
    assert.equal(isStreamWhole('turn the volume down', game, s, { minScore: 0.95 }), false, 'not near-exact');
    assert.equal(isStreamWhole('Turn the game down.', game, s, { minScore: 0.95 }), true, 'exact');
    assert.equal(isStreamWhole('turn the volume down', game, s, { minScore: 0.5 }), true, 'a lower minScore never lowers the threshold');
    assert.equal(isStreamWhole('turn the volume down', game, { matchThreshold: 0.5 }, { minScore: 0.5 }), true);
    for (const bad of [undefined, null, NaN, 'x', -1]) assert.equal(isStreamWhole('turn the volume down', game, s, { minScore: bad }), true, String(bad));
    // an own confidence above minScore stays (0.98)
    const own = [normaliseCommand({ text: 'Red alert now please', confidence: 0.98 })];
    assert.equal(isStreamWhole('red alert now pleas', own, s, { minScore: 0.95 }), false);
    assert.equal(isStreamWhole('Red alert now please.', own, s, { minScore: 0.95 }), true);
    // aliases use the same raised threshold
    const alias = [normaliseCommand({ text: 'Lights out', aliases: ['Turn the game down'] })];
    assert.equal(isStreamWhole('turn the volume down', alias, s), true);
    assert.equal(isStreamWhole('turn the volume down', alias, s, { minScore: 0.95 }), false);
});

test('E2: isStreamWhole counts only stream commands that would fire: a turned-off or cooling-down one yields to the PC path', async () => {
    const cmds = OWNER.map((o) => normaliseCommand(o));            // Pokeycheck is automation 8
    const s = { matchThreshold: 0.8 };
    assert.equal(isStreamWhole('Pokeycheck.', cmds, s, { isEnabled: () => true }), true);
    assert.equal(isStreamWhole('Pokeycheck.', cmds, s, { isEnabled: (id) => id !== 8 }), false, 'its automation is off');
    assert.equal(isStreamWhole('Pokeycheck.', cmds, s, { coolingDown: (c) => c.text === 'Pokeycheck' }), false, 'cooling down');
    assert.equal(isStreamWhole('Pokeycheck.', cmds, s, { isEnabled: () => { throw new Error('x'); } }), true, 'a failing check does not drop it');
    // coolingDown() from the pipeline: after Pokeycheck fired it cools down for its wait, then not
    const x = await setup(['Pokeycheck.']);
    const poke = x.v.commandList().find((c) => c.text === 'Pokeycheck');
    assert.equal(x.v.coolingDown(poke), false);
    await x.say();
    assert.deepEqual(x.fired, ['Pokeycheck']);
    assert.equal(x.v.coolingDown(poke), true);
    assert.equal(isStreamWhole('Pokeycheck.', x.v.commandList(), s, { coolingDown: (c) => x.v.coolingDown(c) }), false);
    x.tick(10001);
    assert.equal(x.v.coolingDown(poke), false);
});

test('isStreamWhole: a whole phrase or alias at its threshold', () => {
    const cmds = OWNER.map((o) => normaliseCommand(o));
    assert.equal(isStreamWhole('Pokeycheck.', cmds, { matchThreshold: 0.8 }), true);
    assert.equal(isStreamWhole('minimise Chrome', cmds, { matchThreshold: 0.8 }), false);
    assert.equal(isStreamWhole('pokeycheck the window', cmds, { matchThreshold: 0.8 }), false, 'partial is not whole');
    const withAlias = [normaliseCommand({ text: 'Reset Counters', aliases: [{ text: 'resett counters', count: 2 }], confidence: 0.98 })];
    assert.equal(isStreamWhole('resett counters', withAlias, { matchThreshold: 0.8 }), true, 'an alias counts');
    assert.equal(isStreamWhole('reset counter', withAlias, { matchThreshold: 0.8 }), false, 'the command\'s own threshold applies');
    assert.equal(isStreamWhole('Pokeycheck', [], { matchThreshold: 0.8 }), false);
});

// ── ruling R36: a long stretch is matched on its start (~100 characters) and its end (~150), not all 600 ──
const vmR36 = require('../src/main/voice-match');

test('R36: matchWindows: a short text whole; a long one as a head (<= 100) and a tail (<= 150) cut at word boundaries', () => {
    const { matchWindows } = vmR36;
    assert.equal(typeof matchWindows, 'function');
    assert.deepEqual(matchWindows('Pokeycheck.'), ['Pokeycheck.']);
    const hundred = 'x'.repeat(90) + ' pokeycheck'.slice(0, 10);
    assert.equal(hundred.length, 100);
    assert.deepEqual(matchWindows(hundred), [hundred], '100 characters is still whole');
    const long = `${CHATTER}${CHATTER}`.slice(0, 600).trimEnd();
    assert.ok(long.length > 590);
    const [head, tail, ...more] = matchWindows(long);
    assert.equal(more.length, 0);
    assert.ok(head.length <= 100 && head.length > 80, `head ${head.length}`);
    assert.ok(long.startsWith(head));
    assert.ok(/\s/.test(long[head.length]), 'the head ends at a word boundary');
    assert.ok(tail.length <= 150 && tail.length > 130, `tail ${tail.length}`);
    assert.ok(long.endsWith(tail));
    assert.ok(/\s/.test(long[long.length - tail.length - 1]), 'the tail starts at a word boundary');
    // 101..150 characters: the tail is the whole text (never a slice from a negative index)
    const mid = CHATTER.slice(0, 120);
    const w = matchWindows(mid);
    assert.equal(w[0].length <= 100, true);
    assert.equal(w.at(-1), mid);
});

test('R36 (no stream matcher worker: the fallback): a command at the very start or the very end of a long stretch fires; one buried in the middle is not matched', async () => {
    const start = `Pokeycheck. ${CHATTER}`;
    assert.ok(start.length > 350, `${start.length}`);
    const a = await setup([start]);
    await a.say(3);
    assert.deepEqual(a.fired, ['Pokeycheck'], 'at the start');
    const end = `${CHATTER}${CHATTER}`.slice(0, 560) + ' pokeycheck.';
    assert.ok(end.length > 550 && end.length <= 600, `${end.length}`);
    const b = await setup([end]);
    await b.say(3);
    assert.deepEqual(b.fired, ['Pokeycheck'], 'at the very end of ~575 characters');
    const middle = `${CHATTER.slice(0, 250)} pokeycheck ${CHATTER.slice(0, 250)}`;
    const c = await setup([middle], { logAllSpeech: true });
    await c.say(3);
    assert.deepEqual(c.fired, [], 'the middle of a long stretch is not looked at');
});

test('R36: a short transcript (under 100 characters) is matched exactly as before', () => {
    const cmds = OWNER.map((o) => normaliseCommand(o));
    for (const t of ['Pokeycheck.', 'Okay, time for a break now.', 'Run, bitch, run!', 'Nice shot, that was close.', "So uh let's get into the game everyone, ok?"]) {
        assert.ok(t.length <= 100);
        assert.deepEqual(vmR36.matchStretch(t, cmds), matchCommands(t, cmds), t);
        assert.equal(isStreamWhole(t, cmds, { matchThreshold: 0.8 }), cmds.some((c) => vmR36.scoreWhole(t, c.text) >= 0.8), t);
    }
});

// (J1: isStreamWhole now looks at the whole text as well as the R36 windows: test/stream-matcher.test.js)

test('R36 timing guard: 123 commands, a 600-character stretch costs < 3x its first 100 characters (stream match and isStreamWhole)', () => {
    const WORDS = ('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra '
        + 'tango uniform victor whiskey xray yankee zulu camera scene lights music clip raid emote shield banner timer counter reset').split(' ');
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const cmds = [];
    for (let i = 0; i < 123; i++) {
        const ws = Array.from({ length: 2 + Math.floor(rnd() * 5) }, () => WORDS[Math.floor(rnd() * WORDS.length)]);
        cmds.push(normaliseCommand({ text: ws.join(' '), aliases: i % 2 ? [] : [{ text: ws.slice().reverse().join(' '), count: 1 }] }));
    }
    assert.equal(cmds.length, 123);
    const long = `${CHATTER}${CHATTER}`.slice(0, 600);
    const short = long.slice(0, 100);
    // the fastest of several runs (after a warm-up) is the stable figure
    const fastest = (fn) => { fn(); let best = Infinity; for (let r = 0; r < 5; r++) { const t0 = process.hrtime.bigint(); fn(); best = Math.min(best, Number(process.hrtime.bigint() - t0)); } return best; };
    const base = fastest(() => matchCommands(short, cmds));
    const windowed = fastest(() => vmR36.matchStretch(long, cmds));
    assert.ok(windowed < 3 * base, `stream match: 600 chars ${(windowed / 1e6).toFixed(1)} ms vs 100 chars ${(base / 1e6).toFixed(1)} ms`);
    const s = { matchThreshold: 0.8 };
    const wBase = fastest(() => { for (let k = 0; k < 10; k++) isStreamWhole(short, cmds, s); });
    const wLong = fastest(() => { for (let k = 0; k < 10; k++) isStreamWhole(long, cmds, s); });
    assert.ok(wLong < 3 * wBase, `isStreamWhole: 600 chars ${(wLong / 1e6).toFixed(1)} ms vs 100 chars ${(wBase / 1e6).toFixed(1)} ms`);
});

// ── J1: the stream matcher in a worker thread (stream-matcher.js): a long stretch is matched all through ──
const { createStreamMatcher } = require('../src/main/stream-matcher');
const J1_MIDDLE = `${CHATTER.slice(0, 250)} pokeycheck ${CHATTER.slice(0, 250)}`;
/** a matcher that records what it is asked and answers when told to */
function spyMatcher() {
    const asked = [];
    return { asked, match(text, list, version) { return new Promise((resolve) => { asked.push({ text, list, version, resolve }); }); }, stop() {} };
}
const answerWith = (q) => q.resolve({ ...vmR36.matchFull(q.text, q.list), source: 'worker' });

test('J1: a command in the middle of a 500-character stretch fires (the real worker thread)', { timeout: 30000 }, async () => {
    assert.ok(J1_MIDDLE.length > 500 && J1_MIDDLE.length <= 600);
    const matcher = createStreamMatcher();
    try {
        const x = await setup([J1_MIDDLE], { logAllSpeech: true }, { matcher });
        await x.say(3);
        for (let i = 0; i < 300 && !x.logs.length; i++) await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(x.fired, ['Pokeycheck']);
        const e = x.logs.at(-1);
        assert.equal(e.outcome, 'fired');
        assert.equal(e.heard, J1_MIDDLE.slice(0, 200), 'the log keeps 200 characters, as before');
        assert.equal(e.automationId, 8);
    } finally { matcher.stop(); }
});

test('J1: a transcript of up to 100 characters never goes to the worker: matched on the main thread exactly as before', async () => {
    const m = spyMatcher();
    const x = await setup(['Pokeycheck.', 'Okay, time for a break now.', CHATTER.slice(0, 100)], { logAllSpeech: true }, { matcher: m });
    await x.say(); await x.say(); await x.say();
    assert.equal(m.asked.length, 0);
    assert.deepEqual(x.fired, ['Pokeycheck', 'Time for a Break']);
    const y = await setup(['Pokeycheck.', 'Okay, time for a break now.', CHATTER.slice(0, 100)], { logAllSpeech: true });
    await y.say(); await y.say(); await y.say();
    const strip = (l) => l.map((e) => ({ ...e, latencyMs: null }));
    assert.deepEqual(strip(x.logs), strip(y.logs), 'the same decisions and log entries as without a matcher');
});

test('J1: a long stretch goes to the matcher with the command list and its version; the answer is applied to that stretch', async () => {
    const m = spyMatcher();
    const x = await setup([J1_MIDDLE, 'Run, bitch, run!'], {}, { matcher: m });
    x.v.feed(pcm(0.2, false)); x.v.feed(pcm(3, true)); x.v.feed(pcm(0.5, false));
    for (let i = 0; i < 100 && !m.asked.length; i++) await new Promise((r) => setImmediate(r));
    assert.equal(m.asked.length, 1);
    assert.equal(m.asked[0].text, J1_MIDDLE);
    assert.deepEqual(m.asked[0].list.map((c) => c.text), x.v.commandList().map((c) => c.text));
    // fix round 1: a short command said meanwhile waits for the long one's decision (spoken order)
    x.v.feed(pcm(0.2, false)); x.v.feed(pcm(1, true)); x.v.feed(pcm(0.5, false));
    await turns(20);
    assert.deepEqual(x.fired, [], 'held back while the long stretch said first is matched');
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, ['Pokeycheck', 'Run Bitch Run!']);
    assert.deepEqual(x.logs.map((e) => e.phrase), ['Pokeycheck', 'Run Bitch Run!'], 'each answer on its own stretch');
});

// ── J1 fix round 1: stream commands fire in the order they were said ──
const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const sayAsync = (v, seconds = 1) => { v.feed(pcm(0.2, false)); v.feed(pcm(seconds, true)); v.feed(pcm(0.5, false)); };
/** a worker that never answers (stream-matcher's time limit is what ends its stretches) */
class SilentWorker extends EventEmitter {
    constructor() { super(); SilentWorker.made.push(this); this.terminated = false; }
    postMessage() {}
    terminate() { this.terminated = true; return Promise.resolve(1); }
    ref() {}
    unref() {}
}
SilentWorker.made = [];

test('fix round 1: scene commands: a long stretch answered late, then a short command: they fire in the order said', async () => {
    const m = spyMatcher();
    // the owner's scenes: the one said last must end up live
    const x = await setup([`${CHATTER.slice(0, 250)} let's have a chat ${CHATTER.slice(0, 250)}`, "Let's get into the game.", 'Time for a break.'], {}, { matcher: m });
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !m.asked.length; i++) await turns(1);
    sayAsync(x.v); sayAsync(x.v);
    await turns(30);
    assert.deepEqual(x.fired, [], 'both short ones wait for the long one said before them');
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, ["Let's Have a Chat", "Let's Get Into The Game", 'Time for a Break'], 'spoken order: the break scene ends up live');
});

test('fix round 1: with no long stretch pending a short command fires with no added delay (as quickly as with no matcher)', async () => {
    const firedAfter = async (extra) => {
        const x = await setup(['Pokeycheck.'], {}, extra);
        sayAsync(x.v);
        let n = 0;
        while (!x.fired.length && n < 200) { await turns(1); n += 1; }
        assert.deepEqual(x.fired, ['Pokeycheck']);
        return n;
    };
    const m = spyMatcher();
    assert.equal(await firedAfter({ matcher: m }), await firedAfter({}), 'the same number of event-loop turns');
    assert.equal(m.asked.length, 0);
    // a long stretch fully decided before: nothing left pending, the next short one is immediate again
    const m2 = spyMatcher();
    const y = await setup([J1_MIDDLE, 'Time for a break.'], {}, { matcher: m2 });
    sayAsync(y.v, 3);
    for (let i = 0; i < 100 && !m2.asked.length; i++) await turns(1);
    answerWith(m2.asked[0]);
    await y.v.idle();
    sayAsync(y.v);
    let n = 0;
    while (y.fired.length < 2 && n < 200) { await turns(1); n += 1; }
    assert.deepEqual(y.fired, ['Pokeycheck', 'Time for a Break']);
    assert.equal(n, await firedAfter({}), 'no wait once the long one is done');
});

test('fix round 1: a long stretch that times out: its fallback result is released in order and nothing stalls after it', { timeout: 20000 }, async () => {
    SilentWorker.made = [];
    const matcher = createStreamMatcher({ Worker: SilentWorker, timeoutMs: 60 });
    try {
        const x = await setup([`Pokeycheck. ${CHATTER}`, 'Time for a break.', 'Run, bitch, run!'], {}, { matcher });
        sayAsync(x.v, 3);
        await turns(5);
        sayAsync(x.v);
        await turns(10);
        assert.deepEqual(x.fired, [], 'the short one waits for the long one');
        await x.v.idle();
        assert.deepEqual(x.fired, ['Pokeycheck', 'Time for a Break'], 'the head-and-tail result (start of the stretch) first, then the short one');
        assert.equal(SilentWorker.made[0].terminated, true);
        // the queue is free: the next short command is decided at once
        sayAsync(x.v);
        await turns(10);
        assert.deepEqual(x.fired, ['Pokeycheck', 'Time for a Break', 'Run Bitch Run!']);
    } finally { matcher.stop(); }
});

test('fix round 1: voice commands stopped while a short command waits behind a long stretch: nothing fires', async () => {
    const m = spyMatcher();
    const x = await setup([J1_MIDDLE, 'Time for a break.'], {}, { matcher: m });
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !m.asked.length; i++) await turns(1);
    sayAsync(x.v);
    await turns(20);
    x.v.stop();
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, []);
});

test('fix round 2 (1): a command removed while a stretch waited for its turn never fires (short and long)', async () => {
    const without = (name) => OWNER.filter((o) => o.text !== name).map((o) => ({ ...o, cooldownMs: 10000 }));
    // a short one waiting behind a long one: "Time for a break" is removed while it waits
    const m = spyMatcher();
    const x = await setup([J1_MIDDLE, 'Time for a break.'], {}, { matcher: m });
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !m.asked.length; i++) await turns(1);
    sayAsync(x.v);
    await turns(20);
    assert.equal(x.v.setPhrases(without('Time for a Break')), true);
    answerWith(m.asked[0]);
    for (let i = 0; i < 100 && m.asked.length < 2; i++) await turns(1);
    answerWith(m.asked[1]);                       // the long one is asked again with the new list (J1)
    await x.v.idle();
    assert.deepEqual(x.fired, ['Pokeycheck'], 'the removed command did not fire');
    assert.notEqual(x.logs.at(-1).phrase, 'Time for a Break');
    // a long one waiting behind an earlier long one: its answer came for the old list; Pokeycheck is removed while it waits
    const m2 = spyMatcher();
    const y = await setup([`${CHATTER.slice(0, 250)} time for a break ${CHATTER.slice(0, 250)}`, `Pokeycheck. ${CHATTER}`], {}, { matcher: m2 });
    sayAsync(y.v, 3);
    for (let i = 0; i < 100 && !m2.asked.length; i++) await turns(1);
    sayAsync(y.v, 3);
    for (let i = 0; i < 100 && m2.asked.length < 2; i++) await turns(1);
    answerWith(m2.asked[1]);                      // the second answers first, then waits for the first
    await turns(20);
    assert.deepEqual(y.fired, []);
    assert.equal(y.v.setPhrases(without('Pokeycheck')), true);
    answerWith(m2.asked[0]);
    for (let i = 0; i < 100 && m2.asked.length < 3; i++) await turns(1);
    answerWith(m2.asked[2]);                      // the first is asked again with the new list (J1)
    await y.v.idle();
    assert.deepEqual(y.fired, ['Time for a Break'], 'Pokeycheck, removed while the second stretch waited, never fires');
    assert.equal(m2.asked.length, 3, 'the waiting stretch is matched again on this thread (R36), not sent again');
});

test('final fix 3: a long stretch holds its place while PC control still looks at it: a short command said after it fires after it', async () => {
    let letGo = null;
    const long = `${CHATTER.slice(0, 250)} let's have a chat ${CHATTER.slice(0, 250)}`;
    const pc = { consider: ({ text }) => (text === long ? new Promise((res) => { letGo = () => res(null); }) : null) };
    const m = spyMatcher();
    const x = await setup([long, 'Time for a break.'], {}, { matcher: m, pc });
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !letGo; i++) await turns(1);
    sayAsync(x.v);                                 // said after the long one, while that one is still with PC control
    await turns(20);
    assert.deepEqual(x.fired, [], 'held back: the long one said before it is still being decided');
    assert.equal(m.asked.length, 0);
    letGo();
    for (let i = 0; i < 100 && !m.asked.length; i++) await turns(1);
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, ["Let's Have a Chat", 'Time for a Break'], 'spoken order');
    // PC control takes the long stretch: its place is released and the short one fires at once
    let take = null;
    const pc2 = { consider: ({ text }) => (text === long ? new Promise((res) => { take = () => res({ outcome: 'pc-done', action: 'window.minimise' }); }) : null) };
    const y = await setup([long, 'Time for a break.'], {}, { matcher: spyMatcher(), pc: pc2 });
    sayAsync(y.v, 3);
    for (let i = 0; i < 100 && !take; i++) await turns(1);
    sayAsync(y.v);
    await turns(20);
    assert.deepEqual(y.fired, []);
    take();
    await y.v.idle();
    assert.deepEqual(y.fired, ['Time for a Break']);
    assert.deepEqual(y.logs.map((e) => e.outcome), ['pc-done', 'fired']);
});

test('follow-up: a long stretch PC control claims for a 10 s action: a short stream command said after it fires at the decision, never after the action', { timeout: 20000 }, async () => {
    const long = `Computer, copy the newest clip to my Clips folder, ${CHATTER.slice(0, 200)}`;
    assert.ok(long.length > 100);
    // the real controller: its decision waits for the lists (the first scan), then the action takes 10 s
    const { createPcVoice } = require('../src/main/pc-voice');
    let lists = null;
    let timer = null;
    const LISTS = { apps: [], windows: [], folders: [{ id: 'f-clips', name: 'Clips', words: ['clips'] }], monitors: [], programs: [] };
    let actionDone = null;
    const events = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }),
        getLists: () => new Promise((res) => { lists = () => res(LISTS); }),
        // whatever the stretch parses to, the controller decides it: here we claim it as the action it would run
        parse: () => ({ action: 'window.minimise', safety: 'safe', targets: { window: 'foreground' } }),
        run: () => { events.push('action starts'); return new Promise((res) => { actionDone = () => { clearTimeout(timer); res({ ok: true }); }; timer = setTimeout(actionDone, 10000); }); },
        foreground: () => 'w-1', now: () => 0,
    });
    const x = await setup([long, 'Time for a break.'], {}, { matcher: spyMatcher(), pc });
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !lists; i++) await turns(1);
    sayAsync(x.v);                                  // said after the long stretch, while PC control still decides it
    await turns(20);
    assert.deepEqual(x.fired, [], 'order: it waits for the decision on the stretch said before it');
    lists();                                        // decided: claimed, the 10 s action starts
    for (let i = 0; i < 100 && !x.fired.length; i++) await turns(1);
    assert.deepEqual(x.fired, ['Time for a Break'], 'fired at the decision');
    assert.deepEqual(events, ['action starts'], 'while the action still runs');
    assert.deepEqual(x.logs.map((e) => e.outcome), ['fired'], 'the PC result is logged when its action ends');
    actionDone();
    await x.v.idle();
    assert.deepEqual(x.logs.map((e) => e.outcome), ['fired', 'pc-done']);
});

test('final fix 1: stop() while PC control is still deciding a stretch: its stream command never fires (short, no matcher too)', async () => {
    for (const extra of [{ matcher: spyMatcher() }, {}]) {
        let letGo = null;
        const pc = { consider: ({ text }) => (/break/i.test(text) ? new Promise((res) => { letGo = () => res(null); }) : null) };
        const x = await setup(['Time for a break.'], {}, { ...extra, pc });
        sayAsync(x.v);
        for (let i = 0; i < 200 && !letGo; i++) await turns(1);
        x.v.stop();
        letGo();
        await turns(30);
        assert.deepEqual(x.fired, [], 'nothing fires after stop()');
    }
});

test('final fix 2: stop() then start() while a long stretch is matched: the next short command does not wait for the dropped one', async () => {
    const m = spyMatcher();
    const y = await setup([`${CHATTER.slice(0, 250)} let's have a chat ${CHATTER.slice(0, 250)}`, 'Time for a break.'], {}, { matcher: m });
    sayAsync(y.v, 3);
    for (let i = 0; i < 200 && !m.asked.length; i++) await turns(1);
    y.v.stop(); y.v.start();
    for (let i = 0; i < 50 && y.v.status().state !== 'listening'; i++) await turns(1);
    sayAsync(y.v);
    await turns(20);
    assert.deepEqual(y.fired, ['Time for a Break'], 'at once');
    answerWith(m.asked[0]);
    await turns(30);
    assert.deepEqual(y.fired, ['Time for a Break'], 'the dropped long stretch never fires');
});

test('fix round 1 (3): the cooldown and the threshold setting are read when the command fires, after the wait', async () => {
    const m = spyMatcher();
    const x = await setup(['Pokeycheck.', J1_MIDDLE, J1_MIDDLE], {}, { matcher: m });
    await x.say();
    assert.deepEqual(x.fired, ['Pokeycheck']);
    x.tick(5000);                                 // half way through its 10 s cooldown when the long stretch is said
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && !m.asked.length; i++) await turns(1);
    x.tick(6000);                                 // the worker answers 6 s later: the cooldown is over when it fires
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, ['Pokeycheck', 'Pokeycheck']);
    assert.equal(x.v.coolingDown(x.v.commandList().find((c) => c.text === 'Pokeycheck')), true, 'cooling down from when it fired');
    // the threshold raised while it was matched: the new one applies
    x.tick(20000);
    sayAsync(x.v, 3);
    for (let i = 0; i < 100 && m.asked.length < 2; i++) await turns(1);
    x.s.matchThreshold = 0.95;
    answerWith(m.asked[1]);
    await x.v.idle();
    assert.equal(x.logs.at(-1).outcome, 'below');
    assert.equal(x.logs.at(-1).threshold, 0.95);
    assert.ok(x.logs.at(-1).confidence <= 0.92, 'a command inside a long stretch scores at most ~0.92');
});

test('J1: commands changed while a long stretch was matched: it is matched again with the new list (never a stale result)', async () => {
    const m = spyMatcher();
    const x = await setup([J1_MIDDLE], {}, { matcher: m });
    x.v.feed(pcm(0.2, false)); x.v.feed(pcm(3, true)); x.v.feed(pcm(0.5, false));
    for (let i = 0; i < 100 && !m.asked.length; i++) await new Promise((r) => setImmediate(r));
    const v1 = m.asked[0].version;
    // Pokeycheck is turned into another phrase while the worker matches
    assert.equal(x.v.setPhrases(OWNER.filter((o) => o.text !== 'Pokeycheck').map((o) => ({ ...o, cooldownMs: 10000 }))), true);
    answerWith(m.asked[0]);
    for (let i = 0; i < 100 && m.asked.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.equal(m.asked.length, 2, 'asked again');
    assert.ok(m.asked[1].version !== v1);
    assert.ok(!m.asked[1].list.some((c) => c.text === 'Pokeycheck'));
    answerWith(m.asked[1]);
    await x.v.idle();
    assert.deepEqual(x.fired, [], 'the removed command never fires');
    // the same list again is not a new version
    const m2 = spyMatcher();
    const y = await setup([J1_MIDDLE, J1_MIDDLE], {}, { matcher: m2 });
    assert.equal(y.v.setPhrases(OWNER.map((o) => ({ ...o, cooldownMs: 10000 }))), false);
    y.v.feed(pcm(0.2, false)); y.v.feed(pcm(3, true)); y.v.feed(pcm(0.5, false));
    for (let i = 0; i < 100 && !m2.asked.length; i++) await new Promise((r) => setImmediate(r));
    answerWith(m2.asked[0]);
    await y.v.idle();
    y.tick(20000);
    y.v.feed(pcm(0.2, false)); y.v.feed(pcm(3, true)); y.v.feed(pcm(0.5, false));
    for (let i = 0; i < 100 && m2.asked.length < 2; i++) await new Promise((r) => setImmediate(r));
    answerWith(m2.asked[1]);
    await y.v.idle();
    assert.equal(m2.asked[1].version, m2.asked[0].version);
    assert.deepEqual(y.fired, ['Pokeycheck', 'Pokeycheck']);
});

test('J1: voice commands turned off while a long stretch was matched: nothing fires', async () => {
    const m = spyMatcher();
    const x = await setup([J1_MIDDLE], {}, { matcher: m });
    x.v.feed(pcm(0.2, false)); x.v.feed(pcm(3, true)); x.v.feed(pcm(0.5, false));
    for (let i = 0; i < 100 && !m.asked.length; i++) await new Promise((r) => setImmediate(r));
    x.v.stop();
    answerWith(m.asked[0]);
    await x.v.idle();
    assert.deepEqual(x.fired, []);
});

test('J1: a matcher that fails gives today\'s head-and-tail result (never worse than R36)', async () => {
    const bad = { match: async () => { throw new Error('x'); }, stop() {} };
    const start = `Pokeycheck. ${CHATTER}`;
    const x = await setup([start, J1_MIDDLE], {}, { matcher: bad });
    await x.say(3);
    assert.deepEqual(x.fired, ['Pokeycheck'], 'a command at the start still fires');
    x.tick(20000);
    await x.say(3);
    assert.deepEqual(x.fired, ['Pokeycheck'], 'the middle one is missed, as with R36');
});

test('J1: the pipeline with ~120 commands: a 600-character stretch does not stall the main thread (event-loop delay < 20 ms)', { timeout: 60000 }, async () => {
    const WORDS = ('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra '
        + 'tango uniform victor whiskey xray yankee zulu camera scene lights music clip raid emote shield banner timer counter reset').split(' ');
    let seed = 11;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const phrase = (a, b) => Array.from({ length: a + Math.floor(rnd() * b) }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(' ');
    const many = Array.from({ length: 120 }, (_, i) => ({ text: phrase(2, 5), automationId: 100 + i, cooldownMs: 0,
        aliases: [{ text: phrase(2, 4), count: 2 }, { text: phrase(2, 4), count: 1 }], negatives: [{ text: phrase(3, 5) }] }));
    const long = `${CHATTER}${CHATTER}`.slice(0, 600);
    const matcher = createStreamMatcher({ timeoutMs: 20000 });
    try {
        const x = await setup([J1_MIDDLE, long], {}, { matcher });
        x.v.setPhrases([...OWNER.map((o) => ({ ...o, cooldownMs: 0 })), ...many]);
        await x.say(3);                                    // warm: the worker started and has the list
        for (let i = 0; i < 500 && x.logs.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(x.fired, ['Pokeycheck']);
        const { stallDuring } = require('./stall');
        const s = await stallDuring(async () => {
            await x.say(3);
            for (let i = 0; i < 1000 && x.logs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
        });
        assert.equal(x.logs.length, 2, 'the long stretch was decided');
        assert.ok(s.samples > 10, 'the delay monitor took samples');
        // CF_TEST_TIME_SCALE scales the limit on a slow runner
        const { scaled } = require('./stall');
        assert.ok(s.eldMaxMs < scaled(20) && s.gapMaxMs < scaled(20), `main-thread stall ${s.eldMaxMs.toFixed(1)} ms (event-loop delay), ${s.gapMaxMs.toFixed(1)} ms (heartbeat)`);
    } finally { matcher.stop(); }
});

test('0.2.31: during training a transcript with a privacy word is never delivered as a take', async () => {
    const x = await setup(['Pokeycheck John Smith.', 'Pokeycheck'], {}, { isPrivate: (t) => /john smith/i.test(t) });
    const takes = [];
    x.v.capture((t) => takes.push(t));
    await x.say();
    assert.equal(takes.length, 1);
    assert.equal(takes[0].kind, 'short');
    assert.equal(takes[0].vad.reason, 'private');
    assert.equal(takes[0].text, undefined, 'no words in the dropped take');
    assert.ok(!JSON.stringify(takes).includes('John'));
    await x.say();
    assert.equal(takes[1].kind, 'take');
    assert.deepEqual(x.logs, []);
});

test('pipeline: silence and clicks never reach Whisper; speech does, with the phrases as the prompt', async () => {
    const x = await setup(['Pokey check.']);
    assert.equal(x.v.status().state, 'listening');
    assert.equal(x.v.status().engine, 'whisper-cuda');
    x.v.feed(pcm(2, false));
    x.v.feed(Buffer.concat([pcm(0.04, true), pcm(0.6, false)]));   // a click: one or two loud frames
    await x.v.idle();
    assert.equal(x.rec.calls.length, 0, 'nothing went to Whisper');
    assert.equal(x.logs.filter((l) => l.outcome === 'short').length, 1, 'the click is logged as ignored');
    await x.say(1);
    assert.equal(x.rec.calls.length, 1);
    assert.match(x.rec.prompts[0], /\bBitch, .*\bPokeycheck\b/);
    assert.deepEqual(x.fired, ['Pokeycheck']);
    const e = x.logs.find((l) => l.outcome === 'fired');
    assert.equal(e.heard, 'Pokey check.');
    assert.equal(e.phrase, 'Pokeycheck');
    assert.equal(e.confidence, 1);
    assert.equal(e.threshold, 0.8);
    assert.ok(e.vad.speechMs >= 900);
    assert.ok(Number.isFinite(e.latencyMs));
});

test('pipeline: below, cooldown, a turned-off automation, per-command threshold and cooldown, Whisper\'s silence words', async () => {
    const answers = ['Poke check.', 'Pokeycheck', 'Pokeycheck', 'Thank you.', '[BLANK_AUDIO]', 'wipe the table down', 'Reset counters', 'Reset counters', 'Time for a break'];
    const x = await setup(answers, { matchThreshold: 0.95 });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'below', 'Poke check is 0.9, under 0.95');
    assert.equal(x.logs.at(-1).heard, null, 'words of a miss are not kept without "log all speech"');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'fired');
    x.tick(3000);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'cooldown');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'noise', '"Thank you." is what Whisper says for noise');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'noise');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'below');
    // per-command: Reset Counters with its own 50% and no wait
    x.v.setPhrases(OWNER.map((o) => (o.text === 'Reset Counters' ? { ...o, confidence: 0.5, cooldownMs: 0 } : o)));
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'fired'); assert.equal(x.logs.at(-1).threshold, 0.5);
    x.tick(2000);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'fired', 'no wait, but never twice within 1.5 s');
    x.enabled.set(3, false);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'disabled');
    assert.deepEqual(x.fired, ['Pokeycheck', 'Reset Counters', 'Reset Counters']);
    assert.equal(normaliseCommand({ text: 'x', cooldownMs: -1 }).cooldownMs, 10000);
    assert.equal(clampMatch(0.2), 0.5);
    assert.equal(clampMatch(5), 0.98);
    assert.equal(clampMatch('x'), 0.8);
});

test('pipeline: "log all speech" keeps the words of misses; without it they are dropped', async () => {
    const x = await setup(['What a lovely day', 'What a lovely day'], { logAllSpeech: true });
    await x.say();
    assert.equal(x.logs.at(-1).outcome, 'noise');
    assert.equal(x.logs.at(-1).heard, 'What a lovely day');
    x.s.logAllSpeech = false;
    await x.say();
    assert.equal(x.logs.at(-1).heard, null);
});

test('pipeline: wake phrase in the same breath, wake then command, no wake, window closes', async () => {
    const x = await setup(['Hey Studio, pokeycheck.', 'Pokeycheck.', 'Hey studio.', 'Time for a break.', 'Hey studio', 'Join the discord'], { mode: 'wake' });
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'fired'); assert.equal(x.fired.at(-1), 'Pokeycheck');
    x.tick(20000);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'nowake');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'wake'); assert.equal(x.v.status().wakeOpen, true);
    x.tick(2000);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'fired'); assert.equal(x.fired.at(-1), 'Time for a Break');
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'wake');
    x.tick(WAKE_WINDOW_MS + 1);
    await x.say(); assert.equal(x.logs.at(-1).outcome, 'nowake', 'too long after the wake phrase');
    assert.match(x.rec.prompts[0], /\bhey\b.*\bstudio\b/, 'the wake phrase is in the prompt too');
});

test('pipeline: push to talk uses audio only while the key is held; release ends the phrase; a tap listens once', async () => {
    const x = await setup(['Pokeycheck.', 'Join the Discord.'], { mode: 'ptt' });
    await x.say(1, 1);
    assert.equal(x.rec.calls.length, 0, 'key not held: nothing used');
    x.v.setHeld(true);
    assert.equal(x.v.held, true);
    x.v.feed(pcm(0.1, false)); x.v.feed(pcm(1, true));   // released while still talking
    x.v.setHeld(false);
    await x.v.idle();
    assert.deepEqual(x.fired, ['Pokeycheck'], 'the release ended the segment without waiting for silence');
    x.v.tap();
    assert.equal(x.v.held, true, 'a tap listens');
    await x.say(1, 0.5);
    assert.equal(x.fired.at(-1), 'Join the Discord');
    assert.equal(x.v.held, false, 'one phrase per tap');
    await x.say(1, 0.5);
    assert.equal(x.rec.calls.length, 2);
});

test('pipeline: Whisper failing to start is reported, so Studio can fall back', async () => {
    const rec = fakeWhisper([]);
    rec.fail = 'The Whisper files are missing from this copy of Studio.';
    let failed = null;
    const v = createWhisperVoice({ vad: fakeVad(), recogniser: rec, getSettings: () => ({ mode: 'always' }) });
    v.onEngineFailed = (e) => { failed = e; };
    v.setPhrases(['Pokeycheck']);
    v.start();
    for (let i = 0; i < 50 && !failed; i++) await new Promise((r) => setImmediate(r));
    assert.equal(v.status().state, 'error');
    assert.match(failed.message, /missing/);
    const none = createWhisperVoice({ vad: fakeVad(), recogniser: fakeWhisper([]), getSettings: () => ({}) });
    none.start();
    await new Promise((r) => setImmediate(r));
    assert.match(none.status().error, /no voice commands yet/);
});

// ── the engine ──
function fakeFetch(routes) {
    return async (url, opts = {}) => {
        const r = routes(String(url), opts);
        if (!r) throw new Error('refused');
        const body = r.body !== undefined ? Buffer.from(r.body) : Buffer.from(JSON.stringify(r.json || {}));
        return { ok: (r.status || 200) < 400, status: r.status || 200, headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(body.length) : null) },
            body: (async function* () { yield body; })(), json: async () => JSON.parse(body.toString()), arrayBuffer: async () => body };
    };
}

test('engine: downloads are checked against their SHA-256; a wrong file is deleted, never used', async () => {
    const dir = tmp();
    const good = Buffer.from('model bytes');
    const sha = crypto.createHash('sha256').update(good).digest('hex');
    const dest = path.join(dir, 'm.bin');
    await assert.rejects(download({ url: 'https://x/m', dest, sha256: sha, fetchImpl: fakeFetch(() => ({ body: 'tampered' })) }), (e) => e.code === 'checksum');
    assert.equal(fs.existsSync(dest), false);
    assert.equal(fs.existsSync(`${dest}.part`), false);
    await assert.rejects(download({ url: 'https://x/m', dest, sha256: sha, fetchImpl: fakeFetch(() => ({ status: 404, body: '' })) }), (e) => e.code === 'download_failed');
    await download({ url: 'https://x/m', dest, sha256: sha, fetchImpl: fakeFetch(() => ({ body: good })) });
    assert.deepEqual(fs.readFileSync(dest), good);
    // the pinned sources
    assert.match(GPU_BACKEND.url, /^https:\/\/certifriedmultitool\.com\/downloads\/studio\/CertiFried-Studio-Voice-CUDA-/);
    assert.match(GPU_BACKEND.sha256, /^[0-9a-f]{64}$/);
    for (const p of CUDA_RUNTIME.parts) { assert.match(p.url, /^https:\/\/developer\.download\.nvidia\.com\/compute\/cuda\/redist\//); assert.match(p.sha256, /^[0-9a-f]{64}$/); }
    for (const m of Object.values(MODELS)) assert.match(m.sha256, /^[0-9a-f]{64}$/);
    const w = wavBytes(new Float32Array([0, 1, -1]));
    assert.equal(w.toString('ascii', 0, 4), 'RIFF');
    assert.equal(w.readUInt32LE(24), 16000);
    assert.equal(w.readInt16LE(46), 32767);
    assert.equal(w.readInt16LE(48), -32768);
});

test('engine: graphics card first; when Whisper does not report CUDA it starts again on the processor with --no-gpu', async () => {
    const dir = tmp();
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'whisper-server.exe'), '');
    // model and graphics card files already there (as after a first download)
    const m = MODELS['large-v3-turbo-q5_0'];
    const c = MODELS['base.en'];
    const data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'models'), { recursive: true });
    for (const x of [m, c]) { const f = path.join(data, 'models', x.file); fs.writeFileSync(f, ''); fs.truncateSync(f, x.size); fs.writeFileSync(`${f}.ok`, x.sha256); }
    const cuda = path.join(data, `cuda-${CUDA_RUNTIME.version}`);
    fs.mkdirSync(cuda, { recursive: true });
    for (const f of ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll', 'ggml-cuda.dll', 'complete.json', `backend-${GPU_BACKEND.sha256.slice(0, 12)}.ok`]) fs.writeFileSync(path.join(cuda, f), 'x');
    const spawned = [];
    const spawnImpl = (exe, args, opts) => {
        const p = new EventEmitter();
        p.stdout = new PassThrough(); p.stderr = new PassThrough();
        p.kill = () => p.emit('exit', 0);
        spawned.push({ args, env: opts.env });
        // this "GPU" never reports a CUDA backend
        setImmediate(() => p.stderr.write('whisper_backend_init_gpu: no GPU found\n'));
        return p;
    };
    const e = createWhisperEngine({ binDir: bin, dataDir: data, spawnImpl, gpuProbe: async () => ({ name: 'Test GPU' }),
        fetchImpl: fakeFetch((url) => (url.endsWith('/inference') ? { json: { text: ' Pokeycheck.', segments: [{ no_speech_prob: 0.01, avg_logprob: -0.2 }] } } : { body: 'ok' })) });
    const r = await e.start();
    assert.equal(r.device, 'cpu');
    assert.equal(r.model, 'base.en');
    assert.equal(spawned.length, 2);
    assert.ok(!spawned[0].args.includes('-ng') && spawned[0].env.GGML_BACKEND_PATH.endsWith('ggml-cuda.dll'), 'first try on the graphics card');
    assert.ok(spawned[1].args.includes('-ng') && !spawned[1].env.GGML_BACKEND_PATH, 'then the processor');
    assert.ok(spawned.every((s) => s.args[s.args.indexOf('--host') + 1] === '127.0.0.1'), 'only ever on 127.0.0.1');
    const t = await e.transcribe(new Float32Array(16000), { prompt: 'Pokeycheck.' });
    assert.equal(t.text, 'Pokeycheck.');
    e.stop();
    assert.equal(e.status().state, 'off');
});

test('voice file input: a WAV is read at 16 kHz and played in 32 ms chunks', async () => {
    const dir = tmp();
    const f = path.join(dir, 'a.wav');
    fs.writeFileSync(f, wavBytes(new Float32Array(16000).fill(0.5)));
    const s = readWav(f);
    assert.equal(s.length, 16000);
    assert.ok(Math.abs(s[10] - 0.5) < 0.001);
    const got = [];
    await playInto(s, (b) => got.push(b.length), { realtime: false });
    assert.equal(got.length, Math.ceil(16000 / 512));
    assert.equal(got[0], 1024);
});

// ── static checks ──
test('0.2.12: the page, settings, main process and packaging', () => {
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
    for (const id of ['voice-engine', 'voice-match', 'voice-wake', 'voice-input-warn', 'voice-input-fix', 'voice-fallback', 'voice-retry', 'voice-engine-line']) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, /<option value="wake">After the wake phrase<\/option>/);
    assert.match(html, /<th>Voice detector<\/th>/);
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');
    assert.match(html, /<select id="voice-device"><\/select>/, 'Studio never offers "default" as a microphone; the list is filled with real devices');
    const cfg = fs.readFileSync(path.join(ROOT, 'src', 'main', 'config.js'), 'utf8');
    assert.match(cfg, /engine: 'auto', matchThreshold: 0\.8, wakePhrase: 'hey studio'/);
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
    assert.match(main, /d\.id === 'communications'/);
    assert.match(main, /const BUS_INPUT = \/voicemeeter\|vb-audio\|stereo mix/);
    assert.match(main, /'voice\.ptt'/);
    assert.match(fs.readFileSync(path.join(ROOT, 'src', 'main', 'voice-server-log.js'), 'utf8'), /nowake: 'noise'/);
    assert.match(main, /if \(!SERVER_OUTCOME\[e\.outcome\]\) return;/, 'local-only outcomes never go to CertiFried');
    const pre = fs.readFileSync(path.join(ROOT, 'src', 'preload', 'preload.js'), 'utf8');
    for (const c of ['voice:useMic', 'voice:retryWhisper']) assert.ok(pre.includes(c), c);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies['onnxruntime-node'], '1.31.1');
    assert.ok(pkg.build.asarUnpack.includes('node_modules/onnxruntime-node/bin/**/*'));
    assert.ok(pkg.build.asarUnpack.includes('src/voice/**/*'));
    if (!SOURCE_ONLY) for (const f of ['whisper-server.exe', 'whisper.dll', 'ggml-base.dll', 'ggml-cpu-x64.dll', 'ggml-cpu-haswell.dll', 'msvcp140.dll', 'vcomp140.dll', 'LICENSE.whisper.cpp.txt']) assert.ok(fs.existsSync(path.join(ROOT, 'src', 'voice', 'whisper', f)), f);
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'voice', 'whisper', 'ggml-cuda.dll')), false, 'the 88 MB graphics card part is downloaded, not bundled');
    assert.ok(fs.existsSync(path.join(ROOT, 'src', 'voice', 'silero_vad.LICENSE.txt')));
    const worklet = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'voice-worklet.js'), 'utf8');
    assert.match(worklet, /new Int16Array\(512\)/, '32 ms capture chunks');
});

test('pipeline (0.2.28): a command phrase written back word for word with no speech behind it is dropped, not fired', async () => {
    const x = await setup([{ text: 'Time for a Break.', noSpeech: 0.72 }, { text: 'Time for a break.', noSpeech: 0.02 }, { text: 'okay so time for a break now', noSpeech: 0.7 }]);
    await x.say();
    assert.deepEqual(x.fired, [], 'Whisper said there was no speech: a made-up phrase');
    assert.equal(x.logs.at(-1).outcome, 'noise');
    x.tick(20000);
    await x.say();
    assert.deepEqual(x.fired, ['Time for a Break'], 'the same words, really said, still fire');
    x.tick(20000);
    await x.say();
    assert.equal(x.fired.length, 2, 'more words than the phrase are not a copy of the hint, so the guard leaves them alone');
});
