// pm2 entry for cf-edge (ecosystem.config.cjs). The proxy itself is services/edge/edge.js.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { parseEnv } from 'node:util';
import { createEdge } from './edge.js';
import { listenHost } from '../../utils/listen-host.js';

const log = (msg, extra) => console.log(`${new Date().toISOString()} ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`);
const port = Number(process.env.CF_EDGE_PORT || 3001);

// The dash pool (cf-dashboard, reliability phase 2) and its settings come from .env so they change with a reload:
// CF_EDGE_DASH (members), CF_EDGE_DASH_ROUTES (prefixes it serves, "*" = all but bot-only), CF_EDGE_SHADOW_RATE
// (0..1 of GET requests replayed to it for comparison) and CF_EDGE_SHADOW_PATHS. The shadow secret is the one the
// dashboard derives (core/bot-bridge/shadow.js shadowSecret): HMAC of SESSION_SECRET.
try { process.loadEnvFile?.(process.env.CF_EDGE_ENV_FILE || '.env'); } catch { /* no .env: no dash pool */ }
const env = process.env;
const shadowSecret = env.CF_SHADOW_SECRET || (env.SESSION_SECRET ? crypto.createHmac('sha256', env.SESSION_SECRET).update('cf-shadow-v1').digest('hex') : null);
const shadowRate = Math.min(1, Math.max(0, Number(env.CF_EDGE_SHADOW_RATE || 0)));
const shadowLog = env.CF_EDGE_SHADOW_LOG || 'logs/edge-shadow.log';
const pools = { bot: env.CF_EDGE_BOT || '127.0.0.1:3011', web: env.CF_EDGE_WEB ?? '127.0.0.1:3021' };
if (env.CF_EDGE_DASH) pools.dash = env.CF_EDGE_DASH;
const edge = createEdge({
    pools,
    holdMs: Number(env.CF_EDGE_HOLD_MS || 45_000),
    log,
    dashRoutes: env.CF_EDGE_DASH_ROUTES || '',
    shadow: shadowSecret ? {
        secret: shadowSecret, rate: shadowRate, paths: env.CF_EDGE_SHADOW_PATHS || '/manage,/dashboard,/servers,/api/guilds,/bot-management',
        max: Number(env.CF_EDGE_SHADOW_MAX || 4),
        // every outcome goes to the log (path template only, no query string, no cookies); scripts/dash-flip-check.sh reads it
        onResult: (r) => { fs.appendFile(shadowLog, JSON.stringify(r) + '\n', () => {}); },
    } : null,
});
// Re-read the four dash settings from .env every 10 s: moving routes to cf-dashboard (or back) needs no restart.
const dashConfig = (e) => ({ dash: e.CF_EDGE_DASH || '', dashRoutes: e.CF_EDGE_DASH_ROUTES || '', shadowRate: e.CF_EDGE_SHADOW_RATE || '0', shadowPaths: e.CF_EDGE_SHADOW_PATHS || '/manage,/dashboard,/servers,/api/guilds,/bot-management' });
let lastConfig = JSON.stringify(dashConfig(env));
setInterval(() => {
    let parsed;
    try { parsed = parseEnv(fs.readFileSync(env.CF_EDGE_ENV_FILE || '.env', 'utf8')); } catch { return; }
    const next = dashConfig(parsed);
    const key = JSON.stringify(next);
    if (key === lastConfig) return;
    try { edge.configure(next); lastConfig = key; log('[edge] dash settings changed', next); } catch (err) { log(`[edge] dash settings rejected: ${err.message}`); }
}, 10_000).unref();
if (pools.dash) log(`[edge] dash pool ${pools.dash}; routes: ${env.CF_EDGE_DASH_ROUTES || '(none)'}; shadow rate ${shadowRate}`);

let listening = false;
// Loopback only by default: nginx (upstream cf_app 127.0.0.1:3001) is the only client. CF_EDGE_HOST=* listens on all.
const host = listenHost('CF_EDGE_HOST');
const listen = () => edge.server.listen({ port, host });
edge.server.on('listening', () => {
    listening = true;
    log(`[edge] listening on ${host || '*'}:${port} (pid ${process.pid})`);
    process.send?.('ready');
});
// During the one-time cutover the bot process still holds :3001 for a few seconds: keep trying.
edge.server.on('error', (err) => {
    if (!listening && err.code === 'EADDRINUSE') { setTimeout(listen, 250); return; }
    log(`[edge] server error: ${err.message}`);
});
listen();

let stopping = false;
const stop = async (sig) => {
    if (stopping) return;
    stopping = true;
    log(`[edge] ${sig}: draining (${edge.inflight} in flight)`);
    await edge.drain(Number(process.env.CF_EDGE_DRAIN_MS || 20_000));
    log('[edge] drained; exiting');
    process.exit(0);
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('message', (m) => { if (m === 'shutdown') stop('shutdown'); });
process.on('uncaughtException', (err) => { log(`[edge] uncaught: ${err?.stack || err}`); });
