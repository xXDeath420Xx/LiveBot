// core/bot-workers.js + the worker wiring (reliability phase 2): which process runs which custom bot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { assignedWorker, workerCount, workerPort, workerEndpointSpec, thisWorkerId } from '../core/bot-workers.js';

test('no workers configured: every custom bot stays in the bot process', () => {
    assert.equal(workerCount({}), 0);
    assert.equal(assignedWorker('123', {}), null);
    assert.equal(assignedWorker('123', { CF_BOT_WORKERS: '0' }), null);
    assert.equal(assignedWorker('123', { CF_BOT_WORKERS: 'x' }), null);
    assert.equal(workerEndpointSpec({}), '');
});

test('assignment is a stable hash, spread over the workers, and the allow-list moves only the named bots', () => {
    const env = { CF_BOT_WORKERS: '2' };
    const ids = Array.from({ length: 200 }, (_, i) => String(1300000000000000000n + BigInt(i) * 7919n));
    const a = ids.map((id) => assignedWorker(id, env));
    assert.deepEqual(a, ids.map((id) => assignedWorker(id, env)), 'stable');
    const zeros = a.filter((x) => x === 0).length;
    assert.ok(zeros > 60 && zeros < 140, `spread: ${zeros}/200 on worker 0`);
    assert.ok(a.every((x) => x === 0 || x === 1));
    const some = { CF_BOT_WORKERS: '2', CF_BOT_WORKER_BOTS: `${ids[0]}, ${ids[1]}` };
    assert.notEqual(assignedWorker(ids[0], some), null);
    assert.equal(assignedWorker(ids[5], some), null);
});

test('ports and endpoints: main 3041, worker i 3042+i, staging +10000; instance id from CF_WORKER_ID', () => {
    assert.equal(workerPort(0, {}), 3042);
    assert.equal(workerPort(1, { CF_STAGING: '1' }), 13043);
    assert.equal(workerEndpointSpec({ CF_BOT_WORKERS: '2' }), 'w0=127.0.0.1:3042,w1=127.0.0.1:3043');
    assert.equal(thisWorkerId({ CF_WORKER_ID: '1' }), 1);
    assert.equal(thisWorkerId({ NODE_APP_INSTANCE: '1' }), 1);
    assert.equal(thisWorkerId({}), 0);
    // pm2's per-instance NODE_APP_INSTANCE wins over CF_WORKER_ID (a restart with --update-env reset that one to 0)
    assert.equal(thisWorkerId({ NODE_APP_INSTANCE: '1', CF_WORKER_ID: '0' }), 1);
});

test('index.js: the bot process skips worker bots and reaches them over their bridges; the worker runs only its own', () => {
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(src, /const w = assignedWorker\(botConfig\.bot_id\);\n      if \(w !== null\) \{ inWorkers\+\+; perWorker\[`w\$\{w\}`\] = \(perWorker\[`w\$\{w\}`\] \|\| 0\) \+ 1; continue; \}/);
    assert.match(src, /attachRemoteBridges\(workerEndpointSpec\(\), 'bot-process', \{ keepMembers: true \}\)/);
    assert.match(src, /if \(processRole\(\) === 'worker'\) \{/);
    assert.match(src, /const mine = rows\.filter\(\(r\) => assignedWorker\(r\.bot_id\) === id\);/);
    assert.match(src, /process\.env\.CF_BOT_LEASE_STRICT = '1';/);
});

test('bot-manager: remote clients are looked up but never looped over as local ones', () => {
    const src = fs.readFileSync(new URL('../core/bot-manager.js', import.meta.url), 'utf8');
    assert.match(src, /this\.remoteClients = new Map\(\);/);
    assert.match(src, /if \(botId && this\.remoteClients\.has\(botId\)\) \{/);
    assert.match(src, /allClientEntries\(\) \{/);
    assert.match(src, /supervisor = createSupervisor\(\{ relogin: \(id\) => this\.reloginCustomBot\(id\), clients: \(\) => this\.clients,/, 'the supervisor only watches this process');
});

test('ecosystem: cf-bots is a fork-mode app of index.js with the worker role and one id per instance', async () => {
    const { createRequire } = await import('node:module');
    const eco = createRequire(import.meta.url)('../ecosystem.config.cjs');
    const w = eco.apps.find((a) => a.name === 'cf-bots');
    assert.ok(w);
    assert.equal(w.script, 'index.js');
    assert.equal(w.exec_mode, 'fork');
    assert.equal(w.increment_var, 'CF_WORKER_ID');
    assert.equal(w.env.CF_PROCESS_ROLE, 'worker');
    const d = eco.apps.find((a) => a.name === 'cf-dashboard');
    assert.equal(d.exec_mode, 'cluster');
    assert.equal(d.env.CF_PROCESS_ROLE, 'dashboard');
});
