// Correlation ids (core/correlation.js): one id per request, on every log line, carried across the bot bridge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const { newCorrelationId, acceptCorrelationId, getCorrelationId, runWithCorrelation, runWithoutCorrelation, correlationMiddleware, correlationHeaders, CID_HEADER } = await import('../core/correlation.js');
const { startBridge } = await import('../core/bot-bridge/server.js');
const { attachBridgeConsumer, parseEndpoints } = await import('../core/bot-bridge/consumer.js');

/**
 * Run a snippet in a child process with the production log format and return its stdout. (Patching this process's
 * stdout would swallow the test runner's own reports, which travel over the same stream.)
 */
function logLines(body) {
    const code = `const { runWithCorrelation } = await import(${JSON.stringify(new URL('../core/correlation.js', import.meta.url).href)});
const { default: logger } = await import(${JSON.stringify(new URL('../utils/logger.js', import.meta.url).href)});
${body}
await new Promise(r => setTimeout(r, 50));
process.exit(0);`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        env: { ...process.env, LOG_ROTATION: 'false', NODE_ENV: 'production', LOG_JSON: 'false' }, encoding: 'utf8', timeout: 30_000,
    });
    return String(r.stdout || '');
}

test('ids are short, unique and validated', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newCorrelationId()));
    assert.equal(ids.size, 2000);
    for (const id of [...ids].slice(0, 5)) assert.match(id, /^[0-9a-z]{13}$/);
    assert.equal(acceptCorrelationId('abc-123_x'), 'abc-123_x');
    assert.equal(acceptCorrelationId(['k3m9qz4x1a2f0']), 'k3m9qz4x1a2f0');
    for (const bad of [null, '', 'a', 'has space', 'x'.repeat(65), 'semi;colon', '"quote']) assert.equal(acceptCorrelationId(bad), null);
});

test('the id follows async work and does not leak out of its context', async () => {
    assert.equal(getCorrelationId(), undefined);
    const seen = await runWithCorrelation('outer-id-1', async () => {
        await new Promise(r => setTimeout(r, 5));
        const inner = await Promise.all([1, 2].map(async () => { await null; return getCorrelationId(); }));
        return { here: getCorrelationId(), inner, headers: correlationHeaders(), out: runWithoutCorrelation(() => getCorrelationId()) };
    });
    assert.deepEqual(seen, { here: 'outer-id-1', inner: ['outer-id-1', 'outer-id-1'], headers: { [CID_HEADER]: 'outer-id-1' }, out: undefined });
    assert.equal(getCorrelationId(), undefined);
    assert.deepEqual(correlationHeaders(), {});
});

test('a new event never inherits the id of the context that created its source', () => {
    const ids = runWithCorrelation('dashboard-req1', () => [runWithCorrelation(null, () => getCorrelationId()), getCorrelationId()]);
    assert.notEqual(ids[0], 'dashboard-req1');
    assert.equal(ids[1], 'dashboard-req1');
});

test('logger: lines inside a request carry cid as a field; the message text is unchanged; outside: no field', () => {
    const out = logLines(`runWithCorrelation('trace-test-42', () => { logger.info('[Probe] hello there', { a: 1 }); logger.warn('[Probe] no meta'); });
logger.info('[Probe] outside');
runWithCorrelation('ctx-id-0001', () => logger.info('[Probe] own', { cid: 'given-id-01' }));`);
    const lines = out.split(/\r?\n/).filter(l => l.includes('[Probe]'));
    assert.equal(lines.length, 4, out);
    assert.match(lines[0], /\[INFO\] \[Probe\] hello there \| Context: \{"a":1,"cid":"trace-test-42"\}$/);
    assert.match(lines[1], /\[WARN\] \[Probe\] no meta \| Context: \{"cid":"trace-test-42"\}$/);
    assert.match(lines[2], /\[INFO\] \[Probe\] outside$/, 'outside a request: the line is exactly as before');
    assert.match(lines[3], /"cid":"given-id-01"/, 'an explicit cid in the meta wins');
});

test('express middleware: takes X-CF-Cid or X-Correlation-Id, else makes one, and answers with X-CF-Cid', async () => {
    const mw = correlationMiddleware();
    const run = (headers) => new Promise((resolve) => {
        const set = {};
        mw({ headers }, { headersSent: false, setHeader: (k, v) => { set[k] = v; } }, () => resolve({ inside: getCorrelationId(), set }));
    });
    assert.deepEqual(await run({ 'x-cf-cid': 'edge-given-01' }), { inside: 'edge-given-01', set: { 'X-CF-Cid': 'edge-given-01' } });
    assert.equal((await run({ 'x-correlation-id': 'legacy-id-1' })).inside, 'legacy-id-1');
    const made = await run({ 'x-cf-cid': 'bad id with spaces' });
    assert.match(made.inside, /^[0-9a-z]{13}$/);
    assert.equal(made.set['X-CF-Cid'], made.inside);
});

test('bot bridge: the dashboard request id reaches the owner process and both sides log it', async () => {
    const ownerSeen = [];
    const ownerLog = { info: (m) => ownerSeen.push([m, getCorrelationId()]), warn: (m) => ownerSeen.push([m, getCorrelationId()]), error() {} };
    const owner = {
        clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), defaultBotId: 'default',
        getClient: () => null, getDefaultClient: () => null, getBotError: () => null, isStarting: () => false, getClientForGuild: () => null,
        updateGuildMapping(g, b) { ownerSeen.push([`map ${g} ${b}`, getCorrelationId()]); },
    };
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: ownerLog, tickMs: 60_000 });
    const consumerSeen = [];
    const consumerLog = { info: (m) => consumerSeen.push([m, getCorrelationId()]), warn: (m) => consumerSeen.push([m, getCorrelationId()]), error() {} };
    const bm = { clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), getClientForGuild: () => null };
    const consumer = await attachBridgeConsumer(bm, { endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => 't', log: consumerLog, pollMs: 60_000 });
    try {
        await runWithCorrelation('dash-req-777', () => bm.updateGuildMapping('444444444444444441', 'bot2'));
        assert.deepEqual(ownerSeen.find(([m]) => m.startsWith('map ')), ['map 444444444444444441 bot2', 'dash-req-777'], 'the RPC ran under the caller id');
        const ownerLine = ownerSeen.find(([m]) => m.startsWith('[BotBridge] rpc bots.mapGuild ok'));
        assert.equal(ownerLine?.[1], 'dash-req-777', 'the owner side logs the RPC with the same id');
        const consumerLine = consumerSeen.find(([m]) => m.startsWith('[BridgeConsumer] rpc bots.mapGuild -> main ok'));
        assert.equal(consumerLine?.[1], 'dash-req-777', 'the dashboard side logs it with the id');
        // a call outside any request carries no id, and the owner does not invent one
        ownerSeen.length = 0;
        await bm.updateGuildMapping('444444444444444442', 'bot3');
        assert.equal(ownerSeen.find(([m]) => m.startsWith('map '))?.[1], undefined);
    } finally { await consumer.stop(); await bridge.close(); }
});

test('the overhead per log line stays tiny', () => {
    const t0 = process.hrtime.bigint();
    runWithCorrelation('bench-id-01', () => { for (let i = 0; i < 100_000; i++) getCorrelationId(); });
    const perCallNs = Number(process.hrtime.bigint() - t0) / 100_000;
    assert.ok(perCallNs < 2000, `getCorrelationId took ${perCallNs} ns`);
});
