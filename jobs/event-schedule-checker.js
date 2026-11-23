import cron from 'node-cron';
import logger from '../utils/logger.js';
import EventScheduleManager from '../core/event-schedule-manager.js';

let task = null;
let manager = null;

export function startEventScheduleChecker(client) {
  if (task) return; // singleton
  manager = new EventScheduleManager(client);
  task = cron.schedule('*/5 * * * *', async () => {
    try { await manager.processAll(); } catch (e) { logger.error(`[EventSchedule] cycle error: ${e.message}`); }
  });
  logger.info('[EventSchedule] Checker started (every 5 min)');
}

// A process where the checker never started (a custom-bot worker, reliability phase 3): a manager for commands only
// (it resolves each guild's bot itself); the 5-minute pass runs once, in the bot process.
export function getEventScheduleManager() {
    if (!manager && global.botManager?.getDefaultClient?.()) manager = new EventScheduleManager(global.botManager.getDefaultClient());
    return manager;
}
export function stopEventScheduleChecker() { if (task) { task.stop(); task = null; } }
export default { startEventScheduleChecker, stopEventScheduleChecker, getEventScheduleManager };
