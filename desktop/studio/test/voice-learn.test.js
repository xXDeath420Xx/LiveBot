'use strict';
/*
 * Voice commands 0.2.13: learning how the streamer says each command.
 *   - matching with "heard as" aliases (score = max of the phrase and the aliases) and the "not a command" penalty
 *   - calibration from training takes (leave one out, margin, 60% floor, ordinary speech kept below, overlap warning)
 *   - Whisper's prompt: phrases first, then the most frequent aliases, within the length limit
 *   - the pipeline: an alias fires its command, a negative keeps ordinary speech from firing, every line names the closest
 *     command; training captures takes through the same detector and Whisper without running or logging anything
 *   - the trainer (voice-train.js): takes, Whisper's silence words, delete, save (aliases + threshold to the server), and
 *     the recordings: never written unless "keep recordings" is on, and deleted with their take
 *   - sync: voice.phrases aliases and negatives reach the matcher (normaliseCommand)
 *   - the engine: a failed or wrong graphics card download falls back to Whisper on the processor, not to System.Speech
 *   - static checks: the learn and train IPC, the log's summary for CertiFried, the page and the wording
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { scoreCommand, matchCommands, calibrate, biasPrompt, promptWords, PROMPT_MAX, CAL_FLOOR, CAL_CEIL } = require('../src/main/voice-match');
const { createWhisperVoice, normaliseCommand } = require('../src/main/voice-whisper');
const { createVoiceTrainer, clampTakes } = require('../src/main/voice-train');
const { createWhisperEngine, wavBytes, MODELS, CUDA_RUNTIME } = require('../src/main/whisper-engine');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cfs-learn-'));

// ── matching ──
test('aliases: the score is the best of the phrase and every alias', () => {
    const cmd = { text: 'Run Bitch Run!', aliases: [{ text: 'ron beach ron' }, { text: 'run beats run' }] };
    const plain = scoreCommand('Ron, beach, Ron.', { text: cmd.text });
    assert.ok(plain.score < 0.8, `without learning it is a miss: ${plain.score}`);
    const r = scoreCommand('Ron, beach, Ron.', cmd);
    assert.equal(r.score, 1);
    assert.equal(r.via, 'alias');
    assert.equal(r.alias, 'ron beach ron');
    assert.equal(r.phraseScore, plain.score, 'the phrase score is still reported');
    const p = scoreCommand('Run, bitch, run!', cmd);
    assert.equal(p.via, 'phrase', 'the phrase wins a tie');
    const near = scoreCommand('ran beach ron', cmd);
    assert.ok(near.score > 0.85 && near.via === 'alias', `close to an alias: ${near.score}`);
    // matchCommands picks the command whose alias fits
    const list = [{ text: 'Toggle Discord Audio', aliases: [{ text: 'tackle this cord audio' }] }, cmd];
    assert.equal(matchCommands('tackle this cord audio', list).best.cmd.text, 'Toggle Discord Audio');
});

test('negatives: words close to a "not a command" example score lower; the command itself is not hurt', () => {
    const cmd = { text: 'Lights on', negatives: [{ text: 'lights are on now' }] };
    const without = scoreCommand('lights are on now', { text: cmd.text });
    const withNeg = scoreCommand('lights are on now', cmd);
    assert.ok(without.score >= 0.6, `${without.score}`);
    assert.ok(withNeg.score < 0.5 && withNeg.score < without.score - 0.3, `penalised: ${without.score} -> ${withNeg.score}`);
    assert.ok(withNeg.penalty > 0 && withNeg.negScore === 1);
    const said = scoreCommand('Lights on.', cmd);
    assert.equal(said.score, 1, 'the phrase itself: no penalty');
    assert.equal(said.penalty, 0);
    // a negative far from the words does nothing
    assert.equal(scoreCommand('lights on', { text: 'Lights on', negatives: [{ text: 'what a lovely day' }] }).penalty, 0);
    // an alias and a negative both close: the closer one decides
    const both = { text: 'Pokeycheck', aliases: [{ text: 'poke check' }], negatives: [{ text: 'poker chips' }] };
    assert.ok(scoreCommand('poke check', both).score >= 0.95);
    assert.ok(scoreCommand('poker chips', both).score < 0.5);
});

test('calibration (0.2.27): takes heard perfectly never make a command stricter than an untrained one', () => {
    const c = calibrate({ cmd: { text: "Let's Have a Chat" }, takes: ['lets have a chat', 'lets have a chat', 'lets have a chat'] });
    assert.equal(c.lowest, 1);
    assert.equal(c.threshold, CAL_CEIL, 'was 0.95: the command then needed a near-perfect transcript');
    assert.equal(CAL_CEIL, 0.8);
});

test('calibration: a margin below the lowest take (leave one out), floored at 60%, above ordinary speech', () => {
    const c = calibrate({ cmd: { text: 'Pokeycheck' }, takes: ['pokey check', 'poke check', 'pokey chek', 'okey check'], negatives: ['poker chips', 'what a lovely day', 'pokemon check'] });
    assert.equal(c.perTake.length, 4);
    assert.ok(c.perTake.every((p) => p.score >= p.phraseScore), 'other takes only help');
    assert.ok(c.lowest > 0.85 && c.lowest < 1);
    assert.equal(c.threshold, Math.min(CAL_CEIL, Math.floor((c.lowest - 0.05) * 100) / 100));
    assert.ok(c.negMax < c.threshold, `ordinary speech stays below: ${c.negMax} < ${c.threshold}`);
    assert.deepEqual(c.overlaps, []);
    // badly heard takes: never under 60%
    const low = calibrate({ cmd: { text: 'Toggle Discord Audio' }, takes: ['tackle', 'the cord thing', 'oddio'] });
    assert.equal(low.threshold, CAL_FLOOR);
    // ordinary speech that scores as high as a take: raised above it when every take still passes, otherwise a warning
    const takes = ['pokey check', 'poke check', 'pokey chek', 'okey check'];
    const raised = calibrate({ cmd: { text: 'Pokeycheck' }, takes, negatives: ['poke the check'] });
    assert.equal(raised.raised, true);
    assert.deepEqual(raised.overlaps, []);
    assert.ok(raised.threshold > raised.negMax && raised.threshold <= raised.lowest, `${raised.negMax} < ${raised.threshold} <= ${raised.lowest}`);
    assert.ok(raised.threshold > c.threshold, 'higher than the takes alone would set');
    const hokey = calibrate({ cmd: { text: 'Pokeycheck' }, takes, negatives: ['hokey check'] });
    assert.equal(hokey.raised, false, 'as high as a take: cannot be raised above it');
    assert.deepEqual(hokey.overlaps.map((o) => o.text), ['hokey check']);
    const clash = calibrate({ cmd: { text: 'Toggle Discord Audio' }, takes: ['tackle this cord audio', 'toggle this court audio', 'tog of discord odd io'], negatives: ['tackle this core idea', 'what a lovely day'] });
    assert.equal(clash.raised, false);
    assert.equal(clash.overlaps[0].text, 'tackle this core idea', 'the overlap is reported');
    assert.ok(clash.overlaps[0].score >= clash.threshold);
    // a take never counts as ordinary speech against itself, nor does an alias already learned
    const self = calibrate({ cmd: { text: 'Pokeycheck', aliases: [{ text: 'poke e check' }] }, takes: ['pokey check', 'poke check'], negatives: ['pokey check', 'poke e check'] });
    assert.deepEqual(self.overlaps, []);
    assert.equal(self.negMax, 0);
    assert.equal(calibrate({ cmd: { text: 'x' }, takes: [] }).threshold, null);
});

test('prompt (0.2.28): the words of the phrases, then of the most frequent aliases, A to Z, within Whisper\'s limit; no repeats', () => {
    const p = biasPrompt(['Pokeycheck', 'Run Bitch Run!'], [{ text: 'ron beach ron', count: 5 }, 'pokeycheck', { text: 'poke e check', count: 2 }]);
    assert.equal(p, 'beach, Bitch, poke, Pokeycheck, ron.', 'everyday words (run, check) are left out');
    const long = biasPrompt(['Pokeycheck'], Array.from({ length: 200 }, (_, i) => `alias number${i}`));
    assert.ok(long.length <= PROMPT_MAX + 2, `${long.length}`);
    assert.match(long, /Pokeycheck/, 'phrase words always come before alias words');
});

test('prompt (0.2.28): every phrase of a full command list gets its words in, and no phrase is there whole to copy', () => {
    const owner = ["Let's Get Into The Game", "Let's Have a Chat", 'Time for a Break', 'Go Live On Stream Right Now', 'took another dab',
        'Fuck, I died again', 'Reset Counters', 'Pokeycheck', 'Run Bitch Run!', 'Kill the Counters', 'Bring back the counters', 'Toggle Discord Audio',
        'Join the Discord', 'wipe it all down', 'Skip this song', 'Pause the music', 'Resume the music', 'Play the last song', 'Restart this song',
        'Turn the music up', 'Turn the music down', 'What song is this', "What's coming up next", 'Camera close up', 'Camera upper body',
        'Camera wide shot', 'Camera zoom in', 'Camera zoom out', 'Camera reset', 'Clip that', 'Mark that', 'Save the replay', 'Take a screenshot',
        'Mute me', 'Unmute me', 'Game down', 'Game up', 'Run an ad', 'Snooze the ad', 'Switch to GTA', 'Switch to Fortnite', 'Switch to Warcraft',
        'Switch to just chatting', 'Back in five', 'Slow mode on', 'Slow mode off', 'Shield mode on', 'Confetti', 'Hydrate', 'Lights red',
        'Lights on', 'Lights off', 'Party mode'];
    const p = biasPrompt(owner);
    assert.ok(p.length <= PROMPT_MAX + 2, `${p.length}`);
    for (const w of ['Pokeycheck', 'Confetti', 'Hydrate', 'Warcraft', 'Fortnite', 'Party', 'Lights', 'screenshot']) assert.match(p, new RegExp(`\\b${w}\\b`), w);
    assert.doesNotMatch(p, /Camera zoom out|Ban this song/i, 'no command sentence to write back');
    assert.deepEqual(promptWords("What's coming up next").map((w) => w.word), [], 'common words are left out (0.2.29: all of these)');
    // 0.2.29: with the 0.2.28 list 26 of 108 words did not fit (emote and raid among them); now every uncommon word does
    const more = [...owner, 'Switch to the full camera', "Let's start wrapping up the stream", 'End the stream for me', 'Start recording this',
        'Stop the recording', 'Add a chapter to the recording', 'Mute Discord on stream', 'Bring Discord back on stream', 'Mute the game sound',
        'Bring the game sound back', 'Mute the desktop sound', 'Bring the desktop sound back', 'Stop all the sound effects', 'Turn my mic up a little',
        'Turn my mic down a little', 'Camera, go to sleep', 'Camera, wake up', 'Hide my camera', 'Show my camera', 'Save this song to my liked songs',
        'Turn emote only mode on', 'Turn emote only mode off', 'Cancel the raid', "I'd like you to begin playing music", 'Make a clip of that',
        'Take a screenshot of the stream', 'Mute my microphone', 'Throw some confetti on screen', 'Time for a hydration check', 'Switch the category to GTA'];
    const all = biasPrompt(more);
    assert.ok(all.length <= PROMPT_MAX + 2, `${all.length}`);
    const kept = new Set(all.slice(0, -1).split(', ').map((w) => w.toLowerCase()));
    const want = new Set(more.flatMap((p) => promptWords(p).map((w) => w.key)));
    assert.deepEqual([...want].filter((k) => !kept.has(k)), [], 'every word that needs the hint is in it');
    for (const w of ['emote', 'raid', 'chapter', 'pokeycheck', 'warcraft']) assert.ok(kept.has(w), w);
});

// ── the pipeline ──
function fakeVad() { return { async load() {}, async prob(f) { return f[100] > 0.3 ? 0.95 : 0.02; }, reset() {} }; }
function fakeWhisper(answers) {
    const r = { prompts: [] };
    r.start = async () => ({ device: 'cuda', model: 'large-v3-turbo-q5_0', gpuName: 'Test GPU' });
    r.transcribe = async (samples, { prompt }) => { r.prompts.push(prompt); return { text: answers.shift() ?? '', ms: 5, noSpeech: 0, avgLogprob: -0.1 }; };
    r.stop = () => {};
    r.status = () => ({});
    return r;
}
function pcm(seconds, speech) { const b = Buffer.alloc(Math.round(seconds * 16000) * 2); if (speech) for (let i = 0; i < b.length; i += 2) b.writeInt16LE(16000, i); return b; }
async function setup(answers, commands, settings = {}) {
    const logs = [];
    const fired = [];
    let t = 5_000_000;
    const s = { mode: 'always', matchThreshold: 0.8, logAllSpeech: true, ...settings };
    const rec = fakeWhisper(answers);
    const v = createWhisperVoice({ vad: fakeVad(), recogniser: rec, getSettings: () => s, onLog: (e) => logs.push(e), onPhrase: (p) => fired.push(p.text), now: () => t });
    v.setPhrases(commands);
    v.start();
    for (let i = 0; i < 50 && v.status().state !== 'listening'; i++) await new Promise((r) => setImmediate(r));
    const say = async () => { v.feed(pcm(0.2, false)); v.feed(pcm(1, true)); v.feed(pcm(0.5, false)); await v.idle(); t += 20000; };
    return { v, logs, fired, rec, s, say };
}
const LEARNED = [
    { text: 'Run Bitch Run!', automationId: 9, confidence: 0.75, aliases: [{ text: 'Ron, Beach, Ron', count: 3 }], negatives: ['run to the shop'] },
    { text: 'Toggle Discord Audio', automationId: 10 },
];

test('pipeline: an alias fires its command and the line says so; a negative keeps ordinary speech quiet; the closest command is always named', async () => {
    const x = await setup(['Ron beach Ron.', 'run to the shop', 'What a lovely day.', 'tackle discord audio'], LEARNED);
    assert.match(x.rec.prompts[0] || x.v.prompt(), /\bbeach\b.*\bBitch\b.*\bDiscord\b/, 'alias words in the prompt with the phrase words (0.2.28: a sorted word list)');
    await x.say();
    assert.deepEqual(x.fired, ['Run Bitch Run!']);
    const f = x.logs.at(-1);
    assert.equal(f.outcome, 'fired');
    assert.equal(f.via, 'alias');
    assert.equal(f.alias, 'ron beach ron');
    assert.equal(f.threshold, 0.75, 'its own threshold (from training)');
    await x.say();
    assert.equal(x.logs.at(-1).outcome, 'noise', 'the same words as a "not a command" example');
    assert.deepEqual(x.fired, ['Run Bitch Run!'], 'it did not run again');
    assert.equal(scoreCommand('run to the shop', normaliseCommand(LEARNED[0])).score < 0.3, true);
    await x.say();
    const n = x.logs.at(-1);
    assert.equal(n.outcome, 'noise');
    assert.ok(n.closest, 'the closest command is named even for "not a command"');
    assert.ok(Number.isFinite(n.confidence));
    await x.say();
    assert.equal(x.logs.at(-1).closest, 'Toggle Discord Audio');
    assert.deepEqual(x.fired, ['Run Bitch Run!', 'Toggle Discord Audio'], 'a close spelling of the phrase still runs');
});

test('pipeline: training captures takes through the same detector and Whisper; nothing runs, nothing is logged, push to talk does not gate it', async () => {
    const x = await setup(['Run bitch run', 'Ron beach Ron.', 'Pokeycheck'], LEARNED, { mode: 'ptt' });
    const takes = [];
    assert.equal(x.v.capture((t) => takes.push(t)), true);
    assert.equal(x.v.status().training, true);
    await x.say();
    x.v.feed(Buffer.concat([pcm(0.04, true), pcm(0.6, false)]));   // a click
    await x.v.idle();
    await x.say();
    assert.deepEqual(takes.map((t) => t.kind), ['take', 'short', 'take']);
    assert.equal(takes[0].text, 'Run bitch run');
    assert.ok(takes[0].samples instanceof Float32Array && takes[0].samples.length > 8000, 'the audio is handed over in memory');
    assert.equal(x.rec.prompts[0], 'Audio, beach, Bitch, Discord, ron, Toggle.', 'the same prompt as live use (0.2.28: a sorted word list)');
    assert.deepEqual(x.fired, []);
    assert.deepEqual(x.logs, [], 'training takes never reach the voice log');
    x.v.endCapture();
    await x.say();
    assert.deepEqual(x.fired, [], 'push to talk gates live use again');
});

test('sync: voice.phrases aliases and negatives reach the matcher, normalised, capped, most frequent first', () => {
    const c = normaliseCommand({ text: 'Pokeycheck', automationId: 3, aliases: [{ text: 'Poke check.', count: 1 }, { text: 'POKEY CHECK', count: 4 }, { text: 'poke check' }, ''], negatives: ['Poker chips!', { text: 'poker chips' }] });
    assert.deepEqual(c.aliases, [{ text: 'pokey check', count: 4 }, { text: 'poke check', count: 1 }]);
    assert.deepEqual(c.negatives, [{ text: 'poker chips' }]);
    const many = normaliseCommand({ text: 'x y', aliases: Array.from({ length: 80 }, (_, i) => `a ${i}`), negatives: Array.from({ length: 150 }, (_, i) => `n ${i}`) });
    assert.equal(many.aliases.length, 50);
    assert.equal(many.negatives.length, 100);
    assert.deepEqual(normaliseCommand({ text: 'plain' }).aliases, []);
});

// ── the trainer ──
function trainerSetup({ keep = false, answers = [] } = {}) {
    let capture = null;
    const voice = { capture(fn) { capture = fn; return true; }, endCapture() { capture = null; } };
    const cmd = { text: 'Run Bitch Run!', key: 'run bitch run!', automationId: 9, aliases: [], negatives: [] };
    const learned = [];
    const dir = tmp();
    let k = keep;
    const tr = createVoiceTrainer({ voice, getCommand: (key) => (key === cmd.key ? cmd : null), getNegatives: () => ['what a lovely day', 'run to the shop'],
        learn: async (c, r) => { learned.push({ id: c.automationId, ...r }); return { ok: true }; }, recordingsDir: dir, keepRecordings: () => k, wavBytes, now: () => 1_800_000_000_000 });
    const say = (text) => capture && capture({ kind: 'take', text, samples: new Float32Array(16000), asrMs: 5, vad: { speechMs: 900 } });
    return { tr, say, learned, dir, voice, isCapturing: () => !!capture, setKeep: (v) => { k = v; }, short: () => capture && capture({ kind: 'short', vad: {} }),
        private: () => capture && capture({ kind: 'short', vad: { reason: 'private' } }),
        unclear: () => capture && capture({ kind: 'short', vad: { speechMs: 1400, prob: 0.62, reason: 'unclear' } }), answers };
}
const filesIn = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter((f) => f.endsWith('.wav')) : []);

test('0.2.31: a take dropped for a private word keeps no words and learns nothing', () => {
    const x = trainerSetup();
    x.tr.start({ key: 'run bitch run!', takes: 3 });
    x.private();
    assert.match(x.tr.view().note, /private words/);
    assert.equal(x.tr.view().takes.length, 0);
    assert.equal(x.tr.view().good, 0);
    assert.deepEqual(x.learned, []);
});

test('trainer: takes until enough, Whisper\'s silence words do not count, delete a bad take, save aliases and the threshold', async () => {
    const x = trainerSetup();
    assert.equal(clampTakes(undefined), 8);
    assert.equal(clampTakes(1), 3);
    assert.equal(clampTakes(99), 20);
    x.tr.start({ key: 'run bitch run!', takes: 3 });
    assert.equal(x.tr.view().state, 'listening');
    x.say('Ron, beach, Ron.');
    x.say('Thank you.');
    x.short();
    assert.match(x.tr.view().note, /too short/);
    x.unclear();   // 0.2.27: not clearly a voice is not 'too short'
    assert.doesNotMatch(x.tr.view().note, /too short/);
    assert.match(x.tr.view().note, /1\.4 s of sound but was only 62% sure it was a voice/);
    x.say('Ron beach run.');
    let v = x.tr.view();
    assert.equal(v.good, 2);
    assert.equal(v.takes[1].ok, false, 'Whisper\'s silence words are not a take');
    assert.ok(v.calibration.enough);
    x.say('Run to the shops.');   // said the wrong thing
    v = x.tr.view();
    assert.equal(v.state, 'review', 'enough takes: listening stops');
    assert.equal(x.isCapturing(), false);
    assert.ok(v.calibration.overlaps.length > 0, 'the wrong take matches ordinary speech from the log');
    x.tr.deleteTake(v.takes.find((t) => t.text === 'run to the shops').id);
    v = x.tr.view();
    assert.equal(v.good, 2);
    assert.ok(v.takes.filter((t) => t.ok).every((t) => t.phraseScore != null && t.score != null), 'each take shows its scores');
    x.tr.resume();
    assert.equal(x.isCapturing(), true);
    x.say('Ron beach Ron');
    assert.equal(x.tr.view().state, 'review');
    const saved = await x.tr.save();
    assert.equal(x.learned.length, 1);
    assert.equal(x.learned[0].id, 9);
    assert.deepEqual(x.learned[0].aliases, ['ron beach ron', 'ron beach run', 'ron beach ron'], 'every take, repeats included (the server counts them)');
    assert.ok(x.learned[0].confidence >= 0.6 && x.learned[0].confidence <= 0.95);
    assert.equal(x.learned[0].takes, 3);
    assert.equal(saved.aliases, 2);
    assert.equal(x.tr.view(), null, 'done');
    assert.deepEqual(filesIn(x.dir), [], 'no recording was written: "keep recordings" is off');
});

test('trainer: recordings only with "keep recordings"; deleting a take deletes its file; cancel keeps nothing it should not', async () => {
    const x = trainerSetup({ keep: true });
    x.tr.start({ key: 'run bitch run!', takes: 3 });
    x.say('Ron beach Ron'); x.say('Ron beach run');
    assert.equal(filesIn(x.dir).length, 2);
    const wav = fs.readFileSync(path.join(x.dir, filesIn(x.dir)[0]));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    x.tr.deleteTake(x.tr.view().takes[0].id);
    assert.equal(filesIn(x.dir).length, 1, 'deleted with its take');
    x.setKeep(false);
    x.tr.cancel();
    assert.equal(filesIn(x.dir).length, 0, 'cancelled with the box off: removed');
    assert.throws(() => x.tr.start({ key: 'nope' }), /not in Studio's list/);
    await assert.rejects(() => x.tr.save(), /nothing to save/);
    // too few takes
    x.tr.start({ key: 'run bitch run!', takes: 3 });
    x.say('Ron beach Ron');
    await assert.rejects(() => x.tr.save(), /at least two/);
    x.tr.cancel();
    // voice off: training cannot start
    const off = createVoiceTrainer({ voice: { capture: () => false, endCapture() {} }, getCommand: () => ({ text: 'a b', key: 'a b', automationId: 1 }), learn: async () => ({}) });
    assert.throws(() => off.start({ key: 'a b' }), /Listen for voice commands/);
});

// ── the engine: a failed graphics card download ──
function fakeFetch(fn) {
    return async (url) => {
        const r = fn(url);
        const body = r.json !== undefined ? JSON.stringify(r.json) : (r.body ?? '');
        return { ok: (r.status || 200) < 400, status: r.status || 200, headers: { get: () => String(Buffer.byteLength(body)) }, body: require('node:stream').Readable.toWeb(require('node:stream').Readable.from([Buffer.from(body)])), json: async () => JSON.parse(body) };
    };
}
test('engine: a graphics card download that fails or does not pass its check falls back to Whisper on the processor', async () => {
    const dir = tmp();
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'whisper-server.exe'), '');
    const data = path.join(dir, 'data');
    fs.mkdirSync(path.join(data, 'models'), { recursive: true });
    const c = MODELS['base.en'];
    const f = path.join(data, 'models', c.file);
    fs.writeFileSync(f, ''); fs.truncateSync(f, c.size); fs.writeFileSync(`${f}.ok`, c.sha256);   // the processor model is there
    const spawned = [];
    const spawnImpl = (exe, args, opts) => {
        const p = new EventEmitter();
        p.stdout = new PassThrough(); p.stderr = new PassThrough();
        p.kill = () => p.emit('exit', 0);
        spawned.push({ args, env: opts.env });
        return p;
    };
    // NVIDIA's site answers 404 (no internet, or a moved file)
    const e = createWhisperEngine({ binDir: bin, dataDir: data, spawnImpl, gpuProbe: async () => ({ name: 'Test GPU' }),
        fetchImpl: fakeFetch((url) => (url.endsWith('/inference') ? { json: { text: ' Pokeycheck.', segments: [] } } : url.startsWith('https://developer.download.nvidia.com') ? { status: 404, body: '' } : { body: 'x' })) });
    const r = await e.start();
    assert.equal(r.device, 'cpu');
    assert.equal(r.model, 'base.en');
    assert.equal(r.gpuFailed.code, 'download_failed');
    assert.equal(e.status().gpuFailed.code, 'download_failed');
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].args.includes('-ng'), 'on the processor');
    assert.equal(fs.existsSync(path.join(data, `cuda-${CUDA_RUNTIME.version}`, 'complete.json')), false);
    e.stop();
    // a download that does not match its SHA-256: the same
    const e2 = createWhisperEngine({ binDir: bin, dataDir: data, spawnImpl, gpuProbe: async () => ({ name: 'Test GPU' }),
        fetchImpl: fakeFetch((url) => (url.endsWith('/inference') ? { json: { text: '', segments: [] } } : { body: crypto.randomBytes(64) })) });
    const r2 = await e2.start();
    assert.equal(r2.device, 'cpu');
    assert.equal(r2.gpuFailed.code, 'checksum');
    e2.stop();
});

// ── static checks ──
test('0.2.13: learn and train IPC, the summary for CertiFried, the page and its wording', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8');
    assert.match(main, /handle\('voice:train'/);
    assert.ok(main.indexOf("process.env.ORT_DISABLE_TELEMETRY = '1';") < main.indexOf('require('), 'the Microsoft telemetry in onnxruntime is off before anything loads');
    assert.match(main, /handle\('voice:learn'/);
    assert.match(main, /engine\.request\('voice\.learn'/);
    const srvLog = fs.readFileSync(path.join(ROOT, 'src', 'main', 'voice-server-log.js'), 'utf8');   // 0.2.31: moved out of main.js
    assert.match(srvLog, /closest: e\.closest \|\| null, closestAutomationId: e\.closestAutomationId \|\| null/);
    assert.match(srvLog, /heard: v\.logAllSpeech && v\.shareSpeechText \? \(e\.heard \|\| null\) : null/, 'the words go to CertiFried only with both switches on');
    assert.match(main, /aliases: words\(p\.aliases, true\), negatives: words\(p\.negatives, false\)/, 'voice.phrases sync');
    const pre = fs.readFileSync(path.join(ROOT, 'src', 'preload', 'preload.js'), 'utf8');
    for (const c of ['voice:train', 'voice:learn']) assert.ok(pre.includes(`'${c}'`), c);
    const cfg = fs.readFileSync(path.join(ROOT, 'src', 'main', 'config.js'), 'utf8');
    assert.match(cfg, /trainTakes: 8, keepRecordings: false/);
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8');
    const app = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
    for (const id of ['voice-train', 'voice-train-takes', 'voice-train-keep', 'voice-train-save', 'voice-train-overlap']) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, /<th>Closest command<\/th>/);
    for (const s of ['Teach Studio how you say it', "'Not a command'", "'Wrong, undo learning'", "'This was...'", 'NEAR_MISS = 0.4']) assert.ok(app.includes(s), s);
    assert.match(app, /noise: 'Not a command'/);
    assert.doesNotMatch(html + app, /impediment|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/iu, 'plain wording, no emoji');
});
