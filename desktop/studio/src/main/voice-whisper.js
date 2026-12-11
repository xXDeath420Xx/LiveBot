'use strict';
/*
 * Voice commands (0.2.12): voice activity detection, then Whisper, then matching against the enabled phrases.
 * Replaces Windows' System.Speech recogniser (voice.js), which has no real voice activity detection and forced clicks and
 * game sounds onto the nearest phrase with high confidence. voice.js stays as the last resort when Whisper cannot run.
 *
 *   createWhisperVoice({ vad, recogniser, getSettings, onPhrase, onLog, onStatus, isEnabled, now, logger, segmenterOptions, isPrivate, pc, pcWords })
 *     vad          { load(), prob(Float32Array(512)) -> Promise<0..1>, reset() }       (voice-vad.js createSileroVad)
 *     recogniser   { start({ prefer, onProgress }), transcribe(Float32Array, { prompt }), stop(), status() }
 *                                                                                    (whisper-engine.js)
 *   The same calls as voice.js, so main.js can use either:
 *     setPhrases(list), start(), stop(), refresh(), feed(buf 16 kHz 16-bit mono), setHeld(bool), status(), command(text),
 *     phrases, held
 *   plus tap()   push-to-talk by a single press (a Stream Deck Hotkey button sends a press, not a hold): listen until the
 *                next stretch of speech ends, or TAP_MS
 *   and (0.2.13) capture(fn) / endCapture()   training: while a capture is on, every speech segment goes through the same
 *                voice detector and Whisper (same prompt) as live use, but to fn({ kind: 'take', text, samples, asrMs,
 *                vad }) or fn({ kind: 'short', vad }) instead of the matcher: nothing runs, nothing is logged, and the mode
 *                (push to talk, wake phrase) does not gate it
 *
 * Each command can carry (0.2.13) aliases ([{ text, count }]: how Whisper wrote it when the streamer said it) and
 * negatives ([{ text }]: things they said that were not it); voice-match.js scoreCommand uses both, and the most frequent
 * aliases go into Whisper's prompt after the phrases.
 *
 * Modes (settings.mode):
 *   always   every speech segment is checked
 *   wake     a segment counts only if it starts with the wake phrase (settings.wakePhrase, default "hey studio"); the
 *            command can follow in the same breath ("hey studio, pokeycheck") or within WAKE_WINDOW_MS after it
 *   ptt      audio is used only while the key is held (or after a tap); releasing it ends the segment at once
 *
 * Every segment that reaches a decision goes to onLog({ t, heard, phrase, confidence, threshold, outcome, automationId,
 * vad: { speechMs, segmentMs, prob }, engine, asrMs, latencyMs, how, closest, closestAutomationId, via, alias }), outcome one of:
 *   fired      the transcript matched a command at or above its threshold, not cooling down: onPhrase({ text, confidence })
 *   below      the closest command scored under its threshold (but at least NEAR)
 *   cooldown   the matched command ran less than its wait ago
 *   disabled   the matched command's automation is turned off
 *   noise      speech that is no command (or Whisper heard no words)
 *   short      local only: the voice detector dropped it before Whisper: a burst too short to be speech (a click, a key,
 *              a bang), or, with vad.reason 'unclear', sound that was not clearly a voice (music); never sent
 *   nowake     local only: wake mode, speech without the wake phrase
 *   wake       local only: the wake phrase on its own; listening for a command for a few seconds
 * `confidence` is how close the words were to the phrase (0..1), `threshold` the score it had to reach; `closest` and
 * closestAutomationId the command it was closest to (also for "noise"), `via` 'phrase' or 'alias' and `alias` the alias that
 * matched (0.2.13). latencyMs is the
 * time from the end of speech (the last voiced frame) to the decision.
 * The words (`heard`) of speech that matched no command are kept only while settings.logAllSpeech is on.
 *
 * J1 (0.2.31): matcher (stream-matcher.js createStreamMatcher, optional) matches a transcript of over 100 characters all
 * through in a worker thread, so a command said in the middle of a long stretch fires and the main thread never stalls
 * on it. Up to 100 characters (every short command) the matching stays on the main thread exactly as before. Without a
 * matcher, or when its worker cannot answer, a long transcript is matched on its start and its end (ruling R36). The
 * matcher gets the command list with a version that changes with setPhrases(); a list that changed while a stretch was
 * being matched is matched again with the new list. A command found in the middle of a long stretch scores at most ~0.92
 * (voice-match matchFull), so one with a threshold above that fires only when said on its own.
 * Fix round 1: commands fire in the order they were said. Each stretch gets a number when its decision starts; a long
 * stretch's decision (the worker's answer, or the fallback: about the 3 s limit, up to ~6 s when the command list changes
 * during the match and it is asked again once) holds back the decisions of the stretches said after it; a short stretch
 * decides at once when no earlier long one is pending. The cooldown, the threshold setting and "is the automation on" are
 * read when the command fires, after any wait; nothing fires after stop(). Fix round 2: a list that changed during the
 * wait is matched again on this thread (matchStretch: the whole text up to 100 characters, else the R36 start and end),
 * so a command removed meanwhile never fires. Final fix: a stretch over 100 characters holds its place from the start
 * of its decision, also while PC control (pc.consider) looks at it, so a short command said after it never fires first.
 * It holds that place only until PC control has DECIDED (the first-scan wait included, at most 4 s): when PC control
 * claims it for an action it says so (onClaim) before the action runs, and the place is given up then, so stream
 * voice never waits for a PC action (follow-up). stop() drops every stretch not yet decided (nothing fires after it,
 * nothing waits on them after a start()).
 */
const { createSegmenter, FRAME } = require('./voice-vad');
const { matchStretch, matchParts, wholeChecker, wordsOf, stripWake, biasPrompt, normalise, WINDOW_WHOLE } = require('./voice-match');

const MAX_ALIASES = 50;
const MAX_NEGATIVES = 100;
/** Aliases ({ text, count }, most frequent first) or negatives ({ text }): normalised, no repeats, capped. Text only. */
function cleanExamples(list, max, withCount) {
    const out = [];
    const seen = new Set();
    for (const x of Array.isArray(list) ? list : []) {
        const t = normalise(typeof x === 'string' ? x : x?.text).slice(0, 100);
        if (!t || seen.has(t) || out.length >= max) continue;
        seen.add(t);
        const n = Number(x?.count);
        out.push(withCount ? { text: t, count: Number.isInteger(n) && n > 0 ? Math.min(1000, n) : 1 } : { text: t });
    }
    return withCount ? out.sort((a, b) => b.count - a.count) : out;
}

const REPEAT_MS = 1500;
const COOLDOWN_DEFAULT_MS = 10000;
const COOLDOWN_MAX_MS = 3600 * 1000;
const MATCH_DEFAULT = 0.8;
const MATCH_MIN = 0.5;
const MATCH_MAX = 0.98;
const NEAR = 0.55;             // a best score under this is not "below" a command, it is just other speech
const WAKE_WINDOW_MS = 6000;
const TAP_MS = 20000;
const MAX_QUEUE = 3;
// 0.2.31 (final review I6): stretches run up to 20 s, so a transcript can be long. PC control and the wake phrase see the
// cleaned transcript up to MATCH_CHARS; so do the stream matcher (J1: all of a long one in the matcher's worker thread;
// without it, or when it cannot answer, voice-match matchWindows() of it: its first ~100 and last ~150 characters, ruling
// R36, as matching all 600 against 123 commands took 0.35-2 s on the main thread) and isStreamWhole; only what is logged
// or shown is cut to HEARD_CHARS; the privacy check sees all of it.
const MATCH_CHARS = 600;
const HEARD_CHARS = 200;
// Whisper's stock outputs for silence or noise; never a command
// 0.2.28: an exact command phrase is ignored when Whisper puts the chance there was no speech at this or above
const ECHO_NO_SPEECH = 0.6;
const NON_SPEECH = /^(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+|you|thank you|thanks for watching|bye|music|music plays|applause)$/i;

function clampMatch(v) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return MATCH_DEFAULT;
    return Math.max(MATCH_MIN, Math.min(MATCH_MAX, Math.round(n * 100) / 100));
}

function cleanPhrase(p) { return String(p ?? '').replace(/\s+/g, ' ').trim().slice(0, 100); }
/** A transcript with its white space collapsed, uncut. */
function cleanText(p) { return String(p ?? '').replace(/\s+/g, ' ').trim(); }

function normaliseCommand(c) {
    const o = typeof c === 'string' ? { text: c } : (c && typeof c === 'object' ? c : {});
    const text = cleanPhrase(o.text);
    if (!text || !normalise(text)) return null;
    const conf = o.confidence === null || o.confidence === undefined || o.confidence === '' ? null : Number(o.confidence);
    const cd = o.cooldownMs === null || o.cooldownMs === undefined || o.cooldownMs === '' ? NaN : Number(o.cooldownMs);
    const id = Number(o.automationId);
    return {
        text,
        key: text.toLowerCase(),
        confidence: conf !== null && Number.isFinite(conf) && conf > 0 ? clampMatch(conf) : null,
        cooldownMs: Number.isFinite(cd) && cd >= 0 ? Math.min(COOLDOWN_MAX_MS, Math.round(cd)) : COOLDOWN_DEFAULT_MS,
        automationId: Number.isInteger(id) && id > 0 ? id : null,
        aliases: cleanExamples(o.aliases, MAX_ALIASES, true),
        negatives: cleanExamples(o.negatives, MAX_NEGATIVES, false),
    };
}

function createWhisperVoice({ vad, recogniser, getSettings = () => ({}), onPhrase = () => {}, onLog = () => {}, onStatus = () => {}, isEnabled = () => true, now = () => Date.now(), logger = null, segmenterOptions = {}, isPrivate = () => false, pc = null, pcWords = () => [], matcher = null }) {
    let commands = new Map();          // key -> command
    let version = 0;                   // J1: changes with the command list (the matcher's worker gets it again)
    let stops = 0;                     // J1: stop() calls, so a long match that ends after one fires nothing
    let decideSeq = 0;                 // J1 fix round 1: each stretch's place in the order it was said
    const pendingLong = new Map();     // seq -> { p, done }: p settles when that long stretch's decision is done
    let state = 'off';
    let error = null;
    let lastHeard = null;
    let wanted = false;
    let held = false;
    let tapUntil = 0;
    let wakeUntil = 0;
    let carry = new Float32Array(0);
    let feeding = Promise.resolve();
    let queue = 0;                     // stretches waiting for or inside Whisper (at most MAX_QUEUE)
    let busy = 0;                      // stretches not yet decided (Whisper, then the matcher / a PC action)
    let startSeq = 0;
    let engineInfo = null;
    let capturing = null;              // training (0.2.13): where each take goes
    const lastAccepted = new Map();
    const seg = createSegmenter(segmenterOptions);
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[voice] ${m}`, meta); } catch { /* ignore */ } };

    function status() {
        const r = recogniser.status ? recogniser.status() : {};
        return { state, error, lastHeard, phrases: commands.size, catchAll: null, engine: engineInfo ? `whisper-${engineInfo.device}` : null,
            device: engineInfo?.device || null, gpuName: engineInfo?.gpuName || null, model: engineInfo?.model || null, progress: r.progress || null, wakeOpen: wakeUntil > now(), gpuFailed: r.gpuFailed || null, training: !!capturing };
    }
    function set(s, e = null) { state = s; error = e; try { onStatus(status()); } catch { /* ignore */ } }
    function emit(entry) { try { onLog(entry); } catch { /* ignore */ } }

    async function launch() {
        const my = ++startSeq;
        if (!commands.size) { set('error', 'There are no voice commands yet. Add a Voice command trigger to an automation on the dashboard.'); return; }
        set('starting');
        try {
            await vad.load();
            const info = await recogniser.start({ prefer: getSettings().engine === 'cpu' ? 'cpu' : 'auto', onProgress: () => { if (my === startSeq) { try { onStatus(status()); } catch { /* ignore */ } } } });
            if (my !== startSeq || !wanted) return;
            engineInfo = info;
            vad.reset();
            seg.reset();
            carry = new Float32Array(0);
            set('listening');
            log('info', 'listening', { device: info.device, model: info.model, phrases: commands.size });
        } catch (e) {
            if (my !== startSeq || e.code === 'cancelled') return;
            log('warn', 'speech engine could not start', { error: e.code || e.message });
            set('error', e.message || 'Voice commands could not start on this PC.');
            try { onEngineFailed(e); } catch { /* ignore */ }
        }
    }
    let onEngineFailed = () => {};

    function listeningNow() {
        if (state !== 'listening') return false;
        if (capturing) return true;
        const mode = getSettings().mode;
        if (mode === 'ptt') return held || tapUntil > now();
        return true;
    }

    async function onFrame(frame, at) {
        const p = await vad.prob(frame);
        const r = seg.push(frame, p, at);
        if (r) handleSegment(r);
    }

    function handleSegment(r) {
        const t = now();
        const vadInfo = { speechMs: r.speechMs, segmentMs: r.segmentMs ?? null, prob: r.prob };
        if (r.type === 'short' || r.type === 'unclear') {
            if (r.type === 'unclear') {
                vadInfo.reason = 'unclear';
                // 0.2.27: speech-length sound dropped as "not clearly a voice" goes in Studio's log (numbers only, no words)
                if (r.speechMs >= 500) log('info', 'speech dropped: not clearly a voice', { speechMs: r.speechMs, prob: r.prob });
            }
            if (capturing) { try { capturing({ kind: 'short', vad: vadInfo }); } catch { /* ignore */ } return; }
            emit({ t, heard: null, phrase: null, confidence: null, threshold: null, outcome: 'short', automationId: null, vad: vadInfo, engine: null, asrMs: null, latencyMs: null });
            return;
        }
        if (tapUntil && getSettings().mode === 'ptt' && !held) tapUntil = 0;   // a tap listens for one stretch of speech
        if (queue >= MAX_QUEUE) { log('info', 'speech dropped: recogniser busy'); return; }
        queue += 1;
        busy += 1;
        // the queue slot is Whisper's: it is freed as soon as the transcript is back, so a slow PC action (a long copy)
        // never makes later speech "busy" (final review T5 minor 4)
        let freed = false;
        const free = () => { if (!freed) { freed = true; queue -= 1; } };
        const prompt = promptNow();
        const take = capturing;
        recogniser.transcribe(r.samples, { prompt })
            .then((asr) => {
                free();
                if (!take) return decide(asr, r, vadInfo);
                if (take === capturing) {
                    // 0.2.31: a privacy-guard word is never kept as a take (takes become aliases that go to CertiFried)
                    const full = cleanText(asr.text);
                    if (full && isPrivate(full)) take({ kind: 'short', vad: { ...vadInfo, reason: 'private' } });
                    else take({ kind: 'take', text: full.slice(0, HEARD_CHARS), samples: r.samples, asrMs: asr.ms ?? null, vad: vadInfo });
                }
                return null;
            })
            .catch((e) => { log('warn', 'transcription failed', { error: e.code || e.message }); })
            .finally(() => { free(); busy -= 1; });
    }

    const wakeText = () => cleanPhrase(getSettings().wakePhrase) || 'hey studio';
    /** Whisper's prompt: the wake phrase (wake mode), the phrases, then the most frequent aliases of all commands (0.2.13). */
    function promptNow() {
        const cmds = [...commands.values()];
        const aliases = cmds.flatMap((c) => c.aliases || []).sort((a, b) => b.count - a.count);
        // 0.2.31: the PC words (lead word, app and window names) come last, so the stream words keep their room in the cap
        let extra = [];
        // Task 12b: none while PC control is paused for the stream (a paused() that throws counts as paused)
        let pcPaused = true;
        try { pcPaused = typeof pc?.paused === 'function' ? !!pc.paused() : false; } catch (e) { log('warn', 'pc paused check failed', { error: e?.message }); }
        if (pc && getSettings().pc?.enabled && !pcPaused) { try { const w = pcWords(); if (Array.isArray(w)) extra = w; } catch (e) { log('warn', 'pc words failed', { error: e.message }); } }
        return biasPrompt([...(getSettings().mode === 'wake' && !capturing ? [wakeText()] : []), ...cmds.map((c) => c.text)], [...aliases, ...extra]);
    }

    async function decide(asr, r, vadInfo) {
        const seq = ++decideSeq;
        const stopsAt = stops;             // final fix 1: stop() at any point before a command fires drops it
        let settings = getSettings();
        const t = now();
        const whole = cleanText(asr.text);
        const full = whole.slice(0, MATCH_CHARS);          // what is matched
        const raw = whole.slice(0, HEARD_CHARS);           // what is logged / shown
        const words = normalise(full);
        const base = { t, vad: vadInfo, engine: engineInfo ? `whisper-${engineInfo.device}` : 'whisper', asrMs: asr.ms ?? null, latencyMs: Math.max(0, t - r.endAt) };
        // 0.2.28: Whisper's own numbers for this stretch, kept with what it decided (numbers only)
        const asrInfo = { noSpeech: Number.isFinite(asr.noSpeech) ? Math.round(asr.noSpeech * 1000) / 1000 : null,
            avgLogprob: Number.isFinite(asr.avgLogprob) ? Math.round(asr.avgLogprob * 1000) / 1000 : null };
        const keepWords = (s) => (settings.logAllSpeech ? s || null : null);
        // 0.2.31: a privacy-guard word in the transcript: nothing is matched, fired or written down (local only)
        if (whole && isPrivate(whole)) return finish({ ...base, heard: null, phrase: null, closest: null, closestAutomationId: null, confidence: null, threshold: null, outcome: 'private', automationId: null });
        const noSpeech = Number.isFinite(asr.noSpeech) && asr.noSpeech > 0.8 && Number.isFinite(asr.avgLogprob) && asr.avgLogprob < -0.8;
        if (!words || NON_SPEECH.test(full.replace(/[.!?,]+$/g, '').trim()) || noSpeech) {
            return finish({ ...base, heard: keepWords(raw), phrase: null, confidence: null, threshold: null, outcome: 'noise', automationId: null });
        }
        // final fix 3: a stretch over 100 characters holds its place in the spoken order from here, before PC control
        // looks at it (which may take a while: the first Start-menu scan, a PC action), so a command said after it never
        // fires before it; released when it is decided, whichever way (PC control took it, noise, fired...)
        let release = null;
        if (matcher && full.length > WINDOW_WHOLE) {
            const e = { p: null, done: null };
            e.p = new Promise((res) => { e.done = res; });
            pendingLong.set(seq, e);
            release = () => { if (pendingLong.get(seq) === e) pendingLong.delete(seq); e.done(); };
        }
        try {
            return await decideRest();
        } finally {
            if (release) release();
        }

        async function decideRest() {
            // 0.2.31: PC control sees the stretch before the wake gate (a lead-word command needs no "hey studio")
            let p = null;
            if (pc) {
                // follow-up: PC control says when it has claimed the stretch for an action (before it runs): from then on
                // the stream commands said after it no longer wait (stream voice never waits for a PC action)
                try { p = await pc.consider({ text: full, startAt: r.startAt, endAt: r.endAt, onClaim: () => { if (release) release(); } }); } catch (e) { log('warn', 'pc control failed on a stretch of speech', { error: e?.code || e?.message }); p = null; }
            }
            // heard comes after the controller's fields: its own heard (the whole text) never overrides the logged words
            // (cut to HEARD_CHARS, and dropped for PC noise unless "log all speech" is on) (final review E1)
            if (p) return finish({ ...base, phrase: null, confidence: null, threshold: null, automationId: null, ...p, heard: p.outcome === 'noise' ? keepWords(raw) : raw, latencyMs: Math.max(0, now() - r.endAt) });
            let text = full;
            if (settings.mode === 'wake') {
                const w = stripWake(full, wakeText());
                if (w.found) {
                    if (!w.rest) { wakeUntil = t + WAKE_WINDOW_MS; return finish({ ...base, heard: raw, phrase: null, confidence: null, threshold: null, outcome: 'wake', automationId: null }); }
                    text = w.rest;
                } else if (wakeUntil > t) {
                    wakeUntil = 0;
                } else {
                    return finish({ ...base, heard: keepWords(raw), phrase: null, confidence: null, threshold: null, outcome: 'nowake', automationId: null });
                }
            }
            // J1: up to 100 characters on this thread, exactly as before; a longer stretch all through in the matcher's worker
            const short = !matcher || text.length <= WINDOW_WHOLE;
            if (stops !== stopsAt) return dropped();
            if (short && !earlierPending(seq)) return judge(matchStretch(text, [...commands.values()]).best);
            // J1 fix round 1: commands fire in the order they were said (scene commands: the last one said must end up live).
            // A long stretch holds back the decisions of the stretches said after it until its own is done (about the
            // matcher's 3 s limit; up to ~6 s when the list changes during the match and it is asked again once); a short
            // one waits only while an earlier long one is still pending
            {
                let v = version;
                let { best } = short ? matchStretch(text, [...commands.values()]) : await matchLong(text);
                if (!short) v = version;           // matchLong answers for the list as it is when it returns
                const earlier = earlierLong(seq);
                if (earlier) await earlier;
                if (stops !== stopsAt) return dropped();
                // fix round 2 (1): the list changed while this stretch waited for its turn: matched again against the list now
                // (a removed command never fires); here, as the worker's 3 s are spent (R36 for a long stretch)
                if (version !== v) best = matchStretch(text, [...commands.values()]).best;
                // fix round 1 (3): the settings and the time as they are now, after the wait (the threshold and the cooldown)
                settings = getSettings();
                return judge(best, now());
            }

            function dropped() { log('info', 'speech dropped: voice commands were turned off before it was decided'); return null; }

            /** the closest command, then whether it fires (cooldown counted from `at`, when it fires) */
            function judge(best, at = t) {
                // the closest command, also for speech that is not one (0.2.13: the voice log offers "This was ...")
                const near = best ? { closest: best.cmd.text, closestAutomationId: best.cmd.automationId, via: best.via, alias: best.alias || null } : { closest: null, closestAutomationId: null };
                if (!best || best.score < NEAR) return finish({ ...base, ...near, heard: keepWords(raw), phrase: null, confidence: best ? best.score : null, threshold: null, outcome: 'noise', automationId: null });
                const cmd = best.cmd;
                // 0.2.28: a command phrase written back word for word while Whisper itself thinks there was no speech is a phrase
                // it made up from a noise (it did this with the old hint: "Camera zoom out" fired four times in one evening).
                // Real speech scores a no-speech chance near 0; ECHO_NO_SPEECH leaves a wide margin.
                const wordForWord = normalise(text) === normalise(best.via === 'alias' && best.alias ? best.alias : cmd.text);
                if (wordForWord && asrInfo.noSpeech != null && asrInfo.noSpeech >= ECHO_NO_SPEECH) {
                    log('info', 'speech dropped: a command phrase with no speech behind it', { phrase: cmd.text, ...asrInfo, prob: vadInfo.prob, speechMs: vadInfo.speechMs });
                    return finish({ ...base, ...near, heard: keepWords(raw), phrase: null, confidence: best.score, threshold: null, outcome: 'noise', automationId: null });
                }
                const threshold = cmd.confidence ?? clampMatch(settings.matchThreshold);
                const key = cmd.automationId ? `a:${cmd.automationId}` : `p:${cmd.key}`;
                let outcome = 'fired';
                if (cmd.automationId && isEnabled(cmd.automationId) === false) outcome = 'disabled';
                else if (best.score < threshold) outcome = 'below';
                else {
                    const prev = lastAccepted.get(key);
                    if (prev !== undefined && at - prev < Math.max(REPEAT_MS, cmd.cooldownMs ?? COOLDOWN_DEFAULT_MS)) outcome = 'cooldown';
                }
                if (outcome === 'fired') {
                    lastAccepted.set(key, at);
                    if (lastAccepted.size > 2000) lastAccepted.clear();
                    try { onPhrase({ text: cmd.text, confidence: best.score, asr: asrInfo, vad: { prob: vadInfo.prob, speechMs: vadInfo.speechMs } }); } catch { /* ignore */ }
                }
                // words close to a command are shown; words of a miss only with "log all speech"
                const heard = outcome === 'below' ? keepWords(raw) : raw;
                return finish({ ...base, ...near, heard, phrase: cmd.text, confidence: best.score, threshold, outcome, automationId: cmd.automationId, how: best.how, latencyMs: Math.max(0, now() - r.endAt) });
            }
        }
    }

    /** J1 fix round 1: null when no long stretch said before `seq` is still pending, else a promise of their decisions. */
    function earlierLong(seq) {
        return earlierPending(seq) ? (async () => {
            for (;;) {
                const wait = [...pendingLong].filter(([k]) => k < seq).map(([, e]) => e.p);
                if (!wait.length) return;
                await Promise.all(wait);
            }
        })() : null;
    }
    function earlierPending(seq) {
        for (const s of pendingLong.keys()) if (s < seq) return true;
        return false;
    }
    /** J1: a long stretch through the matcher, against the list as it is when the answer comes (asked again once if the
     * list changed meanwhile); a matcher that fails gives the start-and-end match (R36). Never throws. */
    async function matchLong(text) {
        for (let i = 0; i < 2; i++) {
            const v = version;
            const list = [...commands.values()];
            let r = null;
            try { r = await matcher.match(text, list, v); } catch (e) { log('warn', 'the stream matcher failed', { error: e?.message }); }
            if (v === version) return r && typeof r === 'object' ? r : matchStretch(text, list);
        }
        return matchStretch(text, [...commands.values()]);
    }

    function finish(entry) {
        lastHeard = { text: entry.heard, confidence: entry.confidence, accepted: entry.outcome === 'fired', outcome: entry.outcome, phrase: entry.phrase, t: entry.t, action: entry.action ?? null };
        emit(entry);
        try { onStatus(status()); } catch { /* ignore */ }
        return entry;
    }

    function stopAll() {
        startSeq += 1;
        held = false; tapUntil = 0; wakeUntil = 0;
        seg.reset();
        carry = new Float32Array(0);
        try { recogniser.stop(); } catch { /* ignore */ }
        engineInfo = null;
    }

    return {
        setPhrases(list) {
            const map = new Map();
            for (const c of Array.isArray(list) ? list : []) {
                const n = normaliseCommand(c);
                if (n && !map.has(n.key) && map.size < 500) map.set(n.key, n);
            }
            const before = JSON.stringify([...commands.values()]);
            commands = map;
            const changed = before !== JSON.stringify([...map.values()]);
            if (changed) version += 1;
            if (wanted && state === 'error' && map.size) launch();
            if (wanted && !map.size) set('error', 'There are no voice commands yet. Add a Voice command trigger to an automation on the dashboard.');
            return changed;
        },
        refresh() { return false; },
        command(text) { const c = commands.get(cleanPhrase(text).toLowerCase()); return c ? { ...c } : null; },
        /** Whether a command (as commandList() gives it) ran less than its wait ago: it would not fire now (E2). */
        coolingDown(cmd) {
            if (!cmd) return false;
            const prev = lastAccepted.get(cmd.automationId ? `a:${cmd.automationId}` : `p:${cmd.key}`);
            return prev !== undefined && now() - prev < Math.max(REPEAT_MS, cmd.cooldownMs ?? COOLDOWN_DEFAULT_MS);
        },
        start() { if (wanted && (state === 'listening' || state === 'starting')) return; wanted = true; launch(); },
        stop() {
            wanted = false;
            stops += 1;
            // final fix 2: what was waiting for its turn is dropped (stops changed), so nothing waits on it after a start()
            for (const e of pendingLong.values()) e.done();
            pendingLong.clear();
            stopAll();
            set('off');
        },
        /** Restart the recogniser (engine setting changed). */
        restart() { if (!wanted) return; stopAll(); launch(); },
        feed(chunk) {
            if (!listeningNow()) {
                // a tap that ran out mid-speech: end that segment, after the frames already queued
                if (seg.active && getSettings().mode === 'ptt') feeding = feeding.then(() => { if (seg.active) { const r = seg.flush(now()); if (r) handleSegment(r); } });
                return false;
            }
            const at = now();
            const n = Math.floor(chunk.length / 2);
            const f = new Float32Array(carry.length + n);
            f.set(carry, 0);
            for (let i = 0; i < n; i++) f[carry.length + i] = chunk.readInt16LE(i * 2) / 32768;
            let off = 0;
            const frames = [];
            while (off + FRAME <= f.length) { frames.push(f.slice(off, off + FRAME)); off += FRAME; }
            carry = f.slice(off);
            feeding = feeding.then(async () => { for (const fr of frames) { if (state !== 'listening') return; await onFrame(fr, at); } }).catch((e) => log('warn', 'voice detector failed', { error: e.message }));
            return true;
        },
        setHeld(v) {
            const was = held;
            held = !!v;
            if (held && !was) tapUntil = 0;
            if (was && !held) {
                // release: whatever was being said ends now; the frames still in the voice detector's queue go first
                feeding = feeding.then(() => { const r = seg.flush(now()); if (r) handleSegment(r); });
            }
        },
        tap() { if (state === 'listening') { tapUntil = now() + TAP_MS; seg.reset(); } },
        /** Training (0.2.13): speech segments go to fn instead of the matcher until endCapture(). True when listening. */
        capture(fn) { capturing = typeof fn === 'function' ? fn : null; seg.reset(); return state === 'listening'; },
        endCapture() { capturing = null; seg.reset(); },
        get capturing() { return !!capturing; },
        /** The prompt Whisper gets now. */
        prompt: () => promptNow(),
        /** The commands as the matcher sees them (with aliases and negatives). */
        commandList: () => [...commands.values()].map((c) => ({ ...c, aliases: c.aliases.slice(), negatives: c.negatives.slice() })),
        status,
        set onEngineFailed(fn) { onEngineFailed = typeof fn === 'function' ? fn : () => {}; },
        get phrases() { return [...commands.values()].map((c) => c.text); },
        get held() { return held || tapUntil > now(); },
        /** for tests: wait until queued frames and transcriptions are done */
        async idle() { await feeding; for (let i = 0; i < 200 && (queue > 0 || busy > 0); i++) await new Promise((r) => setTimeout(r, 10)); },
    };
}

/**
 * 0.2.31: is this whole transcript a stream command (a phrase or an alias at that command's threshold) that would fire?
 * PC control yields to it. The tie rule (spec 5.1) counts only commands that would fire: a command whose automation is
 * turned off (isEnabled(automationId) === false) or that is cooling down (coolingDown(cmd)) never takes a lead-word
 * command away from the PC path (final review E2). J1: the whole text is compared, and for a long one also the windows
 * of ruling R36 (voice-match matchParts; true when one of them is a whole phrase or alias, so never false where R36 said
 * true). It stays on the main thread (pc-voice asks it in the middle of its own decisions, which must not wait): voice-match
 * wholeChecker skips every phrase that cannot reach its threshold, so 600 characters against 120 commands cost well under
 * a millisecond (it was ~20 ms) with the same answers.
 * minScore (cleanup K1, ruling R43): a floor for every command's threshold (its own or matchThreshold), never lowering
 * it; pc-voice passes PC_LEAD_STREAM_MIN when the words after the lead word start a PC command. Anything but a finite
 * number is no floor.
 */
function isStreamWhole(text, commands, settings, { isEnabled = null, coolingDown = null, minScore = null } = {}) {
    const ask = (fn, arg) => { try { return fn(arg); } catch { return undefined; } };
    const checks = matchParts(text).map((w) => wholeChecker(w));
    // fix round 1: each phrase or alias normalised once, then checked against every part
    const whole = (t, threshold) => { const words = wordsOf(t); return checks.some((c) => c(words, threshold)); };
    const floor = typeof minScore === 'number' && Number.isFinite(minScore) ? minScore : 0;
    for (const cmd of Array.isArray(commands) ? commands : []) {
        if (!cmd?.text) continue;
        if (cmd.automationId && typeof isEnabled === 'function' && ask(isEnabled, cmd.automationId) === false) continue;
        if (typeof coolingDown === 'function' && ask(coolingDown, cmd) === true) continue;
        const threshold = Math.max(floor, cmd.confidence ?? clampMatch(settings?.matchThreshold));
        if (whole(cmd.text, threshold)) return true;
        for (const a of Array.isArray(cmd.aliases) ? cmd.aliases : []) {
            const t = typeof a === 'string' ? a : a?.text;
            if (t && whole(t, threshold)) return true;
        }
    }
    return false;
}

/**
 * Final fix 4: would this stretch fire a stream command now, as the stream matcher reads it? matchStretch (the whole text
 * up to 100 characters, the R36 start and end beyond: synchronous, the same cost as a short command's match) over the
 * commands that would fire (automation on, not cooling down), at each command's own threshold; in wake mode only after
 * the wake phrase. pc-voice asks it so that stream speech said just after a PC command that waits for the first
 * Start-menu scan does not wait too.
 */
function streamFires(text, commands, settings, { isEnabled = null, coolingDown = null } = {}) {
    const ask = (fn, arg) => { try { return fn(arg); } catch { return undefined; } };
    let s = cleanText(text).slice(0, MATCH_CHARS);
    if (settings?.mode === 'wake') {
        const w = stripWake(s, cleanPhrase(settings.wakePhrase) || 'hey studio');
        if (!w.found || !w.rest) return false;
        s = w.rest;
    }
    const live = (Array.isArray(commands) ? commands : []).filter((c) => c?.text
        && !(c.automationId && typeof isEnabled === 'function' && ask(isEnabled, c.automationId) === false)
        && !(typeof coolingDown === 'function' && ask(coolingDown, c) === true));
    if (!live.length || !normalise(s)) return false;
    const best = matchStretch(s, live)?.best;
    return !!best && best.score >= (best.cmd.confidence ?? clampMatch(settings?.matchThreshold));
}

module.exports = { createWhisperVoice, isStreamWhole, streamFires, clampMatch, normaliseCommand, cleanExamples, MAX_ALIASES, MAX_NEGATIVES, MATCH_DEFAULT, MATCH_MIN, MATCH_MAX, NEAR, WAKE_WINDOW_MS, TAP_MS, COOLDOWN_DEFAULT_MS };
