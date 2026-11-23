#!/usr/bin/env node
// scripts/ci/boot-test.mjs: CI "boot test". A missing or broken dependency must fail CI, not the next restart
// (2026-11-21: express-rate-limit was imported by a route but never declared).
//   1. import dashboard/server.js (the whole route tree is linked and evaluated) and check it exports start()
//   2. start the real bot, `node index.js`, the way staging runs it: CF_OFFLINE_MODE=1 (no Discord login, no
//      custom bots), fresh random secrets, the CI database; wait for /api/health with the DB ok, then GET the main
//      public pages (2xx/3xx), and fail on ERR_MODULE_NOT_FOUND / "Fatal error during startup" / an early exit.
// Needs the CI database (DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, already migrated). Outbound HTTP from axios-style
// clients is pointed at a dead proxy, and no token is set, so nothing can act on Discord, Twitch or anything else.
import { spawn } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = Number(process.env.CF_BOOT_PORT || 13901);
const LIMIT_S = Number(process.env.CF_BOOT_TIMEOUT || 240);
const FATAL = /ERR_MODULE_NOT_FOUND|Cannot find (package|module)|Fatal error during startup|Failed to start dashboard/;
const rnd = () => crypto.randomBytes(32).toString('hex');
const fail = (msg) => { console.error(`boot-test: FAIL: ${msg}`); process.exitCode = 1; };

// ---------------------------------------------------------------- the environment (both steps): offline, fresh secrets
const env = {
    PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', NODE_ENV: 'production', TZ: 'UTC',
    DB_HOST: process.env.DB_HOST, DB_PORT: process.env.DB_PORT || '3306', DB_USER: process.env.DB_USER,
    DB_PASSWORD: process.env.DB_PASSWORD, DB_NAME: process.env.DB_NAME,
    CF_OFFLINE_MODE: '1', CF_STAGING: '1', GREENHOUSE_LIVE: '0',
    DASHBOARD_PORT: String(PORT), DASHBOARD_URL: `http://127.0.0.1:${PORT}/`,
    DASHBOARD_CALLBACK_URL: `http://127.0.0.1:${PORT}/auth/discord/callback`,
    CFX_PORT: String(PORT + 1), CFX2_PORT: String(PORT + 2), CFX_HOST: '127.0.0.1', CINEMA_PORT: String(PORT + 3),
    VOICE_WORKER_API_PORT: String(PORT + 4), REDIS_HOST: '127.0.0.1', REDIS_PORT: '1', DISCORD_CLIENT_ID: '100000000000000001',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
    PUPPETEER_SKIP_DOWNLOAD: '1', VOICE_KEK: rnd(),
};
for (const k of ['SESSION_SECRET', 'BOT_ENCRYPTION_KEY', 'CFX_JWT_SECRET', 'CFX2_JWT_SECRET', 'CFX2_DASHBOARD_SECRET', 'RELAY_INTERNAL_SECRET',
    'TWITCH_EVENTSUB_SECRET', 'JELLYFIN_SHARED_SECRET', 'TOKES_BOOTSTRAP_SECRET', 'CINEMA_API_SECRET', 'WINDROSE_AGENT_SECRET', 'VOICE_WORKER_TOKEN', 'TWITCH_EXT_SECRET']) env[k] = rnd();

// ---------------------------------------------------------------- 1. import the dashboard module tree
if (process.env.CF_BOOT_SKIP_IMPORT !== '1') {
    const t0 = Date.now();
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
        let m;
        try { m = await import(${JSON.stringify(pathToFileURL(path.join(root, 'dashboard', 'server.js')).href)}); }
        catch (e) { console.error('import failed:', e && (e.stack || e.message || e)); process.exit(2); }
        if (typeof (m.default && m.default.start) !== 'function') { console.error('dashboard/server.js exports no start()'); process.exit(3); }
        console.log('import ok'); process.exit(0);`], { cwd: root, env: { ...env, NODE_TEST_CONTEXT: 'boot-test' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const code = await new Promise((r) => { const k = setTimeout(() => { child.kill('SIGKILL'); r('timeout'); }, 120_000); child.on('exit', (c) => { clearTimeout(k); r(c); }); });
    if (code !== 0) { console.error(out.split('\n').filter((l) => l.trim()).slice(-25).join('\n')); fail(`importing dashboard/server.js: exit ${code}`); process.exit(1); }
    console.log(`boot-test: dashboard/server.js imports cleanly (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
}

// ---------------------------------------------------------------- 2. start index.js offline
const t0 = Date.now();
const bot = spawn(process.execPath, ['index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
let log = '', exited = null;
const onData = (d) => { log += d; if (log.length > 2_000_000) log = log.slice(-1_000_000); };
bot.stdout.on('data', onData); bot.stderr.on('data', onData);
bot.on('exit', (c, s) => { exited = s || c; });
const stop = () => { try { process.kill(-bot.pid, 'SIGTERM'); } catch {} setTimeout(() => { try { process.kill(-bot.pid, 'SIGKILL'); } catch {} }, 5000).unref(); };
const tail = () => log.split('\n').filter((l) => l.trim()).slice(-40).join('\n');
const get = async (p) => { try { const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }); return { status: r.status, body: await r.text() }; } catch (e) { return { status: 0, body: String(e.message) }; } };

let health = null;
while ((Date.now() - t0) / 1000 < LIMIT_S) {
    if (exited !== null) break;
    if (FATAL.test(log)) break;
    const h = await get('/api/health');
    if (h.status === 200) { try { health = JSON.parse(h.body); } catch {} if (health) break; }
    await new Promise((r) => setTimeout(r, 2000));
}
const secs = ((Date.now() - t0) / 1000).toFixed(1);
if (FATAL.test(log)) fail(`fatal start error after ${secs} s: ${(log.match(new RegExp(`.*(${FATAL.source}).*`)) || [''])[0].slice(0, 300)}`);
else if (exited !== null) fail(`index.js exited (${exited}) after ${secs} s`);
else if (!health) fail(`/api/health did not answer within ${LIMIT_S} s`);
else if (health.database?.ok !== true) fail(`/api/health answers but the database is not ok: ${JSON.stringify(health.database)}`);
else {
    console.log(`boot-test: index.js up in ${secs} s (/api/health: status ${health.status}, database ok)`);
    await new Promise((r) => setTimeout(r, 15_000)); // late init (schedulers) gets a chance to crash
    if (exited !== null) fail(`index.js exited (${exited}) shortly after start`);
    for (const p of ['/', '/commands', '/status', '/legal', '/privacy', '/docs', '/dashboard']) {
        const r = await get(p);
        if (r.status >= 200 && r.status < 400) console.log(`boot-test: GET ${p} -> ${r.status}`);
        else fail(`GET ${p} -> ${r.status}`);
    }
    if (FATAL.test(log)) fail('fatal error in the log after start');
}
stop();
if (process.exitCode) { console.error('--- last bot log lines ---'); console.error(tail()); }
else console.log('boot-test: passed');
setTimeout(() => process.exit(process.exitCode || 0), 6000);
