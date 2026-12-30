import { Events, ActivityType } from 'discord.js';
import logger from '../utils/logger.js';
import { startTheaterUpdater } from '../core/theater-panel.js';
import pool from '../utils/db.js';
import { scanForActiveStreamers, startLinkedKickSweeps } from './presenceUpdate.js';
import { startPresenceLiveRoleReconciler } from '../core/presence-live-role.js';
import { seedMessageCache } from '../utils/message-cache.js';
import { setPrimaryClient } from '../utils/cookie-health-monitor.js';
import { startMusicHealthMonitor } from '../core/music-health-monitor.js';
import { drainInstallDmBackfillQueue } from '../utils/owner-install-notifier.js';
import { startHolidayPinUpdater } from '../core/holiday-manager.js';
import { seedClient as seedInviteCache } from '../core/invite-cache.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { resumePendingBackfills } from '../core/join-backfill-resume.js';
import { runCaseNumberBackfill } from '../core/infraction-cases.js';
import { sweepRooms } from '../core/voice-rooms.js';
import { startVoiceRoles } from '../core/voice-roles.js';
import { clearOldSongs } from '../core/music-voice-status.js';

const DELETE_DELAY_MS = 1200; // ~1.2s between individual deletes to respect rate limits

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function cleanupAutoDeleteChannels(client) {
  try {
    const [rows] = await pool.execute(
      'SELECT guild_id, channel_id, after_message_id, delete_before FROM auto_delete_channels'
    );
    if (rows.length === 0) return;

    for (const { guild_id, channel_id, after_message_id, delete_before } of rows) {
      // Only process channels this client can access
      const guild = client.guilds.cache.get(guild_id);
      if (!guild) continue;

      try {
        const channel = await guild.channels.fetch(channel_id).catch(() => null);
        if (!channel || !channel.isTextBased()) continue;

        // --- Clean messages AFTER the threshold (posted during downtime) ---
        const afterMessages = await channel.messages.fetch({ limit: 100, after: after_message_id });
        if (afterMessages.size > 0) {
          const toDeleteAfter = afterMessages.filter(m => BigInt(m.id) > BigInt(after_message_id));
          if (toDeleteAfter.size > 0) {
            const deleted = await channel.bulkDelete(toDeleteAfter, true).catch(() => null);
            const bulkCount = deleted ? deleted.size : 0;

            // Individually delete any that were too old for bulkDelete
            if (bulkCount < toDeleteAfter.size) {
              const remaining = toDeleteAfter.filter(m => !deleted || !deleted.has(m.id));
              for (const [, msg] of remaining) {
                await msg.delete().catch(() => {});
                await sleep(DELETE_DELAY_MS);
              }
            }

            logger.info(`[AutoDelete Startup] Cleaned ${toDeleteAfter.size} message(s) AFTER threshold in channel ${channel_id}`, {
              category: 'autoDelete', guildId: guild_id
            });
          }
        }

        // --- Clean messages BEFORE the threshold (if enabled) ---
        if (delete_before) {
          let totalDeletedBefore = 0;
          let beforeCursor = after_message_id;
          let hasMore = true;

          while (hasMore) {
            // Fetch up to 100 messages before the cursor
            const beforeMessages = await channel.messages.fetch({ limit: 100, before: beforeCursor });
            if (beforeMessages.size === 0) {
              hasMore = false;
              break;
            }

            // Update cursor to oldest message in this batch
            const oldest = beforeMessages.last();
            beforeCursor = oldest.id;

            // Try bulkDelete first for messages <14 days old
            const deleted = await channel.bulkDelete(beforeMessages, true).catch(() => null);
            const bulkCount = deleted ? deleted.size : 0;
            totalDeletedBefore += bulkCount;

            // Individually delete any that were too old for bulkDelete
            if (bulkCount < beforeMessages.size) {
              const remaining = beforeMessages.filter(m => !deleted || !deleted.has(m.id));
              for (const [, msg] of remaining) {
                await msg.delete().catch(() => {});
                totalDeletedBefore++;
                await sleep(DELETE_DELAY_MS);
              }
            }

            // If we got fewer than 100, we've reached the beginning of the channel
            if (beforeMessages.size < 100) {
              hasMore = false;
            }
          }

          if (totalDeletedBefore > 0) {
            logger.info(`[AutoDelete Startup] Cleaned ${totalDeletedBefore} message(s) BEFORE threshold in channel ${channel_id}`, {
              category: 'autoDelete', guildId: guild_id
            });
          }
        }
      } catch (err) {
        logger.error(`[AutoDelete Startup] Error cleaning channel ${channel_id}: ${err.message}`, {
          category: 'autoDelete'
        });
      }
    }
  } catch (err) {
    if (err.code !== 'ER_NO_SUCH_TABLE') {
      logger.error(`[AutoDelete Startup] Failed to load config: ${err.message}`, { category: 'autoDelete' });
    }
  }
}

async function syncGuildNames(client) {
  const guilds = client.guilds.cache;
  if (guilds.size === 0) return;

  // Build a single bulk upsert query for efficiency
  const placeholders = [];
  const values = [];
  for (const [, guild] of guilds) {
    placeholders.push('(?, ?, ?, ?, ?, NOW())');
    values.push(guild.id, guild.name, guild.ownerId, guild.icon, guild.memberCount);
  }

  try {
    await pool.execute(`
      INSERT INTO guilds (guild_id, guild_name, owner_id, icon_hash, member_count, last_seen)
      VALUES ${placeholders.join(', ')}
      ON DUPLICATE KEY UPDATE
        guild_name = VALUES(guild_name),
        owner_id = VALUES(owner_id),
        icon_hash = VALUES(icon_hash),
        member_count = VALUES(member_count),
        last_seen = NOW(),
        left_at = NULL
    `, values);

    logger.info(`[GuildSync] Synced ${guilds.size} guild name(s) to database`);
  } catch (error) {
    logger.error('[GuildSync] Failed to sync guild names', {
      error: error.message,
      guildCount: guilds.size
    });
  }

  // Note: no "kicked while offline" reconciliation here. Each bot client (main
  // + custom bots) only sees its own subset of guilds, but the `guilds` table
  // is shared across all of them — a single-client reconciliation would
  // wrongly mark every guild served by another bot as "left." Rely on the
  // guildDelete event for live-session losses; if a bot is kicked while
  // offline, that loss will surface the next time we touch the guild.
}

export default {
  name: Events.ClientReady,
  once: true,
  async execute(client) {
    logger.info('═══════════════════════════════════════════════');
    logger.info(`  ✓ Bot is online as ${client.user.tag}`);
    try { startTheaterUpdater(client); } catch (e) { logger.warn?.(`[TheaterPanel] updater start failed: ${e.message}`); }
    logger.info(`  ✓ Serving ${client.guilds.cache.size} guild(s)`);
    logger.info(`  ✓ Total users: ${client.users.cache.size}`);
    logger.info('═══════════════════════════════════════════════');

    // Set bot status
    client.user.setPresence({
      activities: [
        {
          name: 'CertiFried Utility | /help',
          type: ActivityType.Playing
        }
      ],
      status: 'online'
    });

    logger.info('[Ready] Bot is fully operational');

    // Retroactively clean auto-delete channels (catches messages posted during downtime)
    cleanupAutoDeleteChannels(client).catch(err => {
      logger.error(`[AutoDelete Startup] Unhandled error: ${err.message}`, { category: 'autoDelete' });
    });

    // Sync all guild names to DB (catches guilds that joined while offline)
    syncGuildNames(client).catch(err => {
      logger.error(`[GuildSync] Unhandled error: ${err.message}`);
    });

    // Seed the message cache with the last 100 messages of every channel, every author (utils/message-cache.js).
    // Every bot seeds its own servers: a custom bot's server often has no default bot in it (it used to be
    // default-bot only, so those servers were never seeded). The default bot skips servers a custom bot serves.
    seedMessageCache(client).catch(err => {
      logger.error(`[MessageCache Seed] Unhandled error: ${err.message}`);
    });

    // Snapshot every invite's use count so the join log can tell which invite a new member used
    // (core/invite-cache.js). Every bot does its own servers; the default bot skips custom-bot servers.
    seedInviteCache(client, { skip: client.isDefaultBot ? shouldIgnoreGuild : null }).catch(err => {
      logger.warn(`[InviteCache] seed failed: ${err.message}`);
    });

    // Rejoin-limit and alt-detection backfills switched on where no bot of the dashboard's process served the server
    // (core/join-backfill-resume.js). A minute after connecting, one at a time; the default bot skips custom-bot servers.
    setTimeout(() => {
      resumePendingBackfills(client, { skip: client.isDefaultBot ? shouldIgnoreGuild : null }).catch(err => {
        logger.warn(`[JoinGate] pending backfills failed: ${err.message}`);
      });
    }, 60_000).unref?.();

    // Songs a crash left under a voice channel (core/music-voice-status.js). Every bot does its own servers.
    setTimeout(() => {
      clearOldSongs(client, { skip: client.isDefaultBot ? shouldIgnoreGuild : null }).catch(err => {
        logger.warn(`[SongStatus] clean-up failed: ${err.message}`);
      });
    }, 10_000).unref?.();

    // Voice rooms whose last person left while no bot was watching (core/voice-rooms.js). Every bot does its own servers.
    setTimeout(() => {
      sweepRooms(client, { skip: client.isDefaultBot ? shouldIgnoreGuild : null }).catch(err => {
        logger.warn(`[TempChannels] sweep failed: ${err.message}`);
      });
    }, 20_000).unref?.();

    // Roles for the time somebody is in a voice channel (core/voice-roles.js): who left or joined while no bot was watching, now and
    // every 5 minutes. Every bot does its own servers.
    startVoiceRoles(client, { skip: client.isDefaultBot ? shouldIgnoreGuild : null }).catch(err => {
      logger.warn(`[VoiceRoles] start failed: ${err.message}`);
    });

    if (client.isDefaultBot) {
      setPrimaryClient(client);
      startMusicHealthMonitor(client);

      // Drain any queued install-DM backfills. Delayed so member caches have a
      // moment to populate — overlap/ecosystem are cache-only reads and would
      // otherwise come up empty on a cold boot.
      setTimeout(() => {
        drainInstallDmBackfillQueue().catch(err => {
          logger.error(`[OwnerInstallDM] drain failed: ${err.message}`);
        });
      }, 15000);

      // Holiday countdown pin updater — edits live pinned "days until X"
      // messages. Internal timer schedules a boot refresh after 30s and a
      // 6-hour interval after that; see core/holiday-manager.js.
      startHolidayPinUpdater(client);

      // Moderation case numbers (migration 518): number the records the previous process wrote after the migration
      // ran and before this restart. Only rows without a number are touched; again 15 minutes later for any written
      // by a worker that restarted after this one. Never blocks startup, never throws (core/infraction-cases.js).
      setTimeout(() => { void runCaseNumberBackfill({ logger }); }, 30_000).unref?.();
      setTimeout(() => { void runCaseNumberBackfill({ logger, force: true }); }, 15 * 60_000).unref?.();
    }

    // Scan for members already streaming (catches transitions missed during restart)
    // Delay slightly to let Discord populate the presence cache
    setTimeout(() => {
      scanForActiveStreamers(client).catch(err => {
        logger.error(`[AutoTrack Startup] Unhandled error: ${err.message}`, { category: 'streams' });
      });
      // The startup scan above also sweeps linked Kick channels (track_kick mappings); repeat that every 6 hours.
      startLinkedKickSweeps(client);
      // The Streaming role (core/presence-live-role.js): a whole-server check now and every 10 minutes.
      startPresenceLiveRoleReconciler(client);
    }, 10000);
  }
};
