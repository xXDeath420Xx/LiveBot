'use strict';
/*
 * J1 (0.2.31): the stream-command matcher for long stretches of speech, in a worker thread (voice-match-worker.js).
 * Ruling R36 matched a stretch over 100 characters only on its start and its end, because matching all of it (up to 600
 * characters) against ~120 commands took 0.35-2 s on Electron's main thread; a command said in the middle was missed.
 * The worker matches all of it (voice-match matchFull) while the main thread carries on. voice-whisper still matches a
 * transcript of up to 100 characters on the main thread itself, exactly as before (no extra delay for a short command).
 *
 *   createStreamMatcher({ workerFile, Worker, timeoutMs, backoffMs, now, logger, fallback })
 *   → { match(text, commands, version), stop(), status() }
 *
 *   match(text, commands, version) → Promise<{ best, second, source, reason? }>, never rejects
 *       commands   the list as voice-whisper has it now ({ text, aliases, negatives, ... }); best.cmd / second.cmd are
 *                  objects of this very list
 *       version    changes whenever the list changes: the worker gets { text, aliases, negatives } of every command
 *                  again (one message, before the match that needs it) when it differs from the last one sent, so a
 *                  match never runs against an old list. null / undefined: the list is sent every time
 *       source     'worker': matchFull's answer. 'fallback': today's R36 answer (fallback = voice-match matchStretch, the
 *                  start and the end, on the main thread), with reason:
 *                    unavailable  the worker could not start, or is waiting to start again after a failure
 *                    timeout      no answer within timeoutMs (3 s) of asking; a worker still busy with one match
 *                                 timeoutMs after it got it is stopped (started again on a later use, after a wait).
 *                                 Fix round 1: a stretch that waited for the worker and then ran out of time while
 *                                 the worker had it: its match is useless now, so that worker is ended and a new one
 *                                 started at once (no wait: it did not hang) for the stretch waiting next, which so
 *                                 never waits behind useless work
 *                    replaced     a newer long stretch came while this one was still waiting for the worker: one match
 *                                 runs and at most one waits; a newer stretch matters more
 *                    crashed      the worker failed or exited while this stretch was with it
 *                    error / stale / bad-answer   the worker answered with an error or for another list
 *                  'stopped': stop() was called (best null: nothing fires while Studio quits)
 *       A failed worker starts again on a later use, after BACKOFF_MS (1 s, 2 s, 5 s, 15 s, then 60 s while it keeps
 *       failing; one good answer resets it). Answers are matched to their stretch by id: an answer that comes late, for a
 *       stretch already answered by the fallback, is dropped.
 *   stop()     ends the worker (Studio quits); later matches answer { best: null } at once
 *   status()   { running, busy, waiting, failures, retryAt }
 *
 * Privacy: the text goes only to this worker thread inside Studio's own process; nothing leaves the PC and nothing is
 * logged here (only why the fallback was used, never the words).
 */
const path = require('node:path');
const { matchStretch } = require('./voice-match');

const MATCH_TIMEOUT_MS = 3000;
const BACKOFF_MS = [1000, 2000, 5000, 15000, 60000];

function createStreamMatcher({ workerFile = path.join(__dirname, 'voice-match-worker.js'), Worker = null, timeoutMs = MATCH_TIMEOUT_MS,
    backoffMs = BACKOFF_MS, now = () => Date.now(), logger = null, fallback = matchStretch } = {}) {
    const WorkerClass = Worker || require('node:worker_threads').Worker;
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[voice] ${m}`, meta); } catch { /* ignore */ } };
    let worker = null;
    let sentKey;                // the caller's version of the list the worker has
    let sentWire = 0;           // that list's version on the wire
    let wire = 0;
    let seq = 0;
    let inflight = null;        // the stretch the worker is matching
    let waiting = null;         // at most one more
    let hang = null;            // stops a worker still busy timeoutMs after it got its stretch
    let failures = 0;
    let retryAt = 0;
    let stopped = false;

    function settle(job, result) {
        if (job.settled) return;
        job.settled = true;
        clearTimeout(job.timer);
        job.resolve(result);
    }
    function fallbackFor(job, reason) {
        let r = null;
        try { r = fallback(job.text, job.commands); } catch (e) { log('warn', 'the stream matcher fallback failed', { error: e?.message }); }
        return { best: r?.best ?? null, second: r?.second ?? null, source: 'fallback', reason };
    }
    function settleFallback(job, reason) { if (!job.settled) settle(job, fallbackFor(job, reason)); }

    function fail(reason, error) {
        const w = worker;
        worker = null;
        sentKey = undefined;
        clearTimeout(hang); hang = null;
        failures += 1;
        const wait = backoffMs[Math.min(failures, backoffMs.length) - 1];
        retryAt = now() + wait;
        log('warn', 'the stream matcher worker stopped; long stretches are matched on their start and end until it starts again', { reason, error: error?.message ?? (error === undefined ? undefined : String(error)), retryInMs: wait });
        const pending = [inflight, waiting];
        inflight = null; waiting = null;
        for (const j of pending) if (j) settleFallback(j, reason === 'timeout' ? 'timeout' : 'crashed');
        if (w) { try { w.terminate(); } catch { /* ignore */ } }
    }

    /** Fix round 1: the worker is matching a stretch that was already answered: end it (not a failure) and give the
     * stretch waiting next, if any, to a new one. */
    function abandon() {
        const w = worker;
        worker = null;
        sentKey = undefined;
        inflight = null;
        clearTimeout(hang); hang = null;
        if (w) { try { w.terminate(); } catch { /* ignore */ } }
        if (waiting) {
            const next = waiting;
            waiting = null;
            if (ensure()) send(next); else settleFallback(next, 'unavailable');
        }
    }

    function ensure() {
        if (stopped) return false;
        if (worker) return true;
        if (now() < retryAt) return false;
        let w;
        try { w = new WorkerClass(workerFile); } catch (e) { fail('start', e); return false; }
        worker = w;
        sentKey = undefined;
        w.on('message', (m) => onMessage(w, m));
        w.on('messageerror', (e) => { if (worker === w) fail('messageerror', e); });
        w.on('error', (e) => { if (worker === w) fail('crashed', e); });
        w.on('exit', (code) => { if (worker === w) fail('exited', code); });
        try { w.unref(); } catch { /* ignore */ }
        return true;
    }

    function send(job) {
        try {
            if (job.key === undefined || job.key === null || job.key !== sentKey) {
                wire += 1;
                worker.postMessage({ type: 'commands', version: wire,
                    commands: job.commands.map((c) => ({ text: c?.text ?? '', aliases: Array.isArray(c?.aliases) ? c.aliases : [], negatives: Array.isArray(c?.negatives) ? c.negatives : [] })) });
                sentKey = job.key;
                sentWire = wire;
            }
            job.wire = sentWire;
            inflight = job;
            worker.postMessage({ type: 'match', id: job.id, version: job.wire, text: job.text });
        } catch (e) {
            if (inflight !== job) settleFallback(job, 'crashed');
            fail('post', e);
            return;
        }
        try { worker.ref(); } catch { /* ignore */ }
        clearTimeout(hang);
        hang = setTimeout(() => { if (inflight === job) fail('timeout'); }, timeoutMs);
    }

    function unpack(x, job) {
        if (x === null || x === undefined) return { ok: true, value: null };
        const cmd = Number.isInteger(x.i) ? job.commands[x.i] : undefined;
        if (!cmd) return { ok: false };
        const { i, ...rest } = x;
        return { ok: true, value: { cmd, ...rest } };
    }

    function onMessage(w, m) {
        if (w !== worker || !m || !inflight || m.id !== inflight.id) return;   // late, or not ours
        const job = inflight;
        inflight = null;
        clearTimeout(hang); hang = null;
        if (m.type === 'result' && m.version === job.wire) {
            const best = unpack(m.best, job);
            const second = unpack(m.second, job);
            if (best.ok && second.ok) { failures = 0; settle(job, { best: best.value, second: second.value, source: 'worker' }); } else settleFallback(job, 'bad-answer');
        } else {
            settleFallback(job, m.type === 'error' ? 'error' : 'stale');
        }
        if (waiting) { const next = waiting; waiting = null; send(next); } else { try { w.unref(); } catch { /* ignore */ } }
    }

    function match(text, commands, version) {
        const job = { id: ++seq, text: String(text ?? ''), commands: Array.isArray(commands) ? commands : [], key: version, settled: false, timer: null };
        const p = new Promise((resolve) => { job.resolve = resolve; });
        if (stopped) { settle(job, { best: null, second: null, source: 'stopped' }); return p; }
        if (!ensure()) { settleFallback(job, 'unavailable'); return p; }
        if (inflight) {
            if (waiting) settleFallback(waiting, 'replaced');
            waiting = job;
        } else {
            send(job);   // first: its stop-the-worker timer then runs before the answer timer below (same length)
        }
        if (!job.settled) {
            job.timer = setTimeout(() => {
                if (job.settled) return;
                if (waiting === job) waiting = null;
                log('info', 'the stream matcher took too long; this stretch was matched on its start and end', { timeoutMs });
                settleFallback(job, 'timeout');
                if (inflight === job) abandon();
            }, timeoutMs);
        }
        return p;
    }

    function stop() {
        stopped = true;
        const w = worker;
        worker = null;
        clearTimeout(hang); hang = null;
        for (const j of [inflight, waiting]) if (j) settle(j, { best: null, second: null, source: 'stopped' });
        inflight = null; waiting = null;
        if (w) { try { w.terminate(); } catch { /* ignore */ } }
    }

    return {
        match,
        stop,
        status: () => ({ running: !!worker, busy: !!inflight, waiting: !!waiting, failures, retryAt }),
    };
}

module.exports = { createStreamMatcher, MATCH_TIMEOUT_MS, BACKOFF_MS };
