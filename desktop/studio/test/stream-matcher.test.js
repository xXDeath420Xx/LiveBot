'use strict';
/*
 * J1 (0.2.31): the stream matcher off the main thread. Ruling R36 matched a long stretch (over 100 characters) only on its
 * start and its end, because matching all of it against ~120 commands took 0.35-2 s on Electron's main thread; a command
 * said in the middle was missed. Now:
 *   - voice-match matchFull: the whole text (plus the R36 windows) for a long stretch; matchStretch for a short one
 *   - stream-matcher.js: matchFull in a worker thread (voice-match-worker.js), the command list sent with a version before
 *     the first match that needs it; one match running and one waiting at most (a newer stretch replaces the waiting one);
 *     a worker that cannot start, crashes or does not answer within the time limit: today's R36 result (matchStretch on
 *     the main thread), and a crashed worker starts again on a later use after a growing wait
 *   - voice-match wholeChecker: isStreamWhole on the whole text, skipping phrases that cannot reach their threshold, so it
 *     stays on the main thread (pc-voice asks it synchronously) and costs well under a millisecond
 * The pipeline side (voice-whisper decide) is tested in voice-whisper.test.js ("J1: ...").
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { stallDuring, scaled, withRetry } = require('./stall');

const vm = require('../src/main/voice-match');
const { normaliseCommand, isStreamWhole } = require('../src/main/voice-whisper');
const { createStreamMatcher, MATCH_TIMEOUT_MS, BACKOFF_MS } = require('../src/main/stream-matcher');

const ROOT = path.join(__dirname, '..');
const CHATTER = 'So I was telling chat about the run yesterday and how the boss kept spawning adds in the second phase, which honestly ' +
    'felt unfair, but we got through it eventually after about forty tries and a lot of snacks. Anyway, the plan for tonight is to ' +
    'finish the side quests, maybe grind a bit, and then see where we are, so stick around. Alright everyone, ';
const OWNER = ["Let's Get Into The Game", "Let's Have a Chat", 'Time for a Break', 'Pokeycheck', 'Run Bitch Run!', 'Kill the Counters', 'Toggle Discord Audio']
    .map((text, i) => normaliseCommand({ text, automationId: i + 1 }));
const MIDDLE = `${CHATTER.slice(0, 250)} pokeycheck ${CHATTER.slice(0, 250)}`;

/** ~120 commands with aliases and a "not a command" example each: about the owner's load (123 commands). */
function manyCommands(n = 120) {
    const WORDS = ('alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra '
        + 'tango uniform victor whiskey xray yankee zulu camera scene lights music clip raid emote shield banner timer counter reset').split(' ');
    let seed = 11;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const phrase = (a, b) => Array.from({ length: a + Math.floor(rnd() * b) }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(' ');
    const out = [];
    for (let i = 0; i < n; i++) {
        out.push(normaliseCommand({ text: phrase(2, 5), automationId: i + 1, aliases: [{ text: phrase(2, 4), count: 2 }, { text: phrase(2, 4), count: 1 }], negatives: [{ text: phrase(3, 5) }] }));
    }
    out.push(normaliseCommand({ text: 'Pokeycheck', automationId: n + 1 }));
    return out;
}

// ── voice-match ──
test('J1: matchFull is matchStretch for a short text; a long one is matched all through (a command in its middle is found)', () => {
    for (const t of ['Pokeycheck.', 'Okay, time for a break now.', 'Nice shot, that was close.', CHATTER.slice(0, 100)]) {
        assert.deepEqual(vm.matchParts(t), [t]);
        assert.deepEqual(vm.matchFull(t, OWNER), vm.matchStretch(t, OWNER), t);
    }
    assert.ok(MIDDLE.length > 500 && MIDDLE.length <= 600, `${MIDDLE.length}`);
    const r36 = vm.matchStretch(MIDDLE, OWNER).best;
    assert.ok(!(r36.cmd.text === 'Pokeycheck' && r36.score >= 0.8), 'the R36 head and tail miss it');
    const full = vm.matchFull(MIDDLE, OWNER);
    assert.equal(full.best.cmd.text, 'Pokeycheck');
    assert.ok(full.best.score >= 0.8, `${full.best.score}`);
    // never lower than the R36 windows: a command at the start or the end scores at least what matchStretch gave it
    for (const t of [`Pokeycheck. ${CHATTER}`, `${CHATTER}${CHATTER}`.slice(0, 560) + ' pokeycheck.']) {
        assert.ok(vm.matchFull(t, OWNER).best.score >= vm.matchStretch(t, OWNER).best.score, t.slice(0, 30));
    }
    assert.deepEqual(vm.matchParts(MIDDLE), [MIDDLE, ...vm.matchWindows(MIDDLE)]);
});

test('J1: wholeChecker gives exactly scoreWhole(...) >= threshold, for short and long texts, phrases and thresholds', () => {
    const cmds = manyCommands(60);
    const texts = ['Pokeycheck.', 'pokey check', 'alpha bravo', 'Okay, time for a break now.', CHATTER.slice(0, 100), CHATTER.slice(0, 130), MIDDLE, `${CHATTER}${CHATTER}`.slice(0, 600), '', '   '];
    const phrases = [...cmds.map((c) => c.text), ...cmds.flatMap((c) => c.aliases.map((a) => a.text)), CHATTER.slice(0, 95), 'Pokeycheck', 'x'];
    let checked = 0;
    for (const t of texts) {
        const c = vm.wholeChecker(t);
        for (const p of phrases) {
            const words = vm.wordsOf(p);
            for (const th of [0, 0.5, 0.6, 0.8, 0.98]) {
                assert.equal(c(p, th), vm.scoreWhole(t, p) >= th, `${t.slice(0, 20)} | ${p} | ${th}`);
                assert.equal(c(words, th), c(p, th), 'the phrase\'s words (normalised once) give the same answer');
                checked += 1;
            }
        }
    }
    assert.ok(checked > 5000);
});

test('J1: isStreamWhole looks at the whole text (and the R36 windows of a long one): the same answers as scoring every part', () => {
    const longPhrase = 'Everybody grab a drink because the final boss is up next and we are going in blind tonight';
    const cmds = [...OWNER, normaliseCommand({ text: longPhrase, automationId: 99 })];
    const s = { matchThreshold: 0.8 };
    const ref = (t) => cmds.some((c) => vm.matchParts(t).some((w) => vm.scoreWhole(w, c.text) >= (c.confidence ?? 0.8)));
    for (const t of [`${longPhrase} ${CHATTER}`, `${CHATTER}${CHATTER}`.slice(0, 600), `${CHATTER} pokeycheck`, 'Pokeycheck.', CHATTER.slice(0, 130), `${longPhrase} ok`, MIDDLE]) {
        assert.equal(isStreamWhole(t, cmds, s), ref(t), t.slice(0, 40));
    }
    assert.equal(isStreamWhole(`${longPhrase} ${CHATTER}`, cmds, s), true, 'the head window is the whole phrase');
    assert.equal(isStreamWhole(`${longPhrase} ok`, cmds, s), true, 'a long phrase with a word after it (over 100 characters)');
    assert.equal(isStreamWhole(MIDDLE, cmds, s), false, 'a phrase inside chatter is not the whole text');
});

test('J1: isStreamWhole on 600 characters against ~120 commands stays well under the main-thread budget (it was ~20 ms)', () => {
    const cmds = manyCommands();
    const long = `${CHATTER}${CHATTER}`.slice(0, 600);
    const s = { matchThreshold: 0.8 };
    isStreamWhole(long, cmds, s);
    let best = Infinity;
    for (let r = 0; r < 5; r++) { const t0 = process.hrtime.bigint(); isStreamWhole(long, cmds, s); best = Math.min(best, Number(process.hrtime.bigint() - t0) / 1e6); }
    assert.ok(best < scaled(5), `isStreamWhole 600 chars: ${best.toFixed(2)} ms`);
});

// ── stream-matcher.js with a fake worker ──
class FakeWorker extends EventEmitter {
    constructor(file) {
        super();
        this.file = file;
        this.posted = [];
        this.terminated = false;
        this.refs = 0;
        FakeWorker.made.push(this);
        if (FakeWorker.onMake) FakeWorker.onMake(this);
    }
    postMessage(m) { this.posted.push(m); if (this.onPost) this.onPost(m); }
    terminate() { this.terminated = true; return Promise.resolve(1); }
    ref() { this.refs += 1; }
    unref() { this.refs = 0; }
    /** answer a match the way the real worker does */
    answer(m, list) {
        const r = vm.matchFull(m.text, list);
        const pack = (x) => (x ? { i: list.indexOf(x.cmd), score: x.score, how: x.how, via: x.via, alias: x.alias, phraseScore: x.phraseScore, negScore: x.negScore, penalty: x.penalty } : null);
        this.emit('message', { type: 'result', id: m.id, version: m.version, best: pack(r.best), second: pack(r.second) });
    }
}
FakeWorker.made = [];
FakeWorker.onMake = null;
const fresh = () => { FakeWorker.made = []; FakeWorker.onMake = null; };
const tick = () => new Promise((r) => setImmediate(r));
const waitFor = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 2)); } };

test('J1 matcher: the command list goes to the worker (versioned) before the first match; not again for the same version', async () => {
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 1000 });
    const a = m.match(MIDDLE, OWNER, 1);
    const w = FakeWorker.made[0];
    assert.ok(w, 'started on first use');
    assert.equal(w.file, path.join(ROOT, 'src', 'main', 'voice-match-worker.js'));
    assert.deepEqual(w.posted.map((p) => p.type), ['commands', 'match']);
    assert.equal(w.posted[0].version, w.posted[1].version);
    assert.deepEqual(w.posted[0].commands[3], { text: 'Pokeycheck', aliases: [], negatives: [] }, 'only what matching needs');
    assert.equal(w.posted[1].text, MIDDLE);
    w.answer(w.posted[1], OWNER);
    const r = await a;
    assert.equal(r.source, 'worker');
    assert.equal(r.best.cmd, OWNER[3], 'the very command object of the list the match was asked with');
    assert.ok(r.best.score >= 0.8);
    // the same version: no second list; a new version: the new list first
    const b = m.match(MIDDLE, OWNER, 1);
    assert.deepEqual(w.posted.slice(2).map((p) => p.type), ['match']);
    w.answer(w.posted[2], OWNER);
    await b;
    const other = [normaliseCommand({ text: 'Kill the Counters', automationId: 1 }), normaliseCommand({ text: 'Pokeycheck', automationId: 2 })];
    const c = m.match(MIDDLE, other, 2);
    assert.deepEqual(w.posted.slice(3).map((p) => p.type), ['commands', 'match']);
    assert.ok(w.posted[4].version > w.posted[2].version);
    w.answer(w.posted[4], other);
    assert.equal((await c).best.cmd, other[1]);
    m.stop();
});

test('J1 matcher: no answer within the time limit: today\'s R36 result; the stuck worker is stopped and started again later', async () => {
    fresh();
    let t = 1000;
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 30, now: () => t });
    const r = await m.match(MIDDLE, OWNER, 1);
    assert.equal(r.source, 'fallback');
    assert.equal(r.reason, 'timeout');
    assert.deepEqual({ best: r.best, second: r.second }, vm.matchStretch(MIDDLE, OWNER), 'exactly the head-and-tail result');
    assert.equal(FakeWorker.made[0].terminated, true);
    // within the wait: straight to the fallback, no new worker
    const r2 = await m.match(MIDDLE, OWNER, 1);
    assert.equal(r2.reason, 'unavailable');
    assert.equal(FakeWorker.made.length, 1);
    // after the wait: a new worker, and the list sent to it again
    t += BACKOFF_MS[0];
    FakeWorker.onMake = (w) => { w.onPost = (p) => { if (p.type === 'match') setImmediate(() => w.answer(p, OWNER)); }; };
    const r3 = await m.match(MIDDLE, OWNER, 1);
    assert.equal(FakeWorker.made.length, 2);
    assert.deepEqual(FakeWorker.made[1].posted.map((p) => p.type), ['commands', 'match']);
    assert.equal(r3.source, 'worker');
    m.stop();
});

test('J1 matcher: a worker that crashes, exits or cannot start: the waiting stretches get the fallback; restarts wait longer each time', async () => {
    fresh();
    let t = 0;
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 5000, now: () => t });
    const a = m.match(MIDDLE, OWNER, 1);
    const b = m.match(MIDDLE, OWNER, 1);
    FakeWorker.made[0].emit('error', new Error('boom'));
    FakeWorker.made[0].emit('exit', 1);
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.source, 'fallback'); assert.equal(rb.source, 'fallback');
    assert.equal(ra.best.cmd.text, vm.matchStretch(MIDDLE, OWNER).best.cmd.text);
    assert.equal(m.status().failures, 1);
    // backoff grows with each failure in a row
    const waits = [];
    for (let i = 0; i < 4; i++) {
        const before = m.status().retryAt;
        waits.push(before - t);
        t = before;
        const p = m.match(MIDDLE, OWNER, 1);
        FakeWorker.made.at(-1).emit('exit', 1);
        await p;
    }
    assert.deepEqual(waits, BACKOFF_MS.slice(0, 4));
    // a constructor that throws is a failure too (the fallback answers at once)
    t = m.status().retryAt;
    const Throwing = function Throwing() { throw new Error('no worker here'); };
    const m2 = createStreamMatcher({ Worker: Throwing, now: () => t });
    const r = await m2.match(MIDDLE, OWNER, 1);
    assert.equal(r.source, 'fallback');
    assert.equal(r.best.cmd.text, vm.matchStretch(MIDDLE, OWNER).best.cmd.text);
    assert.equal(m2.status().failures, 1);
    // a success resets the count
    FakeWorker.onMake = (w) => { w.onPost = (p) => { if (p.type === 'match') setImmediate(() => w.answer(p, OWNER)); }; };
    assert.equal((await m.match(MIDDLE, OWNER, 1)).source, 'worker');
    assert.equal(m.status().failures, 0);
    m.stop(); m2.stop();
});

test('J1 matcher: one match runs and one waits; a newer stretch replaces the waiting one (it gets the fallback); answers go to their own stretch', async () => {
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 5000 });
    const first = `Pokeycheck. ${CHATTER}`;
    const second = `${CHATTER} time for a break`;
    const third = `${CHATTER.slice(0, 200)} run bitch run ${CHATTER.slice(0, 200)}`;
    const a = m.match(first, OWNER, 1);
    const b = m.match(second, OWNER, 1);
    const c = m.match(third, OWNER, 1);
    const w = FakeWorker.made[0];
    assert.deepEqual(w.posted.filter((p) => p.type === 'match').map((p) => p.text), [first], 'only one at a time in the worker');
    const rb = await b;
    assert.equal(rb.source, 'fallback'); assert.equal(rb.reason, 'replaced');
    assert.equal(rb.best.cmd.text, 'Time for a Break', 'the replaced stretch still gets the head-and-tail result');
    // a late or unknown answer is never applied to another stretch
    w.emit('message', { type: 'result', id: 9999, version: w.posted[0].version, best: { i: 0, score: 1 }, second: null });
    w.answer(w.posted[1], OWNER);
    assert.equal((await a).best.cmd.text, 'Pokeycheck');
    await waitFor(() => w.posted.filter((p) => p.type === 'match').length === 2);
    const m3 = w.posted.filter((p) => p.type === 'match')[1];
    assert.equal(m3.text, third, 'the newest waiting stretch runs next');
    w.answer(m3, OWNER);
    const rc = await c;
    assert.equal(rc.source, 'worker');
    assert.equal(rc.best.cmd.text, 'Run Bitch Run!', 'found in the middle');
    m.stop();
});

test('fix round 1 (2): a stretch that waited and then ran out of time with the worker: that worker is ended at once (no wait) and the next stretch goes to a new one', async () => {
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 80 });
    const a = m.match(`Pokeycheck. ${CHATTER}`, OWNER, 1);
    const b = m.match(MIDDLE, OWNER, 1);                 // asked now, waits behind a
    const w = FakeWorker.made[0];
    await new Promise((r) => setTimeout(r, 40));
    w.answer(w.posted[1], OWNER);                         // a answered: b goes to the worker 40 ms after it was asked
    assert.equal((await a).source, 'worker');
    assert.equal(w.posted.filter((p) => p.type === 'match').length, 2);
    const c = m.match(`${CHATTER} time for a break`, OWNER, 1);   // waits behind b
    const rb = await b;                                   // b's 80 ms from asking run out while the worker has it
    assert.equal(rb.source, 'fallback'); assert.equal(rb.reason, 'timeout');
    assert.equal(w.terminated, true, 'the useless match is not finished');
    assert.equal(FakeWorker.made.length, 2, 'a new worker at once');
    assert.equal(m.status().failures, 0, 'not counted as a failure: no wait before the next start');
    const w2 = FakeWorker.made[1];
    assert.deepEqual(w2.posted.map((p) => p.type), ['commands', 'match'], 'the list sent again, then c');
    w2.answer(w2.posted[1], OWNER);
    const rc = await c;
    assert.equal(rc.source, 'worker');
    assert.equal(rc.best.cmd.text, 'Time for a Break');
    m.stop();
});

test('J1 matcher: a wrong version or an error from the worker gives the fallback, never a result for other commands', async () => {
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 5000 });
    const a = m.match(MIDDLE, OWNER, 1);
    const w = FakeWorker.made[0];
    w.emit('message', { type: 'result', id: w.posted[1].id, version: w.posted[1].version + 7, best: { i: 0, score: 1 }, second: null });
    const ra = await a;
    assert.equal(ra.source, 'fallback');
    const b = m.match(MIDDLE, OWNER, 1);
    w.emit('message', { type: 'error', id: w.posted.at(-1).id, error: 'x' });
    assert.equal((await b).source, 'fallback');
    const c = m.match(MIDDLE, OWNER, 1);
    w.emit('message', { type: 'result', id: w.posted.at(-1).id, version: w.posted.at(-1).version, best: { i: 500, score: 1 }, second: null });
    assert.equal((await c).source, 'fallback', 'an index outside the list');
    m.stop();
});

test('J1 matcher: stop() ends the worker and answers what was waiting; later matches answer at once without a worker', async () => {
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 5000 });
    const a = m.match(MIDDLE, OWNER, 1);
    m.stop();
    assert.equal(FakeWorker.made[0].terminated, true);
    assert.equal((await a).best, null);
    const r = await m.match(MIDDLE, OWNER, 1);
    assert.equal(r.best, null);
    assert.equal(FakeWorker.made.length, 1);
});

test('J1 matcher: defaults (3 s limit, growing waits up to a minute); the worker is unreferenced when idle', async () => {
    assert.equal(MATCH_TIMEOUT_MS, 3000);
    assert.deepEqual(BACKOFF_MS, [...BACKOFF_MS].sort((x, y) => x - y));
    assert.ok(BACKOFF_MS[0] >= 1000 && BACKOFF_MS.at(-1) === 60000);
    fresh();
    const m = createStreamMatcher({ Worker: FakeWorker, timeoutMs: 5000 });
    const a = m.match(MIDDLE, OWNER, 1);
    const w = FakeWorker.made[0];
    assert.ok(w.refs > 0, 'referenced while a match runs');
    w.answer(w.posted[1], OWNER);
    await a;
    await tick();
    assert.equal(w.refs, 0, 'unreferenced when idle (never keeps Studio from quitting)');
    m.stop();
});

// ── the real worker thread ──
test('J1 real worker: a command in the middle of a 500-character stretch is found; new commands are used at once', { timeout: 30000 }, async () => {
    const m = createStreamMatcher();
    try {
        const r = await m.match(MIDDLE, OWNER, 1);
        assert.equal(r.source, 'worker');
        assert.equal(r.best.cmd, OWNER[3]);
        assert.deepEqual({ ...r.best, cmd: null }, { ...vm.matchFull(MIDDLE, OWNER).best, cmd: null }, 'the same scores as matchFull here');
        const other = [normaliseCommand({ text: 'Run Bitch Run!', automationId: 5 })];
        const r2 = await m.match(MIDDLE, other, 2);
        assert.equal(r2.source, 'worker');
        assert.equal(r2.best.cmd, other[0], 'never the old list');
    } finally { m.stop(); }
});

test('J1 real worker: 600 characters against ~120 commands does not stall the main thread (event-loop delay < 20 ms)', { timeout: 60000 }, async () => {
    const cmds = manyCommands();
    const long = `${CHATTER}${CHATTER}`.slice(0, 600);
    // on the main thread the whole match takes far longer than the budget (this is what the worker takes away)
    const t0 = process.hrtime.bigint();
    vm.matchFull(long, cmds);
    const mainMs = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(mainMs > 40, `the work is heavy enough to show a stall on the main thread (${mainMs.toFixed(0)} ms)`);
    // the measure itself: the same work on the main thread shows as a stall far over the budget
    const onMain = await stallDuring(async () => vm.matchFull(long, cmds));
    assert.ok(onMain.eldMaxMs > scaled(20) && onMain.gapMaxMs > scaled(20), `on the main thread: ${onMain.eldMaxMs.toFixed(1)} ms`);
    // the first use starts the worker and sends it the list (cold, a new matcher per try); then a match with everything
    // in place (warm). One retry each (a slow or busy runner); CF_TEST_TIME_SCALE scales the limit
    const made = [];
    const fresh = () => { const x = createStreamMatcher({ timeoutMs: 20000 }); made.push(x); return x; };
    const under = (x) => x.eldMaxMs < scaled(20) && x.gapMaxMs < scaled(20);
    try {
        const cold = await withRetry(() => { const x = fresh(); return stallDuring(() => x.match(long, cmds, 1)); }, under);
        const m = made.at(-1);
        const warm = await withRetry(() => stallDuring(() => m.match(long, cmds, 1)), under);
        for (const [what, s] of [['cold (worker started, list sent)', cold], ['warm', warm]]) {
            assert.equal(s.result.source, 'worker', what);
            assert.ok(s.samples > 10, 'the delay monitor took samples');
            assert.ok(under(s), `${what}: main-thread stall ${s.eldMaxMs.toFixed(1)} ms (event-loop delay), ${s.gapMaxMs.toFixed(1)} ms (heartbeat); main thread alone: ${mainMs.toFixed(0)} ms`);
        }
    } finally { for (const x of made) x.stop(); }
});

// ── packaging ──
test('J1 packaging: the worker is plain CommonJS inside src/main (packed by "src/**/*"), with no native or Electron modules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.build.files.includes('src/**/*'));
    assert.ok(!pkg.build.files.some((f) => f.startsWith('!') && /voice-match|stream-matcher|src\/main\/\*/.test(f)), 'not excluded');
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'voice-match-worker.js'), 'utf8');
    const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((x) => x[1]).sort();
    assert.deepEqual(reqs, ['./voice-match', 'node:worker_threads']);
    assert.doesNotMatch(src, /\bimport\s/);
    const vmSrc = fs.readFileSync(path.join(ROOT, 'src', 'main', 'voice-match.js'), 'utf8');
    assert.deepEqual([...vmSrc.matchAll(/require\(/g)].length, 0, 'voice-match itself requires nothing');
});

test('J1 wiring: main.js gives Whisper voice commands the stream matcher and stops its worker when Studio quits', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(src, /const \{ createStreamMatcher \} = require\('\.\/stream-matcher'\);/);
    const made = src.indexOf('streamMatcher = createStreamMatcher({ logger: log });');
    const call = src.indexOf('whisperVoice = createWhisperVoice({', made);
    assert.ok(made > 0 && call > made, 'made before the Whisper voice commands');
    assert.match(src.slice(call, src.indexOf('});', call)), /\n\s+matcher: streamMatcher,\n/);
    const quit = src.slice(src.indexOf("app.on('will-quit'"));
    assert.match(quit.slice(0, quit.indexOf('\n});')), /streamMatcher\?\.stop\(\)/);
});

test('final fix 4: voice-whisper streamFires: a stream command that would fire now, as the stream matcher reads the stretch', () => {
    const { streamFires } = require('../src/main/voice-whisper');
    const cmds = ['Red Alert', 'Pokeycheck', 'Time for a Break'].map((text, i) => normaliseCommand({ text, automationId: i + 1 }));
    const s = { matchThreshold: 0.8 };
    assert.equal(streamFires('Ok red alert now.', cmds, s), true, 'contained is enough');
    assert.equal(streamFires('Ok red alert now.', cmds, s, { isEnabled: (id) => id !== 1 }), false, 'its automation is off');
    assert.equal(streamFires('Ok red alert now.', cmds, s, { coolingDown: (c) => c.text === 'Red Alert' }), false, 'cooling down');
    assert.equal(streamFires('Ok red alert now.', cmds, s, { isEnabled: () => { throw new Error('x'); } }), true, 'a failing check does not drop it');
    assert.equal(streamFires('my Clips folder.', cmds, s), false);
    assert.equal(streamFires('Red alert.', [normaliseCommand({ text: 'Red Alert', confidence: 0.98 })], s), true);
    assert.equal(streamFires('Red alerts.', [normaliseCommand({ text: 'Red Alert' })], s), true);
    assert.equal(streamFires('Red alerts.', [normaliseCommand({ text: 'Red Alert', confidence: 0.98 })], s), false, 'the command\'s own threshold');
    assert.equal(streamFires('Red alert.', cmds, { ...s, mode: 'wake' }), false, 'wake mode: only after the wake phrase');
    assert.equal(streamFires('Hey studio, red alert.', cmds, { ...s, mode: 'wake' }), true);
    // long stretches: the main thread's R36 reading (start and end), never all 600 characters here
    assert.equal(streamFires(`${CHATTER} pokeycheck`, cmds, s), true, 'at the end');
    assert.equal(streamFires(MIDDLE, cmds, s), false, 'the middle is the worker\'s, not read here');
    assert.equal(streamFires('', cmds, s), false);
    assert.equal(streamFires('Red alert', [], s), false);
});

test('final fix wiring: main.js gives PC control streamFires and isListening (pcListening), and awaits isObsRunning', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(src, /const \{ createWhisperVoice, clampMatch, isStreamWhole, streamFires \} = require\('\.\/voice-whisper'\);/);
    const pcv = src.slice(src.indexOf('pcVoice = createPcVoice({'), src.indexOf('});', src.indexOf('pcVoice = createPcVoice({')));
    assert.match(pcv, /streamFires: \(t\) => streamFires\(t, whisperVoice\.commandList\(\), config\.get\(\)\.voice, \{ isEnabled: automationOn, coolingDown: \(c\) => whisperVoice\.coolingDown\(c\) \}\),/);
    assert.match(pcv, /isListening: \(\) => pcListening\(\),/);
    assert.match(src, /async function setupStatus\(\) \{/);
    assert.match(src, /obsRunning: await isObsRunning\(\),/);
    assert.match(src, /handle\('setup:status', async \(\) => \(\{ setup: await setupStatus\(\) \}\)\);/);
    assert.match(src, /running: await isObsRunning\(\) \}\);/);
    assert.equal((src.match(/setupStatus\(\)/g) || []).length, (src.match(/await setupStatus\(\)/g) || []).length + 1, 'every caller awaits it (plus its declaration)');
});
