/*
 * When the bot's regular jobs run. The call is node-cron's, which this replaces:
 *
 *   import cron from '../core/schedule.js';
 *   const task = cron.schedule('20 4 * * *', () => runSweep(), { name: 'retention-sweep' });
 *   task.stop();
 *
 * node-cron looks once a second whether that second matches. When the process is busy in exactly that second, the run is
 * lost and nothing says so: on 13 December 2026 no server got its weekly backup, because the bot was blocked for 1.1 s at
 * 04:00:00. Here a time that has come stays due:
 *
 *   late      It runs as soon as the process is free, unless it is older than half the interval, or than an hour.
 *   once      Never twice for one time, and never two runs of a job at once: a time that comes while the job still runs is
 *             skipped. For that the function has to return its promise (`() => run()`, not `() => { run(); }`).
 *   restart   The last run of the daily, weekly and monthly jobs is kept in data/schedule-<process>.json. A run that a
 *             restart skipped or cut off is made up for within the hour, once every bot is online. A job that posts and
 *             does not know who has it already says `again: false`: it is not repeated when it was cut off. No job is
 *             repeated twice: it may be the one that ends the process.
 *   hanging   A run that does not come back is given up after three intervals (at least 10 minutes, at most 6 hours) and
 *             the job started again. One whose runs may take longer than that says so: `stuckAfter`, in milliseconds.
 *   log       One line when runs start late, are made up for, or are left out.
 *
 * The function gets the time it was meant for: the clock may have moved on. A job that asks "is it 04:00 there?" has to
 * remember the last minute it asked for and ask for those in between too (jobs/purge-scheduler.js).
 *
 * Expressions have five fields, or six with the seconds first: numbers, *, lists (1,15), ranges (1-5) and steps (0-59/10).
 * As in node-cron the day and the weekday both have to match. `timezone` is a name like Europe/Berlin; without it the
 * server's own time counts, which is UTC.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LOG = '[Schedule]';

// ── expressions ────────────────────────────────────────────────────────────────────────────────

const FIELDS = [['second', 0, 59], ['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12], ['weekday', 0, 7]];

/** The six fields of an expression, each as a set of numbers. Throws on what it does not understand. */
export function parse(expression) {
    const parts = String(expression).trim().split(/\s+/);
    if (parts.length === 5) parts.unshift('0');
    if (parts.length !== 6) throw new Error(`"${expression}" does not have five or six fields`);
    return parts.map((part, i) => {
        const [name, min, max] = FIELDS[i];
        const set = new Set();
        for (const item of part.split(',')) {
            const m = item.match(/^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/);
            const from = Number(m?.[1] ?? min);
            const to = Number(m?.[2] ?? (m?.[1] === undefined ? max : from));
            const step = Number(m?.[3] ?? 1);
            if (!m || from < min || to > max || from > to || !step) throw new Error(`"${item}" is no ${name} ("${expression}")`);
            for (let v = from; v <= to; v += step) set.add(name === 'weekday' ? v % 7 : v);
        }
        return set;
    });
}

export function validate(expression) {
    try { parse(expression); return true; } catch { return false; }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const zones = new Map();   // time zone -> its formatter

/** What a clock in this time zone shows: [second, minute, hour, day, month, weekday]. */
function clock(ms, timezone) {
    const d = new Date(ms);
    if (!timezone) return [d.getSeconds(), d.getMinutes(), d.getHours(), d.getDate(), d.getMonth() + 1, d.getDay()];
    if (timezone === 'UTC') return [d.getUTCSeconds(), d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCDay()];
    if (!zones.has(timezone)) {
        const n = 'numeric';
        zones.set(timezone, new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', second: n, minute: n, hour: n, day: n, month: n, weekday: 'short' }));
    }
    const p = Object.fromEntries(zones.get(timezone).formatToParts(d).map((x) => [x.type, x.value]));
    return [Number(p.second), Number(p.minute), Number(p.hour), Number(p.day), Number(p.month), WEEKDAYS.indexOf(p.weekday)];
}

/** The first time after `ms` that matches, in ms; null when there is none in the next four years. */
export function nextAfter(fields, ms, timezone) {
    const [seconds, minutes, hours, days, months, weekdays] = fields;
    for (let t = Math.floor(ms / SECOND) * SECOND + SECOND, end = ms + 1462 * DAY; t < end;) {
        const [s, m, h, d, mo, wd] = clock(t, timezone);
        if (!months.has(mo) || !days.has(d) || !weekdays.has(wd) || !hours.has(h)) t += HOUR - (m * 60 + s) * SECOND;
        else if (!minutes.has(m)) t += MINUTE - s * SECOND;
        else if (!seconds.has(s)) t += SECOND;
        else return t;
    }
    return null;
}

// ── the last run of the daily and rarer jobs ───────────────────────────────────────────────────

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data',
    `schedule-${process.env.CF_PROCESS_ROLE || 'bot'}${process.env.CF_WORKER_ID ?? ''}.json`);

/** { name: { at, done, tries } } in a small file, so that a restart does not forget it. */
export function fileMemory(file = FILE) {
    let all = null;
    const read = () => { if (!all) { try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { all = {}; } } return all; };
    return {
        get: (name) => read()[name],
        set(name, value) {
            read()[name] = value;
            try {
                fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
                fs.renameSync(`${file}.tmp`, file);
            } catch (err) { logger.warn(`${LOG} the last run of ${name} was not saved: ${err.message}`); }
        },
    };
}

// ── running ────────────────────────────────────────────────────────────────────────────────────

const ago = (ms) => (ms < 100 * SECOND ? `${Math.round(ms / SECOND)} s` : `${Math.round(ms / MINUTE)} min`);
const everyBotOnline = () => !global.botManager?.isStarting?.();

/** Its parts are passed in so that tests can move the clock. The bot uses the one below. */
export function createScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, defer = setImmediate, memory = fileMemory(), ready = everyBotOnline, log = logger } = {}) {
    const jobs = new Map();   // name -> job
    let timer = null;
    let nameless = 0;
    let closed = false;

    function schedule(expression, fn, { name, timezone, again = true, stuckAfter } = {}) {
        // tests/schedule.test.js asks for one. A job that got past it runs all the same: nobody gains by a start that stops here.
        const named = Boolean(name);
        if (!named) { name = `nameless-${++nameless}`; log.warn(`${LOG} the job at "${expression}" has no name, so a run that a restart skips is lost`); }
        const fields = parse(expression);
        const job = { name, fn, again, running: null, missed: null, next: null, after: (ms) => nextAfter(fields, ms, timezone) };
        const task = {
            name,
            start() {
                if (jobs.get(name) === job) return;
                if (jobs.has(name)) log.warn(`${LOG} two jobs are called ${name}; only the later one runs`);
                jobs.set(name, job);
                job.next = job.after(now());
                const interval = job.next === null ? 0 : (job.after(job.next) ?? Infinity) - job.next;
                job.stuckAfter = stuckAfter ?? Math.max(10 * MINUTE, Math.min(3 * interval, 6 * HOUR));
                job.kept = named && interval > 20 * HOUR;   // a day has 23 hours when the clocks change
                if (job.kept) lookBack(job);
                plan();
            },
            stop() { if (jobs.get(name) === job) { jobs.delete(name); plan(); } },
        };
        task.start();
        return task;
    }

    /** After a start: was the last time of this job skipped or cut off? Without a record (its first start ever) it was not. */
    function lookBack(job) {
        const last = memory.get(job.name);
        if (!last) { memory.set(job.name, { at: now(), done: true }); return; }
        const at = job.after(now() - HOUR);
        if (at === null || at > now() || at < last.at || (at === last.at && last.done)) return;
        if (at === last.at && !job.again) { log.warn(`${LOG} ${job.name} was cut off by a restart. It is not repeated, because some would get its post twice`); return; }
        // pm2 gives a process up that ends ten times within a minute of its start.
        if (at === last.at && last.tries > 1) { log.error(`${LOG} ${job.name} was cut off twice. It waits for its next time, because it may be what ends the process`); return; }
        job.missed = at;
    }

    /** Whatever goes wrong with one job, the timer for the others is set again. */
    function tick() {
        try { look(); } catch (err) { log.error(`${LOG} ${err.message}`, { stack: err.stack }); } finally { plan(); }
    }

    function look() {
        const t = now();
        const late = [], madeUp = [], leftOut = [];
        for (const job of jobs.values()) {
            const { missed } = job;
            if (missed !== null && t - missed > HOUR) { job.missed = null; leftOut.push(`${job.name} (${ago(t - missed)})`); }
            else if (missed !== null && ready()) { job.missed = null; madeUp.push(`${job.name} (${ago(t - missed)} late)`); start(job, missed); }
            if (job.next === null || job.next > t) continue;
            // Blocked for longer than an interval: only the newest time counts.
            let at = job.next;
            for (job.next = job.after(at); job.next !== null && job.next <= t; job.next = job.after(at)) at = job.next;
            const old = t - at;
            if (old > Math.min(((job.next ?? Infinity) - at) / 2, HOUR)) { leftOut.push(`${job.name} (${ago(old)})`); continue; }
            if (job.kept && !ready()) { job.missed = at; continue; }
            if (old >= SECOND) late.push(`${job.name} (${ago(old)})`);
            start(job, at);
        }
        if (late.length) log.info(`${LOG} the process was busy, started late: ${late.join(', ')}`);
        if (madeUp.length) log.info(`${LOG} made up for after a restart: ${madeUp.join(', ')}`);
        if (leftOut.length) log.warn(`${LOG} too late, left out until next time: ${leftOut.join(', ')}`);
    }

    function start(job, at) {
        if (job.running) {
            const long = now() - job.running.since;
            if (long < job.stuckAfter) { log.debug?.(`${LOG} ${job.name} still runs, skipped a time`); return; }
            // One request that never answers must not end the job for good.
            log.error(`${LOG} ${job.name} has not come back for ${ago(long)}; it is started again`);
        }
        const run = job.running = { since: now() };
        const last = job.kept ? memory.get(job.name) : null;
        if (job.kept) memory.set(job.name, { at, done: false, tries: (last?.at === at ? last.tries ?? 1 : 0) + 1 });
        // Each in a turn of its own: at the full hour a dozen start in the same second.
        defer(async () => {
            try { await job.fn(new Date(at)); } catch (err) {
                log.error(`${LOG} ${job.name} failed: ${err?.message || err}`, { stack: err?.stack });
            }
            if (job.running !== run || closed) return;
            job.running = null;
            if (job.kept) memory.set(job.name, { at, done: true });
        });
    }

    /** One timer for all jobs. It also looks every 30 seconds: the clock may have been set, the last bot come online. */
    function plan() {
        clearTimer(timer);
        timer = null;
        if (closed || !jobs.size) return;
        const next = Math.min(now() + 30 * SECOND, ...[...jobs.values()].map((j) => j.next ?? Infinity));
        timer = setTimer(tick, Math.max(0, next - now()));
        timer?.unref?.();
    }

    /**
     * The process ends because it was told to. No job starts any more, and one that still runs does not count as done: its
     * bots and the database go. It was not the job that ended the process, so this is no try of it either.
     */
    function close() {
        closed = true;
        plan();
        for (const job of jobs.values()) if (job.kept && job.running) memory.set(job.name, { ...memory.get(job.name), tries: 0 });
    }

    return { schedule, validate, close };
}

const scheduler = createScheduler();
export const { schedule } = scheduler;
export default scheduler;
