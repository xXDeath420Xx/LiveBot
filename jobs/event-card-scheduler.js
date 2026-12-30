import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { runEventCards } from '../core/event-cards.js';
import { runDatePolls } from '../core/event-date-polls.js';

/**
 * Event sign-ups (core/event-cards.js): reminders that are due, cards for the next time and cards that are over; and date polls
 * (core/event-date-polls.js): voting that closes. Every minute, in the bot process only. Moved bots are reached through getClientForGuild; each step is claimed in the database first.
 */
let task = null;
let running = false;

async function tick() {
    if (running) return;
    running = true;
    try {
        await runEventCards().catch((err) => logger.error('[EventCards] pass failed', { error: err?.message }));
        await runDatePolls().catch((err) => logger.error('[EventDates] pass failed', { error: err?.message }));
    } finally { running = false; }
}

export function startEventCardScheduler() {
    if (task) return task;
    task = cron.schedule('* * * * *', tick, { name: 'event-cards' });
    logger.info('[EventCards] scheduler started (every minute)');
    return task;
}

export function stopEventCardScheduler() {
    if (task) { task.stop(); task = null; }
}

export default { startEventCardScheduler, stopEventCardScheduler };
