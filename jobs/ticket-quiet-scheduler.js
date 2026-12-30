import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import { runQuietTickets } from '../core/ticket-quiet.js';
import { runAskedCloses } from '../core/ticket-ask-close.js';

/**
 * Staff reminders and closing of quiet tickets (core/ticket-quiet.js), every hour, in the bot process only. Moved bots
 * are reached through getClientForGuild. Panels use it only when a number of days is set on them. Tickets whose member did
 * not answer "Can this be closed?" in time (core/ticket-ask-close.js) are closed every five minutes.
 */
let task = null;
let askedTask = null;
let running = false;
let askedRunning = false;

async function tick() {
    if (running) return;
    running = true;
    try { await runQuietTickets(); } catch (err) { logger.error('[TicketQuiet] pass failed', { error: err?.message }); } finally { running = false; }
}

async function askedTick() {
    if (askedRunning) return;
    askedRunning = true;
    try { await runAskedCloses(); } catch (err) { logger.error('[TicketQuiet] unanswered pass failed', { error: err?.message }); } finally { askedRunning = false; }
}

export function startTicketQuietScheduler() {
    if (task) return task;
    task = cron.schedule('23 * * * *', tick, { name: 'quiet-tickets' });
    askedTask = cron.schedule('*/5 * * * *', askedTick, { name: 'unanswered-ticket-closes' });
    logger.info('[TicketQuiet] scheduler started (every hour)');
    return task;
}

export function stopTicketQuietScheduler() {
    if (task) { task.stop(); task = null; }
    if (askedTask) { askedTask.stop(); askedTask = null; }
}

export default { startTicketQuietScheduler, stopTicketQuietScheduler };
