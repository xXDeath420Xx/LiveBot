/*
 * Progress of long jobs, the same in every process (29 December 2026).
 *
 * The dashboard is two processes and the bots are others. A job (the verification setup, a check of everybody's name or avatar, a
 * scan, a tune-up) runs in the one that got the click; the page's next question may reach another one. While the job was only in
 * that process's memory the page could suddenly show nothing, and a second start went through.
 *
 *   const jobs = jobBoard('name-cleanse');
 *   const job = await jobs.start(guildId, { by });     null while one runs for this server, in whichever process
 *   job.checked++;                                     plain fields; the others see them within a second
 *   await jobs.finish(guildId, job);                   the result stays readable for a day
 *   await jobs.status(guildId)                         the running or last job, or null
 *
 * Kept in Redis. Starting takes a lock that lives 20 seconds and is renewed while the job runs, so a job whose process was restarted
 * shows as stopped and does not block the next one. Without Redis everything works inside one process, as it did before.
 */
import crypto from 'node:crypto';
import { defaultRedis } from '../utils/webhook-replay.js';

const LOCK_S = 20;
const KEEP_S = 24 * 3600;
const EVERY_MS = 1000;
/** After a failed connection: how long to do without instead of waiting for it on every call. */
const RETRY_MS = 30_000;

export const STOPPED = 'The bot was restarted while it ran. Start it again.';

export function jobBoard(kind, { getRedis = defaultRedis, everyMs = EVERY_MS } = {}) {
    const local = new Map();   // guildId -> the job this process runs or ran last
    const timers = new Map();  // job -> its interval
    const key = (guildId) => `cf:job:${kind}:${guildId}`;
    const lockKey = (guildId) => `${key(guildId)}:lock`;
    let downUntil = 0;

    /** Run one Redis step; undefined when there is no Redis, or not right now. */
    async function withRedis(fn) {
        if (Date.now() < downUntil) return undefined;
        try {
            const r = await getRedis();
            return r ? await fn(r) : undefined;
        } catch { downUntil = Date.now() + RETRY_MS; return undefined; }
    }

    const save = (guildId, job) => withRedis(async (r) => {
        await r.set(key(guildId), JSON.stringify(job), 'EX', KEEP_S);
        if (job.running) await r.expire(lockKey(guildId), LOCK_S); else await r.del(lockKey(guildId));
    });

    async function start(guildId, fields = {}) {
        const before = local.get(guildId);
        if (before?.running) return null;
        const job = { running: true, startedAt: Date.now(), ...fields };
        local.set(guildId, job);   // before the first await: a second start in this process sees it
        const claim = await withRedis((r) => r.set(lockKey(guildId), crypto.randomUUID(), 'EX', LOCK_S, 'NX'));
        if (claim === null) {      // Redis answered "taken": it runs in another process
            if (before) local.set(guildId, before); else local.delete(guildId);
            return null;
        }
        await save(guildId, job);
        const timer = setInterval(() => { void save(guildId, job); }, everyMs);
        timer.unref?.();
        timers.set(job, timer);
        return job;
    }

    async function finish(guildId, job) {
        clearInterval(timers.get(job));
        timers.delete(job);
        job.running = false;
        job.finishedAt = Date.now();
        await save(guildId, job);
    }

    async function status(guildId) {
        const mine = local.get(guildId) || null;
        if (mine?.running) return { ...mine };
        const shared = await withRedis(async (r) => {
            const text = await r.get(key(guildId));
            const job = text ? JSON.parse(text) : null;
            if (job?.running && !await r.exists(lockKey(guildId))) return { ...job, running: false, error: job.error || STOPPED };
            return job;
        });
        const last = shared && shared.startedAt >= (mine?.startedAt ?? 0) ? shared : mine;
        return last ? { ...last } : null;
    }

    return { start, finish, status, _reset: () => { for (const t of timers.values()) clearInterval(t); timers.clear(); local.clear(); } };
}

export default { jobBoard, STOPPED };
