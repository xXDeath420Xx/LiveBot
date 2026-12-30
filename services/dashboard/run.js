// pm2 entry for cf-dashboard (ecosystem.config.cjs; reliability phase 2): the web dashboard in its own processes, with
// no Discord gateway session. The bots are reached through the bot bridge (core/bot-bridge/consumer.js): REST-only
// clients filled from the owner processes' guild snapshots, lifecycle and manager calls as RPC. cf-edge sends the
// dashboard's routes here (or, while proving it, only shadow copies of GET requests; core/bot-bridge/shadow.js).
process.env.CF_PROCESS_ROLE = 'dashboard';
process.title = 'cf-dashboard';   // ps/top show which processes are the dashboard
import 'dotenv/config';

const { default: logger } = await import('../../utils/logger.js');
const { default: botManager } = await import('../../core/bot-manager.js');
const { attachBridgeConsumer, dbTokenSource, parseEndpoints } = await import('../../core/bot-bridge/consumer.js');
const { workerCount, workerEndpointSpec } = await import('../../core/bot-workers.js');
const { guardPool, guardRest } = await import('../../core/bot-bridge/shadow.js');
const { startCacheBus } = await import('../../core/cache-bus.js');
const { default: pool } = await import('../../utils/db.js');
const { default: encryption } = await import('../../utils/encryption.js');
const { REST } = await import('discord.js');

// Shadow requests never write (SQL or Discord), whatever the route does.
guardPool(pool);
guardRest(REST);
// Message deletes from the dashboard are attributed in the delete logs too (core/rest-delete-hook.js).
await (await import('../../core/rest-delete-hook.js')).installRestDeleteHook({ log: logger });

await startCacheBus({ log: logger });
// The servers' own embed colours: what a page posts looks like what the bot posts (kept current over the cache bus).
await (await import('../../core/guild-theme.js')).loadThemes();
// Viewer opt-outs (core/viewer-optouts.js): the stream bot and EventSub run here and leave those viewers out.
await (await import('../../core/viewer-optouts.js')).startViewerOptOuts();

// The command collection the bot process loads at startup (the /commands page and per-guild command settings read
// client.commands): load the same files here, once, shared by every bridge client.
{
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { Collection } = await import('discord.js');
    const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'commands');
    const commands = new Collection();
    for (const folder of fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isDirectory())) {
        for (const file of fs.readdirSync(path.join(dir, folder)).filter((f) => f.endsWith('.js'))) {
            try {
                const filePath = path.join(dir, folder, file);
                const mod = await import(`file://${filePath}`);
                if (mod.default?.data && mod.default?.execute) { mod.default.__filePath = filePath; commands.set(mod.default.data.name, mod.default); }
            } catch (err) { logger.warn(`[cf-dashboard] command ${folder}/${file} not loaded: ${err.message}`); }
        }
    }
    botManager.sharedCommands = commands;
    // What can be typed and under which name: the public command list, "From Discord", shortcuts, names for custom commands.
    (await import('../../core/universal-commands.js')).buildIndex({ commands });
    logger.info(`[cf-dashboard] ${commands.size} command(s) loaded`);
}

const redisOpts = () => ({
    host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT || 6379),
    username: process.env.REDIS_USERNAME || undefined, password: process.env.REDIS_PASSWORD || undefined,
    maxRetriesPerRequest: 2, connectTimeout: 5000,
});
let sub = null, cmd = null;
if (process.env.REDIS_HOST) {
    const { default: Redis } = await import('ioredis');
    sub = new Redis({ ...redisOpts(), connectionName: 'cf-dashboard-deltas' });
    cmd = new Redis({ ...redisOpts(), connectionName: 'cf-dashboard-bridge' });
    sub.on('error', () => {}); cmd.on('error', () => {});
}

// Every process that owns bot sessions: the bot process (main bot + bots not moved) and, with CF_BOT_WORKERS set, each
// custom-bot worker. Without the workers this process saw only the bot process's bots, so /api/health reported
// customBots=0 and pages for a moved bot found no client (BotsBelowExpected firing from 2026-11-21 17:06Z).
const bridgeEndpoints = parseEndpoints(process.env.CF_BRIDGE_ENDPOINTS
    || [process.env.CF_STAGING === '1' ? 'main=127.0.0.1:13041' : 'main=127.0.0.1:3041', workerCount() ? workerEndpointSpec() : '']
        .filter(Boolean).join(','));

// The owners may be restarting (a promote): keep trying, the edge holds requests meanwhile (this worker is not
// "ready" until it listens, which is after this).
let consumer = null;
for (let attempt = 1; !consumer; attempt++) {
    try {
        consumer = await attachBridgeConsumer(botManager, { endpoints: bridgeEndpoints, getToken: dbTokenSource({ pool, encryption }), sub, cmd, log: logger });
    } catch (err) {
        logger.warn(`[cf-dashboard] bot bridge not reachable yet (attempt ${attempt}): ${err.message}`);
        await new Promise((r) => setTimeout(r, Math.min(5000, 500 * attempt)));
    }
}
// dashboard/server.js keeps the main bot client it is started with (/status, app.locals.client). If this worker
// started while the bot process was restarting, the bridge had no bots yet: wait for the main bot (up to 2 min).
for (let i = 0; !botManager.getDefaultClient() && i < 240; i++) {
    if (i % 20 === 0) logger.warn('[cf-dashboard] waiting for the main bot from the bot bridge');
    await new Promise((r) => setTimeout(r, 500));
    await consumer.refreshState().catch(() => {});
}
// Still nothing: start with a placeholder main client (disconnected until the bridge answers; then filled in place).
if (!botManager.getDefaultClient()) { logger.warn('[cf-dashboard] main bot not reported yet: starting with a placeholder'); consumer.placeholderDefault(); }
global.botManager = botManager;
global.bridgeConsumer = consumer;
// global.pollsManager is the main bot's, through the bridge (server.js falls back to it for polls).
global.pollsManager = botManager.getDefaultClient()?.pollsManager || null;
{   // which process serves which bots (custom-bot workers, reliability phase 3)
    const per = {};
    for (const c of botManager.clients.values()) per[c.bridgeEndpoint || 'main'] = (per[c.bridgeEndpoint || 'main'] || 0) + 1;
    logger.info(`[cf-dashboard] bridge ready: ${botManager.clients.size} bot(s) (${Object.entries(per).map(([k, v]) => `${k} ${v}`).join(', ')}), ${[...botManager.clients.values()].reduce((n, c) => n + c.guilds.cache.size, 0)} guild(s)`);
}

const { default: dashboard } = await import('../../dashboard/server.js');
dashboard.start(botManager.getDefaultClient());

process.on('uncaughtException', (err) => logger.error(`[cf-dashboard] uncaught: ${err?.stack || err}`));
process.on('unhandledRejection', (err) => logger.warn(`[cf-dashboard] unhandled rejection: ${err?.message || err}`));

// pm2 reload sends SIGINT: drop the bridge heartbeat key at once (dashboard/server.js drains the HTTP side), so the
// owners stop publishing deltas as soon as the last dashboard worker is gone instead of 30 s later.
process.once('SIGINT', () => { consumer?.stop?.().catch(() => {}); });
