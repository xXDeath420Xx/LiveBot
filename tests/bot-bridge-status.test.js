// /status and the other status reads in a dashboard process with NO in-process Discord client (reliability phase 2):
// client.ws.ping / ws.status / ws.shards / uptime / readyAt come from the bot bridge, with the last known values
// cached while the bridge is unreachable, and the main client is never undefined (placeholder until the bridge answers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRestClient, setRemoteStatus } from '../core/bot-bridge/raw.js';
import { startBridge } from '../core/bot-bridge/server.js';
import { attachBridgeConsumer, parseEndpoints } from '../core/bot-bridge/consumer.js';

const quiet = { info() {}, warn() {}, error() {} };
const BOT = { id: '900000000000000001', username: 'CertiFried', discriminator: '0', bot: true, avatar: null };

/** The reads dashboard code does on the main client (routes/status.js, routes/api.js, routes/super-admin.js, server.js /status). */
function statusReads(client) {
    const shards = [];
    if (client.ws.shards && client.ws.shards.size > 0) client.ws.shards.forEach((s, id) => shards.push({ id, status: s.status, ping: s.ping }));
    return {
        status: client.ws.status === 0 ? 'connected' : 'disconnected',
        ping: client.ws.ping, pingText: client.ws.ping >= 0 ? `${client.ws.ping}ms` : 'N/A',
        readyAt: client.readyAt, uptimeS: Math.floor(client.uptime / 1000), discordHealthy: client && client.ws.status === 0, shards,
    };
}

function fakeBotManager() {
    return {
        clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), defaultBotId: 'default', sharedCommands: null,
        getClient(id) { return this.clients.get(id) || null; }, getDefaultClient() { return this.clients.get('default'); },
        getBotError() { return null; }, isStarting() { return false; },
        getClientForGuild(g) { for (const c of this.clients.values()) if (c.guilds.cache.has(g)) return c; return this.clients.get('default'); },
    };
}

test('a placeholder main client answers every status read without throwing, as disconnected', () => {
    const c = createRestClient({ token: null, user: null, isDefaultBot: true });
    setRemoteStatus(c, { connected: false });
    c.readyTimestamp = null;
    const r = statusReads(c);
    assert.equal(r.status, 'disconnected');
    assert.equal(r.ping, -1);
    assert.equal(r.pingText, 'N/A');
    assert.equal(r.discordHealthy, false);
    assert.deepEqual(r.shards, []);
});

test('the bridge fills ping, shards and uptime; when the owner goes away the last values stay, marked disconnected', async () => {
    const owner = fakeBotManager();
    const main = createRestClient({ token: null, user: BOT, applicationId: BOT.id, isDefaultBot: true });
    main.isRemote = false;
    main.remote.ping = 37;
    main.ws.shards.set(0, { id: 0, status: 0, ping: 37 });
    main.readyTimestamp = Date.now() - 3_600_000;
    owner.clients.set('default', main);
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: quiet, tickMs: 60_000 });
    const bm = fakeBotManager();
    let consumer;
    try {
        consumer = await attachBridgeConsumer(bm, { endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => 'tok', log: quiet, pollMs: 60_000 });
        const r = statusReads(bm.getDefaultClient());
        assert.equal(r.status, 'connected');
        assert.equal(r.ping, 37);
        assert.deepEqual(r.shards, [{ id: 0, status: 0, ping: 37 }]);
        assert.ok(r.uptimeS >= 3599, `uptime ${r.uptimeS}`);
    } finally { await bridge.close(); }
    // owner restarting: the cached values stay, status flips to disconnected, nothing throws
    await consumer.refreshState();
    const r2 = statusReads(bm.getDefaultClient());
    assert.equal(r2.status, 'disconnected');
    assert.equal(r2.ping, 37, 'cached ping');
    assert.equal(r2.shards[0].status !== 0, true);
    await consumer.stop();
});

test('a placeholder created before the owner answered is filled in place (same object the dashboard holds)', async () => {
    const owner = fakeBotManager();
    const main = createRestClient({ token: null, user: BOT, applicationId: BOT.id, isDefaultBot: true });
    main.isRemote = false; main.remote.ping = 12;
    owner.clients.set('default', main);
    const bm = fakeBotManager();
    // consumer pointed at a dead port first: no bots, so the dashboard would start with a placeholder
    const dead = await attachBridgeConsumer(bm, { endpoints: parseEndpoints('main=127.0.0.1:1'), secret: 's', getToken: async () => 'tok', log: quiet, pollMs: 60_000 });
    const held = dead.placeholderDefault();
    assert.equal(bm.getDefaultClient(), held);
    assert.equal(statusReads(held).status, 'disconnected');
    await dead.stop();
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: quiet, tickMs: 60_000 });
    try {
        const live = await attachBridgeConsumer(bm, { endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => 'tok', log: quiet, pollMs: 60_000 });
        assert.equal(bm.getDefaultClient(), held, 'still the object dashboard/server.js was started with');
        assert.equal(held.user.id, BOT.id);
        assert.equal(statusReads(held).status, 'connected');
        assert.equal(held.ws.ping, 12);
        assert.equal(held.token, 'tok');
        await live.stop();
    } finally { await bridge.close(); }
});

test('cf-dashboard never starts the dashboard with an undefined main client', () => {
    const src = fs.readFileSync(new URL('../services/dashboard/run.js', import.meta.url), 'utf8');
    const iPlaceholder = src.indexOf('consumer.placeholderDefault()');
    const iStart = src.indexOf('dashboard.start(botManager.getDefaultClient())');
    assert.ok(iPlaceholder > 0 && iStart > iPlaceholder);
});

test('a shadow answer that fails where the visitor got 200 is a mismatch (status), so the flip check refuses', async () => {
    const { compareShadow } = await import('../services/edge/edge.js');
    assert.equal(compareShadow({ status: 200, type: 'text/html', bytes: 31_000 }, { status: 500, type: 'text/html', bytes: 4_000 }), 'status');
    const check = fs.readFileSync(new URL('../scripts/dash-flip-check.sh', import.meta.url), 'utf8');
    assert.match(check, /status\|error\|timeout\|refused/);
});
