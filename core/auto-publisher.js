import { ChannelType, MessageType } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { logFeatureEvent as featureLog, userLabel } from './feature-log.js';
import { shouldPublishIn, channelIdsForDb, configFromRow } from './auto-publisher-rules.js';

// guild id -> last "unreadable channel list" warning (ms): one warning an hour per server, not one per message.
const unreadableWarned = new Map();
function warnUnreadable(guildId) {
  const now = Date.now();
  if (now - (unreadableWarned.get(guildId) || 0) < 3600000) return;
  unreadableWarned.set(guildId, now);
  logger.warn('[AutoPublisher] The saved channel list cannot be read, so nothing is published until it is set again (/alerts autopublish add-channel or all-channels, or the dashboard)', { guildId });
}

/**
 * Handles automatic publishing/crossposting of messages in announcement channels.
 * auto_publisher_config.channel_ids (migration 516) limits it to chosen channels; NULL = every announcement
 * channel (core/auto-publisher-rules.js).
 * @param {Message} message - The Discord message object
 * @param {object} [deps] - for tests: loadConfig(guildId) and logFeatureEvent(...) in place of the database and the
 *   feature log (the calls below keep the name, so tests/log-actions.test.js still sees their action keys)
 */
export async function handleAutoPublisher(message, { loadConfig = getAutoPublisherConfig, logFeatureEvent = featureLog } = {}) {
  // Only act on announcement channels
  if (message.channel.type !== ChannelType.GuildAnnouncement) {
    return;
  }

  // Don't try to publish messages from bots
  if (message.author.bot) {
    return;
  }

  if (!message.guild) return;

  // Discord only publishes ordinary messages: pins, thread starts and other system messages, and
  // polls, answer 50068 "Invalid message type" (same rule as discord.js's Message#crosspostable).
  if (message.type !== MessageType.Default || message.poll) return;

  const guildId = message.guild.id;
  // Only a failed crosspost is an auto-publish failure; a failed config read is not (the feature may be off).
  let crosspostAttempted = false;

  try {
    const config = await loadConfig(guildId, { throwOnError: true });
    // A saved list that cannot be read publishes nothing (fails closed) and says so in the log.
    if (config?.is_enabled && config.channel_ids_unreadable) warnUnreadable(guildId);

    // Chosen channels only: a message in any other announcement channel is left alone.
    if (config && config.is_enabled && shouldPublishIn(config.channel_ids, message.channel.id)) {
      crosspostAttempted = true;
      await message.crosspost();
      logger.info(`[AutoPublisher] Automatically published message ${message.id} in channel ${message.channel.id}`, {
        guildId,
        channelId: message.channel.id,
        messageId: message.id
      });
      void logFeatureEvent(() => (message.guild), 'auto-publisher.published', () => ({
        title: '📢 Message Auto-Published',
        fields: [
          ['Channel', `<#${message.channel.id}>`],
          ['Author', userLabel(message.author)],
        ],
        url: message.url,
      }));
    }
  } catch (error) {
    if (crosspostAttempted) {
      void logFeatureEvent(() => (message.guild), 'auto-publisher.failed', () => ({
        title: '⚠️ Auto-Publish Failed',
        fields: [
          ['Channel', `<#${message.channel.id}>`],
          ['Author', userLabel(message.author)],
          ['Error code', error.code != null ? String(error.code) : 'none'],
          ['Error', error.code === 50024 ? 'Discord would not publish it (already published, or not publishable)' : error.message, false],
        ],
        url: message.url,
        throttle: { key: 'autopub-fail:' + message.channel.id, ms: 3600000 },
      }));
    }
    // Error code 50024: Cannot crosspost message (already published or other reason)
    if (error.code === 50024) {
      logger.warn(`[AutoPublisher] Failed to publish message ${message.id}. It may have already been published.`, {
        guildId,
        channelId: message.channel.id
      });
    } else {
      logger.error(`[AutoPublisher] Error processing message ${message.id}`, {
        guildId,
        channelId: message.channel.id,
        error: error.message,
        stack: error.stack
      });
    }
  }
}

/**
 * The guild's auto-publish settings: { is_enabled, channel_ids, channel_ids_unreadable } where channel_ids is an
 * array of chosen announcement channel ids ([] when the saved value cannot be read: nothing is published), or
 * null for every announcement channel. A guild with no row is off (core/auto-publisher-rules.js configFromRow).
 * SELECT * so the bot keeps publishing (everywhere) on a database that has not run migration 516 yet.
 * @param {string} guildId
 * @param {{ throwOnError?: boolean }} [opts] - throw a failed read instead of returning null
 * @returns {Promise<{ is_enabled: boolean, channel_ids: string[]|null, channel_ids_unreadable: boolean }|null>}
 *   null when the read failed
 */
export async function getAutoPublisherConfig(guildId, { throwOnError = false } = {}) {
  try {
    const [rows] = await pool.execute('SELECT * FROM auto_publisher_config WHERE guild_id = ?', [guildId]);
    return configFromRow(rows[0]);
  } catch (error) {
    if (throwOnError) throw error;
    logger.error(`[AutoPublisher] Failed to read auto-publisher config: ${error.message}`, { guildId });
    return null;
  }
}

/**
 * Save which announcement channels are published: an array of ids (already checked against the guild by the
 * caller), or null for every announcement channel (callers pass null only for an explicit "every channel").
 * Leaves is_enabled as it is (a guild with no row gets one that is still off).
 * @returns {Promise<boolean>} - Success status
 */
export async function setAutoPublisherChannels(guildId, channelIds) {
  try {
    const value = channelIdsForDb(channelIds);
    await pool.execute(
      'INSERT INTO auto_publisher_config (guild_id, is_enabled, channel_ids) VALUES (?, 0, ?) ON DUPLICATE KEY UPDATE channel_ids = VALUES(channel_ids)',
      [guildId, value]
    );
    logger.info(`[AutoPublisher] Set auto-publisher channels for guild ${guildId}`, { guildId, channels: value ? JSON.parse(value).length : 'all' });
    return true;
  } catch (error) {
    logger.error(error.code === 'ER_BAD_FIELD_ERROR'
      ? '[AutoPublisher] Cannot save channels: migration 516_auto_publisher_channels.js has not run on this database'
      : `[AutoPublisher] Failed to set auto-publisher channels: ${error.message}`, { guildId });
    return false;
  }
}

/**
 * Enable auto-publisher for a guild
 * @param {string} guildId - The guild ID
 * @returns {Promise<boolean>} - Success status
 */
export async function enableAutoPublisher(guildId) {
  try {
    await pool.execute(
      'INSERT INTO auto_publisher_config (guild_id, is_enabled) VALUES (?, 1) ON DUPLICATE KEY UPDATE is_enabled = 1',
      [guildId]
    );
    logger.info(`[AutoPublisher] Enabled auto-publisher for guild ${guildId}`);
    return true;
  } catch (error) {
    logger.error(`[AutoPublisher] Failed to enable auto-publisher: ${error.message}`, { guildId });
    return false;
  }
}

/**
 * Disable auto-publisher for a guild
 * @param {string} guildId - The guild ID
 * @returns {Promise<boolean>} - Success status
 */
export async function disableAutoPublisher(guildId) {
  try {
    await pool.execute(
      'INSERT INTO auto_publisher_config (guild_id, is_enabled) VALUES (?, 0) ON DUPLICATE KEY UPDATE is_enabled = 0',
      [guildId]
    );
    logger.info(`[AutoPublisher] Disabled auto-publisher for guild ${guildId}`);
    return true;
  } catch (error) {
    logger.error(`[AutoPublisher] Failed to disable auto-publisher: ${error.message}`, { guildId });
    return false;
  }
}

/**
 * Get auto-publisher status for a guild
 * @param {string} guildId - The guild ID
 * @returns {Promise<boolean>} - Whether auto-publisher is enabled
 */
export async function getAutoPublisherStatus(guildId) {
  const config = await getAutoPublisherConfig(guildId);
  return Boolean(config?.is_enabled);
}

export default {
  handleAutoPublisher,
  enableAutoPublisher,
  disableAutoPublisher,
  getAutoPublisherStatus,
  getAutoPublisherConfig,
  setAutoPublisherChannels
};
