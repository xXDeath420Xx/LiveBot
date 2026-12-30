import cron from '../core/schedule.js';
import logger from '../utils/logger.js';

let scheduledTask = null;

/** Every server of every bot, once: seen through the bot that serves it when two of ours are in it. */
export function serversToCount(botManager) {
  const servers = new Map();
  for (const [, client] of botManager.allClientEntries()) {
    for (const guild of client.guilds.cache.values()) {
      if (!servers.has(guild.id)) servers.set(guild.id, botManager.getClientForGuild(guild.id)?.guilds.cache.get(guild.id) ?? guild);
    }
  }
  return [...servers.values()];
}

/**
 * Start the server stats scheduler
 * Takes daily snapshots of server statistics, for the servers of every bot
 * @param {Client} client - Discord client instance
 */
export function startServerStatsScheduler(client) {
  if (scheduledTask) {
    logger.info('[ServerStatsScheduler] Scheduler already running');
    return;
  }

  // Run daily at 1 AM to take server snapshots
  scheduledTask = cron.schedule('0 1 * * *', async () => {
    logger.info('[ServerStatsScheduler] Taking daily server snapshots');

    try {
      if (!client.serverStatsManager) {
        logger.warn('[ServerStatsScheduler] ServerStatsManager not initialized');
        return;
      }

      let snapshotCount = 0;

      for (const guild of serversToCount(global.botManager)) {
        try {
          await client.serverStatsManager.takeSnapshot(guild);
          snapshotCount++;
          logger.debug(`[ServerStatsScheduler] Snapshot taken for guild ${guild.id} (${guild.name})`);
        } catch (error) {
          logger.error(`[ServerStatsScheduler] Error taking snapshot for guild ${guild.id}`, {
            error: error.message,
            stack: error.stack,
            guildId: guild.id,
            guildName: guild.name
          });
        }
      }

      logger.info(`[ServerStatsScheduler] Completed daily snapshots - ${snapshotCount} guild(s) processed`);
    } catch (error) {
      logger.error('[ServerStatsScheduler] Error taking server snapshots', {
        error: error.message,
        stack: error.stack
      });
    }
  }, { name: 'server-stats' });

  logger.info('[ServerStatsScheduler] Scheduler started (runs daily at 1 AM)');
  scheduledTask.start();
}

/**
 * Stop the server stats scheduler
 */
export function stopServerStatsScheduler() {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
    logger.info('[ServerStatsScheduler] Scheduler stopped');
  }
}
