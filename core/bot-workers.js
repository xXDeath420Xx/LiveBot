/*
 * Custom-bot worker pool assignment (2026-11-21, reliability phase 2).
 *
 * CF_BOT_WORKERS=N (default 0 = no workers: every custom bot runs in the bot process, as before) runs custom bots in
 * N worker processes (pm2 app cf-bots, services/bot-worker/run.js), so a crash or a stuck event loop takes down only
 * that worker's bots. CF_BOT_WORKER_BOTS chooses which bots move: "all", or a comma list of bot ids (move a few first).
 * A bot's worker is a stable hash of its id, so it stays put across restarts and only moves when N changes.
 *
 * The bot process skips the bots assigned to a worker and reaches them through that worker's bot bridge (REST-only
 * clients, core/bot-bridge/consumer.js mode 'remote'). Each worker takes the Redis gateway lease strictly
 * (CF_BOT_LEASE_STRICT=1), so a bot never has two sessions even while processes overlap during a restart.
 *
 * Tested in tests/bot-workers.test.js.
 */
import crypto from 'node:crypto';
import { ROLLOUT } from './bot-loop-routing.js';

export const WORKER_PORT_BASE = 3042;      // worker i: bridge on 127.0.0.1:3042+i (main 3041); staging +10000

export function workerCount(env = process.env) {
    const n = Number(env.CF_BOT_WORKERS || 0);
    return Number.isInteger(n) && n > 0 && n <= 16 ? n : 0;
}

/** The worker index a custom bot runs in, or null when it runs in the bot process. */
export function assignedWorker(botId, env = process.env) {
    const n = workerCount(env);
    if (!n || !botId) return null;
    const which = String(env.CF_BOT_WORKER_BOTS || 'all').trim();
    if (which.startsWith('rollout:')) { if (!inRollout(String(botId), Number(which.slice(8)))) return null; }
    else if (which !== 'all' && !which.split(',').map((s) => s.trim()).includes(String(botId))) return null;
    const h = crypto.createHash('sha1').update(String(botId)).digest();
    return h.readUInt32BE(0) % n;
}

/**
 * CF_BOT_WORKER_BOTS=rollout:N moves the bots of steps 1..N of core/bot-loop-routing.js ROLLOUT (reliability phase 3).
 * The list lives in code, not .env: .env values are scanned as secrets, and bot ids appear all over the tree.
 */
export function inRollout(botId, step, rollout = ROLLOUT) {
    if (!Number.isInteger(step) || step < 1) return false;
    return rollout.filter((s) => s.step <= step).some((s) => s.all || (s.allExcept && !s.allExcept.includes(botId)) || (Array.isArray(s.bots) && s.bots.includes(botId)));
}

export function workerPort(i, env = process.env) {
    return (env.CF_STAGING === '1' ? 10000 : 0) + WORKER_PORT_BASE + Number(i);
}

/** Bridge endpoints of every worker ("w0=127.0.0.1:3042,..."), for the bot process and cf-dashboard. */
export function workerEndpointSpec(env = process.env) {
    const n = workerCount(env);
    return Array.from({ length: n }, (_, i) => `w${i}=127.0.0.1:${workerPort(i, env)}`).join(',');
}

/**
 * This process's worker index. pm2 sets NODE_APP_INSTANCE per instance, and that wins: on prod-20261121-163443
 * `pm2 startOrRestart --update-env` rewrote the increment_var CF_WORKER_ID to 0 on BOTH cf-bots instances, so both
 * ran as worker 0 and worker 1's bots ran nowhere for 7 min. CF_WORKER_ID is for processes pm2 does not start
 * (the staging children, core/staging-workers.js).
 */
export function thisWorkerId(env = process.env) {
    const v = env.NODE_APP_INSTANCE ?? env.CF_WORKER_ID ?? '0';
    const i = Number(v);
    return Number.isInteger(i) && i >= 0 ? i : 0;
}

/*
 * Which process holds a bot's gateway session (reliability phase 3). Voice, music and other gateway-bound state of a
 * guild belong to that process only: the bot process for the main bot and every bot not moved to a worker, worker i
 * for the bots assignedWorker() puts there. Restart recovery (music queues, recordings, transcription sessions, camp
 * channels, music panels) uses this so one process never closes or replays another one's state.
 */
const isWorkerRole = (env) => String(env.CF_PROCESS_ROLE || '') === 'worker';

/** True when THIS process runs the gateway session of `botId` (null/'default' = the main bot). */
export function processOwnsBot(botId, env = process.env) {
    // offline mode (staging) never starts a customer bot, so a worker there owns nothing
    if (isWorkerRole(env) && env.CF_OFFLINE_MODE === '1') return false;
    const w = (botId == null || botId === '' || botId === 'default') ? null : assignedWorker(String(botId), env);
    return isWorkerRole(env) ? (w !== null && w === thisWorkerId(env)) : w === null;
}

/**
 * A guildId -> boolean predicate "this process holds the session of the bot that serves the guild", from the
 * guild_bot_mapping table (botManager.guildBotMapping is not complete during startup, when recovery runs). Without
 * workers the bot process owns everything and no query is made.
 */
export async function ownedGuildPredicate({ db, env = process.env } = {}) {
    if (!workerCount(env) || (isWorkerRole(env) && env.CF_OFFLINE_MODE === '1')) return () => !isWorkerRole(env);
    const [rows] = await db.query('SELECT guild_id, bot_id FROM guild_bot_mapping');
    const botOf = new Map(rows.map((r) => [String(r.guild_id), String(r.bot_id)]));
    return (guildId) => processOwnsBot(botOf.get(String(guildId)) ?? null, env);
}

/** The same rule for one guild from a live BotManager mapping (after startup). */
export function processOwnsGuild(guildId, botManager = globalThis.botManager, env = process.env) {
    if (!workerCount(env)) return !isWorkerRole(env);
    return processOwnsBot(botManager?.guildBotMapping?.get?.(String(guildId)) ?? null, env);
}
