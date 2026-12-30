/*
 * How a process of ours ends. pm2 sends SIGINT and kills after `kill_timeout` (10 s, ecosystem.config.cjs), so everything
 * here has a limit, and the limits together stay below that (tests/shutdown.test.js adds them up).
 *
 *   at once   nothing new is taken: events of Discord are dropped, no regular job starts, no web request is accepted
 *   open      what is under way may finish: commands and events, web requests
 *   save      what is only in memory is written. A module with such counts says so next to the timer that writes them:
 *                 saveOnStop('message activity', flushMessageActivity);
 *   close     the bots leave Discord, the gateway leases go back
 *   database  the last buffered messages, then the pool
 *
 * One phase follows the other. The steps of a phase run side by side, and what is not back in time is left behind: a step
 * that hangs costs the next phase nothing. A second signal ends the process at once.
 */

/** Milliseconds each phase may take. Real stops need far less: the last line in the log says how long every step took. */
export const LIMITS = Object.freeze({ open: 1500, save: 4000, close: 1500, database: 700 });
/** For the last log lines: a file transport loses what was written in the moment before process.exit(). */
export const LOG_MS = 50;

const saves = new Map();   // name -> function
const open = new Set();    // the handlers under way
let stopping = false;

/** `save` runs once when the process stops. It writes what the module still has in memory. */
export function saveOnStop(name, save) { saves.set(name, save); }

/** Run an event handler, unless the process is stopping; a stop waits a moment for it. */
export function takeWork(run) {
    if (stopping) return undefined;
    const result = run();
    if (typeof result?.finally !== 'function') return result;
    const p = result.finally(() => { open.delete(p); });
    open.add(p);
    return p;   // a rejection goes on to whoever called, or to the unhandledRejection handler, as before
}

/**
 * From here on only the function this returns ends the process. Libraries listen for the signal too: Playwright closes its
 * browser and calls process.exit(130), Puppeteer calls it at once, and either would cut the stop short.
 */
export function takeExit(log) {
    const exit = process.exit.bind(process);
    process.exit = (code) => {
        const by = new Error().stack.split('\n')[2]?.trim().replace(/^at /, '');
        log.info(`[Shutdown] not ended by process.exit(${code ?? ''}) of ${by}`);
    };
    return exit;
}

/** Everything taken has come back. */
export async function openWorkDone() { while (open.size) await Promise.allSettled([...open]); }

export const savesOnStop = () => [...saves];

/** One phase: every step at the same time, each until the limit at most. Never rejects. */
export async function runPhase(steps, ms, { now = Date.now, log = console } = {}) {
    return Promise.all(steps.map(async ([name, run]) => {
        const from = now();
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, 'late'); });
        const result = await Promise.race([
            (async () => run())().then(() => 'done', (err) => { log.warn(`[Shutdown] ${name}: ${err?.message || err}`); return 'failed'; }),
            late,
        ]);
        clearTimeout(timer);
        return { name, result, ms: now() - from };
    }));
}

/**
 * @param {object} p
 * @param {() => void} p.stopNewWork   runs at once, must not wait for anything
 * @param {{ open: Array, save: Array, close: Array, database: Array }} p.steps   [name, function] each
 * @returns {(why?: string, code?: number) => Promise<void>}
 */
export function createShutdown({ stopNewWork, steps, log, exit = null, limits = LIMITS, now = Date.now }) {
    let begun = null;
    let end = exit;
    async function run(why, code) {
        const from = now();
        stopping = true;
        end ??= takeExit(log);
        log.info(`[Shutdown] Shutting down (${why})`);
        try { stopNewWork(); } catch (err) { log.warn(`[Shutdown] ${err.message}`); }
        const parts = [], behind = [];
        for (const [phase, ms] of Object.entries(limits)) {
            const list = phase === 'open' ? [['handlers', openWorkDone], ...steps.open] : phase === 'save' ? [...steps.save, ...saves] : steps[phase];
            const done = await runPhase(list, ms, { now, log });
            parts.push(`${phase} (${done.map((s) => `${s.name} ${s.ms}`).join(', ')})`);
            behind.push(...done.filter((s) => s.result === 'late').map((s) => s.name));
        }
        log.info(`[Shutdown] Done in ${now() - from} ms: ${parts.join('; ')}`);
        if (behind.length) log.warn(`[Shutdown] Left behind, not finished in time: ${behind.join(', ')}`);
        await new Promise((r) => { setTimeout(r, LOG_MS); });
        end(code);
    }
    return (why = 'asked to', code = 0) => {
        if (!begun) begun = run(why, code);
        else if (/^SIG/.test(why)) end(1);   // whoever asks twice does not want to wait
        return begun;                         // an error while closing does not stop the rest from being saved
    };
}

/** For a web server: `drain(maxMs, waitFor)` accepts nothing more and waits while `waitFor(response)` is true for one under way. */
export function drainer(server) {
    const running = new Set();
    server.on('request', (req, res) => { running.add(res); res.on('close', () => { running.delete(res); }); });
    return async (maxMs, waitFor) => {
        server.close();
        for (const end = Date.now() + maxMs; Date.now() < end && [...running].some(waitFor);) await new Promise((r) => { setTimeout(r, 25); });
        server.closeIdleConnections?.();   // a connection kept open after its last answer would still take the next request
    };
}

/** For tests. */
export function resetShutdown() { saves.clear(); open.clear(); stopping = false; }
