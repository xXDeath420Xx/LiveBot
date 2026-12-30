// Long jobs started on the dashboard, seen from its other process: the progress is there, a second start is refused, Stop works, and
// a job whose process was restarted says so (core/job-progress.js). Another board of the same name is the other process: its own
// memory, the same Redis.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { Collection } from 'discord.js';
import { miniRedis } from './fixtures/mini-redis.js';

const redis = await miniRedis();
Object.assign(process.env, { REDIS_HOST: '127.0.0.1', REDIS_PORT: String(redis.port), REDIS_USERNAME: '', REDIS_PASSWORD: '' });
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { jobBoard, STOPPED } = await import('../core/job-progress.js');
const autoroles = await import('../core/autoroles.js');
const audits = await import('../core/activity-audit.js');
const moves = await import('../core/server-transfer-manager.js');
const analyzer = await import('../core/guild-analyzer.js');
const inactivity = await import('../core/inactivity-prune.js');
const joins = await import('../core/join-history.js');
const decks = await import('../core/cah-deck-importer.js');
const { default: auditRoutes } = await import('../dashboard/routes/api/features/activity-audit.js');
const { default: moveRoutes } = await import('../dashboard/routes/api/features/server-transfer.js');

const ROLE = '400000000000000001';
let G = '100000000000000000';
const nextServer = () => { G = String(BigInt(G) + 1n); };   // every test has a server of its own, so no job of another is seen
const until = async (check, what) => { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`never happened: ${what}`); };

// ── the database: the rows these jobs keep their place in ──
let auto, audit, move, scan, log;
const run = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    log.push(text);
    const table = text.match(/(?:from|update|into) (\w+)/i)?.[1];
    if (/^select/i.test(text)) {
        if (table === 'autoroles_config') return [[auto]];
        if (table === 'server_transfers') return [move ? [{ ...move }] : []];
        if (table === 'activity_audits') return [audit && !text.includes("status = 'complete'") ? [{ ...audit }] : []];
        if (table === 'guild_scans') return [scan ? [{ ...scan }] : []];
        if (table === 'guild_scan_channels') return [[{ channel_id: 'c1', oldest_id: null, messages_scanned: 0 }]];
        return [[]];
    }
    const row = { autoroles_config: auto, server_transfers: move, guild_scans: scan }[table];
    if (row && /^update/i.test(text)) {
        const column = table === 'autoroles_config' ? 'backfill_status' : 'status';
        if ((text.includes(`${column} = 'running'`) && /WHERE.*= 'running'/.test(text) && row[column] !== 'running')
            || (text.includes("status <> 'aborted'") && row.status === 'aborted')) return [{ affectedRows: 0 }];
        const fixed = text.match(new RegExp(`SET ${column} = '(\\w+)'`))?.[1];
        if (fixed) row[column] = fixed;
        else if (table === 'autoroles_config' && text.includes('backfill_status = ?')) [row.backfill_status, row.backfill_note] = params.slice(6, 8);
        else if (table !== 'autoroles_config' && text.includes('SET status = ?')) { row.status = params[0]; row.progress = params[1]; }
    }
    if (/^insert into server_transfers/i.test(text)) move = { id: 7, guild_id: params[0], status: 'pending', progress: params[4] };
    return [{ affectedRows: 1, insertId: 7 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => {
    nextServer();
    auto = { guild_id: G, is_enabled: 1, roles_to_assign: JSON.stringify([ROLE]), backfill_status: null };
    audit = move = scan = null; log = [];
    pool.execute = run; pool.query = run;
});

const app = express().use(express.json());
app.use((req, _res, next) => { req.botClient = { rest: { get: async () => [] } }; req.user = { id: '300000000000000001' }; next(); });
app.use('/api/guilds/:guildId/activity-audit', auditRoutes);
app.use('/api/guilds/:guildId/transfer', moveRoutes);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ask = async (method, path) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
    return [r.status, await r.json()];
};
after(async () => { server.close(); redis.close(); pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

/** The other process dies in the middle: nothing renews its lock, which runs out 20 seconds later. */
const die = (board, kind) => { board._reset(); redis.expire(`cf:job:${kind}:${G}:lock`); };

// ── auto roles: "Give to existing members" ──
const memberPage = (from, n) => new Collection(Array.from({ length: n }, (_, i) => {
    const id = String(500000000000000000n + BigInt(from + i));
    return [id, { id, user: { bot: false }, pending: false, guild: server1, roles: { cache: new Map([[ROLE, {}]]) } }];   // has the role already
}));
const server1 = { memberCount: 150, ownerId: '300000000000000009', roles: { cache: new Map([[ROLE, { id: ROLE, editable: true }]]) }, members: { me: { permissions: { has: () => true } } } };
const guildFor = (list) => { server1.id = G; server1.members.list = list; global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, server1]]) } }) }; return server1; };

test('auto roles: a run of the other process shows its progress, and neither a click nor a starting bot begins a second one', async () => {
    const other = jobBoard('autorole-backfill');
    await other.start(G, { counts: { scanned: 7, given: 2, skipped: 5, failed: 0 }, total: 40, cursor: '1' });
    auto.backfill_status = 'running';
    const guild = guildFor(async () => assert.fail('a second run read the member list'));
    const seen = await autoroles.getBackfillStatus(G);
    assert.deepEqual([seen.running, seen.interrupted, seen.scanned, seen.given, seen.total], [true, false, 7, 2, 40]);
    await assert.rejects(autoroles.startBackfill(guild), /Already running/);
    assert.equal(await autoroles.resumeBackfills(), 0);
    assert.equal(auto.backfill_status, 'running', 'the run that is on is not marked as failed');
    die(other, 'autorole-backfill');
    const cut = await autoroles.getBackfillStatus(G);
    assert.deepEqual([cut.running, cut.interrupted], [false, true], 'after a restart it can be resumed');
});

test('auto roles: Stop on the other process ends the run here, and what it did stays counted', async () => {
    let open; const gate = new Promise((r) => { open = r; });
    let pages = 0;
    const guild = guildFor(async () => { pages++; if (pages === 2) await gate; return memberPage(pages * 100, 100); });
    const started = await autoroles.startBackfill(guild, { startedBy: null });
    assert.equal(started.running, true);
    await until(() => pages === 2, 'the second page is read');
    auto.backfill_status = 'cancelled';   // what cancelBackfill writes, on any process
    open();
    await until(async () => !(await autoroles.getBackfillStatus(G)).running, 'the run ends');
    assert.deepEqual([pages, auto.backfill_status, auto.backfill_note], [2, 'cancelled', 'Stopped.']);
    auto.backfill_status = 'running';
    assert.equal(await autoroles.cancelBackfill(G), true);
    assert.equal(auto.backfill_status, 'cancelled');
});

// ── activity audit ──
test('activity audit: progress and outcome are the same whichever process answers, and a second one is refused', async () => {
    const other = jobBoard('activity-audit');
    const job = await other.start(G, { done: 3, total: 10, name: 'general' });
    audit = { audit_id: 4, window_days: 90, status: 'running', started_at: new Date(0) };
    const [, on] = await ask('GET', '/activity-audit/status');
    assert.deepEqual([on.running.done, on.running.total, on.running.finished], [3, 10, undefined]);
    assert.equal((await ask('GET', '/activity-audit/'))[1].audits[0].status, 'running');
    assert.equal((await ask('POST', '/activity-audit/run'))[0], 409);
    assert.ok(!log.some((sql) => sql.startsWith('INSERT INTO activity_audits')));
    job.auditId = 4;
    await other.finish(G, job);
    const [, done] = await ask('GET', '/activity-audit/status');
    assert.deepEqual([done.running.finished, done.running.auditId], [true, 4]);
    await other.start(G, { done: 1, total: 10 });
    die(other, 'activity-audit');
    assert.equal((await ask('GET', '/activity-audit/status'))[1].running.error, STOPPED);
    assert.equal((await ask('GET', '/activity-audit/'))[1].audits[0].status, 'interrupted');
    const again = await audits.startAudit({ rest: { get: async () => [] } }, G, { days: 7 });
    assert.ok(again, 'a new one can start');
    assert.equal(await audits.startAudit({}, G), null, 'but not two');
    await again.result;
    assert.equal((await audits.auditProgress(G)).finished, true);
});

// ── moving a server to another bot ──
test('server move: seen and refused from the other process, and a move that was cut off is not shown as going on forever', async () => {
    const other = jobBoard('server-move');
    await other.start(G, { step: 'Transferring content...', items: { polls: { total: 2, done: 1 } }, errors: [] });
    const [, on] = await ask('GET', '/transfer/status');
    assert.deepEqual([on.active, on.step, on.items.polls.done], [true, 'Transferring content...', 1]);
    global.botManager = { clients: new Map(), getDefaultClient: () => ({ user: { id: 'from' }, guilds: { cache: new Map() } }) };
    assert.match((await moves.startTransfer(G, 'to', 'someone')).error, /already in progress/);
    die(other, 'server-move');
    move = { id: 7, status: 'transferring', progress: JSON.stringify({ step: 'Transferring content...', items: {} }) };
    const [, cut] = await ask('GET', '/transfer/status');
    assert.deepEqual([cut.active, cut.transfer.progress.step], [false, 'failed']);
    assert.match(cut.transfer.progress.error, /restarted during the move/);
});

test('server move: Abort on the other process stops it before anything is moved', async () => {
    const guild = { id: G };
    global.botManager = { clients: new Map([['to', { user: { id: 'to' }, guilds: { cache: new Map([[G, guild]]) } }]]), getDefaultClient: () => ({ user: { id: 'from' }, guilds: { cache: new Map() } }) };
    const slow = pool.execute;
    pool.execute = async (sql, params) => {
        const out = await slow(sql, params);
        if (String(params?.[1]).includes('Positioning bot roles')) assert.equal(await moves.abortTransfer(G), true);
        return out;
    };
    assert.equal((await moves.startTransfer(G, 'to', 'someone')).status, 'started');
    await until(async () => !await moves.getActiveTransfer(G), 'the move ends');
    assert.equal(move.status, 'aborted');
    assert.equal(JSON.parse(move.progress).step, 'aborted');
    assert.ok(!log.some((sql) => sql.includes('FROM reaction_role_panels')), 'no panel was touched');
});

// ── the server scan under "Replace other bots" ──
test('server scan: running elsewhere it is neither started nor resumed here, and Cancel on the other process stops it', async () => {
    const other = jobBoard('server-scan');
    const job = await other.start(G);
    scan = { id: 7, guild_id: G, status: 'running', depth: 'quick' };
    const guild = { id: G, name: 'Test', channels: { cache: new Map() }, members: { me: {} } };
    assert.equal(await analyzer.scanRunning(G), true);
    await assert.rejects(analyzer.startScan(guild), /already running/);
    await assert.rejects(analyzer.resumeScan(guild, 7), /already running/);
    await other.finish(G, job);
    let pages = 0;
    const messages = { fetch: async () => {
        if (++pages === 3) assert.equal(await analyzer.cancelScan(G), true);
        return new Collection(Array.from({ length: 100 }, (_, i) => [`${pages}-${i}`, { id: `${pages}-${i}`, author: { bot: false }, createdTimestamp: Date.now() }]));
    } };
    guild.channels.cache.set('c1', { id: 'c1', name: 'general', messages });
    await analyzer.resumeScan(guild, 7);
    await until(async () => !await analyzer.scanRunning(G), 'the scan ends');
    assert.equal(analyzer.isScanning(G), false);
    assert.deepEqual([pages, scan.status], [3, 'cancelled']);
});

test('the inactivity sweep, the count of past joins and the deck discovery run once at a time across processes', async () => {
    await jobBoard('inactivity-sweep').start(G);
    assert.equal(await inactivity.sweepGuild({ id: G }), null);
    await jobBoard('join-history').start(G);
    assert.equal(await joins.isBackfilling(G), true);
    assert.deepEqual(await joins.backfillGuild({ id: G }), { alreadyRunning: true });
    assert.deepEqual(log, [], 'none of them touched the database');
    await jobBoard('cah-discovery').start('bot', { phase: 'persisting', discovered: 12 });
    assert.equal((await decks.getDiscoveryStatus()).discovered, 12);
    const second = await decks.startDiscoveryAndImport();
    assert.deepEqual([second.ok, second.reason, second.status.phase], [false, 'already_running', 'persisting']);
});

test('none of these jobs keeps its own list of what is running', () => {
    for (const [file, kind] of [['core/autoroles.js', 'autorole-backfill'], ['core/activity-audit.js', 'activity-audit'], ['core/server-transfer-manager.js', 'server-move'],
        ['core/guild-analyzer.js', 'server-scan'], ['core/inactivity-prune.js', 'inactivity-sweep'],
        ['core/join-history.js', 'join-history'], ['core/cah-deck-importer.js', 'cah-discovery']]) {
        const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
        assert.ok(src.includes(`jobBoard('${kind}')`), file);
        assert.doesNotMatch(src, /const (jobs|activeTransfers|backfilling) = new (Map|Set)\(/, file);
    }
});
