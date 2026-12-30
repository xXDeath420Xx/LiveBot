/*
 * Bot bridge, consumer side (2026-11-21, reliability phase 2).
 *
 * In a process without gateway sessions (the cf-dashboard app), attachBridgeConsumer() fills the ordinary BotManager
 * instance (core/bot-manager.js, the one every module already imports) with REST-only discord.js clients, one per bot
 * the owner processes report, hydrated from their guild snapshots and kept fresh by deltas on cf:guild-delta. So the
 * ~300 call sites that read global.botManager / getClientForGuild() / client.guilds.cache keep working unchanged:
 * reads come from the snapshot cache, writes (send, edit, create role ...) go over REST with the bot's own token, and
 * the lifecycle calls (add / remove / re-login a bot, guild mapping, command deploy) and the whitelisted manager
 * methods become RPCs to the process that owns the session. This is the compatibility layer: nothing has to be
 * rewritten for the dashboard to run outside the bot process; what still differs is measured by the shadow run.
 *
 * Members: snapshots carry only the bot's own member (and the owner). ensureGuild(id, { members: true }) loads every
 * cached member and the online presences of one guild (the dashboard's guild middleware calls it for /manage/:id
 * requests), and the rest of a larger server's members from Discord (the owner keeps 200, core/all-members.js); member
 * deltas keep it current; guilds nobody looked at for 30 min drop their member lists again.
 *
 * Tested in tests/bot-bridge.test.js (an owner bridge with fake clients, a consumer, deltas and RPC end to end).
 */
import { Collection } from 'discord.js';
import { createRestClient, setRemoteStatus, hydrateGuild, applyDelta, adoptIdentity } from './raw.js';
import { DELTA_CHANNEL, CONSUMER_PREFIX, MANAGER_METHODS, QUIET_RPC, bridgeSecret } from './server.js';
import { OWNER } from '../bot-session-lease.js';
import { correlationHeaders } from '../correlation.js';

/** "main=127.0.0.1:3041,w1=127.0.0.1:3042" -> [{ name, base }] */
export function parseEndpoints(spec = process.env.CF_BRIDGE_ENDPOINTS || (process.env.CF_STAGING === '1' ? 'main=127.0.0.1:13041' : 'main=127.0.0.1:3041')) {
    return String(spec).split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
        const [name, hp] = s.includes('=') ? s.split('=') : ['main', s];
        return { name, base: `http://${hp}` };
    });
}

export async function attachBridgeConsumer(botManager, {
    endpoints = parseEndpoints(),
    secret = bridgeSecret(),
    getToken,
    fetchImpl = globalThis.fetch,
    sub = null,          // ioredis connection for SUBSCRIBE (dedicated)
    cmd = null,          // ioredis connection for the heartbeat key
    log = console,
    pollMs = 5000,
    memberTtlMs = 30 * 60_000,
    resyncMs = 10 * 60_000,
    // 'clients': this process has no gateway sessions (cf-dashboard): fill botManager.clients and turn the lifecycle
    //            methods into RPC. 'remote': this process runs its own sessions (the bot process, a worker) and only
    //            adds the OTHER processes' bots to botManager.remoteClients (never shadows a bot it runs itself).
    mode = 'clients',
    // keepMembers (reliability phase 3, the bot process's view of the custom-bot workers): load every guild WITH its
    // members and presences and never drop them, so the bot process's jobs that read guild.members.cache (live roles,
    // cross-posting, departures) see a moved bot's servers as they did when it ran in-process. Member deltas keep it current.
    keepMembers = false,
} = {}) {
    if (!secret) throw new Error('bot bridge consumer: no secret');
    const remoteMode = mode === 'remote';
    if (remoteMode && !botManager.remoteClients) botManager.remoteClients = new Map();
    const target = remoteMode ? botManager.remoteClients : botManager.clients;
    const stats = { stateOk: 0, stateErrors: 0, guildsLoaded: 0, memberLoads: 0, deltas: 0, deltaRefetch: 0, rpc: 0, rpcErrors: 0, lastError: null, lastStateAt: null };
    const epState = new Map();      // endpoint name -> last /v1/state
    const ownerOf = new Map();      // bot key -> endpoint
    const lastStatus = new Map();   // bot key -> owner-side getBotStatus()
    const touched = new Map();      // guildId -> last ensureGuild(members) time
    const listFailed = new Map();   // guildId -> when Discord last refused the member list
    const inflight = new Map();     // `${key}:${guildId}:${members}` -> promise
    let stopped = false;

    async function call(ep, path, { method = 'GET', body } = {}) {
        const res = await fetchImpl(ep.base + path, {
            method,
            // the request's correlation id (core/correlation.js): the owner runs the call under the same id
            headers: { 'x-cf-bridge': secret, ...correlationHeaders(), ...(body ? { 'content-type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(method === 'GET' ? 15_000 : 120_000),
        });
        const text = await res.text();
        let data; try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
        if (!res.ok) { const e = new Error(data?.error || `bridge ${ep.name} ${path}: HTTP ${res.status}`); e.status = res.status; throw e; }
        return data;
    }

    async function rpc(ep, method, args) {
        stats.rpc++;
        const t0 = Date.now();
        const r = await call(ep, '/v1/rpc', { method: 'POST', body: { method, args } }).catch((e) => {
            stats.rpcErrors++;
            log.warn?.(`[BridgeConsumer] rpc ${method} -> ${ep.name} failed in ${Date.now() - t0} ms: ${e.message}`);
            throw e;
        });
        if (r && r.ok === false) { stats.rpcErrors++; log.info?.(`[BridgeConsumer] rpc ${method} -> ${ep.name} refused in ${Date.now() - t0} ms`); throw new Error(r.error || `${method} failed`); }
        log[QUIET_RPC.has(method) ? 'debug' : 'info']?.(`[BridgeConsumer] rpc ${method} -> ${ep.name} ok in ${Date.now() - t0} ms`);
        return r;
    }

    function managerProxy(key, manager) {
        const allowed = new Set(MANAGER_METHODS[manager] || []);
        return new Proxy({}, {
            get(_t, prop) {
                if (prop === 'then') return undefined;           // not a thenable
                if (!allowed.has(prop)) return undefined;
                return async (...args) => {
                    const ep = ownerOf.get(key) || endpoints[0];
                    const r = await rpc(ep, 'manager.call', [{ botId: key === 'default' ? null : key, manager, method: prop, args }]);
                    return r.result;
                };
            },
            has(_t, prop) { return allowed.has(prop); },
        });
    }

    async function loadAllGuilds(ep, key, client) {
        const { guilds } = await call(ep, `/v1/guilds?bot=${encodeURIComponent(key)}`);
        const keep = new Set();
        for (const raw of guilds) { hydrateGuild(client, raw); keep.add(raw.id); stats.guildsLoaded++; }
        for (const id of [...client.guilds.cache.keys()]) if (!keep.has(id)) client.guilds.cache.delete(id);
    }

    async function loadGuild(key, guildId, { members = false } = {}) {
        const k = `${key}:${guildId}:${members ? 1 : 0}`;
        if (inflight.has(k)) return inflight.get(k);
        const p = (async () => {
            const ep = ownerOf.get(key); const client = target.get(key);
            if (!ep || !client) return null;
            try {
                const { guild } = await call(ep, `/v1/guild?bot=${encodeURIComponent(key)}&guild=${guildId}${members ? '&members=1' : ''}`);
                if (members) stats.memberLoads++;
                return hydrateGuild(client, guild);
            } catch (err) {
                if (err.status === 404) client.guilds.cache.delete(guildId);
                else stats.lastError = `guild ${guildId}: ${err.message}`;
                return null;
            }
        })().finally(() => inflight.delete(k));
        inflight.set(k, p);
        return p;
    }

    /** The members the owner does not have in memory, from Discord. A refusal is not asked again for five minutes. */
    async function completeMembers(g) {
        if (!g || g.bridgeMembersComplete || Date.now() - (listFailed.get(g.id) || 0) < 5 * 60_000) return g;
        try {
            await g.members.fetch();   // raw.js restFetchMany: the REST list, a thousand at a time
            g.bridgeMembersComplete = true;
            listFailed.delete(g.id);
        } catch (err) {
            listFailed.set(g.id, Date.now());
            stats.lastError = `members ${g.id}: ${err.message}`;
        }
        return g;
    }

    async function makeClient(ep, b) {
        const token = await getToken(b.key, b);
        const client = createRestClient({
            token, user: b.user, applicationId: b.applicationId, botId: b.isDefaultBot ? undefined : b.botId,
            botName: b.name, isDefaultBot: b.isDefaultBot, assignedGuilds: b.assignedGuilds,
        });
        client.bridgeEndpoint = ep.name;
        client.commands = botManager.sharedCommands || new Collection();
        client.cooldowns = new Collection();
        for (const m of Object.keys(MANAGER_METHODS)) client[m] = managerProxy(b.key, m);
        return client;
    }

    /** A bot that runs one feature only (the audit bot): its own page in the dashboard reads it here, no other page does. */
    async function refreshAux(ep, a) {
        let entry = botManager.auxClients.get(a.key);
        if (!entry) {
            const client = createRestClient({ token: await getToken(`aux:${a.key}`, a), user: a.user, applicationId: a.applicationId, botId: `aux:${a.key}`, botName: a.label });
            client.bridgeEndpoint = ep.name;
            entry = { key: a.key, client, label: a.label, page: a.page };
        }
        const { client } = entry;
        if (!client.user) adoptIdentity(client, a);
        const have = client.guilds.cache;
        if (a.guilds.length !== have.size || a.guilds.some((id) => !have.has(id))) await loadAuxGuilds(ep, a.key, client);
        entry.status = a.status;
        setRemoteStatus(client, { connected: a.connected, ping: a.ping });
        botManager.auxClients.set(a.key, entry);
    }
    async function loadAuxGuilds(ep, key, client) {
        const { guilds } = await call(ep, `/v1/guilds?aux=${encodeURIComponent(key)}`);
        for (const raw of guilds) hydrateGuild(client, raw);
        const keep = new Set(guilds.map((g) => g.id));
        for (const id of [...client.guilds.cache.keys()]) if (!keep.has(id)) client.guilds.cache.delete(id);
    }

    async function refreshState() {
        const seen = new Set();
        const mapping = new Map();
        for (const ep of endpoints) {
            let st;
            try { st = await call(ep, '/v1/state'); stats.stateOk++; } catch (err) {
                stats.stateErrors++; stats.lastError = `state ${ep.name}: ${err.message}`;
                const prev = epState.get(ep.name);
                // owner unreachable (restarting): its bots show as not connected until it is back
                if (prev) for (const b of prev.bots) { seen.add(b.key); const c = target.get(b.key); if (c) setRemoteStatus(c, { connected: false }); }
                if (prev && !remoteMode) for (const a of prev.aux || []) { const c = botManager.auxClients?.get(a.key)?.client; if (c) setRemoteStatus(c, { connected: false }); }
                continue;
            }
            epState.set(ep.name, st);
            for (const b of st.bots) {
                if (remoteMode && botManager.clients.has(b.key)) continue;   // this process runs it: never shadow it
                if (seen.has(b.key) && !b.connected) continue;          // another endpoint has it live
                seen.add(b.key);
                ownerOf.set(b.key, ep);
                lastStatus.set(b.key, b.status || null);
                let c = target.get(b.key);
                if (!c) {
                    try {
                        c = await makeClient(ep, b);
                        target.set(b.key, c);
                        await loadAllGuilds(ep, b.key, c);
                        if (keepMembers) for (const gid of [...c.guilds.cache.keys()]) await loadGuild(b.key, gid, { members: true });
                    } catch (err) { stats.lastError = `bot ${b.key}: ${err.message}`; target.delete(b.key); continue; }
                } else {
                    const have = new Set(c.guilds.cache.keys());
                    for (const gid of b.guilds) if (!have.has(gid)) await loadGuild(b.key, gid, { members: keepMembers });
                    const want = new Set(b.guilds);
                    for (const gid of have) if (!want.has(gid)) c.guilds.cache.delete(gid);
                    if (!c.user) { adoptIdentity(c, b); if (!c.token) { const t = await getToken(b.key, b).catch(() => null); if (t) { c.token = t; c.rest.setToken(t); } } }
                }
                c.assignedGuilds = b.assignedGuilds || [];
                c.remoteStatus = b.status || null;
                if (b.readyAt) c.readyTimestamp = b.readyAt;
                setRemoteStatus(c, { connected: b.connected, ping: b.ping, owner: st.owner, shards: b.shards });
                if (b.error) botManager.botErrors.set(b.key, b.error); else botManager.botErrors.delete(b.key);
            }
            if (!remoteMode && botManager.auxClients) {
                for (const a of st.aux || []) await refreshAux(ep, a).catch((err) => { stats.lastError = `aux ${a.key}: ${err.message}`; });
            }
            for (const [g, k] of st.mapping || []) {
                if (remoteMode && botManager.clients.has(k)) continue;
                mapping.set(g, k);
            }
        }
        if (remoteMode) {
            for (const [g, k] of mapping) botManager.guildBotMapping.set(g, k);
        } else if (epState.has(main().name)) {
            botManager.guildBotMapping.clear();
            for (const [g, k] of mapping) botManager.guildBotMapping.set(g, k);
        }
        for (const key of [...target.keys()]) {
            if (!seen.has(key)) { target.get(key)?.removeAllListeners?.(); target.delete(key); ownerOf.delete(key); }
        }
        stats.lastStateAt = new Date().toISOString();
    }

    const main = () => endpoints[0];
    botManager.remoteRpc = (method, args, key) => rpc(ownerOf.get(key) || main(), method, args);
    if (!remoteMode) installClientsModeMethods();
    function installClientsModeMethods() {
    // ------------------------------------------------ the BotManager methods that must not run here
    botManager.isStarting = () => !!epState.get(main().name)?.starting;
    botManager.markStartupComplete = () => {};
    botManager.supervisor = { summary: () => epState.get(main().name)?.supervisor || null, enabled: () => false };
    botManager.getBotStatus = (key) => {
        const c = botManager.clients.get(key);
        if (!c) return null;
        const s = lastStatus.get(key);
        return s ? { ...s, isReady: c.isReady() } : { botId: c.botId, isDefault: c.isDefaultBot, isReady: c.isReady(), guilds: c.guilds.cache.size, users: 0, uptime: c.uptime, assignedGuilds: c.assignedGuilds || [], username: c.user?.username || 'Unknown', discriminator: c.user?.discriminator || '0000', avatar: c.user?.displayAvatarURL({ size: 128, extension: 'png' }) || null, avatarHash: c.user?.avatar || null };
    };
    botManager.initializeDefaultBot = async () => { throw new Error('the dashboard process never logs a bot in (bot bridge consumer)'); };
    botManager.startCustomBot = botManager.initializeDefaultBot;
    botManager.addCustomBot = async (cfg) => {
        await rpc(main(), 'bots.add', [cfg]);
        await refreshState();
        return botManager.clients.get(cfg.bot_id) || null;
    };
    botManager.removeCustomBot = async (botId) => {
        await rpc(ownerOf.get(botId) || main(), 'bots.remove', [botId]);
        await refreshState();
    };
    botManager.reloginCustomBot = async (botId) => { await rpc(ownerOf.get(botId) || main(), 'bots.relogin', [botId]); await refreshState(); };
    botManager.updateGuildMapping = (guildId, botId) => {
        if (botId === 'default' || botId === botManager.defaultBotId) botManager.guildBotMapping.delete(guildId); else botManager.guildBotMapping.set(guildId, botId);
        return rpc(main(), 'bots.mapGuild', [guildId, botId]).catch((err) => { log.warn?.(`[BridgeConsumer] mapGuild ${guildId}: ${err.message}`); });
    };
    botManager.deployCommandsForBot = (client, botId) => rpc(ownerOf.get(botId) || main(), 'bots.deployCommands', [botId]);
    botManager.retryBlockedDeployments = () => rpc(main(), 'bots.retryBlocked', []);

    /** Make sure one guild is loaded, with its members when asked (for the /manage/:guildId pages). */
    botManager.ensureGuild = async (guildId, { members = false } = {}) => {
        const c = botManager.getClientForGuild(guildId);
        const key = c ? (c.isDefaultBot ? 'default' : c.botId) : null;
        if (!c || !c.guilds.cache.has(guildId)) return null;
        const g = c.guilds.cache.get(guildId);
        if (!members) return g;
        touched.set(guildId, Date.now());
        if (g.bridgeMembersComplete) return g;
        const k = `complete:${guildId}`;   // requests that arrive meanwhile wait for the same load
        if (!inflight.has(k)) {
            inflight.set(k, loadGuild(key, guildId, { members: true }).then((loaded) => completeMembers(loaded || g)).finally(() => inflight.delete(k)));
        }
        return inflight.get(k);
    };
    }

    // ------------------------------------------------ deltas, heartbeat, resync
    if (sub) {
        const refetch = new Map();
        sub.on('message', (ch, raw) => {
            if (ch !== DELTA_CHANNEL) return;
            let d; try { d = JSON.parse(raw); } catch { return; }
            stats.deltas++;
            if (d.op === 'state') { refreshState().catch(() => {}); return; }
            const c = target.get(d.botId);
            if (!c) return;
            if (applyDelta(c, d)) return;
            // needs the snapshot again (a guild changed, or we joined one); coalesce bursts per guild
            const k = `${d.botId}:${d.guildId}`;
            if (refetch.has(k)) return;
            stats.deltaRefetch++;
            refetch.set(k, setTimeout(() => {
                refetch.delete(k);
                const full = !!c.guilds.cache.get(d.guildId)?.bridgeMembersComplete;
                loadGuild(d.botId, d.guildId, { members: full }).then((g) => {
                    if (full) completeMembers(g).catch(() => {});
                    if (d.joined) refreshState().catch(() => {});
                });
            }, 500));
        });
        await sub.subscribe(DELTA_CHANNEL);
    }
    const beat = async () => { try { await cmd?.set(`${CONSUMER_PREFIX}${OWNER}`, '1', 'PX', 30_000); } catch { /* deltas resume on the next beat */ } };
    await beat();

    await refreshState();

    const timers = [
        setInterval(() => { if (!stopped) refreshState().catch(() => {}); }, pollMs),
        setInterval(beat, 10_000),
        setInterval(() => {     // full resync now and then (a delta lost while Redis reconnected)
            for (const [key, c] of target) {
                const ep = ownerOf.get(key);
                if (!ep) continue;
                if (keepMembers) { for (const gid of [...c.guilds.cache.keys()]) loadGuild(key, gid, { members: true }).catch(() => {}); }
                else loadAllGuilds(ep, key, c).catch(() => {});
            }
            if (!remoteMode) for (const a of botManager.auxClients?.values?.() || []) {
                const ep = endpoints.find((e) => e.name === a.client.bridgeEndpoint);
                if (ep) loadAuxGuilds(ep, a.key, a.client).catch(() => {});
            }
        }, resyncMs),
        setInterval(() => {     // drop member lists of guilds nobody opened for a while
            if (keepMembers) return;
            const now = Date.now();
            for (const c of target.values()) {
                for (const g of c.guilds.cache.values()) {
                    if (!g.bridgeMembersComplete || now - (touched.get(g.id) || 0) < memberTtlMs) continue;
                    const me = g.members.me, owner = g.members.cache.get(g.ownerId);
                    g.members.cache.clear(); g.presences?.cache?.clear?.();
                    if (me) g.members.cache.set(me.id, me);
                    if (owner) g.members.cache.set(owner.id, owner);
                    g.bridgeMembersComplete = false;
                }
            }
        }, 5 * 60_000),
    ];
    for (const t of timers) t.unref?.();

    /**
     * The main bot's client even when its owner has not answered yet (cf-dashboard started during a bot restart):
     * a placeholder that reads as disconnected (ws.status, ws.ping -1, uptime null) until refreshState() fills it,
     * so code holding the main client (dashboard/server.js /status, app.locals.client) never sees undefined.
     */
    function placeholderDefault() {
        let c = botManager.clients.get('default');
        if (c) return c;
        c = createRestClient({ token: null, user: null, isDefaultBot: true });
        setRemoteStatus(c, { connected: false });
        c.bridgeEndpoint = main().name;
        c.commands = botManager.sharedCommands || new Collection();
        c.cooldowns = new Collection();
        for (const m of Object.keys(MANAGER_METHODS)) c[m] = managerProxy('default', m);
        c.readyTimestamp = null;
        botManager.clients.set('default', c);
        ownerOf.set('default', main());
        return c;
    }

    const consumer = {
        placeholderDefault,
        stats, refreshState, ensureGuild: botManager.ensureGuild, mode, rpc: (method, args, epName) => rpc(endpoints.find((e) => e.name === epName) || main(), method, args),
        endpoints: () => endpoints.map((e) => ({ name: e.name, base: e.base, bots: epState.get(e.name)?.bots?.length ?? null })),
        status: () => ({ ...stats, endpoints: endpoints.map((e) => ({ name: e.name, bots: epState.get(e.name)?.bots?.length ?? null, owner: epState.get(e.name)?.owner || null })), clients: target.size }),
        stop: async () => { stopped = true; for (const t of timers) clearInterval(t); try { await cmd?.del(`${CONSUMER_PREFIX}${OWNER}`); } catch { /* expiring */ } },
    };
    botManager.bridgeConsumer = consumer;
    return consumer;
}

/** Token for a REST-only client: the main bot and the audit bot from .env, a custom bot from custom_bots (decrypted like bot-manager). */
export function dbTokenSource({ pool, encryption, env = process.env }) {
    return async (key) => {
        if (key === 'default') return env.DISCORD_TOKEN || null;
        if (key === 'aux:audit') return env.AUDIT_BOT_TOKEN || null;
        const [rows] = await pool.execute('SELECT bot_token FROM custom_bots WHERE bot_id = ? LIMIT 1', [key]);
        if (!rows.length) return null;
        let tok = rows[0].bot_token;
        if (typeof tok === 'string') { try { tok = JSON.parse(tok); } catch { /* stored as text */ } }
        return encryption.decrypt(tok);
    };
}

/**
 * Express middleware for the dashboard app: before a request for a guild page or API (the first snowflake in the
 * path that is a guild some bot is in), load that guild's members from its owner, so the handlers' synchronous
 * guild.members.cache reads see what they saw in the bot process. Bounded at 5 s; on failure the page renders with
 * what is cached.
 */
export function guildHydrationMiddleware(getBotManager = () => global.botManager, { timeoutMs = 5000 } = {}) {
    const SNOWFLAKE = /\/(\d{17,20})(?=\/|$|\?)/g;
    return async function bridgeGuild(req, _res, next) {
        const bm = getBotManager();
        if (!bm?.ensureGuild || !(req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')) return next();
        let gid = null;
        for (const m of String(req.path || '').matchAll(SNOWFLAKE)) {
            if ([...bm.clients.values()].some((c) => c.guilds.cache.has(m[1]))) { gid = m[1]; break; }
        }
        if (!gid) return next();
        try {
            await Promise.race([bm.ensureGuild(gid, { members: true }), new Promise((r) => setTimeout(r, timeoutMs).unref?.())]);
        } catch { /* render with the light snapshot */ }
        next();
    };
}
