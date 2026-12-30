// Reliability phase 3: which process runs each loop over the bot clients once custom bots live in workers
// (core/bot-loop-routing.js), the ownership helpers (core/bot-workers.js) and the lookups that include remote bots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { LOOP_ROUTING, routeOf } from '../core/bot-loop-routing.js';
import { processOwnsBot, processOwnsGuild, ownedGuildPredicate, assignedWorker } from '../core/bot-workers.js';
import { servedByAnotherClient, pollsGuild } from '../core/guild-presence-logic.js';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function walk(dir, out = []) {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel, out); } else if (e.name.endsWith('.js')) out.push(rel);
    }
    return out;
}
const LOOP = /botManager\??\.(clients\b|getAllClients\(|allClientEntries|allClientValues)|bm\??\.clients\b/;
const EXEMPT = new Set(['core/bot-manager.js', 'core/bot-loop-routing.js']);

test('every loop over the bot clients in jobs/, core/ and utils/ has a routing decision', () => {
    const files = [...walk('jobs'), ...walk('core'), ...walk('utils')]
        .filter((f) => !EXEMPT.has(f) && !f.startsWith('core/bot-bridge/'))
        .filter((f) => LOOP.test(read(f)));
    const missing = files.filter((f) => !LOOP_ROUTING[f]);
    assert.deepEqual(missing, [], `classify these in core/bot-loop-routing.js: ${missing.join(', ')}`);
    assert.ok(files.length >= 40, `found ${files.length} files with loops`);
    for (const [f, [where]] of Object.entries(LOOP_ROUTING)) {
        assert.ok(['bridge', 'worker', 'local'].includes(where), f);
        assert.ok(fs.existsSync(path.join(ROOT, f)), `${f} exists`);
    }
});

test('bridge loops reach bots in other processes (allClientEntries/allClientValues/getClient/getClientForGuild)', () => {
    for (const [f, [where]] of Object.entries(LOOP_ROUTING)) {
        if (where !== 'bridge') continue;
        const src = read(f);
        assert.match(src, /allClientEntries|allClientValues|getClient\(|getClientForGuild|getDefaultClient/, `${f} resolves bots in other processes`);
        // a bare iteration of the local clients for a guild/bot lookup would miss moved bots
        assert.doesNotMatch(src, /for \(const \[[^\]]*\] of global\.botManager\.clients(\.entries\(\))?\)/, `${f} still loops over local clients only`);
    }
});

test('worker routing: index.js startWorker runs only the session-bound loops, never the bridge ones', () => {
    const src = read('index.js');
    const w = src.slice(src.indexOf('async function startWorker()'), src.indexOf('async function start()'));
    for (const fn of ['initReminderScheduler', 'startPollScheduler', 'startGiveawayScheduler', 'startStatDisplayScheduler', 'startGamePatchScheduler', 'initMusicSystem(local[0], { worker: true })', 'startVoiceCampReconciler', 'startGuildShortcuts', 'startSpawnEngine', 'rehydrateWordGames', 'retryBlockedDeployments', 'buildIndex']) {
        assert.ok(w.includes(fn), `worker starts ${fn}`);
    }
    for (const fn of ['startTwitchScheduleScheduler', 'startFreeGamesScheduler', 'startSteamWatchScheduler', 'startAutoMemeScheduler', 'startTikTokVideoChecker', 'startSocialFeedScheduler', 'startStreamCheckScheduler', 'placeholder']) {
        assert.ok(!w.includes(fn), `worker must not start ${fn} (it runs once, in the bot process)`);
    }
    assert.match(src, /attachRemoteBridges\(workerEndpointSpec\(\), 'bot-process', \{ keepMembers: true \}\)/);
    assert.match(src, /async function initMusicSystem\(client, \{ worker = false \} = \{\}\)/);
    assert.match(src, /await initMusicSystem\(client\);\n  await startSchedulersAndDashboard\(client\);/);
});

test('processOwnsBot / processOwnsGuild / ownedGuildPredicate: one owner per bot', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => String(1400000000000000000n + BigInt(i) * 104729n));
    const env = { CF_BOT_WORKERS: '2' };
    const w0 = ids.find((id) => assignedWorker(id, env) === 0);
    const w1 = ids.find((id) => assignedWorker(id, env) === 1);
    // no workers: the bot process owns everything, a worker nothing
    assert.equal(processOwnsBot(w0, {}), true);
    assert.equal(processOwnsBot(null, { CF_PROCESS_ROLE: 'worker' }), false);
    // workers on
    assert.equal(processOwnsBot(null, env), true, 'main bot: bot process');
    assert.equal(processOwnsBot('default', env), true);
    assert.equal(processOwnsBot(w0, env), false);
    assert.equal(processOwnsBot(w0, { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '0' }), true);
    assert.equal(processOwnsBot(w0, { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '1' }), false);
    assert.equal(processOwnsBot(w1, { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '1' }), true);
    assert.equal(processOwnsBot(null, { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '0' }), false, 'a worker never owns the main bot');
    // the allow-list keeps unnamed bots in the bot process
    const some = { CF_BOT_WORKERS: '2', CF_BOT_WORKER_BOTS: w1 };
    assert.equal(processOwnsBot(w0, some), true);
    assert.equal(processOwnsBot(w1, some), false);
    // from the mapping table
    let queries = 0;
    const db = { query: async () => { queries++; return [[{ guild_id: 'g0', bot_id: w0 }, { guild_id: 'g1', bot_id: w1 }]]; } };
    const inMain = await ownedGuildPredicate({ db, env });
    assert.deepEqual(['g0', 'g1', 'gMain'].map(inMain), [false, false, true]);
    const inW1 = await ownedGuildPredicate({ db, env: { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '1' } });
    assert.deepEqual(['g0', 'g1', 'gMain'].map(inW1), [false, true, false]);
    queries = 0;
    const noWorkers = await ownedGuildPredicate({ db, env: {} });
    assert.equal(noWorkers('anything'), true);
    assert.equal(queries, 0, 'no query without workers');
    // from a live mapping
    const bm = { guildBotMapping: new Map([['g0', w0]]) };
    assert.equal(processOwnsGuild('g0', bm, env), false);
    assert.equal(processOwnsGuild('g0', bm, { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: '0' }), true);
    assert.equal(processOwnsGuild('gMain', bm, env), true);
});

function fakeClient({ botId, guilds = [], remote = false, isDefaultBot = false }) {
    const cache = new Map(guilds.map((g) => [g, { id: g }]));
    return { botId, isDefaultBot, isRemote: remote, isReady: () => true, guilds: { cache } };
}

test('BotManager: allClientValues and getLocalClientForGuild (a REST-only remote client cannot join voice)', async () => {
    process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // utils/encryption.js needs one at import
    const { default: bm } = await import('../core/bot-manager.js');
    const saved = { clients: new Map(bm.clients), remote: new Map(bm.remoteClients), mapping: new Map(bm.guildBotMapping) };
    try {
        bm.clients.clear(); bm.remoteClients.clear(); bm.guildBotMapping.clear();
        const main = fakeClient({ botId: bm.defaultBotId, guilds: ['gMain'], isDefaultBot: true });
        const moved = fakeClient({ botId: 'B1', guilds: ['gMoved'], remote: true });
        bm.clients.set(bm.defaultBotId, main);
        bm.remoteClients.set('B1', moved);
        bm.guildBotMapping.set('gMoved', 'B1');
        assert.deepEqual(bm.allClientValues(), [main, moved]);
        assert.equal(bm.getClientForGuild('gMoved'), moved, 'posting goes through the REST client');
        assert.equal(bm.getLocalClientForGuild('gMoved'), null, 'voice does not');
        assert.equal(bm.getLocalClientForGuild('gMain'), main);
        assert.equal(bm.getClient('B1'), moved);
        // the guild-presence rule counts the moved bot as "another bot in the guild"
        assert.equal(servedByAnotherClient(bm, 'gMoved', main), true);
        assert.equal(pollsGuild(moved, 'gMoved', bm), true);
        assert.equal(pollsGuild(main, 'gMoved', bm), false);
    } finally {
        bm.clients.clear(); bm.remoteClients.clear(); bm.guildBotMapping.clear();
        for (const [k, v] of saved.clients) bm.clients.set(k, v);
        for (const [k, v] of saved.remote) bm.remoteClients.set(k, v);
        for (const [k, v] of saved.mapping) bm.guildBotMapping.set(k, v);
    }
});

test('feeds: the X feed client for a moved guild is its REST client in the bot process', async () => {
    const { feedClientFor } = await import('../core/twitter-feed.js');
    const main = fakeClient({ botId: 'default', guilds: ['gMain'], isDefaultBot: true });
    const moved = fakeClient({ botId: 'B1', guilds: ['gMoved'], remote: true });
    const bm = {
        clients: new Map([['default', main]]),
        allClientValues: () => [main, moved],
        getClientForGuild: (g) => (g === 'gMoved' ? moved : main),
    };
    assert.equal(feedClientFor('gMoved', bm), moved);
    assert.equal(feedClientFor('gMain', bm), main);
});

test('music in a worker: no go-librespot session there; the player keeps the same pipeline', () => {
    const spot = read('core/spotify-connect-manager.js');
    assert.match(spot, /const IN_WORKER = String\(process\.env\.CF_PROCESS_ROLE \|\| ''\) === 'worker';/);
    assert.match(spot, /if \(!IN_WORKER\) registerSession\('owner', 3678,/);
    assert.match(spot, /export async function getSessionForUser\(userId\) \{\n  if \(IN_WORKER\) return null;/);
    const idx = read('index.js');
    const music = idx.slice(idx.indexOf('async function initMusicSystem'), idx.indexOf('async function startSchedulersAndDashboard'));
    assert.match(music, /new Player\(client, \{/, 'one Player constructor, used by both roles');
    assert.match(music, /if \(!ownsGuild\(panelData\.guild_id\)\) continue;/);
    assert.match(music, /if \(!worker\) await joinCampChannels\(client, player\);/);
    const camp = read('core/voice-camp-manager.js');
    assert.match(camp, /bm\.getLocalClientForGuild\(guildId\)/);
    assert.match(read('core/music-queue-persistence.js'), /if \(!owns\(row\.guild_id\)\) continue;/);
    assert.match(read('core/voice-recorder.js'), /if \(!owns\(row\.guild_id\)\) continue;/);
    assert.match(read('core/voice-transcription-manager.js'), /const mine = open\.filter\(\(r\) => owns\(r\.guild_id\)\)/);
    assert.match(read('core/catbot/spawn-manager.js'), /if \(owns\(r\.guild_id\)\) catChannelIds\.add\(r\.channel_id\);/);
});

test('voice camp: a guild whose bot is a REST client here is skipped, never joined with another bot', async () => {
    const { rejoinCamp } = await import('../core/voice-camp-manager.js');
    const saved = global.botManager;
    const calls = [];
    try {
        const moved = fakeClient({ botId: 'B1', guilds: ['gMoved'], remote: true });
        global.botManager = { getLocalClientForGuild: () => null, getClientForGuild: () => moved };
        const player = { nodes: { get: () => { calls.push('get'); }, create: () => { calls.push('create'); } } };
        await rejoinCamp({ fallback: true }, player, 'gMoved');
        assert.deepEqual(calls, [], 'no queue for a guild whose session is in another process, not even with the fallback client');
    } finally { global.botManager = saved; }
});

test('the bot process keeps full member lists of moved guilds (keepMembers) and never evicts them', () => {
    const src = read('core/bot-bridge/consumer.js');
    assert.match(src, /keepMembers = false,/);
    assert.match(src, /if \(keepMembers\) for \(const gid of \[\.\.\.c\.guilds\.cache\.keys\(\)\]\) await loadGuild\(b\.key, gid, \{ members: true \}\);/);
    assert.match(src, /if \(keepMembers\) return;/);
});

test('routeOf', () => {
    assert.deepEqual(routeOf('jobs/poll-scheduler.js').where, 'worker');
    assert.equal(routeOf('jobs/stream-check-scheduler.js').where, 'bridge');
    assert.equal(routeOf('nope.js'), null);
});

test('staging workers: children of the staging bot only with CF_STAGING=1 + CF_STAGING_WORKER_CHILDREN=1, restarted on exit', async () => {
    const { stagingWorkersWanted, startStagingWorkers } = await import('../core/staging-workers.js');
    const base = { CF_STAGING: '1', CF_STAGING_WORKER_CHILDREN: '1', CF_BOT_WORKERS: '2' };
    assert.equal(stagingWorkersWanted(base), true);
    assert.equal(stagingWorkersWanted({ ...base, CF_STAGING: '0' }), false, 'never in production');
    assert.equal(stagingWorkersWanted({ ...base, CF_PROCESS_ROLE: 'worker' }), false, 'a worker does not fork workers');
    assert.equal(stagingWorkersWanted({ ...base, CF_BOT_WORKERS: '0' }), false);
    const { EventEmitter } = await import('node:events');
    const os = await import('node:os');
    const spawned = [];
    const spawnImpl = (_bin, _args, opts) => { const c = new EventEmitter(); c.pid = 1000 + spawned.length; c.kill = () => c.emit('exit', null, 'SIGTERM'); spawned.push({ c, env: opts.env }); return c; };
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-stgw-'));
    const quiet = { info() {}, warn() {} };
    const sw = startStagingWorkers({ env: base, cwd, spawnImpl, log: quiet });
    try {
        assert.equal(spawned.length, 2);
        assert.deepEqual(spawned.map((s) => [s.env.CF_PROCESS_ROLE, s.env.CF_WORKER_ID, s.env.CF_STAGING_WORKER_CHILDREN]), [['worker', '0', '0'], ['worker', '1', '0']]);
        spawned[0].c.emit('exit', null, 'SIGKILL');               // the kill test
        await new Promise((r) => setTimeout(r, 1200));
        assert.equal(spawned.length, 3, 'worker 0 started again');
        assert.equal(spawned[2].env.CF_WORKER_ID, '0');
        let killed = null;
        spawned[1].c.kill = (sig) => { killed = sig; };
        fs.writeFileSync(path.join(cwd, 'logs', 'workers', 'kill-worker-1'), '');   // the staging kill-test hook
        await new Promise((r) => setTimeout(r, 1300));
        assert.equal(killed, 'SIGKILL');
        assert.equal(fs.existsSync(path.join(cwd, 'logs', 'workers', 'kill-worker-1')), false);
    } finally { sw.stop(); fs.rmSync(cwd, { recursive: true, force: true }); }
    assert.equal(processOwnsBot('123', { CF_BOT_WORKERS: '2', CF_PROCESS_ROLE: 'worker', CF_OFFLINE_MODE: '1' }), false, 'an offline worker owns nothing');
});

test('moving a bot between processes: startup waits for a lease the other side still holds; deploy.sh orders the restarts', () => {
    const src = read('index.js');
    assert.match(src, /async function addCustomBotWhenFree\(cfg, \{ tries = 60, waitMs = 5000 \} = \{\}\)/);
    assert.match(src, /if \(!\/session held by\/i\.test\(err\.message\) \|\| i >= tries\) throw err;/);
    assert.equal((src.match(/= await addCustomBotWhenFree\(/g) || []).length, 2, 'bot process and worker');
    const d = read('scripts/deploy.sh');
    const apply = d.slice(d.indexOf('apply_apps() {'), d.indexOf('wait_edge() {'));
    assert.ok(apply.indexOf('pm2c restart $plain') < apply.indexOf('--only cf-bots'), 'workers turned on restart after the bot');
    assert.ok(apply.indexOf('pm2c delete cf-bots') < apply.indexOf('pm2c restart $plain'), 'workers turned off go before the bot');
});

test('CF_BOT_WORKER_BOTS=rollout:N moves the bots of the first N rollout steps', async () => {
    const { inRollout, assignedWorker: aw } = await import('../core/bot-workers.js');
    const { ROLLOUT } = await import('../core/bot-loop-routing.js');
    const s1 = '100000000000000011', s2 = '100000000000000012', busy = '100000000000000013', quiet = '100000000000000014';
    const steps = [{ step: 1, bots: [s1] }, { step: 2, bots: [s2] }, { step: 3, allExcept: [busy] }, { step: 4, all: true }];
    assert.equal(inRollout(s1, 1, steps), true);
    assert.equal(inRollout(s2, 1, steps), false);
    assert.equal(inRollout(s2, 2, steps), true);
    assert.equal(inRollout(quiet, 2, steps), false);
    assert.equal(inRollout(quiet, 3, steps), true);
    assert.equal(inRollout(busy, 3, steps), false, 'the owner\'s busiest bots wait for step 4');
    assert.equal(inRollout(busy, 4, steps), true);
    assert.equal(inRollout(s1, 0, steps), false);
    assert.deepEqual(ROLLOUT.map((s) => s.step), [1, 2, 3, 4]);
    // Which bots they are stands in config/private, which a public copy does not have: there steps 1 and 2 move nobody.
    for (const [i, step] of [0, 1].entries()) for (const id of ROLLOUT[step].bots) {
        assert.equal(aw(id, { CF_BOT_WORKERS: '2', CF_BOT_WORKER_BOTS: `rollout:${step + 1}` }), i, `step ${step + 1} bots hash to worker ${i}`);
        if (step) assert.equal(aw(id, { CF_BOT_WORKERS: '2', CF_BOT_WORKER_BOTS: 'rollout:1' }), null);
    }
});

test('/api/health reports custom bots per worker (workerBots), for the rollout watch', () => {
    assert.match(read('dashboard/routes/health.js'), /workerBots: \(\(\) => \{ const o = \{\}; for \(const c of botManager\?\.remoteClients\?\.values\?\.\(\) \|\| \[\]\)/);
});
