import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import TwitchScheduleManager from '../core/twitch-schedule-manager.js';
import { cancelLeftovers, setDiscordEvents } from '../core/twitch-schedule-events.js';

let scheduledTask = null;
const scheduleManagers = new Map(); // Map of botId -> manager

/**
 * Start the Twitch schedule sync scheduler.
 * Cron ticks every 5 minutes; each sync config's sync_interval_minutes field
 * is checked inside processAllSyncs() so guilds can configure any cadence
 * from 15 minutes to once a week.
 * Supports multi-bot system - creates managers for all bots.
 * @param {Client} client - Discord client instance (default bot)
 */
export function startTwitchScheduleScheduler(client) {
  // Initialize manager for default bot (if not already exists)
  if (!scheduleManagers.has('default')) {
    scheduleManagers.set('default', new TwitchScheduleManager(client));
  }

  // Initialize managers for all custom bots
  if (global.botManager?.clients) {
    for (const [botId, botClient] of global.botManager.allClientEntries?.() || global.botManager.clients.entries()) {
      if (botId === 'default') continue;
      if (!scheduleManagers.has(botId)) {
        scheduleManagers.set(botId, new TwitchScheduleManager(botClient));
        logger.info(`[TwitchScheduleScheduler] Added schedule manager for custom bot ${botId}`);
      }
    }
  }

  // Only create the cron task once
  if (scheduledTask) {
    logger.info(`[TwitchScheduleScheduler] Scheduler already running, now managing ${scheduleManagers.size} bot(s)`);
    return;
  }

  // Tick every 5 minutes — per-sync sync_interval_minutes filters inside processAllSyncs
  scheduledTask = cron.schedule('*/5 * * * *', async () => {
    logger.info('[TwitchScheduleScheduler] Running Twitch schedule sync check');

    /* Pick up bots that logged in after this scheduler started.
     *
     * Managers were only ever built at start-up, from whatever was in
     * botManager.clients at that instant. A custom bot that finished logging in
     * a moment later got no manager at all, and its guild's schedule then sat
     * unsynced until the next full restart happened to win the race — which is
     * exactly what it looked like: a sync that worked one boot and silently did
     * nothing the next. Rebuilding here costs a Map lookup per tick. */
    if (global.botManager?.clients) {
      // allClientEntries: bots in custom-bot workers too (reliability phase 3), through their REST clients here
      for (const [botId, botClient] of global.botManager.allClientEntries?.() || global.botManager.clients.entries()) {
        if (botId === 'default' || scheduleManagers.has(botId)) continue;
        scheduleManagers.set(botId, new TwitchScheduleManager(botClient));
        logger.info(`[TwitchScheduleScheduler] Added schedule manager for bot ${botId} that joined after start-up`);
      }
    }

    // Process schedules for all bots
    for (const [botId, manager] of scheduleManagers.entries()) {
      try {
        await manager.processAllSyncs();
      } catch (error) {
        logger.error(`[TwitchScheduleScheduler] Error in schedule sync (bot ${botId})`, {
          error: error.message,
          stack: error.stack,
          botId
        });
      }
    }

    logger.info('[TwitchScheduleScheduler] Completed Twitch schedule sync check');
  }, { name: 'twitch-schedules' });

  logger.info(`[TwitchScheduleScheduler] Twitch schedule scheduler started for ${scheduleManagers.size} bot(s) (ticks every 5 min, per-sync intervals enforced in processAllSyncs)`);

  // Run immediately on startup (after a 10 second delay to let bot fully initialize)
  setTimeout(async () => {
    logger.info('[TwitchScheduleScheduler] Running initial Twitch schedule sync');
    for (const [botId, manager] of scheduleManagers.entries()) {
      try {
        await manager.processAllSyncs();
      } catch (error) {
        logger.error(`[TwitchScheduleScheduler] Error in initial schedule sync (bot ${botId})`, {
          error: error.message,
          botId
        });
      }
    }
  }, 10000);
}

/**
 * Stop the Twitch schedule scheduler
 */
export function stopTwitchScheduleScheduler() {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
    logger.info('[TwitchScheduleScheduler] Twitch schedule scheduler stopped');
  }
}

/**
 * Get the schedule manager for a specific guild
 * @param {string} guildId - The guild ID
 * @returns {TwitchScheduleManager|null}
 */
/**
 * A manager for a command run where this scheduler was never started (a custom-bot worker, reliability phase 3): the
 * schedule is still synced by the bot process; this one only serves the command (refresh now, preview).
 */
function lazyManager(key, client) {
  if (!client) return null;
  const m = new TwitchScheduleManager(client);
  scheduleManagers.set(key, m);
  return m;
}

export function getTwitchScheduleManager(guildId) {
  if (!guildId) {
    return scheduleManagers.get('default');
  }

  // Check if guild has a custom bot assigned
  if (global.botManager) {
    const botId = global.botManager.guildBotMapping.get(guildId);
    if (botId) {
      const manager = scheduleManagers.get(botId) || lazyManager(botId, global.botManager.getClient?.(botId));
      if (manager) {
        return manager;
      }
    }
  }
  if (!scheduleManagers.has('default')) lazyManager('default', global.botManager?.getDefaultClient?.());

  // Fall back to default bot's manager
  return scheduleManagers.get('default');
}

/**
 * The switch "Also add the next streams to Discord events" of one schedule, from the page, its address or the command: saved, and the events
 * are made or cancelled at once. False when this database cannot keep it yet.
 */
export async function switchDiscordEvents(guildId, syncId, on) {
  if (!(await setDiscordEvents(syncId, guildId, on))) return false;
  const manager = getTwitchScheduleManager(guildId);
  if (!manager) return true;   // the check every five minutes does it
  const failed = (error) => logger.warn(`[TwitchScheduleScheduler] Discord events of schedule ${syncId}: ${error.message}`, { guildId });
  if (!on) {
    void cancelLeftovers(manager.client, { guildId }).catch(failed);
    return true;
  }
  const [[sync]] = await pool.execute(
    `SELECT tss.*, s.platform_user_id, s.username FROM twitch_schedule_sync_config tss JOIN streamers s ON s.streamer_id = tss.streamer_id
      WHERE tss.id = ? AND tss.guild_id = ?`, [syncId, guildId]);
  if (sync) void manager.syncDiscordEvents(sync).catch(failed);
  return true;
}

export default {
  startTwitchScheduleScheduler,
  stopTwitchScheduleScheduler,
  getTwitchScheduleManager
};
