/**
 * PM2 process definition for the bot network.
 *
 * Previously the process was started ad-hoc (`pm2 start index.js`) with the
 * heap size passed as an interpreter arg and nothing else configured, so there
 * was no memory ceiling. That matters here more than in a typical Node service:
 * initializeManagers() builds ~30 manager objects per bot client and is called
 * once per custom bot, so at 41 bots the process holds ~1,200 manager instances
 * plus their caches. RSS sits around 2.5GB on a host that is already into swap.
 *
 * max_memory_restart is a backstop, not a fix — the real fix is hoisting shared
 * immutable data (phishing domain set, word banks, card decks) to process-level
 * singletons instead of per-client copies. Until that lands, a bounded restart
 * beats an OOM kill, because an OOM kill takes all 41 bots down at once with no
 * graceful shutdown.
 *
 * Set above the observed steady state (~2.5GB) and below the 4096MB heap cap so
 * PM2 recycles before V8 hits a hard allocation failure.
 *
 * Usage:
 *   pm2 start ecosystem.config.cjs
 *   pm2 reload ecosystem.config.cjs --update-env
 *
 * .cjs because package.json declares "type": "module" and PM2 requires CommonJS.
 */
// CF_NODE: node binary for the apps (deploy/switch scripts set it; default = the pm2 daemon's own node).
// Logs go under PM2_HOME (death's ~/.pm2 before the 2026-11 app-user switch, /var/lib/certifried/.pm2 after).
const PM2_LOGS = `${process.env.PM2_HOME || `${process.env.HOME}/.pm2`}/logs`;
const NODE = process.env.CF_NODE || undefined;

module.exports = {
    apps: [
        {
            name: 'CertiFriedUtility',
            script: 'index.js',
            cwd: '/home/death/CertiFriedUtility',
            interpreter: NODE,
            exec_mode: 'fork',
            instances: 1,

            // Discord.js keeps a lot of live state (guild/member/channel caches
            // across 41 clients). 4GB heap, recycle at 3GB RSS.
            node_args: '--max-old-space-size=4096 --heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/home/death/heapsnaps',
            max_memory_restart: '3000M',

            autorestart: true,
            // Don't let a boot-loop hammer the Discord API and burn the
            // 200/day command-create budget on repeated deploys.
            min_uptime: '60s',
            max_restarts: 10,
            restart_delay: 5000,
            exp_backoff_restart_delay: 1000,

            watch: false,
            kill_timeout: 10000,

            env: {
                NODE_ENV: 'production',
                // getaddrinfo runs on the libuv thread pool (4 threads by default). When the
                // host resolver is slow every lookup holds a thread for seconds, so Discord
                // logins and DB connects queued behind them and timed out (2026-11-14).
                UV_THREADPOOL_SIZE: '32',
                // The dashboard's port behind cf-edge (below). Also set in .env, because `pm2 restart NAME` keeps the
                // env the app was first started with and deploy.sh restarts the bot by name.
                CF_DASHBOARD_BACKEND_PORT: '3011',
            },

            error_file: `${PM2_LOGS}/CertiFriedUtility-error.log`,
            out_file: `${PM2_LOGS}/CertiFriedUtility-out.log`,
            time: true,
        },
        {
            // Greenhouse Tycoon (services/cfx, docs/greenhouse-cutover.md). Its own process so the game keeps
            // running through bot restarts; LiteSpeed sends /gh-api/ here.
            name: 'greenhouse-tycoon',
            script: 'services/cfx/server.js',
            cwd: '/home/death/CertiFriedUtility',
            interpreter: NODE,
            exec_mode: 'fork',
            instances: 1,
            node_args: '--max-old-space-size=512',
            max_memory_restart: '400M',
            autorestart: true,
            min_uptime: '30s',
            max_restarts: 10,
            restart_delay: 5000,
            watch: false,
            kill_timeout: 10000,
            env: { NODE_ENV: 'production', CFX2_PORT: '4021' },
            time: true,
        },
        {
            // cf-edge (services/edge/edge.js, 2026-11-21): owns :3001 (nginx's cf_app upstream) and passes requests to
            // the dashboard on 127.0.0.1:3011 and cf-web on 127.0.0.1:3021, holding them while either restarts, so a
            // promote no longer shows Cloudflare 502s. Two cluster workers share the port; `pm2 reload cf-edge` replaces
            // them one at a time (wait_ready: a worker reports ready once it listens; the old one drains, then exits).
            name: 'cf-edge',
            script: 'services/edge/run.js',
            cwd: '/home/death/CertiFriedUtility',
            exec_mode: 'cluster',
            instances: 2,
            node_args: '--max-old-space-size=160',
            max_memory_restart: '200M',
            wait_ready: true,
            listen_timeout: 10000,
            kill_timeout: 25000,
            autorestart: true,
            min_uptime: '10s',
            max_restarts: 50,
            restart_delay: 1000,
            exp_backoff_restart_delay: 500,
            watch: false,
            env: { NODE_ENV: 'production', CF_EDGE_PORT: '3001', CF_EDGE_BOT: '127.0.0.1:3011', CF_EDGE_WEB: '127.0.0.1:3021', CF_EDGE_HOLD_MS: '45000' },
            time: true,
        },
        {
            // cf-web (services/web/server.js, 2026-11-21): the Studio download files and update feed outside the bot
            // process. Two cluster workers on 127.0.0.1:3021, graceful reload as cf-edge.
            name: 'cf-web',
            script: 'services/web/run.js',
            cwd: '/home/death/CertiFriedUtility',
            exec_mode: 'cluster',
            instances: 2,
            node_args: '--max-old-space-size=192',
            max_memory_restart: '250M',
            wait_ready: true,
            listen_timeout: 10000,
            kill_timeout: 30000,
            autorestart: true,
            min_uptime: '10s',
            max_restarts: 50,
            restart_delay: 1000,
            exp_backoff_restart_delay: 500,
            watch: false,
            env: { NODE_ENV: 'production', CF_WEB_PORT: '3021', LOG_DIR: '/home/death/CertiFriedUtility/logs/web' },
            time: true,
        },
        {
            // cf-dashboard (services/dashboard/run.js, reliability phase 2): the web dashboard without a Discord gateway
            // session; the bots are reached through the bot bridge (core/bot-bridge/, 127.0.0.1:3041). Two cluster
            // workers on 127.0.0.1:3013, reloaded one at a time like cf-edge. Started by deploy.sh only while .env has
            // CF_DASHBOARD_APP=1; cf-edge sends it the routes in CF_EDGE_DASH_ROUTES (or shadow copies, CF_EDGE_SHADOW_RATE).
            name: 'cf-dashboard',
            script: 'services/dashboard/run.js',
            cwd: '/home/death/CertiFriedUtility',
            interpreter: NODE,
            exec_mode: 'cluster',
            instances: 2,
            node_args: '--max-old-space-size=2048',
            max_memory_restart: '1800M',
            wait_ready: true,
            listen_timeout: 120000,
            kill_timeout: 15000,
            autorestart: true,
            min_uptime: '30s',
            max_restarts: 20,
            restart_delay: 2000,
            exp_backoff_restart_delay: 1000,
            watch: false,
            env: { NODE_ENV: 'production', CF_PROCESS_ROLE: 'dashboard', CF_DASHBOARD_BACKEND_PORT: '3013', UV_THREADPOOL_SIZE: '16', LOG_DIR: '/home/death/CertiFriedUtility/logs/dashboard' },
            time: true,
        },
        {
            // cf-bots (index.js with CF_PROCESS_ROLE=worker, reliability phase 2): custom-bot workers. Each runs the gateway
            // sessions, events, commands, managers and per-bot schedulers of the custom bots core/bot-workers.js assigns
            // to it (stable hash of the bot id), with the strict Redis lease, its own bot bridge (127.0.0.1:3042+i) and the
            // supervisor; a crash takes down only that worker's bots and pm2 restarts it with backoff. Started by
            // deploy.sh only while .env has CF_BOT_WORKERS=2 (must equal `instances`); 0 or unset = every custom bot in
            // the bot process, as before. increment_var gives instance i CF_WORKER_ID=i.
            name: 'cf-bots',
            script: 'index.js',
            cwd: '/home/death/CertiFriedUtility',
            interpreter: NODE,
            exec_mode: 'fork',
            instances: 2,
            increment_var: 'CF_WORKER_ID',
            node_args: '--max-old-space-size=2048',
            max_memory_restart: '1800M',
            autorestart: true,
            min_uptime: '60s',
            max_restarts: 10,
            restart_delay: 5000,
            exp_backoff_restart_delay: 1000,
            kill_timeout: 10000,
            watch: false,
            env: { NODE_ENV: 'production', CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: 0, UV_THREADPOOL_SIZE: '16', LOG_DIR: '/home/death/CertiFriedUtility/logs/workers' },
            time: true,
        },
        {
            // CertiFried-Cinema (cinema/index.js): /movie and /watch stream Jellyfin titles into a voice channel. A
            // separate process with its own cinema/.env (CINEMA_USER_TOKEN; gitignored, never in the main .env), a
            // loopback control API for the bot (utils/cinema-client.js) on 127.0.0.1:8097. Not in deploy.sh's restart
            // set: it restarts rarely and only by hand. First start (2026-11-22, after the 11-20 move left it behind):
            // /home/death/migration/root-pending/cinema-restore.sh.
            name: 'CertiFried-Cinema',
            script: 'cinema/index.js',
            cwd: '/home/death/CertiFriedUtility',
            interpreter: NODE,
            exec_mode: 'fork',
            instances: 1,
            autorestart: true,
            min_uptime: '60s',
            max_restarts: 10,
            restart_delay: 10000,
            exp_backoff_restart_delay: 2000,
            max_memory_restart: '1500M',
            kill_timeout: 10000,
            watch: false,
            env: { NODE_ENV: 'production', CINEMA_SERVICE_PORT: '8097' },
            time: true,
        },
    ],
};
