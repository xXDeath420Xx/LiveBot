/*
 * Staging only: run the custom-bot workers as children of the staging bot (reliability phase 3).
 *
 * Production runs them as the pm2 app cf-bots (ecosystem.config.cjs). Staging runs as one systemd unit
 * (cf-staging-bot.service, user cfstaging, behind the egress guard) with no pm2, so with CF_STAGING=1,
 * CF_STAGING_WORKER_CHILDREN=1 and CF_BOT_WORKERS=N (set in /srv/staging/node-version.env, the unit's EnvironmentFile)
 * the staging bot forks N copies of index.js with CF_PROCESS_ROLE=worker and CF_WORKER_ID=i, inside the same unit,
 * user and guard. Like pm2's autorestart, a child that exits is started again (1 s, doubling to 30 s), which is what the
 * staging kill test relies on. Children stop with the parent.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { workerCount } from './bot-workers.js';

export function stagingWorkersWanted(env = process.env) {
    return env.CF_STAGING === '1' && env.CF_STAGING_WORKER_CHILDREN === '1' && String(env.CF_PROCESS_ROLE || 'bot') === 'bot' && workerCount(env) > 0;
}

export function startStagingWorkers({ env = process.env, cwd = process.cwd(), log = console, spawnImpl = spawn, script = 'index.js' } = {}) {
    if (!stagingWorkersWanted(env)) return null;
    const n = workerCount(env);
    const logDir = path.join(cwd, 'logs', 'workers');
    fs.mkdirSync(logDir, { recursive: true });
    const children = new Map();
    let stopping = false;
    const backoff = new Map();

    function start(i) {
        if (stopping) return;
        const out = fs.openSync(path.join(logDir, `worker-${i}.out.log`), 'a');
        const child = spawnImpl(process.execPath, [script], {
            cwd, stdio: ['ignore', out, out],
            env: { ...env, CF_PROCESS_ROLE: 'worker', CF_WORKER_ID: String(i), CF_STAGING_WORKER_CHILDREN: '0', LOG_DIR: logDir },
        });
        fs.closeSync(out);
        const startedAt = Date.now();
        children.set(i, child);
        log.info?.(`[StagingWorkers] worker ${i} started (pid ${child.pid})`);
        child.on('exit', (code, signal) => {
            children.delete(i);
            if (stopping) return;
            // a child that ran for a minute starts again at once; one that keeps dying backs off to 30 s
            const wait = Date.now() - startedAt > 60_000 ? 1000 : Math.min(30_000, (backoff.get(i) || 500) * 2);
            backoff.set(i, wait);
            log.warn?.(`[StagingWorkers] worker ${i} exited (${signal || code}); starting it again in ${wait} ms`);
            setTimeout(() => start(i), wait).unref?.();
        });
    }
    for (let i = 0; i < n; i++) start(i);

    // The staging kill test: the deploy user cannot signal the staging unit's processes, so it drops
    // logs/workers/kill-worker-<i> and this parent SIGKILLs that child (then restarts it like any other exit).
    const killer = setInterval(() => {
        for (const [i, child] of children) {
            const f = path.join(logDir, `kill-worker-${i}`);
            if (!fs.existsSync(f)) continue;
            try { fs.unlinkSync(f); } catch { /* raced */ }
            log.warn?.(`[StagingWorkers] kill test: SIGKILL worker ${i} (pid ${child.pid})`);
            try { child.kill('SIGKILL'); } catch { /* gone */ }
        }
    }, 1000);
    killer.unref?.();

    const stop = () => { stopping = true; clearInterval(killer); for (const c of children.values()) { try { c.kill('SIGTERM'); } catch { /* gone */ } } };
    process.once('exit', stop);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return { children, stop, count: n };
}
