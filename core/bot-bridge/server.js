/*
 * Bot bridge, owner side (2026-11-21, reliability phase 2).
 *
 * Runs in every process that holds Discord gateway sessions (the bot process; later each custom-bot worker). It lets
 * a process WITHOUT those sessions (the cf-dashboard app; the bot process for bots that live in a worker) see and use
 * the bots:
 *
 *   GET  /v1/state                      bots (connected, ping, user, guild ids), guild -> bot mapping, supervisor
 *   GET  /v1/guilds?bot=ID              every cached guild of one bot as GUILD_CREATE-shaped payloads (raw.js); ?aux=KEY
 *                                       for a bot that runs one feature only (BotManager.auxClients: the audit bot)
 *   GET  /v1/guild?bot=ID&guild=ID[&members=1]   one guild; members=1 adds every cached member + online presences
 *   POST /v1/rpc {method, args}         whitelisted actions (RPC below): add/remove/re-login a bot, guild mapping,
 *                                       command deploy, named manager methods (Fourthwall, global bans, polls,
 *                                       giveaways, reaction-role panels), a permission-drift re-check, erasing former members, and CAH clicks
 *                                       from a worker for a game this process holds (cah.action)
 *
 * Deltas: while at least one consumer has its heartbeat key in Redis (cf:bridge:consumer:*), gateway events that
 * change what a consumer caches (channels, threads, roles, emojis, members, the guild itself, joins and leaves) are
 * published on cf:guild-delta as small JSON messages; consumers apply them in place (raw.applyDelta) or refetch that
 * guild. Nobody listening = nothing serialised or published.
 *
 * Listens on 127.0.0.1 only. Every request needs X-CF-Bridge: the shared secret (CF_BRIDGE_SECRET, else derived from
 * SESSION_SECRET with HMAC, so the processes that share .env agree without a new secret). Tested in
 * tests/bot-bridge.test.js.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { rawGuild, rawUser, rawChannel, rawRole, rawEmoji, rawMember } from './raw.js';
import { OWNER } from '../bot-session-lease.js';
import { CID_HEADER, FOR_HEADER, acceptCorrelationId, acceptRequester, runWithCorrelation } from '../correlation.js';
import { guildHere } from './owner.js';

export const DELTA_CHANNEL = 'cf:guild-delta';
export const CONSUMER_PREFIX = 'cf:bridge:consumer:';
const MAX_BODY = 1 << 20;

export function bridgeSecret(env = process.env) {
    if (env.CF_BRIDGE_SECRET) return env.CF_BRIDGE_SECRET;
    const base = env.SESSION_SECRET || env.BOT_ENCRYPTION_KEY;
    if (!base) return null;
    return crypto.createHmac('sha256', base).update('cf-bot-bridge-v1').digest('hex');
}

function secretOk(given, secret) {
    if (!secret || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(secret);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** JSON-safe copy of an RPC result: BigInt as string, no functions, discord.js objects reduced to their id. */
export function toWire(value) {
    const seen = new WeakSet();
    return JSON.parse(JSON.stringify(value ?? null, function replacer(k, v) {
        const orig = this?.[k];                                       // before toJSON()
        if (k && orig && typeof orig === 'object' && orig.client && orig.id) return { id: orig.id };   // a discord.js structure
        if (typeof v === 'bigint') return v.toString();
        if (typeof v === 'function') return undefined;
        if (v && typeof v === 'object') {
            if (seen.has(v)) return undefined;
            seen.add(v);
        }
        return v;
    }));
}

// Manager methods the dashboard calls (measured with grep over dashboard/, 2026-11-21). Anything else is refused.
export const MANAGER_METHODS = {
    fourthwallManager: ['connectShop', 'disconnectShop', 'setRouting', 'getGuildConfig', 'setGuildConfig', 'handleEvent'],
    // resolveUsername / reviewAppeal / getNetworkCheck / getNetworkStats were missing (H-884): the super-admin
    // "Add entry" and report approval threw "manager.resolveUsername is not a function", and appeal review and the
    // per-server check / network panels got no manager. tests/bot-bridge.test.js now reads the dashboard's calls.
    globalBanManager: ['loadBanCache', 'submitAppeal', 'reportUser', 'voteOnReport', 'resolveUsername', 'reviewAppeal', 'acceptAppealHere', 'getNetworkCheck', 'getNetworkStats',
        'recordCrossGuildAction'],   // core/member-actions.js: a timeout, kick or ban from the member page
    pollsManager: ['createPoll', 'editPoll', 'endPoll'],
    giveawayManager: ['createGiveaway', 'endGiveaway'],
    reactionRoleManager: ['createReactionPanel'],
    // Member XP and XP events on the Leveling page. The last three are what shared code asks of the bot that serves a
    // server (games, achievements and level gates), whichever process that bot runs in.
    levelingManager: ['adjustMemberXP', 'resetServer', 'giveEarnedRewards', 'getActiveXPEvent', 'listXPEvents', 'startXPEvent', 'stopXPEvents', 'addXP', 'getUserRank', 'isEnabledForGuild'],
    // The main bot only (index.js): a Cannabis/Grow switch saved in the dashboard asks it to update that server's
    // per-server slash commands, 3 s after the last request (core/guild-scoped-deploy.js, core/opt-in-features.js).
    guildScopedDeployer: ['requestDeploy'],
};

/** Calls that open pages make over and over: logged at debug, here and at the caller. */
export const QUIET_RPC = new Set(['music.state']);

/** The whitelisted RPC methods, run against the real BotManager in this process. */
export function rpcHandlers(botManager) {
    const clientFor = ({ botId, guildId }) => (botId ? botManager.getClient(botId) : null) || (guildId ? botManager.getClientForGuild(guildId) : null) || botManager.getDefaultClient();
    return {
        'bots.add': async (cfg) => { const c = await botManager.addCustomBot(cfg); return { ok: true, botId: c?.botId || cfg?.bot_id }; },
        'bots.remove': async (botId) => { await botManager.removeCustomBot(botId); return { ok: true }; },
        'bots.relogin': async (botId) => { await botManager.reloginCustomBot(botId); return { ok: true }; },
        'bots.mapGuild': async (guildId, botId) => { botManager.updateGuildMapping(guildId, botId); return { ok: true }; },
        'bots.deployCommands': async (botId) => {
            const c = botManager.getClient(botId);
            if (!c) return { ok: false, error: 'unknown bot' };
            await botManager.deployCommandsForBot(c, botId);
            return { ok: true };
        },
        'bots.retryBlocked': async () => { await botManager.retryBlockedDeployments?.(); return { ok: true }; },
        'manager.call': async ({ botId, guildId, manager, method, args = [] }) => {
            if (!MANAGER_METHODS[manager]?.includes(method)) return { ok: false, error: `not allowed: ${manager}.${method}` };
            const c = clientFor({ botId, guildId });
            const m = c?.[manager] || (manager === 'pollsManager' ? global.pollsManager : null);
            if (!m || typeof m[method] !== 'function') return { ok: false, error: `${manager} not on this bot` };
            return { ok: true, result: toWire(await m[method](...args)) };
        },
        // Cards Against Humanity: a click on a game's Discord buttons that reached a custom-bot worker, run here where the
        // game is held (website-made games live in the bot process). core/cah-actions.js; plain JSON in and out.
        'cah.action': async ({ action, params } = {}) => {
            const { runCahAction, ownsCahGames } = await import('../cah-actions.js');
            return { ok: true, result: await runCahAction(action, params || {}, { rehydrate: ownsCahGames() }) };
        },
        // What the players in this process are playing (the super-admin Music activity page asks every process).
        'music.live': async () => { const { livePlays } = await import('../music-play-log.js'); return { ok: true, plays: livePlays() }; },
        // Re-run the permission-drift check for one server with notify: false (core/perm-drift-recheck.js): it stores
        // the new state for the overview banner and never posts or DMs. Runs only where the server's bot has its session.
        'permDrift.check': async ({ guildId, botId } = {}) => {
            if (!/^\d{17,20}$/.test(String(guildId || ''))) return { ok: false, error: 'bad guild id' };
            const guild = guildHere(botManager, guildId, botId);
            if (!guild?.members?.me) return { ok: false, error: 'no bot in this process serves that server' };
            const { checkGuild } = await import('../perm-drift.js');
            const state = await checkGuild(guild, { notify: false });
            return state ? { ok: true, state } : { ok: false, error: 'check did not run' };
        },
        // Erasing former members (the Moderation page): counting and deleting take minutes, so they run where the server's bot has its
        // session. core/member-erase.js asks for the rights of `by` itself and answers with { ok, text | jobId }.
        'erase.call': async ({ guildId, botId, action, ...args } = {}) => {
            const guild = guildHere(botManager, guildId, botId);
            if (!guild?.members?.me) return { ok: false, error: 'no bot in this process serves that server' };
            const { AT_BOT } = await import('../member-erase.js');
            if (!Object.hasOwn(AT_BOT, action)) return { ok: false, error: `not allowed: erase ${action}` };
            return { ok: true, result: await AT_BOT[action](guild, args) };
        },
        // The web player (core/music-web.js): what plays in a server as one of its members may see it, what that member does
        // with it, looking for songs, and lyrics. Runs where the server's bot has its session and its music.
        ...Object.fromEntries(['state', 'do', 'search', 'lyrics'].map((method) => [`music.${method}`,
            async (args) => (await import('../music-web.js')).answerMusic(botManager, method, args)])),
        // A button of a list on a dashboard page (a goal, a tournament, a word game channel ...) that has to work where the server's bot
        // is: core/page-lists. The dashboard has checked who pressed it and what was typed. Its refusals are answers, not failures.
        'lists.run': async (what = {}) => {
            const { runAtOwner } = await import('../page-lists/index.js');
            return { ok: true, result: await runAtOwner(botManager, what) };
        },
    };
}

// getBotStatus() counts every cached member of every guild: at most once per 30 s per bot, whatever the poll rate.
const statusMemo = new Map();
function memoStatus(botManager, key) {
    const hit = statusMemo.get(key);
    if (hit && Date.now() - hit.at < 30_000) return hit.v;
    let v = null;
    try { v = botManager.getBotStatus?.(key) || null; } catch { v = null; }
    statusMemo.set(key, { at: Date.now(), v });
    return v;
}

export function stateOf(botManager) {
    const bots = [];
    // Each bridge speaks only for the sessions THIS process holds (never for REST-only clients of other processes).
    const local = (k) => { const c = botManager.clients.get(k); return !!c && !c.isRemote; };
    for (const [key, c] of botManager.clients) {
        if (c.isRemote) continue;
        bots.push({
            key, botId: c.isDefaultBot ? 'default' : (c.botId || key), realId: c.user?.id || null, name: c.botName || c.user?.username || null,
            isDefaultBot: !!c.isDefaultBot, connected: typeof c.isReady === 'function' ? c.isReady() : false,
            ping: c.ws?.ping ?? -1, user: rawUser(c.user),
            shards: c.ws?.shards ? [...c.ws.shards.values()].map((s) => ({ id: s.id, status: s.status, ping: s.ping })) : [], applicationId: c.application?.id || null,
            guilds: [...c.guilds.cache.keys()], assignedGuilds: c.assignedGuilds || [],
            error: botManager.getBotError?.(c.botId || key) || null,
            status: memoStatus(botManager, key), readyAt: c.readyTimestamp || null,
        });
    }
    // Bots that run one feature only (the audit bot): the dashboard shows their own page and nothing else.
    const aux = [...(botManager.auxClients?.values?.() || [])].filter((a) => a.client && !a.client.isRemote).map((a) => ({
        key: a.key, label: a.label, page: a.page, connected: typeof a.client.isReady === 'function' ? a.client.isReady() : false,
        ping: a.client.ws?.ping ?? -1, user: rawUser(a.client.user), applicationId: a.client.application?.id || null,
        guilds: [...a.client.guilds.cache.keys()], status: a.key === 'audit' ? global.auditWatcherStatus || null : null,
    }));
    return {
        owner: OWNER, pid: process.pid, defaultBotId: botManager.defaultBotId || null, aux,
        starting: typeof botManager.isStarting === 'function' ? botManager.isStarting() : false,
        mapping: [...(botManager.guildBotMapping || new Map())].filter(([, k]) => local(k)),
        supervisor: botManager.supervisor?.summary?.() || null,
        bots, ts: Date.now(),
    };
}

/**
 * Publish gateway changes on cf:guild-delta while someone listens.
 * @param {object} o
 * @param {() => Iterable<object>} o.clients
 * @param {(channel: string, msg: string) => any} o.publish
 * @param {() => Promise<boolean>} o.consumersPresent
 */
export function createDeltaPublisher({ clients, publish, consumersPresent, botKeyOf = (c) => (c.isDefaultBot ? 'default' : c.botId), log = console }) {
    const attached = new WeakSet();
    let active = false;
    const stats = { published: 0, dropped: 0, active: false };

    function send(c, d) {
        if (!active) return;
        try {
            const r = publish(DELTA_CHANNEL, JSON.stringify({ botId: botKeyOf(c), ...d }));
            stats.published++;
            if (r && typeof r.catch === 'function') r.catch(() => { stats.dropped++; });
        } catch { stats.dropped++; }
    }

    function attach(c) {
        if (attached.has(c) || typeof c.on !== 'function' || c.isRemote) return;
        attached.add(c);
        const ch = (x) => send(c, { op: 'channel', guildId: x.guildId, raw: rawChannel(x) });
        const chGone = (x) => send(c, { op: 'channel-gone', guildId: x.guildId, id: x.id });
        c.on('channelCreate', ch); c.on('channelUpdate', (_o, n) => ch(n)); c.on('channelDelete', chGone);
        c.on('threadCreate', ch); c.on('threadUpdate', (_o, n) => ch(n)); c.on('threadDelete', chGone);
        const role = (r) => send(c, { op: 'role', guildId: r.guild.id, raw: rawRole(r) });
        c.on('roleCreate', role); c.on('roleUpdate', (_o, n) => role(n));
        c.on('roleDelete', (r) => send(c, { op: 'role-gone', guildId: r.guild.id, id: r.id }));
        const emoji = (e) => send(c, { op: 'emoji', guildId: e.guild.id, raw: rawEmoji(e) });
        c.on('emojiCreate', emoji); c.on('emojiUpdate', (_o, n) => emoji(n));
        c.on('emojiDelete', (e) => send(c, { op: 'emoji-gone', guildId: e.guild.id, id: e.id }));
        const member = (m) => send(c, { op: 'member', guildId: m.guild.id, raw: rawMember(m), memberCount: m.guild.memberCount });
        c.on('guildMemberAdd', member); c.on('guildMemberUpdate', (_o, n) => member(n));
        c.on('guildMemberRemove', (m) => send(c, { op: 'member-gone', guildId: m.guild.id, id: m.id, memberCount: m.guild.memberCount }));
        c.on('guildCreate', (g) => send(c, { op: 'guild', guildId: g.id, joined: true }));
        c.on('guildUpdate', (_o, g) => send(c, { op: 'guild', guildId: g.id }));
        c.on('guildDelete', (g) => send(c, { op: 'guild-gone', guildId: g.id }));
        for (const ev of ['clientReady', 'shardDisconnect', 'shardResume', 'invalidated']) c.on(ev, () => send(c, { op: 'state' }));
    }

    async function tick() {
        for (const c of clients()) attach(c);
        let present = false;
        try { present = await consumersPresent(); } catch { present = false; }
        if (present && !active) log.info?.('[BotBridge] a consumer is listening: publishing guild deltas');
        active = present; stats.active = present;
    }

    return { attach, tick, stats, get active() { return active; }, send };
}

/**
 * Start the owner-side bridge in this process.
 * @returns {Promise<{ server: http.Server, port: number, close: () => Promise<void>, publisher }>}
 */
export async function startBridge({ botManager, port = Number(process.env.CF_BRIDGE_PORT || (process.env.CF_STAGING === '1' ? 13041 : 3041)), host = '127.0.0.1', secret = bridgeSecret(), redis = null, log = console, tickMs = 5000 } = {}) {
    if (!secret) throw new Error('bot bridge: no CF_BRIDGE_SECRET or SESSION_SECRET to derive it from');
    const rpc = rpcHandlers(botManager);
    const counters = { requests: 0, denied: 0, rpc: 0, rpcErrors: 0 };

    const publisher = createDeltaPublisher({
        clients: () => botManager.clients.values(),
        publish: (ch, msg) => (redis ? redis.publish(ch, msg) : undefined),
        consumersPresent: async () => {
            if (!redis) return false;
            const [, keys] = await redis.scan('0', 'MATCH', `${CONSUMER_PREFIX}*`, 'COUNT', 100);
            return keys.length > 0;
        },
        log,
    });
    const timer = setInterval(() => publisher.tick().catch(() => {}), tickMs);
    timer.unref?.();
    publisher.tick().catch(() => {});

    const json = (res, code, body) => {
        const s = JSON.stringify(body);
        res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s), 'cache-control': 'no-store' });
        res.end(s);
    };

    // Each request runs under the caller's correlation id (X-CF-Cid, core/correlation.js), so what it logs here joins
    // the dashboard request (or other process) that made the call. X-CF-For says for whom; without the bridge's secret
    // nothing runs at all (handle).
    const server = http.createServer((req, res) => {
        const cid = acceptCorrelationId(req.headers[CID_HEADER]);
        if (!cid) return handle(req, res);
        return runWithCorrelation(cid, () => handle(req, res), acceptRequester(req.headers[FOR_HEADER]));
    });
    async function handle(req, res) {
        counters.requests++;
        if (!secretOk(req.headers['x-cf-bridge'], secret)) { counters.denied++; return json(res, 403, { error: 'forbidden' }); }
        const url = new URL(req.url, 'http://bridge');
        try {
            if (req.method === 'GET' && url.pathname === '/v1/state') return json(res, 200, stateOf(botManager));
            if (req.method === 'GET' && url.pathname === '/v1/health') return json(res, 200, { ok: true, owner: OWNER, counters, deltas: publisher.stats });
            if (req.method === 'GET' && (url.pathname === '/v1/guilds' || url.pathname === '/v1/guild')) {
                const key = url.searchParams.get('bot') || 'default';
                const auxKey = url.searchParams.get('aux');
                const c = auxKey ? botManager.auxClients?.get(auxKey)?.client
                    : key === 'default' ? botManager.getDefaultClient() : botManager.getClient(key);
                if (!c) return json(res, 404, { error: 'unknown bot' });
                if (url.pathname === '/v1/guilds') return json(res, 200, { botId: auxKey || key, guilds: [...c.guilds.cache.values()].map((g) => rawGuild(g)) });
                const g = c.guilds.cache.get(url.searchParams.get('guild') || '');
                if (!g) return json(res, 404, { error: 'guild not cached for this bot' });
                return json(res, 200, { botId: key, guild: rawGuild(g, { members: url.searchParams.get('members') === '1' }) });
            }
            if (req.method === 'POST' && url.pathname === '/v1/rpc') {
                const chunks = []; let size = 0;
                for await (const ch of req) { size += ch.length; if (size > MAX_BODY) return json(res, 413, { error: 'too large' }); chunks.push(ch); }
                const { method, args = [] } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                const fn = rpc[method];
                if (!fn) return json(res, 400, { error: `unknown method ${method}` });
                counters.rpc++;
                const t0 = Date.now();
                try {
                    const out = toWire(await fn(...(Array.isArray(args) ? args : [args])));
                    log[QUIET_RPC.has(method) ? 'debug' : 'info']?.(`[BotBridge] rpc ${method} ${out?.ok === false ? 'refused' : 'ok'} in ${Date.now() - t0} ms`);
                    return json(res, 200, out);
                } catch (err) {
                    counters.rpcErrors++;
                    log.warn?.(`[BotBridge] rpc ${method} failed in ${Date.now() - t0} ms: ${err.message}`);
                    return json(res, 200, { ok: false, error: err.message });
                }
            }
            return json(res, 404, { error: 'not found' });
        } catch (err) {
            return json(res, 500, { error: err.message });
        }
    }
    server.keepAliveTimeout = 30_000;
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
    const actual = server.address().port;
    log.info?.(`[BotBridge] listening on ${host}:${actual}`);
    return {
        server, port: actual, publisher, counters,
        close: () => new Promise((r) => { clearInterval(timer); server.close(() => r()); server.closeIdleConnections?.(); }),
    };
}

/** For index.js / worker entries: start the bridge with the process-wide Redis connection; never throws. */
export async function startBridgeForProcess({ botManager, log = console, port } = {}) {
    if (process.env.CF_BRIDGE === '0') return null;
    let redis = null;
    if (process.env.REDIS_HOST) {
        try {
            const { default: Redis } = await import('ioredis');
            redis = new Redis({
                host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT || 6379),
                username: process.env.REDIS_USERNAME || undefined, password: process.env.REDIS_PASSWORD || undefined,
                connectionName: 'cf-bot-bridge', maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 5000,
            });
            redis.on('error', () => { /* deltas pause; the consumer resyncs */ });
        } catch (err) { log.warn?.(`[BotBridge] no Redis, no deltas: ${err.message}`); }
    }
    // The previous process may still hold the port for a few seconds while pm2 replaces it.
    for (let attempt = 1; ; attempt++) {
        try {
            return await startBridge({ botManager, redis, log, ...(port ? { port } : {}) });
        } catch (err) {
            if (err.code === 'EADDRINUSE' && attempt < 30) { await new Promise((r) => setTimeout(r, 1000)); continue; }
            log.warn?.(`[BotBridge] not started: ${err.message}`);
            return null;
        }
    }
}
