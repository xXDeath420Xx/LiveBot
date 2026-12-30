import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createScheduler, fileMemory, nextAfter, parse, validate } from '../core/schedule.js';

/*
 * core/schedule.js: a regular job is not lost because the process was busy or restarting in the second its time came, never
 * runs twice for one time and never beside itself. And nothing uses node-cron directly any more.
 */

const S = 1000, M = 60 * S, H = 60 * M;

/** A clock the test moves. pass(ms): time goes by and timers fire; busy(ms): time goes by and nothing can run. */
function world(start, { memory = new Map(), online = () => true } = {}) {
    let t = Date.parse(start);
    let timers = [];
    const lines = [];
    const log = Object.fromEntries(['info', 'warn', 'error'].map((level) => [level, (text) => lines.push(`${level} ${text}`)]));
    const cron = createScheduler({
        now: () => t, log, ready: () => online(t), defer: (fn) => { void fn(); },
        setTimer: (fn, ms) => { const timer = { fn, at: t + ms }; timers.push(timer); return timer; },
        clearTimer: (timer) => { timers = timers.filter((x) => x !== timer); },
        memory: { get: (name) => memory.get(name), set: (name, value) => { memory.set(name, value); } },
    });
    const settle = () => new Promise((r) => { setImmediate(r); });
    async function pass(ms) {
        await settle();
        const end = t + ms;
        for (;;) {
            const first = timers.sort((a, b) => a.at - b.at)[0];
            if (!first || first.at > end) break;
            timers.shift();
            t = Math.max(t, first.at);
            first.fn();
            await settle();
        }
        t = end;
    }
    return { cron, lines, memory, pass, busy: (ms) => { t += ms; }, time: () => new Date(t).toISOString().slice(11, 19) };
}
const at = (runs) => runs.map((d) => d.toISOString().slice(5, 16));

test('expressions: the times are the right ones, also in another time zone and across a change of the clocks', () => {
    const next = (expression, from, zone = 'UTC', n = 3) => {
        const out = [];
        for (let t = Date.parse(from); out.length < n;) { t = nextAfter(parse(expression), t, zone); out.push(new Date(t).toISOString().slice(0, 19)); }
        return out;
    };
    assert.deepEqual(next('*/15 * * * *', '2026-12-29T23:46:10Z'), ['2026-12-30T00:00:00', '2026-12-30T00:15:00', '2026-12-30T00:30:00']);
    assert.deepEqual(next('7,37 * * * *', '2026-12-29T10:07:00Z', 'UTC', 2), ['2026-12-29T10:37:00', '2026-12-29T11:07:00']);
    assert.deepEqual(next('20 */10 * * * *', '2026-12-29T10:07:00Z', 'UTC', 2), ['2026-12-29T10:10:20', '2026-12-29T10:20:20']);
    assert.deepEqual(next('40 5 * * 1', '2026-12-29T00:00:00Z', 'UTC', 2), ['2027-01-04T05:40:00', '2027-01-11T05:40:00']);
    assert.deepEqual(next('0 4 * * 7', '2026-12-29T00:00:00Z', 'UTC', 1), ['2027-01-03T04:00:00'], '7 is Sunday too');
    assert.deepEqual(next('5 0 1 * *', '2026-12-29T00:00:00Z', 'UTC', 2), ['2027-01-01T00:05:00', '2027-02-01T00:05:00']);
    // New York changes its clocks on 14 March 2027: ten in the morning is 15:00 UTC before and 14:00 after.
    assert.deepEqual(next('0 10 * * *', '2027-03-13T00:00:00Z', 'America/New_York', 2), ['2027-03-13T15:00:00', '2027-03-14T14:00:00']);
    assert.equal(nextAfter(parse('0 0 30 2 *'), Date.parse('2026-12-29'), 'UTC'), null, '30 February');
    for (const bad of ['', '* * * *', '61 * * * *', '* * * * 8', '5-1 * * * *', '*/0 * * * *', 'x * * * *', '* * * * * * *']) assert.equal(validate(bad), false, bad);
});

test('a process that is busy in exactly that second runs the job a moment later, once, and says so in one line', async () => {
    const w = world('2026-12-13T03:59:59.500Z');
    const runs = [];
    w.cron.schedule('0 4 * * *', (d) => { runs.push(d); }, { name: 'nightly', timezone: 'UTC' });
    w.cron.schedule('* * * * *', () => {}, { name: 'every-minute', timezone: 'UTC' });
    await w.pass(0);
    w.busy(2600);              // node-cron would not notice that it was four o'clock
    await w.pass(10 * M);
    assert.deepEqual(at(runs), ['12-13T04:00']);
    assert.deepEqual(w.lines, ['info [Schedule] the process was busy, started late: nightly (2 s), every-minute (2 s)']);
    await w.pass(24 * H);
    assert.deepEqual(at(runs), ['12-13T04:00', '12-14T04:00']);
});

test('a job without a name does not stop the start: it runs, says so, and leaves no record that another could take for its own', async () => {
    const w = world('2026-12-13T03:59:50Z');
    const runs = [];
    w.cron.schedule('0 4 * * *', (d) => { runs.push(`a ${d.toISOString().slice(11, 16)}`); }, { timezone: 'UTC' });
    w.cron.schedule('0 4 * * *', (d) => { runs.push(`b ${d.toISOString().slice(11, 16)}`); }, { timezone: 'UTC' });
    await w.pass(M);
    assert.deepEqual([runs, w.memory.size], [['a 04:00', 'b 04:00'], 0]);
    assert.equal(w.lines.filter((l) => /^warn \[Schedule\] the job at "0 4 \* \* \*" has no name/.test(l)).length, 2, w.lines.join('\n'));
});

test('older than half the interval, or than an hour, is too late: the job waits for its next time', async () => {
    const w = world('2026-12-13T03:59:50Z');
    const runs = { minute: [], quarter: [], night: [] };
    w.cron.schedule('* * * * *', (d) => { runs.minute.push(d); }, { name: 'minute', timezone: 'UTC' });
    w.cron.schedule('*/15 * * * *', (d) => { runs.quarter.push(d); }, { name: 'quarter', timezone: 'UTC' });
    w.cron.schedule('0 4 * * *', (d) => { runs.night.push(d); }, { name: 'night', timezone: 'UTC' });
    await w.pass(0);
    w.busy(7 * M);             // until 04:06:50
    await w.pass(0);
    assert.deepEqual([at(runs.minute), at(runs.quarter), at(runs.night)], [[], ['12-13T04:00'], ['12-13T04:00']], 'six minutes are missed; the newest is 50 s old');
    assert.ok(w.lines.includes('warn [Schedule] too late, left out until next time: minute (50 s)'), w.lines.join('\n'));
    await w.pass(20 * S);
    assert.deepEqual(at(runs.minute), ['12-13T04:07']);
    w.busy(23 * H + 55 * M);   // 04:02 the next day, a run every half hour lost in between
    w.busy(65 * M);
    await w.pass(0);
    assert.equal(runs.night.length, 1, '67 minutes are too late for the nightly job');
});

test('never two runs of a job at once: a time that comes meanwhile is skipped', async () => {
    const w = world('2026-12-29T10:00:30Z');
    const seen = [];
    let running = 0, most = 0, finish;
    w.cron.schedule('* * * * *', async (d) => {
        seen.push(d.toISOString().slice(11, 16));
        most = Math.max(most, ++running);
        await new Promise((r) => { finish = r; });
        running--;
    }, { name: 'slow', timezone: 'UTC' });
    await w.pass(3 * M);       // 10:01 starts and goes on; 10:02 and 10:03 come meanwhile
    finish();
    await w.pass(M);
    assert.deepEqual([seen, most], [['10:01', '10:04'], 1]);
    // One that never comes back does not end the job for good.
    await w.pass(9 * M);
    assert.equal(seen.length, 2);
    await w.pass(2 * M);
    assert.equal(seen.at(-1), '10:14');
    assert.ok(w.lines.some((l) => /^error \[Schedule\] slow has not come back for 10 min; it is started again$/.test(l)), w.lines.join('\n'));
});

test('a job that throws runs again at its next time, and the others do not notice', async () => {
    const w = world('2026-12-29T10:00:30Z');
    let good = 0, bad = 0;
    w.cron.schedule('* * * * *', () => { bad++; throw new Error('no answer'); }, { name: 'bad', timezone: 'UTC' });
    w.cron.schedule('* * * * *', async () => { good++; }, { name: 'good', timezone: 'UTC' });
    await w.pass(2 * M);
    assert.deepEqual([bad, good], [2, 2]);
    assert.ok(w.lines.includes('error [Schedule] bad failed: no answer'));
});

test('stop() ends it, a second job with the same name takes the place of the first', async () => {
    const w = world('2026-12-29T10:00:30Z');
    const runs = [];
    const task = w.cron.schedule('* * * * *', () => { runs.push('a'); }, { name: 'x', timezone: 'UTC' });
    w.cron.schedule('* * * * *', () => { runs.push('b'); }, { name: 'x', timezone: 'UTC' }).start();
    task.stop();               // the first one is not the one that runs any more
    await w.pass(M);
    assert.deepEqual(runs, ['b']);
    assert.ok(w.lines.some((l) => /two jobs are called x/.test(l)));
});

/** The nightly job before and after a restart. `kept` is what the first process left behind. */
async function restart({ first, back, kept = new Map(), again, online }) {
    const runs = [];
    const w = world(back, { memory: kept, online });
    if (first) kept.set('night', first);
    w.cron.schedule('0 4 * * *', (d) => { runs.push(d); }, { name: 'night', timezone: 'UTC', again });
    await w.pass(2 * H);
    return { runs: at(runs), lines: w.lines, kept };
}

test('a restart at four does not lose the nightly job; one after it does not repeat it', async () => {
    const yesterday = { at: Date.parse('2026-12-12T04:00:00Z'), done: true };
    const missed = await restart({ first: yesterday, back: '2026-12-13T04:01:30Z' });
    assert.deepEqual(missed.runs, ['12-13T04:00']);
    assert.deepEqual(missed.lines, ['info [Schedule] made up for after a restart: night (2 min late)']);
    assert.deepEqual((await restart({ back: '2026-12-13T04:20:00Z', kept: missed.kept })).runs, [], 'it has run');
    assert.deepEqual((await restart({ first: yesterday, back: '2026-12-13T05:10:00Z' })).runs, [], 'more than an hour is too late');
});

test('a run that a restart cut off is started again, unless some would get its post twice', async () => {
    const cut = { at: Date.parse('2026-12-13T04:00:00Z'), done: false };
    assert.deepEqual((await restart({ first: cut, back: '2026-12-13T04:01:30Z' })).runs, ['12-13T04:00']);
    const posts = await restart({ first: { ...cut }, back: '2026-12-13T04:01:30Z', again: false });
    assert.deepEqual(posts.runs, []);
    assert.ok(posts.lines.some((l) => /night was cut off by a restart/.test(l)));
    // A time that was skipped altogether is made up for by such a job too: nobody has anything yet.
    assert.deepEqual((await restart({ first: { at: Date.parse('2026-12-12T04:00:00Z'), done: true }, back: '2026-12-13T04:01:30Z', again: false })).runs, ['12-13T04:00']);
});

test('a daily job that takes the process down with it is tried once more, not after every start', async () => {
    const kept = new Map([['night', { at: Date.parse('2026-12-12T04:00:00Z'), done: true }]]), tried = [];
    let lines;
    for (const back of ['03:59:50', '04:01:00', '04:02:00', '04:03:00']) {
        const w = world(`2026-12-13T${back}Z`, { memory: kept });
        w.cron.schedule('0 4 * * *', () => { tried.push(back); return new Promise(() => {}); }, { name: 'night', timezone: 'UTC' });   // and the process ends in the middle of it
        await w.pass(50 * S);
        lines = w.lines;
    }
    assert.deepEqual(tried, ['03:59:50', '04:01:00'], 'pm2 gives up after ten quick restarts, and nobody has a bot until then');
    assert.ok(lines.some((l) => /^error \[Schedule\] night was cut off twice/.test(l)), lines.join('\n'));
    const next = world('2026-12-14T03:59:50Z', { memory: kept });
    next.cron.schedule('0 4 * * *', () => { tried.push('the next night'); }, { name: 'night', timezone: 'UTC' });
    await next.pass(M);
    assert.equal(tried.at(-1), 'the next night');
});

test('what a shutdown cuts off does not count as done, although its function comes back, and nothing new starts meanwhile', async () => {
    const kept = new Map([['night', { at: Date.parse('2026-12-12T04:00:00Z'), done: true }]]);
    const w = world('2026-12-13T03:59:50Z', { memory: kept });
    let minutes = 0, comeBack;
    w.cron.schedule('0 4 * * *', () => new Promise((r) => { comeBack = r; }), { name: 'night', timezone: 'UTC' });
    w.cron.schedule('* * * * *', () => { minutes++; }, { name: 'minute', timezone: 'UTC' });
    await w.pass(20 * S);
    w.cron.close();
    comeBack();                // its clients and the database are gone: most jobs log an error for each server left and return
    await w.pass(5 * M);
    assert.deepEqual([kept.get('night').done, minutes], [false, 1]);
    assert.deepEqual((await restart({ back: '2026-12-13T04:01:30Z', kept })).runs, ['12-13T04:00']);
});

test('stopping the process is no try of the job it cuts off: two deploys in one night do not cost the nightly run', async () => {
    const kept = new Map([['night', { at: Date.parse('2026-12-12T04:00:00Z'), done: true }]]), started = [];
    for (const back of ['03:59:50', '04:02:00', '04:05:00', '04:08:00']) {
        const w = world(`2026-12-13T${back}Z`, { memory: kept });
        w.cron.schedule('0 4 * * *', () => { started.push(back); return new Promise(() => {}); }, { name: 'night', timezone: 'UTC' });
        await w.pass(50 * S);
        w.cron.close();
    }
    assert.deepEqual(started, ['03:59:50', '04:02:00', '04:05:00', '04:08:00']);
});

test('daily jobs wait until every bot is online, and nothing runs when a job starts for the first time ever', async () => {
    const online = (t) => t >= Date.parse('2026-12-13T04:03:00Z');
    const seen = [];
    const w = world('2026-12-13T03:59:00Z', { online });
    w.cron.schedule('0 4 * * *', () => { seen.push(w.time()); }, { name: 'night', timezone: 'UTC' });
    w.cron.schedule('* * * * *', () => {}, { name: 'minute', timezone: 'UTC' });
    await w.pass(H);
    assert.deepEqual(seen, ['04:03:00']);
    assert.deepEqual((await restart({ back: '2026-12-13T04:01:30Z' })).runs, []);
});

test('the last run is kept in a file', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-')), 'schedule-bot.json');
    fileMemory(file).set('night', { at: 5, done: true });
    fileMemory(file).set('week', { at: 6, done: false });
    assert.deepEqual([fileMemory(file).get('night'), fileMemory(file).get('week'), fileMemory(file).get('other')], [{ at: 5, done: true }, { at: 6, done: false }, undefined]);
    fs.writeFileSync(file, 'not json');
    assert.equal(fileMemory(file).get('night'), undefined);
    fs.rmSync(path.dirname(file), { recursive: true });
});

// ── the jobs themselves ──

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sources = (function walk(dir) {
    return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
        const p = path.posix.join(dir, e.name);
        if (e.isDirectory()) return /^(node_modules|public|vendor|dist)$/.test(e.name) ? [] : walk(p);
        return /\.(js|mjs|cjs)$/.test(e.name) ? [[p, fs.readFileSync(path.join(root, p), 'utf8')]] : [];
    });
});
const code = [...['core', 'jobs', 'commands', 'events', 'handlers', 'interactions', 'services', 'utils', 'dashboard', 'scripts'].flatMap(sources), ['index.js', fs.readFileSync(path.join(root, 'index.js'), 'utf8')]];

/** Every cron.schedule(...) call: { file, args: its text between the brackets }. */
const calls = code.filter(([file, text]) => file !== 'core/schedule.js' && /from '[^']*\/schedule\.js'/.test(text)).flatMap(([file, text]) => [...text.matchAll(/cron\.schedule\(/g)].map((m) => {
    let depth = 0, end = m.index + m[0].length - 1;
    do { if ('({['.includes(text[end])) depth++; else if (')}]'.includes(text[end])) depth--; end++; } while (depth);
    return { file, args: text.slice(m.index + m[0].length, end - 1) };
}));

test('the first stream check after a start may take its time without being reported as stuck', async () => {
    // It looks through the history of every channel first: 9 to 13 minutes on each of 65 starts in December 2026.
    const { args } = calls.find((c) => c.file === 'jobs/stream-check-scheduler.js');
    const options = new Function(`return (${args.slice(args.lastIndexOf('{'))});`)();
    const w = world('2026-12-29T10:00:30Z');
    let cycles = 0, comeBack;
    w.cron.schedule('* * * * *', () => { cycles++; return cycles === 1 ? new Promise((r) => { comeBack = r; }) : null; }, { ...options, timezone: 'UTC' });
    await w.pass(14 * M);
    assert.deepEqual([w.lines, cycles], [[], 1]);
    comeBack();
    await w.pass(M);
    assert.equal(cycles, 2);
});

test('the shutdown tells the scheduler first', () => {
    assert.match(code.find(([file]) => file === 'index.js')[1], /function stopNewWork\(\) \{\s*regularJobs\.close\(\);/);
});

test('nothing uses node-cron directly: it loses a run when the process is busy in that second', () => {
    assert.deepEqual(code.filter(([, text]) => /(from|require\(|import\()\s*['"]node-cron['"]/.test(text)).map(([f]) => f), [], 'use core/schedule.js');
    const { dependencies } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(!dependencies['node-cron'], 'version 4 also leaves out the whole doubled hour when the clocks go back');
});

test('every job has a name of its own, and hands its promise back so that it never runs twice at once', () => {
    assert.ok(calls.length > 85, `${calls.length} calls found`);
    const names = calls.map((c) => c.args.match(/\{[^{}]*\bname: '([a-z0-9-]+)'[^{}]*\}\s*$/)?.[1] ?? `no name in ${c.file}`);
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i || n.startsWith('no name')), []);
    for (const { file, args } of calls) {
        const fn = args.slice(args.indexOf(',') + 1).trim();
        const written = args.match(/^'([^']+)'/)?.[1];
        if (written) assert.ok(validate(written), `${file}: ${written}`);
        // async (...) => {...}, (...) => expression, or the name of a function; never (...) => { work(); }
        assert.ok(/^async\b/.test(fn) || !/^\([^)]*\)\s*=>\s*\{/.test(fn), `${file}: ${fn.slice(0, 80)}`);
    }
});
