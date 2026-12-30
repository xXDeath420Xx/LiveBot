import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { formatTimeInZone } from '../utils/guild-timezone.js';
import { leaderboardOptOutClause } from './privacy-settings.js';

/**
 * Server Statistics Manager - Track and analyze server metrics
 */
class ServerStatsManager {
  constructor(client) {
    this.client = client;
    this.messageCache = new Map(); // Cache for batching message stats
    logger.info('[ServerStatsManager] Server statistics manager initialized');
  }

  /**
   * Track a message for statistics
   */
  async trackMessage(message) {
    try {
      if (!message.guild || message.author.bot) return;

      const guildId = message.guild.id;
      const channelId = message.channel.id;
      const userId = message.author.id;
      const content = message.content || '';
      const characterCount = content.length;
      const wordCount = content.trim().split(/\s+/).length;

      // Update message stats
      await pool.execute(
        `INSERT INTO message_stats (guild_id, channel_id, user_id, message_count, character_count, word_count, stat_date)
         VALUES (?, ?, ?, 1, ?, ?, CURDATE())
         ON DUPLICATE KEY UPDATE
           message_count = message_count + 1,
           character_count = character_count + ?,
           word_count = word_count + ?`,
        [guildId, channelId, userId, characterCount, wordCount, characterCount, wordCount]
      );

      // Update activity stats
      await pool.execute(
        `INSERT INTO activity_stats (guild_id, stat_date, messages_sent)
         VALUES (?, CURDATE(), 1)
         ON DUPLICATE KEY UPDATE messages_sent = messages_sent + 1`,
        [guildId]
      );

      // Update peak activity hours, kept per UTC weekday and hour (peakTime shows them on the server's own clock)
      const now = new Date();
      const hour = now.getUTCHours();
      const dayOfWeek = now.getUTCDay();

      await pool.execute(
        `INSERT INTO peak_activity_hours (guild_id, hour_of_day, day_of_week, message_count, active_users)
         VALUES (?, ?, ?, 1, 1)
         ON DUPLICATE KEY UPDATE message_count = message_count + 1`,
        [guildId, hour, dayOfWeek]
      );
    } catch (error) {
      logger.error(`[ServerStatsManager] Error tracking message: ${error.message}`);
    }
  }

  /**
   * Track a command usage
   */
  async trackCommand(guildId) {
    try {
      await pool.execute(
        `INSERT INTO activity_stats (guild_id, stat_date, commands_used)
         VALUES (?, CURDATE(), 1)
         ON DUPLICATE KEY UPDATE commands_used = commands_used + 1`,
        [guildId]
      );
    } catch (error) {
      logger.error(`[ServerStatsManager] Error tracking command: ${error.message}`);
    }
  }

  /**
   * Track member join
   */
  async trackMemberJoin(guildId) {
    try {
      await pool.execute(
        `INSERT INTO activity_stats (guild_id, stat_date, members_joined)
         VALUES (?, CURDATE(), 1)
         ON DUPLICATE KEY UPDATE members_joined = members_joined + 1`,
        [guildId]
      );
    } catch (error) {
      logger.error(`[ServerStatsManager] Error tracking member join: ${error.message}`);
    }
  }

  /**
   * Track member leave
   */
  async trackMemberLeave(guildId) {
    try {
      await pool.execute(
        `INSERT INTO activity_stats (guild_id, stat_date, members_left)
         VALUES (?, CURDATE(), 1)
         ON DUPLICATE KEY UPDATE members_left = members_left + 1`,
        [guildId]
      );
    } catch (error) {
      logger.error(`[ServerStatsManager] Error tracking member leave: ${error.message}`);
    }
  }

  /**
   * Take a daily snapshot of server statistics
   */
  async takeSnapshot(guild) {
    try {
      const guildId = guild.id;

      // Count members
      const members = await guild.members.fetch();
      const bots = members.filter(m => m.user.bot).size;
      const humans = members.size - bots;
      const online = members.filter(m => m.presence?.status && m.presence.status !== 'offline').size;

      // Count channels
      const channels = guild.channels.cache;
      const textChannels = channels.filter(c => c.isTextBased()).size;
      const voiceChannels = channels.filter(c => c.isVoiceBased()).size;
      const categories = channels.filter(c => c.type === 4).size; // CategoryChannel type

      // Store snapshot
      await pool.execute(
        `INSERT INTO server_stats_snapshots
         (guild_id, snapshot_date, member_count, bot_count, human_count, online_count,
          role_count, channel_count, text_channel_count, voice_channel_count, category_count,
          emoji_count, sticker_count, boost_level, boost_count)
         VALUES (?, CURDATE(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           member_count = VALUES(member_count),
           bot_count = VALUES(bot_count),
           human_count = VALUES(human_count),
           online_count = VALUES(online_count),
           role_count = VALUES(role_count),
           channel_count = VALUES(channel_count),
           text_channel_count = VALUES(text_channel_count),
           voice_channel_count = VALUES(voice_channel_count),
           category_count = VALUES(category_count),
           emoji_count = VALUES(emoji_count),
           sticker_count = VALUES(sticker_count),
           boost_level = VALUES(boost_level),
           boost_count = VALUES(boost_count)`,
        [
          guildId,
          members.size,
          bots,
          humans,
          online,
          guild.roles.cache.size,
          channels.size,
          textChannels,
          voiceChannels,
          categories,
          guild.emojis.cache.size,
          guild.stickers.cache.size,
          guild.premiumTier,
          guild.premiumSubscriptionCount || 0
        ]
      );

      logger.info(`[ServerStatsManager] Took snapshot for guild ${guildId}`);
      await this.fillMissingDays(guildId, { members: members.size, bots });
    } catch (error) {
      logger.error(`[ServerStatsManager] Error taking snapshot: ${error.message}`);
    }
  }

  /**
   * Days without a count since the last one (the bot was away, or this server was not counted), up to a year back: the members are
   * worked back from today's count with the recorded joins and leaves, right to within a few members over months. What else a
   * snapshot holds is not known for those days and stays empty.
   * @returns {Promise<number>} how many days were filled in
   */
  async fillMissingDays(guildId, { members, bots }) {
    const [[gap]] = await pool.execute(
      `SELECT DATEDIFF(CURDATE(), GREATEST(
                COALESCE((SELECT MAX(snapshot_date) FROM server_stats_snapshots WHERE guild_id = ? AND snapshot_date < CURDATE()) + INTERVAL 1 DAY, '1970-01-01'),
                (SELECT MIN(stat_date) FROM activity_stats WHERE guild_id = ?),
                CURDATE() - INTERVAL 365 DAY)) AS days`,
      [guildId, guildId]
    );
    const days = Number(gap?.days) || 0;
    if (days <= 0) return 0;
    const [changes] = await pool.execute(
      `SELECT DATEDIFF(CURDATE(), stat_date) AS ago, CAST(members_joined AS SIGNED) - CAST(members_left AS SIGNED) AS net
       FROM activity_stats WHERE guild_id = ? AND stat_date >= CURDATE() - INTERVAL ? DAY AND stat_date < CURDATE()`,
      [guildId, days]
    );
    const net = new Map(changes.map(c => [Number(c.ago), Number(c.net)]));
    const rows = [];
    let count = members;
    for (let ago = 1; ago <= days; ago++) {
      count = Math.max(bots, count - (net.get(ago) ?? 0));   // before that day's joins and leaves
      rows.push([guildId, ago, count, bots, count - bots]);
    }
    for (let i = 0; i < rows.length; i += 100) {
      const part = rows.slice(i, i + 100);
      await pool.query(
        `INSERT IGNORE INTO server_stats_snapshots
         (guild_id, snapshot_date, member_count, bot_count, human_count, online_count, role_count, channel_count, text_channel_count,
          voice_channel_count, category_count, emoji_count, sticker_count, boost_level, boost_count)
         VALUES ${part.map(() => '(?, CURDATE() - INTERVAL ? DAY, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)').join(', ')}`,
        part.flat()
      );
    }
    logger.info(`[ServerStatsManager] Filled in ${days} missing day(s) for guild ${guildId}`);
    return days;
  }

  /**
   * Get server growth statistics
   */
  async getGrowthStats(guildId, days = 30) {
    try {
      const [snapshots] = await pool.execute(
        `SELECT * FROM server_stats_snapshots
         WHERE guild_id = ? AND snapshot_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         ORDER BY snapshot_date ASC`,
        [guildId, days]
      );

      return snapshots;
    } catch (error) {
      logger.error(`[ServerStatsManager] Error getting growth stats: ${error.message}`);
      return [];
    }
  }

  /**
   * Get activity statistics
   */
  async getActivityStats(guildId, days = 7) {
    try {
      const [stats] = await pool.execute(
        `SELECT * FROM activity_stats
         WHERE guild_id = ? AND stat_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         ORDER BY stat_date ASC`,
        [guildId, days]
      );

      return stats;
    } catch (error) {
      logger.error(`[ServerStatsManager] Error getting activity stats: ${error.message}`);
      return [];
    }
  }

  /**
   * Get top users by messages (without members who hid themselves from leaderboards)
   */
  async getTopMessageUsers(guildId, days = 7, limit = 10) {
    try {
      const [users] = await pool.execute(
        `SELECT user_id, SUM(message_count) as total_messages, SUM(word_count) as total_words
         FROM message_stats
         WHERE guild_id = ? AND stat_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
           AND ${leaderboardOptOutClause()}
         GROUP BY user_id
         ORDER BY total_messages DESC
         LIMIT ?`,
        [guildId, days, limit]
      );

      return users;
    } catch (error) {
      logger.error(`[ServerStatsManager] Error getting top users: ${error.message}`);
      return [];
    }
  }

  /**
   * Get top channels by activity
   */
  async getTopChannels(guildId, days = 7, limit = 10) {
    try {
      const [channels] = await pool.execute(
        `SELECT channel_id, SUM(message_count) as total_messages
         FROM message_stats
         WHERE guild_id = ? AND stat_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
         GROUP BY channel_id
         ORDER BY total_messages DESC
         LIMIT ?`,
        [guildId, days, limit]
      );

      return channels;
    } catch (error) {
      logger.error(`[ServerStatsManager] Error getting top channels: ${error.message}`);
      return [];
    }
  }

  /**
   * Get peak activity hours
   */
  async getPeakHours(guildId) {
    try {
      const [hours] = await pool.execute(
        `SELECT hour_of_day, day_of_week, message_count
         FROM peak_activity_hours
         WHERE guild_id = ?
         ORDER BY message_count DESC
         LIMIT 10`,
        [guildId]
      );

      return hours;
    } catch (error) {
      logger.error(`[ServerStatsManager] Error getting peak hours: ${error.message}`);
      return [];
    }
  }

  /** "Mondays at 5:00 PM" in the time zone `tz`: when this UTC weekday and hour falls there this week. */
  peakTime(peak, tz, now = new Date()) {
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(),
      now.getUTCDate() - now.getUTCDay() + Number(peak.day_of_week), Number(peak.hour_of_day)));
    return `${formatTimeInZone(at, tz, { weekday: 'long' })}s at ${formatTimeInZone(at, tz, { hour: 'numeric', minute: '2-digit' })}`;
  }
}

export default ServerStatsManager;
