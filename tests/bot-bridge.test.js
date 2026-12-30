// core/bot-bridge: a process without gateway sessions sees the bots through snapshots, deltas and RPC (phase 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRestClient, hydrateGuild, rawGuild, rawChannel, rawRole, rawMember, applyDelta, setRemoteStatus } from '../core/bot-bridge/raw.js';
import { startBridge, bridgeSecret, toWire, createDeltaPublisher, DELTA_CHANNEL, MANAGER_METHODS } from '../core/bot-bridge/server.js';
import { attachBridgeConsumer, parseEndpoints } from '../core/bot-bridge/consumer.js';

const quiet = { info() {}, warn() {}, error() {} };
const BOT = { id: '900000000000000001', username: 'CertiFried', discriminator: '0', bot: true, avatar: null };
const CUSTOM = { id: '900000000000000002', username: 'Foxglove', discriminator: '0', bot: true, avatar: null };

function guildPayload(id, { botUser = BOT, extraMembers = 0 } = {}) {
    const members = [{ user: botUser, roles: [`${id}1`], joined_at: '2026-01-01T00:00:00.000Z' }];
    for (let i = 0; i < extraMembers; i++) members.push({ user: { id: `${id}9${i}`, username: `u${i}`, discriminator: '0' }, roles: [], joined_at: '2026-01-02T00:00:00.000Z' });
    return {
        id, name: `Guild ${id}`, owner_id: `${id}90`, member_count: 1 + extraMembers, features: ['COMMUNITY'], premium_tier: 2,
        roles: [
            { id, name: '@everyone', color: 0, position: 0, permissions: '1024', hoist: false, managed: false, mentionable: false, flags: 0 },
            { id: `${id}1`, name: 'Bot', color: 0xff0000, position: 3, permissions: '8', hoist: true, managed: true, mentionable: false, flags: 0, tags: { bot_id: botUser.id } },
            { id: `${id}2`, name: 'Booster', color: 0, position: 2, permissions: '0', hoist: false, managed: true, mentionable: false, flags: 0, tags: { premium_subscriber: null } },
        ],
        channels: [
            { id: `${id}10`, type: 4, name: 'Text', position: 0 },
            { id: `${id}11`, type: 0, name: 'general', position: 1, parent_id: `${id}10`, topic: 'hi', nsfw: false, rate_limit_per_user: 5,
                permission_overwrites: [{ id, type: 0, allow: '0', deny: '2048' }, { id: `${id}1`, type: 0, allow: '2048', deny: '0' }] },
            { id: `${id}12`, type: 2, name: 'Voice', position: 2, bitrate: 64000, user_limit: 5, parent_id: `${id}10` },
            { id: `${id}13`, type: 15, name: 'forum', position: 3, available_tags: [{ id: `${id}131`, name: 'bug', moderated: false, emoji_id: null, emoji_name: '🐛' }] },
        ],
        threads: [{ id: `${id}14`, type: 11, name: 'a thread', parent_id: `${id}13`, owner_id: `${id}90`, thread_metadata: { archived: false, auto_archive_duration: 1440, archive_timestamp: '2026-01-03T00:00:00.000Z', locked: false } }],
        emojis: [{ id: `${id}20`, name: 'pog', animated: false, available: true, managed: false, require_colons: true, roles: [] }],
        members,
    };
}

/** A logged-out discord.js client standing in for a gateway client (what the owner process caches). */
function ownerClient(user, guilds, { isDefaultBot = false, botId } = {}) {
    const c = createRestClient({ token: null, user, applicationId: user.id, botId, isDefaultBot });
    c.isRemote = false;     // behaves like a gateway client for the publisher
    for (const g of guilds) c.guilds._add(g);
    return c;
}

function fakeBotManager() {
    return {
        clients: new Map(), guildBotMapping: new Map(), botErrors: new Map(), defaultBotId: 'default', sharedCommands: null,
        getClient(id) { return this.clients.get(id) || null; },
        getDefaultClient() { return this.clients.get('default'); },
        getBotError(id) { return this.botErrors.get(id) || null; },
        isStarting() { return false; },
        getClientForGuild(guildId) {
            const id = this.guildBotMapping.get(guildId);
            const m = id && this.clients.get(id);
            if (m && m.isReady() && m.guilds.cache.has(guildId)) return m;
            for (const c of this.clients.values()) if (c.isReady() && c.guilds.cache.has(guildId)) return c;
            return this.clients.get('default');
        },
    };
}

test('round trip: what the dashboard reads survives raw -> discord.js -> raw -> second client', () => {
    const src = ownerClient(BOT, [guildPayload('111111111111111111', { extraMembers: 3 })], { isDefaultBot: true });
    const g = src.guilds.cache.first();
    const dst = createRestClient({ token: 't', user: BOT, isDefaultBot: true });
    const copy = hydrateGuild(dst, rawGuild(g));
    assert.equal(copy.name, g.name);
    assert.equal(copy.memberCount, 4);
    assert.deepEqual([...copy.channels.cache.keys()].sort(), [...g.channels.cache.keys()].sort());
    assert.deepEqual([...copy.roles.cache.keys()].sort(), [...g.roles.cache.keys()].sort());
    const gen = copy.channels.cache.get('11111111111111111111');
    assert.equal(gen.topic, 'hi'); assert.equal(gen.rateLimitPerUser, 5); assert.equal(gen.parentId, '11111111111111111110');
    assert.equal(gen.permissionOverwrites.cache.size, 2);
    // permissions computed from the copy equal the original
    assert.equal(gen.permissionsFor(copy.members.me).bitfield, g.channels.cache.get(gen.id).permissionsFor(g.members.me).bitfield);
    assert.equal(copy.roles.cache.get('1111111111111111111').tags.botId, BOT.id);
    assert.equal(copy.roles.cache.get('1111111111111111112').tags.premiumSubscriberRole, true);
    assert.equal(copy.roles.highest.id, g.roles.highest.id);
    assert.equal(copy.channels.cache.get('11111111111111111113').availableTags[0].name, 'bug');
    assert.equal(copy.channels.cache.get('11111111111111111114').isThread(), true);
    assert.equal(copy.emojis.cache.size, 1);
    assert.equal(copy.members.me.id, BOT.id);
    assert.equal(copy.members.cache.size, 2, 'light snapshot: the bot and the owner only');
    const full = hydrateGuild(dst, rawGuild(g, { members: true }));
    assert.equal(full.members.cache.size, 4);
    assert.equal(full.bridgeMembersComplete, true);
});

test('deltas apply in place: channel, role, member, removals', () => {
    const src = ownerClient(BOT, [guildPayload('222222222222222222', { extraMembers: 2 })], { isDefaultBot: true });
    const g = src.guilds.cache.first();
    const dst = createRestClient({ token: 't', user: BOT, isDefaultBot: true });
    hydrateGuild(dst, rawGuild(g, { members: true }));
    const ch = g.channels.cache.get('22222222222222222211');
    ch.name = 'renamed';
    assert.equal(applyDelta(dst, { op: 'channel', guildId: g.id, raw: rawChannel(ch) }), true);
    assert.equal(dst.channels.cache.get(ch.id).name, 'renamed');
    assert.equal(applyDelta(dst, { op: 'channel-gone', guildId: g.id, id: ch.id }), true);
    assert.equal(dst.guilds.cache.get(g.id).channels.cache.has(ch.id), false);
    const role = g.roles.cache.get('2222222222222222222'); role.name = 'Bots';
    applyDelta(dst, { op: 'role', guildId: g.id, raw: rawRole(role) });
    assert.equal(dst.guilds.cache.get(g.id).roles.cache.get(role.id).name, 'Bots');
    const m = g.members.cache.get('22222222222222222290'); m.nickname = 'nick';
    applyDelta(dst, { op: 'member', guildId: g.id, raw: rawMember(m), memberCount: 3 });
    assert.equal(dst.guilds.cache.get(g.id).members.cache.get(m.id).nickname, 'nick');
    applyDelta(dst, { op: 'member-gone', guildId: g.id, id: m.id, memberCount: 2 });
    assert.equal(dst.guilds.cache.get(g.id).members.cache.has(m.id), false);
    assert.equal(dst.guilds.cache.get(g.id).memberCount, 2);
    assert.equal(applyDelta(dst, { op: 'guild', guildId: g.id }), false, 'guild changes refetch');
});

test('a REST-only client can never log in to the gateway, and reflects the owner status', async () => {
    const c = createRestClient({ token: 't', user: BOT, botId: 'x' });
    await assert.rejects(() => c.login('t'), /bridge client/);
    assert.equal(c.isReady(), true);
    setRemoteStatus(c, { connected: false, ping: 50 });
    assert.equal(c.isReady(), false);
    setRemoteStatus(c, { connected: true, ping: 42 });
    assert.equal(c.ws.ping, 42);
});

test('toWire turns BigInt and discord.js structures into JSON', () => {
    const c = ownerClient(BOT, [guildPayload('333333333333333333')]);
    const g = c.guilds.cache.first();
    assert.deepEqual(toWire({ n: 5n, guild: g, f() {} }), { n: '5', guild: { id: g.id } });
});

test('the delta publisher stays silent until a consumer listens', async () => {
    const c = new EventEmitter(); c.botId = 'b1';
    const sent = [];
    let present = false;
    const p = createDeltaPublisher({ clients: () => [c], publish: (ch, m) => sent.push([ch, JSON.parse(m)]), consumersPresent: async () => present, log: quiet });
    await p.tick();
    c.emit('roleDelete', { id: 'r', guild: { id: 'g' } });
    assert.equal(sent.length, 0);
    present = true; await p.tick();
    c.emit('roleDelete', { id: 'r', guild: { id: 'g' } });
    assert.deepEqual(sent, [[DELTA_CHANNEL, { botId: 'b1', op: 'role-gone', guildId: 'g', id: 'r' }]]);
});

test('end to end: owner bridge + consumer; reads, members, mapping, RPC, auth, bot removal', async () => {
    // owner process: main bot in two guilds, one custom bot in a third
    const owner = fakeBotManager();
    const main = ownerClient(BOT, [guildPayload('444444444444444441', { extraMembers: 5 }), guildPayload('444444444444444442')], { isDefaultBot: true });
    const custom = ownerClient(CUSTOM, [guildPayload('444444444444444443', { botUser: CUSTOM, extraMembers: 2 })], { botId: CUSTOM.id });
    custom.assignedGuilds = ['444444444444444443'];
    const calls = [];
    custom.fourthwallManager = { getGuildConfig: async (gid) => { calls.push(['fw', gid]); return { guildId: gid, on: true, n: 1n }; } };
    owner.clients.set('default', main); owner.clients.set(CUSTOM.id, custom);
    owner.guildBotMapping.set('444444444444444443', CUSTOM.id);
    owner.updateGuildMapping = (g, b) => { calls.push(['map', g, b]); owner.guildBotMapping.set(g, b); };
    owner.removeCustomBot = async (id) => { calls.push(['remove', id]); owner.clients.delete(id); };
    const secret = 'test-secret';
    const bridge = await startBridge({ botManager: owner, port: 0, secret, log: quiet, tickMs: 60_000 });
    try {
        // consumer process
        const bm = fakeBotManager();
        const consumer = await attachBridgeConsumer(bm, {
            endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret, getToken: async (k) => `token-${k}`, log: quiet, pollMs: 60_000,
        });
        try {
            assert.equal(bm.clients.size, 2);
            const forCustom = bm.getClientForGuild('444444444444444443');
            assert.equal(forCustom.user.id, CUSTOM.id, 'custom-bot guild resolves to the custom bot');
            assert.equal(forCustom.token, `token-${CUSTOM.id}`);
            assert.equal(bm.getClientForGuild('444444444444444441').user.id, BOT.id);
            const g = forCustom.guilds.cache.get('444444444444444443');
            assert.equal(g.channels.cache.size, 5);
            assert.equal(g.members.me.id, CUSTOM.id);
            const full = await bm.ensureGuild('444444444444444443', { members: true });
            assert.equal(full.members.cache.size, 3);
            // manager RPC (whitelisted) and lifecycle RPC
            assert.deepEqual(await forCustom.fourthwallManager.getGuildConfig('444444444444444443'), { guildId: '444444444444444443', on: true, n: '1' });
            assert.equal(forCustom.fourthwallManager.dropEverything, undefined, 'not whitelisted');
            await bm.updateGuildMapping('444444444444444442', CUSTOM.id);
            assert.deepEqual(calls.find((c) => c[0] === 'map'), ['map', '444444444444444442', CUSTOM.id]);
            await bm.removeCustomBot(CUSTOM.id);
            assert.equal(bm.clients.has(CUSTOM.id), false, 'removed bot leaves the consumer');
            assert.equal(consumer.status().clients, 1);
            // the bridge refuses requests without the secret
            const r = await fetch(`http://127.0.0.1:${bridge.port}/v1/state`);
            assert.equal(r.status, 403);
        } finally { await consumer.stop(); }
    } finally { await bridge.close(); }
});

test('the manager whitelist covers what the dashboard calls and nothing destructive by name', () => {
    assert.ok(MANAGER_METHODS.fourthwallManager.includes('handleEvent'));
    assert.ok(MANAGER_METHODS.globalBanManager.includes('submitAppeal'));
    for (const list of Object.values(MANAGER_METHODS)) for (const m of list) assert.doesNotMatch(m, /^(destroy|login|eval)/);
});

test('bridgeSecret derives from SESSION_SECRET when CF_BRIDGE_SECRET is unset', () => {
    const a = bridgeSecret({ SESSION_SECRET: 's1' }), b = bridgeSecret({ SESSION_SECRET: 's1' }), c = bridgeSecret({ SESSION_SECRET: 's2' });
    assert.equal(a, b); assert.notEqual(a, c); assert.equal(a.length, 64);
    assert.equal(bridgeSecret({ CF_BRIDGE_SECRET: 'x', SESSION_SECRET: 's1' }), 'x');
    assert.equal(bridgeSecret({}), null);
});

test('remote mode: a process that runs its own sessions only adds the OTHER process bots, to remoteClients', async () => {
    const owner = fakeBotManager();      // e.g. a custom-bot worker: runs CUSTOM
    const custom = ownerClient(CUSTOM, [guildPayload('555555555555555553', { botUser: CUSTOM })], { botId: CUSTOM.id });
    owner.clients.set(CUSTOM.id, custom);
    owner.guildBotMapping.set('555555555555555553', CUSTOM.id);
    // the worker also holds a REST-only copy of the main bot: its bridge must not speak for it
    const mainCopy = createRestClient({ token: 't', user: BOT, isDefaultBot: true });
    owner.clients.set('default', mainCopy);
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: quiet, tickMs: 60_000 });
    try {
        const local = fakeBotManager();  // e.g. the bot process: runs the main bot itself
        local.clients.set('default', ownerClient(BOT, [guildPayload('555555555555555551')], { isDefaultBot: true }));
        local.remoteClients = new Map();
        const consumer = await attachBridgeConsumer(local, { endpoints: parseEndpoints(`w1=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => 'tok', log: quiet, pollMs: 60_000, mode: 'remote' });
        try {
            assert.equal(local.clients.size, 1, 'its own clients untouched');
            assert.deepEqual([...local.remoteClients.keys()], [CUSTOM.id], 'only the worker bot, never a copy of the main bot');
            assert.equal(local.guildBotMapping.get('555555555555555553'), CUSTOM.id);
            assert.equal(typeof local.addCustomBot, 'undefined', 'lifecycle methods are not replaced in remote mode');
            assert.equal(typeof local.remoteRpc, 'function');
        } finally { await consumer.stop(); }
    } finally { await bridge.close(); }
});

test('every global ban manager method the dashboard calls is allowed over the bridge', async () => {
    const fs = await import('node:fs');
    const files = ['dashboard/routes/super-admin.js', 'dashboard/routes/features/global-ban.js', 'dashboard/server.js'];
    const src = files.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
    // The variables these files hold the global ban manager in.
    const called = new Set([...src.matchAll(/\b(?:globalBanManager|manager)\??\.([a-zA-Z]+)\(/g)].map((m) => m[1]));
    const banMethods = [...called].filter((m) => /Username|Appeal|Network|BanCache|reportUser|voteOnReport/.test(m));
    assert.ok(banMethods.length >= 8, `found ${banMethods.join(', ')}`);
    for (const m of banMethods) assert.ok(MANAGER_METHODS.globalBanManager.includes(m), `globalBanManager.${m} is called by the dashboard but not allowed over the bridge`);
});

test('a bot that runs one feature only (the audit bot) reaches the website, and a restart of its process shows it as away', async () => {
    const owner = fakeBotManager();
    owner.clients.set('default', ownerClient(BOT, [guildPayload('666666666666666661')], { isDefaultBot: true }));
    const audit = ownerClient(CUSTOM, [guildPayload('666666666666666662', { botUser: CUSTOM })], {});
    owner.auxClients = new Map([['audit', { key: 'audit', client: audit, label: 'Audit bot', page: 'audit-bot' }]]);
    const before = global.auditWatcherStatus;
    global.auditWatcherStatus = { connected: true, channelsWatched: 3 };
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: quiet, tickMs: 60_000 });
    const bm = fakeBotManager();
    bm.auxClients = new Map();
    const consumer = await attachBridgeConsumer(bm, {
        endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async (k) => `token-${k}`, log: quiet, pollMs: 60_000,
    });
    try {
        const aux = bm.auxClients.get('audit');
        assert.equal(aux.page, 'audit-bot');
        assert.equal(aux.client.isReady(), true);
        assert.equal(aux.client.token, 'token-aux:audit');
        assert.equal(aux.client.user.id, CUSTOM.id);
        assert.equal(aux.status.channelsWatched, 3);
        const g = aux.client.guilds.cache.get('666666666666666662');
        assert.ok(g.channels.cache.size && g.members.me, 'its page reads channels, roles and its own member');
        assert.equal(bm.clients.size, 1, 'it is not one of the ordinary bots');
        assert.equal(bm.getClientForGuild('666666666666666662')?.user?.id === CUSTOM.id, false, 'and no other page finds its server through them');
        audit.guilds.cache.delete('666666666666666662');
        await consumer.refreshState();
        assert.equal(aux.client.guilds.cache.size, 0, 'a server it left goes');
        await bridge.close();
        await consumer.refreshState();
        assert.equal(aux.client.isReady(), false);
    } finally { global.auditWatcherStatus = before; await consumer.stop(); await bridge.close().catch(() => {}); }
});

test('every manager the dashboard reads from a bot, and every method it calls on one, is allowed over the bridge', async () => {
    const fs = await import('node:fs'), path = await import('node:path');
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) { if (!['public', 'views', 'node_modules', 'content'].includes(e.name)) walk(f); } else if (f.endsWith('.js')) files.push(f);
    } };
    walk('dashboard');
    const missing = [];
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8');
        // guild.client.xManager, client?.xManager, getDefaultClient()?.xManager
        const names = new Set([...src.matchAll(/(?:[cC]lient|getDefaultClient\(\)|getDefaultClient\?\.\(\))\??\.([a-z][a-zA-Z]+Manager)\b/g)].map((m) => m[1]));
        names.delete('botManager');
        for (const n of names) {
            if (!MANAGER_METHODS[n]) { missing.push(`${f}: ${n}`); continue; }
            for (const m of src.matchAll(new RegExp(`\\b${n}\\??\\.([a-zA-Z]+)\\(`, 'g'))) if (!MANAGER_METHODS[n].includes(m[1])) missing.push(`${f}: ${n}.${m[1]}`);
        }
    }
    assert.deepEqual(missing, []);
});

test('a server larger than the owner keeps in memory: the dashboard gets the rest of its members from Discord', async () => {
    // COM-3: the owner's 200 were taken for everybody, so a leaderboard of 1,391 people showed 56.
    const id = '444444444444444445';
    const payload = guildPayload(id, { extraMembers: 5 });
    payload.member_count = 9;   // three more than the owner has
    const src = ownerClient(BOT, [payload], { isDefaultBot: true });
    const dst = createRestClient({ token: 't', user: BOT, isDefaultBot: true });
    assert.equal(hydrateGuild(dst, rawGuild(src.guilds.cache.get(id), { members: true })).bridgeMembersComplete, false);

    const owner = fakeBotManager();
    owner.clients.set('default', src);
    const bridge = await startBridge({ botManager: owner, port: 0, secret: 's', log: quiet, tickMs: 60_000 });
    try {
        const bm = fakeBotManager();
        const consumer = await attachBridgeConsumer(bm, { endpoints: parseEndpoints(`main=127.0.0.1:${bridge.port}`), secret: 's', getToken: async () => 't', log: quiet, pollMs: 60_000 });
        try {
            let lists = 0;
            const everybody = [...payload.members, ...[1, 2, 3].map((n) => ({ user: { id: `${id}7${n}`, username: `x${n}`, discriminator: '0' }, roles: [], joined_at: '2026-01-02T00:00:00.000Z' }))];
            bm.clients.get('default').rest.get = async (route) => { assert.match(route, /\/members$/); lists++; return everybody; };
            const [a, b] = await Promise.all([bm.ensureGuild(id, { members: true }), bm.ensureGuild(id, { members: true })]);
            assert.equal(a, b);
            assert.equal(a.members.cache.size, 9);
            assert.equal(a.bridgeMembersComplete, true);
            await bm.ensureGuild(id, { members: true });
            assert.equal(lists, 1, 'asked once');
        } finally { await consumer.stop(); }
    } finally { await bridge.close(); }
});
