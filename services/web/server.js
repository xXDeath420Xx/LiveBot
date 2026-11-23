/*
 * cf-web: the first part of the dashboard that runs outside the bot process (2026-11-21, reliability item 1).
 *
 * It serves the CertiFried Studio download files and the auto-update feed (/downloads/studio/<file>, including
 * latest.yml that Studio polls) with the same router the dashboard uses (dashboard/routes/downloads.js), so the
 * update check keeps working while the bot restarts or if it crashes. It needs no Discord client, session or
 * database. cf-edge (services/edge/edge.js) sends those paths here first and falls back to the bot's dashboard.
 *
 * pm2 cluster mode, 2 instances on one port (ecosystem.config.cjs). Graceful reload: a worker sends
 * process.send('ready') once listening (wait_ready); on SIGINT it stops accepting (server.close), lets current
 * downloads finish (up to 25 s; a 135 MB installer at a few MB/s) and exits.
 *
 * Tested in tests/web-server.test.js.
 */
import express from 'express';
import downloadsRouter from '../../dashboard/routes/downloads.js';

/** The app: /healthz, the download files, 404 for anything else (cf-edge never sends anything else). */
export function createWebApp() {
    const app = express();
    app.disable('x-powered-by');
    app.set('etag', false);
    app.set('trust proxy', 1);
    app.get('/healthz', (req, res) => { res.set('Cache-Control', 'no-store').json({ ok: true, pid: process.pid }); });
    // Only the files: the /downloads/studio page needs the site's views and session, so it stays in the dashboard.
    app.use((req, res, next) => (/^\/downloads\/studio\/[^/]+$/.test(req.path) ? downloadsRouter(req, res, next) : next()));
    app.use((req, res) => { res.status(404).type('text/plain').send('Not found'); });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => { if (!res.headersSent) res.status(500).type('text/plain').send('Server error'); else res.destroy(); });
    return app;
}

/** Listen, then stop gracefully on a signal. Returns the http.Server. */
export function runWebServer({ port = Number(process.env.CF_WEB_PORT || 3021), host = process.env.CF_WEB_HOST || '127.0.0.1', drainMs = 25_000, log = console.log } = {}) {
    const app = createWebApp();
    let inflight = 0;
    const server = app.listen(port, host, () => {
        log(`${new Date().toISOString()} [web] listening on ${host}:${port} (pid ${process.pid})`);
        process.send?.('ready');
    });
    server.keepAliveTimeout = 5_000;
    server.on('request', (req, res) => { inflight++; res.on('close', () => { inflight--; }); });
    let stopping = false;
    const stop = (sig) => {
        if (stopping) return; stopping = true;
        log(`${new Date().toISOString()} [web] ${sig}: draining (${inflight} in flight)`);
        server.close();
        server.closeIdleConnections?.();
        const t0 = Date.now();
        const tick = setInterval(() => {
            server.closeIdleConnections?.();
            if (inflight <= 0 || Date.now() - t0 > drainMs) { clearInterval(tick); server.closeAllConnections?.(); process.exit(0); }
        }, 100);
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('message', (m) => { if (m === 'shutdown') stop('shutdown'); });
    return server;
}
