import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { runBumpReminders } from '../core/bump-reminder.js';

/**
 * Bump reminders that are due (core/bump-reminder.js), every minute, in the bot process only. Moved bots are reached through
 * getClientForGuild; each reminder is claimed in the database before it is sent.
 */
let task = null;
let running = false;

async function tick() {
    if (running) return;
    running = true;
    try { await runBumpReminders(); } catch (err) { logger.error('[BumpReminder] pass failed', { error: err?.message }); } finally { running = false; }
}

export function startBumpReminderScheduler() {
    if (task) return task;
    task = cron.schedule('* * * * *', tick, { name: 'bump-reminders' });
    logger.info('[BumpReminder] scheduler started (every minute)');
    return task;
}

export function stopBumpReminderScheduler() {
    if (task) { task.stop(); task = null; }
}

export default { startBumpReminderScheduler, stopBumpReminderScheduler };
