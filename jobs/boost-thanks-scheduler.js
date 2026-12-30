import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { runBoostPass } from '../core/boost-thanks.js';

/**
 * Boosts that started or ended while a bot was away (core/boost-thanks.js), every hour, in the bot process only. Moved bots are
 * reached through getClientForGuild. Does nothing for servers that never switched boost thanks on.
 */
let task = null;
let running = false;

async function tick() {
    if (running) return;
    running = true;
    try { await runBoostPass(); } catch (err) { logger.error('[Boost] pass failed', { error: err?.message }); } finally { running = false; }
}

export function startBoostThanksScheduler() {
    if (task) return task;
    task = cron.schedule('41 * * * *', tick, { name: 'boost-thanks' });
    logger.info('[Boost] scheduler started (every hour)');
    return task;
}

export function stopBoostThanksScheduler() {
    if (task) { task.stop(); task = null; }
}

export default { startBoostThanksScheduler, stopBoostThanksScheduler };
