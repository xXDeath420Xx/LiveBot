#!/usr/bin/env node
// scripts/ci/worker-isolation-proof.mjs: kill one custom-bot worker and show that the main bot and the other workers
// stay connected (reliability phase 2). Runs separate processes on test ports (13141..13143) with the real lease
// (Redis, key prefix cf:proof-lease:), bot bridge, consumer and supervisor; the gateway clients are stand-ins (no
// Discord: staging has no tokens and must never reach Discord). Never touches a production process or key.
//
//   node scripts/ci/worker-isolation-proof.mjs            (needs REDIS_* in the environment or .env)
//
// Timeline: start main + w0 + w1; all 5 bots connected; SIGKILL w0; respawn w0 3 s later (what pm2 does); while w0
// is up again start a second copy of w0 (the strict lease must refuse every bot); invalidate one w1 bot's session
// (the supervisor must log it in again after its backoff). The observer is a cf-dashboard-style consumer polling the
// three bridges every 500 ms; it prints a per-bot availability table and exits 1 if any expectation fails.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(HERE), '..', '..');
const SECRET = 'worker-isolation-proof';
const PORTS = { main: 13141, w0: 13142, w1: 13143 };
const BOTS = { main: ['default'], w0: ['proof-a1', 'proof-a2'], w1: ['proof-b1', 'proof-b2'] };

// ------------------------------------------------------------------ child: one process that holds sessions
if (process.argv[2] === 'child') {
    const role = process.argv[3];
    try { process.loadEnvFile(path.join(root, '.env')); } catch { /* env from the caller */ }
    process.env.CF_BOT_LEASE_PREFIX = 'cf:proof-lease:';
    process.env.CF_BOT_LEASE_STRICT = '1';
    const { createRestClient } = await import('../../core/bot-bridge/raw.js');
    const { startBridge } = await import('../../core/bot-bridge/server.js');
    const { botLeases } = await import('../../core/bot-session-lease.js');
    const { createSupervisor } = await import('../../core/bot-supervisor.js');
    const { Status } = await import('discord.js');
    const quiet = { info() {}, warn() {}, error() {} };
    const leases = botLeases(quiet);
    const bm = {
        clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), defaultBotId: 'default',
        getClient(id) { return this.clients.get(id) || null; }, getDefaultClient() { return this.clients.get('default'); },
        getBotError(id) { return this.botErrors.get(id) || null; }, isStarting() { return false; }, getBotStatus() { return null; },
        getClientForGuild(g) { for (const c of this.clients.values()) if (c.guilds.cache.has(g)) return c; return null; },
    };
    const connect = (id) => {
        const user = { id: `9${String(id).replace(/\D/g, '').padStart(17, '1')}${id.length}`, username: id, discriminator: '0', bot: true };
        const c = createRestClient({ token: null, user, botId: id === 'default' ? undefined : id, isDefaultBot: id === 'default' });
        c.isRemote = false;      // stands in for a gateway client
        const gid = `8${user.id.slice(1)}`;
        c.guilds._add({ id: gid, name: `guild of ${id}`, owner_id: user.id, roles: [{ id: gid, name: '@everyone', color: 0, position: 0, permissions: '0', hoist: false, managed: false, mentionable: false, flags: 0 }], channels: [], members: [{ user, roles: [], joined_at: new Date().toISOString() }] });
        bm.clients.set(id, c);
        if (id !== 'default') bm.guildBotMapping.set(gid, id);
        return c;
    };
    const supervisor = createSupervisor({
        relogin: async (id) => { const c = connect(id); supervisor.watch(c); process.send?.({ ev: 'relogin', id }); return c; },
        clients: () => bm.clients, enabled: () => true, log: quiet,
    });
    const refused = [];
    for (const id of BOTS[role.replace(/-dup$/, '')]) {
        if (id !== 'default') {
            const lease = await leases.acquire(id);
            if (!lease.ok) { refused.push(id); continue; }
        }
        supervisor.watch(connect(id));
    }
    supervisor.start();
    const port = role.endsWith('-dup') ? 0 : PORTS[role];
    const bridge = await startBridge({ botManager: bm, port, secret: SECRET, log: quiet, tickMs: 60_000 });
    process.send?.({ ev: 'up', role, connected: [...bm.clients.keys()], refused, port: bridge.port });
    process.on('message', (m) => {
        if (m?.cmd === 'invalidate') {
            const c = bm.clients.get(m.id);
            if (c) { c.ws.status = Status.Disconnected; c.remote.status = Status.Disconnected; c.emit('invalidated'); }
        }
        if (m?.cmd === 'exit') { leases.releaseAll().finally(() => process.exit(0)); }
    });
    await new Promise(() => {});
}

// ------------------------------------------------------------------ parent: orchestration + observer
try { process.loadEnvFile(path.join(root, '.env')); } catch { /* env from the caller */ }
const { attachBridgeConsumer, parseEndpoints } = await import('../../core/bot-bridge/consumer.js');
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const kids = {};
const events = [];
function spawn(role) {
    return new Promise((resolve) => {
        const k = fork(HERE, ['child', role], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
        k.on('message', (m) => { events.push({ t: Date.now(), role, ...m }); if (m.ev === 'up') resolve({ k, up: m }); });
        k.on('exit', (code, sig) => events.push({ t: Date.now(), role, ev: 'exit', code, sig }));
        kids[role] = k;
    });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fake = {
    clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), defaultBotId: 'default', sharedCommands: null,
    getClient(id) { return this.clients.get(id) || null; }, getDefaultClient() { return this.clients.get('default'); },
    getClientForGuild(g) { for (const c of this.clients.values()) if (c.isReady() && c.guilds.cache.has(g)) return c; return this.clients.get('default'); },
};
const results = { ok: true, checks: [] };
const check = (name, ok, detail = '') => { results.checks.push({ name, ok, detail }); if (!ok) results.ok = false; log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`); };

let consumer;
try {
    const ups = await Promise.all(['main', 'w0', 'w1'].map(spawn));
    log('started', ups.map((u) => `${u.up.role}: ${u.up.connected.join(',')}`).join(' | '));
    consumer = await attachBridgeConsumer(fake, {
        endpoints: parseEndpoints(`main=127.0.0.1:${PORTS.main},w0=127.0.0.1:${PORTS.w0},w1=127.0.0.1:${PORTS.w1}`),
        secret: SECRET, getToken: async () => null, log: { info() {}, warn() {}, error() {} }, pollMs: 500,
    });
    const all = ['default', ...BOTS.w0, ...BOTS.w1];
    const samples = [];        // { t, up: Set }
    const sampler = setInterval(() => samples.push({ t: Date.now(), up: new Set(all.filter((id) => fake.clients.get(id)?.isReady())) }), 250);
    await sleep(2000);
    check('all 5 bots connected before the kill', all.every((id) => fake.clients.get(id)?.isReady()), all.filter((id) => !fake.clients.get(id)?.isReady()).join(','));

    const tKill = Date.now();
    log('SIGKILL w0 (pid', kids.w0.pid, ')');
    kids.w0.kill('SIGKILL');
    await sleep(3000);
    const tRespawn = Date.now();
    log('respawning w0 (what pm2 does after a crash)');
    const again = await spawn('w0');
    check('respawned w0 got its leases back at once (dead holder taken over)', again.up.refused.length === 0, `refused: ${again.up.refused.join(',') || 'none'}`);
    await sleep(2000);

    log('starting a SECOND copy of w0 while w0 runs');
    const dup = await spawn('w0-dup');
    check('a second copy of a worker gets no session for any of its bots (strict lease)', dup.up.connected.length === 0 && dup.up.refused.length === BOTS.w0.length, `refused ${dup.up.refused.join(',')}`);
    kids['w0-dup'].send({ cmd: 'exit' });

    const tInvalidate = Date.now();
    log('invalidating proof-b2 in w1 (the supervisor should log it in again after its backoff)');
    kids.w1.send({ cmd: 'invalidate', id: 'proof-b2' });
    const reloginBy = Date.now() + 45_000;
    while (Date.now() < reloginBy && !events.some((e) => e.ev === 'relogin' && e.id === 'proof-b2')) await sleep(250);
    const rel = events.find((e) => e.ev === 'relogin' && e.id === 'proof-b2');
    check('supervisor logged proof-b2 in again on its own', !!rel, rel ? `after ${((rel.t - tInvalidate) / 1000).toFixed(1)} s` : 'no relogin within 45 s');
    await sleep(1500);
    clearInterval(sampler);

    // availability per bot across the whole run (observer view, 250 ms samples)
    const downFor = (id, from = samples[0].t, to = Infinity) => samples.filter((s) => s.t >= from && s.t <= to && !s.up.has(id)).length * 250;
    const total = samples.length * 250;
    console.log('\nbot          worker  samples  down (ms)  availability');
    for (const id of all) {
        const w = id === 'default' ? 'main' : BOTS.w0.includes(id) ? 'w0' : 'w1';
        const d = downFor(id);
        console.log(`${id.padEnd(12)} ${w.padEnd(7)} ${String(samples.length).padStart(7)}  ${String(d).padStart(9)}  ${(100 * (1 - d / total)).toFixed(2)} %`);
    }
    const killWindow = [tKill, tRespawn + 2000];
    check('the main bot never dropped', downFor('default') === 0);
    check('w1 bots stayed connected while w0 was killed and restarted', BOTS.w1.every((id) => downFor(id, ...killWindow) === 0));
    check('w0 bots were down only between the kill and the respawn', BOTS.w0.every((id) => downFor(id, tKill, tKill + 400) >= 0 && downFor(id, tRespawn + 2000) === 0));
    check('only proof-b2 dropped for the invalidation', downFor('proof-b1', tInvalidate) === 0 && downFor('default', tInvalidate) === 0);
} catch (err) {
    check('harness ran', false, err.stack || err.message);
} finally {
    await consumer?.stop?.();
    for (const [role, k] of Object.entries(kids)) { if (k.exitCode === null && !k.killed) { k.send?.({ cmd: 'exit' }); } }
    await sleep(800);
    for (const k of Object.values(kids)) if (k.exitCode === null) k.kill('SIGKILL');
    console.log(`\n${results.ok ? 'WORKER ISOLATION PROOF: PASS' : 'WORKER ISOLATION PROOF: FAIL'} (${results.checks.filter((c) => c.ok).length}/${results.checks.length} checks)`);
    process.exit(results.ok ? 0 : 1);
}
