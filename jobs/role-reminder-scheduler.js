import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { runRoleReminders } from '../core/role-reminder.js';

/**
 * "Pick your roles" reminders (core/role-reminder.js), every 30 minutes, in the bot process. Moved bots are reached
 * through getClientForGuild; each reminder is claimed in the database before it is sent.
 */
let task = null;
let running = false;

async function tick() {
    if (running) return;
    running = true;
    try { await runRoleReminders(); } catch (err) { logger.error('[RoleReminder] pass failed', { error: err?.message }); } finally { running = false; }
}

export function startRoleReminderScheduler() {
    if (task) return task;
    task = cron.schedule('7,37 * * * *', tick, { name: 'role-reminders' });
    logger.info('[RoleReminder] scheduler started (every 30 minutes)');
    return task;
}

export function stopRoleReminderScheduler() {
    if (task) { task.stop(); task = null; }
}

export default { startRoleReminderScheduler, stopRoleReminderScheduler };
