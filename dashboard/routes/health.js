/*
 * GET /api/health, no sign-in needed.
 *
 * To a request made on this server it tells everything: the metrics collector (every 30 s: the alerts "bot unhealthy" and "bots
 * below expected"), scripts/deploy.sh and the boot test ask 127.0.0.1. To everybody else only up or down and the time: the
 * check from server2 (ops/heartbeat/server2-heartbeat.sh) looks for "status":"healthy". Memory, table sizes, process names and
 * the names of bots that are offline are nobody else's business.
 */
import express from 'express';
import { fromThisMachine } from '../../utils/local-request.js';

export function healthRouter({ pool, client = () => null }) {
    const router = express.Router();

    // message_logs has no time limit since migration 488 (2026-11-22): its size goes out on /api/health so the
    // monitoring collector can alert at 20 GB. information_schema figures (TABLE_ROWS is InnoDB's estimate), cached 5 min.
    let messageLogsSize = { at: 0, value: null };
    const messageLogsStorage = async () => {
        if (Date.now() - messageLogsSize.at < 5 * 60_000) return messageLogsSize.value;
        messageLogsSize.at = Date.now();
        try {
            const [rows] = await pool.execute(
                `SELECT TABLE_ROWS AS approxRows, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes
                   FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'message_logs'`);
            const r = rows?.[0];
            messageLogsSize.value = r ? { approxRows: Number(r.approxRows) || 0, dataBytes: Number(r.dataBytes) || 0, indexBytes: Number(r.indexBytes) || 0 } : null;
        } catch { messageLogsSize.value = null; }
        return messageLogsSize.value;
    };

    router.get('/api/health', async (req, res) => {
        const details = fromThisMachine(req);
        try {
            const botManager = global.botManager;
            const uptime = process.uptime();

            // DB check
            let dbOk = false;
            let dbLatency = 0;
            try {
                const start = Date.now();
                await pool.execute('SELECT 1');
                dbLatency = Date.now() - start;
                dbOk = true;
            } catch { /* db down */ }
            if (!details) return res.json({ status: dbOk ? 'healthy' : 'unhealthy', timestamp: new Date().toISOString() });

            // Main bot gateway
            const mainBot = client();
            const mainStatus = mainBot?.ws?.status === 0 ? 'connected' : 'disconnected';
            const mainPing = mainBot?.ws?.ping || -1;

            // Custom bots
            const customBots = [];
            if (botManager) {
                // custom bots whose session is in a worker (botManager.remoteClients) count too (reliability phase 2)
                for (const [botId, botClient] of (botManager.allClientEntries?.() || botManager.clients)) {
                    if (botId === 'default') continue;
                    customBots.push({
                        id: botId,
                        name: botClient.user?.username || 'unknown',
                        status: botClient.ws?.status === 0 ? 'connected' : 'disconnected',
                        ping: botClient.ws?.ping || -1,
                        guilds: botClient.guilds?.cache?.size || 0
                    });
                }
            }

            const allConnected = mainStatus === 'connected' && customBots.every(b => b.status === 'connected');
            const disconnected = customBots.filter(b => b.status !== 'connected');

            res.json({
                status: dbOk && allConnected ? 'healthy' : dbOk ? 'degraded' : 'unhealthy',
                uptime: Math.floor(uptime),
                uptimeFormatted: `${Math.floor(uptime / 86400)}d ${Math.floor((uptime % 86400) / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
                database: { ok: dbOk, latencyMs: dbLatency },
                gateway: {
                    main: { status: mainStatus, ping: mainPing, guilds: mainBot?.guilds?.cache?.size || 0 },
                    customBots: customBots.length,
                    allConnected,
                    disconnected: disconnected.length > 0 ? disconnected.map(b => b.name) : [],
                    // per-bot restarts with backoff (core/bot-supervisor.js): counts only
                    supervisor: botManager?.supervisor?.summary?.() || null
                },
                // bot bridge (core/bot-bridge/, reliability phase 2): counts only
                bridge: global.botBridge ? { port: global.botBridge.port, requests: global.botBridge.counters.requests, rpc: global.botBridge.counters.rpc, deltasActive: !!global.botBridge.publisher?.stats?.active } : null,
                remoteBots: botManager?.remoteClients?.size || 0,
                // custom bots per worker process (reliability phase 3 rollout): { w0: n, w1: n }, connected ones only
                workerBots: (() => { const o = {}; for (const c of botManager?.remoteClients?.values?.() || []) { if (c.isDefaultBot || !c.bridgeEndpoint) continue; const k = c.bridgeEndpoint; o[k] = (o[k] || 0) + (c.isReady?.() ? 1 : 0); } return o; })(),
                bridgeConsumer: global.bridgeConsumer ? (({ stateOk, stateErrors, deltas, rpc, rpcErrors, lastStateAt }) => ({ stateOk, stateErrors, deltas, rpc, rpcErrors, lastStateAt }))(global.bridgeConsumer.stats) : null,
                // cross-process cache invalidation (core/cache-bus.js, reliability phase 2): counts only
                cacheBus: await import('../../core/cache-bus.js').then((m) => m.cacheBusStatus()).catch(() => null),
                storage: { messageLogs: await messageLogsStorage() },
                memory: {
                    rss: Math.round(process.memoryUsage().rss / 1024 / 1024),
                    heap: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
                },
                timestamp: new Date().toISOString()
            });
        } catch (error) {
            res.status(500).json({ status: 'error', ...(details ? { error: error.message } : {}) });
        }
    });

    return router;
}

export default healthRouter;
