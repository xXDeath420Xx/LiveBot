import './fixtures/test-log-dir.js';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createShutdown, drainer, openWorkDone, resetShutdown, saveOnStop, savesOnStop, takeWork, LIMITS, LOG_MS } from '../core/shutdown.js';

/*
 * How the bot stops (core/shutdown.js). Counts that were only in memory were lost at every restart, one step that hung could
 * take the time of all others until pm2 killed the process, and two more signal handlers could end it in the middle.
 */

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const never = () => new Promise(() => {});
beforeEach(resetShutdown);

/** A stop with short limits; `said` is its log, `did` what ran and in which order. */
function stop({ steps = {}, limits = { open: 60, save: 60, close: 60, database: 60 } } = {}) {
    const did = [], said = [], exits = [];
    const log = Object.fromEntries(['info', 'warn'].map((level) => [level, (text) => said.push(`${level} ${text}`)]));
    const all = Object.fromEntries(['open', 'save', 'close', 'database'].map((phase) => [phase, (steps[phase] || [[phase, () => {}]]).map(([name, run]) => [name, () => { did.push(name); return run(did); }])]));
    const shutdown = createShutdown({ stopNewWork: () => { did.push('stop'); }, steps: all, log, limits, exit: (code) => exits.push(code) });
    return { shutdown, did, said, exits };
}

test('one phase after the other, and what a module registered is saved with the rest', async () => {
    saveOnStop('counts', async () => { await wait(20); s.did.push('counts'); });
    const s = stop();
    await s.shutdown('SIGINT');
    assert.deepEqual(s.did, ['stop', 'open', 'save', 'counts', 'close', 'database']);
    assert.deepEqual(s.exits, [0]);
    assert.match(s.said.at(-1), /^info \[Shutdown\] Done in \d+ ms: open \(handlers \d+, open \d+\); save \(save \d+, counts \d+\); close/);
});

test('a step that hangs or fails takes nothing from the others: they start with it, and the next phase has its whole time', async () => {
    const s = stop({ steps: {
        save: [['queue', never], ['broken', () => { throw new Error('no'); }], ['activity', () => wait(30)]],
        close: [['bots', async (did) => { await wait(40); did.push('bots closed'); }]],
    } });
    const from = Date.now();
    await s.shutdown('SIGINT');
    assert.deepEqual(s.did, ['stop', 'open', 'queue', 'broken', 'activity', 'bots', 'bots closed', 'database']);
    assert.ok(Date.now() - from < 400);
    assert.ok(s.said.includes('warn [Shutdown] broken: no'));
    assert.equal(s.said.at(-1), 'warn [Shutdown] Left behind, not finished in time: queue');
    assert.deepEqual(s.exits, [0]);
});

test('a second signal ends the process at once; an error while it closes does not', async () => {
    const s = stop({ steps: { save: [['slow', () => wait(40)]] } });
    const first = s.shutdown('SIGINT');
    void s.shutdown('an uncaught exception', 1);
    assert.deepEqual(s.exits, []);
    void s.shutdown('SIGINT');
    assert.deepEqual(s.exits, [1]);
    await first;
    assert.equal(s.did.filter((x) => x === 'slow').length, 1);
});

test('what is under way may finish, and nothing new is taken', async () => {
    const seen = [];
    const command = takeWork(async () => { await wait(30); seen.push('command'); return 'answer'; });
    const s = stop({ steps: { save: [['save', () => { seen.push('save'); }]] } });
    const stopped = s.shutdown('SIGINT');
    assert.equal(takeWork(() => { seen.push('new'); }), undefined);
    await stopped;
    assert.deepEqual([seen, await command], [['command', 'save'], 'answer']);
});

test('an event handler that fails is reported as before, and is not waited for any more', async () => {
    const p = takeWork(async () => { throw new Error('in a handler'); });
    await assert.rejects(p, /in a handler/);
    await openWorkDone();
});

test('all limits together stay well below the time pm2 gives', () => {
    const { apps } = createRequire(import.meta.url)('../ecosystem.config.cjs');
    const killed = (name) => apps.find((a) => a.name === name).kill_timeout;
    const longest = Object.values(LIMITS).reduce((a, b) => a + b) + LOG_MS;
    for (const name of ['CertiFriedUtility', 'cf-bots']) assert.ok(longest + 2000 <= killed(name), `${name}: ${longest} ms of ${killed(name)}`);
    assert.ok(3000 + 2000 + LOG_MS + 2000 <= killed('cf-dashboard'));
});

test('counts that wait for their timer are written: messages, voice, last activity, Twitch and chat', async () => {
    const { default: pool } = await import('../utils/db.js');
    const written = [];
    pool.query = pool.execute = async (sql, params) => { written.push([sql.match(/(?:INTO|UPDATE)\s+(\w+)/)?.[1], params]); return [{ affectedRows: 1 }]; };
    const G = '100000000000000001', U = '100000000000000002', C = '100000000000000003';
    const activity = await import('../core/activity-logger.js?stop');
    activity.logMessageActivity({ guild: { id: G }, author: { id: U }, channel: { id: C } });
    activity.logVoiceStateUpdate({ channelId: null }, { id: U, guild: { id: G }, channelId: C });
    const members = await import('../core/member-activity.js?stop');
    members.startActivityFlush();
    members.noteVoiceJoin(G, U, C);
    const twitch = await import('../core/twitch-extra-capture.js?stop');
    twitch.countEmotes('1', [{ type: 'emote', emote: { id: '25' }, text: 'Kappa' }], 'viewer');
    const chat = await import('../services/certifried-bot/chat-stats.js?stop');
    chat.countMessage(7);
    await wait(1100);          // a voice visit counts whole seconds
    const s = stop();
    await s.shutdown('SIGINT');
    const tables = new Set(written.map(([table]) => table));
    for (const table of ['activity_logs', 'member_activity', 'twitch_emote_usage', 'tokes_chat_daily']) assert.ok(tables.has(table), `${table}; written: ${[...tables].join(', ')}`);
    assert.deepEqual(written.filter(([t]) => t === 'activity_logs').map(([, p]) => p[0][0][3]).sort(), ['message', 'voice']);
    assert.ok(savesOnStop().length >= 6);
});

test('a real process: a hanging step, a real signal, and every line is in the log file', { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(process.env.LOG_DIR, 'stop-'));
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import logger from ${JSON.stringify(`file://${root}/utils/logger.js`)};
        import { createShutdown } from ${JSON.stringify(`file://${root}/core/shutdown.js`)};
        const stop = createShutdown({ log: logger, limits: { open: 100, save: 100, close: 100, database: 100 }, stopNewWork() { for (let i = 0; i < 30; i++) logger.info('stopped ' + i); },
            steps: { open: [], save: [['hangs', () => new Promise(() => {})]], close: [], database: [['pool', () => { logger.info('pool closed'); }]] } });
        process.on('SIGINT', () => { void stop('SIGINT'); });
        setInterval(() => {}, 1000);
        process.stdout.write('up\\n');
    `], { env: { ...process.env, LOG_DIR: dir, NODE_ENV: 'production' }, stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => { child.stdout.on('data', (d) => { if (String(d).includes('up')) r(); }); });
    const from = Date.now();
    child.kill('SIGINT');
    const code = await new Promise((r) => { child.on('exit', r); });
    assert.equal(code, 0);
    assert.ok(Date.now() - from < 1500);
    const text = fs.readdirSync(dir).filter((f) => /^combined.*log$/.test(f)).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
    assert.equal(text.match(/stopped \d+/g)?.length, 30);
    for (const line of ['pool closed', 'Done in', 'Left behind, not finished in time: hangs']) assert.ok(text.includes(line), line);
});

test('web: a page being made is still answered, an overlay that stays open for hours is not waited for, new ones are refused', async () => {
    const server = http.createServer((req, res) => {
        if (req.url === '/overlay') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': on\n\n'); } else setTimeout(() => res.end('page'), 120);
    });
    const drain = drainer(server);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    const url = `http://127.0.0.1:${server.address().port}`;
    const overlay = await fetch(`${url}/overlay`);
    const page = fetch(`${url}/page`).then((r) => r.text());
    await wait(40);
    const from = Date.now();
    await drain(2000, (res) => !res.headersSent);
    assert.ok(Date.now() - from < 1000);
    assert.equal(await page, 'page');
    await assert.rejects(fetch(`${url}/page`));
    await overlay.body.cancel();
    server.closeAllConnections();
});

test('a library that ends the process itself on the signal does not cut the stop short', { skip: process.platform === 'win32' }, async () => {
    // Playwright closes its browser and then calls process.exit(130), Puppeteer calls it at once. The bot keeps a browser open.
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { createShutdown } from ${JSON.stringify(`file://${root}/core/shutdown.js`)};
        const say = (text) => process.stdout.write(text + '\\n');
        const stop = createShutdown({ log: { info: say, warn: say }, stopNewWork() {}, limits: { open: 500, save: 500, close: 500, database: 500 },
            steps: { open: [], save: [['save', () => new Promise((r) => setTimeout(r, 60))]], close: [['bots', () => new Promise((r) => setTimeout(r, 60))]], database: [['pool', () => say('pool closed')]] } });
        process.on('SIGINT', () => { void stop('SIGINT'); });
        process.on('SIGINT', function playwrightLike() { setTimeout(() => process.exit(130), 80); });
        process.on('SIGINT', function puppeteerLike() { process.exit(130); });
        setInterval(() => {}, 1000);
        say('up');
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    await new Promise((r) => { child.stdout.on('data', (d) => { out += d; if (out.includes('up')) r(); }); });
    child.kill('SIGINT');
    const code = await new Promise((r) => { child.on('close', r); });
    assert.equal(code, 0);
    assert.match(out, /pool closed/);
    assert.match(out, /Done in/);
    assert.equal(out.match(/not ended by process\.exit\(130\)/g)?.length, 2);
    assert.match(out, /puppeteerLike/, 'the log says who it was');
});

test('one place decides when the bot process ends', () => {
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(read('services/certifried-bot/index.js'), /process\.(on|once|exit)\(/);
    const dashboard = read('dashboard/server.js');
    assert.ok(dashboard.indexOf("if (!isDashboardProcess()) {\n        // In the bot process index.js ends the process") < dashboard.indexOf("process.once('SIGINT'"));
});
