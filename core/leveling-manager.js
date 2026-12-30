import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import configCache from '../utils/configCache.js';
import { themeColor } from './guild-theme.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { linkedUserSql } from './streamer-links.js';
import {
  xpScope, isNoXp, boostMultiplier, levelUpMode, shouldAnnounce, renderLevelUpMessage, rewardRolePlan,
  LEVEL_UP_MODES, DEFAULT_LEVEL_UP_MESSAGE, messageXpRoll, reactionXpTargets
} from './leveling-settings.js';
import { xpForLevel, totalXp, levelFromTotal, normalizeCurve } from './xp-curve.js';
import {
  HEARTBEAT_MS, voiceTransition, sessionMinutes, reconcileSession,
  saveSession, loadSession, deleteSession, listSessions, touchSessions
} from './leveling-voice-sessions.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { isBotState } from './voice-people.js';
import { countXp, countVoiceXp, takeXp, forgetDays } from './level-periods.js';

// Memory limits to prevent unbounded growth
const MAX_VOICE_SESSIONS = 10000;
const MAX_XP_COOLDOWNS = 50000;
// Two level-up checks for the same member and level within this window are one level-up
const ANNOUNCE_DEDUPE_MS = 2 * 60 * 1000;

// Dashboard XP edits (adjustMemberXP): total XP and level ceilings. getTotalXP(1000) is ~1.69e9,
// which still fits user_levels.xp (INT) as the remainder never exceeds one level's worth.
export const MAX_TOTAL_XP = 2000000000;
export const MAX_LEVEL = 1000;
const isOn = (v) => v === true || v === 1 || v === '1';

/**
 * The Role Reward text of a level-up post. One XP gain can cross several levels (bonus XP), so a
 * reward that belongs to an earlier level than the one announced says which level it is for:
 * "reached level 2 … You earned the Digi-baby role (Level 1 reward)!".
 * A role mention does not resolve in a DM, so the DM names the role instead.
 */
export function rewardText(addedRoles, rewards, newLevel, mode) {
  const levelOf = new Map(rewards.map(r => [String(r.role_id), Number(r.level)]));
  const label = (role) => (mode === 'dm' ? `**${role.name}**` : `${role}`);
  const forLevel = (role) => {
    const level = levelOf.get(String(role.id));
    return Number.isFinite(level) && level !== Number(newLevel) ? level : null;
  };
  if (addedRoles.length === 1) {
    const level = forLevel(addedRoles[0]);
    return `You earned the ${label(addedRoles[0])} role${level !== null ? ` (Level ${level} reward)` : ''}!`;
  }
  const lines = [...addedRoles]
    .sort((a, b) => (levelOf.get(String(a.id)) ?? 0) - (levelOf.get(String(b.id)) ?? 0))
    .map(role => `• ${label(role)} (Level ${levelOf.get(String(role.id)) ?? newLevel})`);
  return `You earned these roles:\n${lines.join('\n')}`;
}

class LevelingManager {
  constructor(client) {
    this.client = client;
    // Open voice-XP sessions, `${guildId}_${userId}` -> { startedAt (ms), channelId }. A copy of the
    // level_voice_sessions rows (core/leveling-voice-sessions.js), which survive a restart.
    this.voiceSessions = new Map();
    this.xpCooldowns = new Map(); // Track XP cooldowns per user
    // Last level announced, `${guildId}_${userId}` -> { level, at }: message XP and bonus XP (an
    // achievement paid on the same message) can cross the same level at once; it is posted once.
    this.announcedLevels = new Map();
    logger.info('[LevelingManager] Leveling manager initialized');

    // Periodic cleanup every 5 minutes to enforce max sizes
    setInterval(() => this.cleanupCaches(), 5 * 60 * 1000);

    // Keep stored sessions marked as running, so a restart credits time up to the last beat.
    setInterval(() => {
      const guildIds = [...new Set([...this.voiceSessions.keys()].map(k => k.split('_')[0]))];
      touchSessions(guildIds);
    }, HEARTBEAT_MS).unref?.();

    // Pick up sessions left open by the last run once this client can see voice states.
    if (client?.isReady?.()) {
      this.reconcileVoiceSessions().catch(err => logger.error(`[LevelingManager] Voice session restore failed: ${err.message}`));
    } else {
      client?.once?.('clientReady', () => {
        this.reconcileVoiceSessions().catch(err => logger.error(`[LevelingManager] Voice session restore failed: ${err.message}`));
      });
    }
  }

  /**
   * Clean up caches to prevent memory leaks
   */
  cleanupCaches() {
    const now = Date.now();

    // Remove expired XP cooldowns (older than 2 minutes)
    for (const [key, timestamp] of this.xpCooldowns.entries()) {
      if (now - timestamp > 2 * 60 * 1000) {
        this.xpCooldowns.delete(key);
      }
    }

    for (const [key, entry] of this.announcedLevels.entries()) {
      if (now - entry.at > ANNOUNCE_DEDUPE_MS) this.announcedLevels.delete(key);
    }

    // Enforce max sizes with FIFO eviction
    if (this.voiceSessions.size > MAX_VOICE_SESSIONS) {
      const entriesToDelete = this.voiceSessions.size - MAX_VOICE_SESSIONS;
      const iterator = this.voiceSessions.keys();
      for (let i = 0; i < entriesToDelete; i++) {
        this.voiceSessions.delete(iterator.next().value);
      }
      logger.debug(`[LevelingManager] voiceSessions evicted ${entriesToDelete} entries`);
    }

    if (this.xpCooldowns.size > MAX_XP_COOLDOWNS) {
      const entriesToDelete = this.xpCooldowns.size - MAX_XP_COOLDOWNS;
      const iterator = this.xpCooldowns.keys();
      for (let i = 0; i < entriesToDelete; i++) {
        this.xpCooldowns.delete(iterator.next().value);
      }
      logger.debug(`[LevelingManager] xpCooldowns evicted ${entriesToDelete} entries`);
    }

    logger.debug(`[LevelingManager] Cleanup: voiceSessions=${this.voiceSessions.size}, xpCooldowns=${this.xpCooldowns.size}`);
  }

  /**
   * Check if leveling is enabled for a guild (cached)
   */
  async isEnabledForGuild(guildId) {
    try {
      const config = await this.getConfig(guildId);
      return config.enabled === true || config.enabled === 1;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to check if enabled: ${error.message}`, { guildId });
      return false; // Fail closed - if error, assume disabled
    }
  }

  /**
   * Get configuration for a guild (cached - 60s TTL)
   */
  async getConfig(guildId) {
    const defaultConfig = {
      guild_id: guildId,
      enabled: false,
      xp_per_message: 15,
      xp_cooldown_seconds: 60,
      xp_per_voice_minute: 5,
      voice_xp_enabled: true,
      level_up_message: DEFAULT_LEVEL_UP_MESSAGE,
      level_up_channel_id: null,
      xp_multiplier_weekends: 1.0,
      xp_multiplier_events: 1.0,
      ignored_channels: null,
      ignored_roles: null,
      // migrations/418 columns (absent from the row until that migration has run: same defaults)
      level_up_mode: 'channel',
      announce_every_n: 1,
      announce_min_level: 0,
      announce_rewards_only: 0,
      reward_mode: 'stack',
      remove_reward_on_loss: 0,
      xp_boost_roles: null,
      xp_boost_channels: null,
      // migrations/560 columns
      xp_curve: 'default',
      xp_per_message_max: null,
      reaction_xp_enabled: 0,
      reaction_xp_min: 25,
      reaction_xp_max: 25,
      reaction_xp_cooldown_seconds: 300,
      reaction_xp_awards: 'both'
    };

    try {
      return await configCache.get('level_config', guildId, async () => {
        const [rows] = await pool.execute(
          'SELECT * FROM level_config WHERE guild_id = ?',
          [guildId]
        );

        if (!rows || rows.length === 0) {
          return defaultConfig;
        }

        return rows[0];
      });
    } catch (error) {
      logger.error(`[LevelingManager] Failed to get config: ${error.message}`, { guildId });
      return defaultConfig;
    }
  }

  /**
   * Update guild configuration
   */
  async updateConfig(guildId, config) {
    try {
      // `enabled` was missing here, so `/level setup enabled:true` replied "enabled" without saving it
      // (message XP checks it). Left out of the config object = keep the stored value.
      const enabled = config.enabled === undefined || config.enabled === null ? null : (config.enabled ? 1 : 0);
      await pool.execute(
        `INSERT INTO level_config (guild_id, enabled, xp_per_message, xp_cooldown_seconds, xp_per_voice_minute,
          voice_xp_enabled, level_up_message, level_up_channel_id, xp_multiplier_weekends, xp_multiplier_events)
         VALUES (?, COALESCE(?, 0), ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           enabled = IF(? IS NULL, enabled, VALUES(enabled)),
           xp_per_message = VALUES(xp_per_message),
           xp_cooldown_seconds = VALUES(xp_cooldown_seconds),
           xp_per_voice_minute = VALUES(xp_per_voice_minute),
           voice_xp_enabled = VALUES(voice_xp_enabled),
           level_up_message = VALUES(level_up_message),
           level_up_channel_id = VALUES(level_up_channel_id),
           xp_multiplier_weekends = VALUES(xp_multiplier_weekends),
           xp_multiplier_events = VALUES(xp_multiplier_events)`,
        [
          guildId,
          enabled,
          config.xp_per_message || 15,
          config.xp_cooldown_seconds || 60,
          config.xp_per_voice_minute || 5,
          config.voice_xp_enabled !== undefined ? config.voice_xp_enabled : true,
          config.level_up_message || 'Congrats {user}! You reached **Level {level}**!',
          config.level_up_channel_id || null,
          config.xp_multiplier_weekends || 1.0,
          config.xp_multiplier_events || 1.0,
          enabled
        ]
      );

      // `/level setup level_up_channel:` picks a channel, so it also switches DM/off announcements back
      // to that channel. Optional: only written when the caller passes it (migration 418 column).
      if (LEVEL_UP_MODES.includes(config.level_up_mode)) {
        await pool.execute('UPDATE level_config SET level_up_mode = ? WHERE guild_id = ?', [config.level_up_mode, guildId])
          .catch((err) => logger.warn(`[LevelingManager] level_up_mode not saved (migration 418?): ${err.message}`, { guildId }));
      }

      // Invalidate cache so next read gets fresh data
      configCache.invalidate('level_config', guildId);
      logger.info('[LevelingManager] Config updated', { guildId });
      return true;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to update config: ${error.message}`, { guildId });
      return false;
    }
  }

  /**
   * Handle message XP awarding
   */
  async handleMessageXP(message) {
    if (!message.guild || message.author.bot) return;

    const guildId = message.guild.id;
    const userId = message.author.id;
    const key = `${guildId}_${userId}`;

    // Check cooldown
    const lastXP = this.xpCooldowns.get(key);
    const config = await this.getConfig(guildId);

    const now = Date.now();
    if (lastXP && now - lastXP < config.xp_cooldown_seconds * 1000) return;

    // No-XP channels (a thread follows its parent, a channel its category) and no-XP roles
    const scope = xpScope(message.member, message.channel);
    if (isNoXp(config, scope)) return;

    // Calculate XP with multipliers: weekend/event, times boosted role and boosted channel
    const baseXP = messageXpRoll(config);
    const multiplier = (await this.getActiveMultiplier(guildId)) * boostMultiplier(config, scope);
    const xpToAdd = Math.floor(baseXP * multiplier);

    // Add XP to database (checkLevelUp below logs the level-up, so addXP doesn't)
    const oldLevel = await this.addXP(guildId, userId, xpToAdd, false);
    this.xpCooldowns.set(key, now);

    // Check for level up
    await this.checkLevelUp(message, oldLevel);
  }

  /**
   * Add XP to a user
   * @param {boolean} [logLevelUp=true] announce a level this crosses (roles, level-up post, server log).
   *        false when the caller does it itself (message and reaction XP → checkLevelUp, /level add-xp → xp.adjusted).
   */
  async addXP(guildId, userId, xpAmount, logLevelUp = true) {
    try {
      const curve = await this.curveFor(guildId);
      let currentLevel, newLevel;
      for (let attempt = 1; ; attempt++) {
        // Get current user data
        const [[row]] = await pool.execute(
          'SELECT xp, level FROM user_levels WHERE guild_id = ? AND user_id = ?',
          [guildId, userId]
        );
        let currentXP = (row?.xp || 0) + xpAmount;
        currentLevel = newLevel = row?.level || 0;

        // Calculate new level
        while (currentXP >= this.getXPForLevel(newLevel + 1, curve)) {
          currentXP -= this.getXPForLevel(newLevel + 1, curve);
          newLevel++;
        }

        // Update database, but only what was read: a message and a bonus in the same moment both count. Whoever is second reads again.
        const [saved] = row
          ? await pool.execute(
            'UPDATE user_levels SET xp = ?, level = ? WHERE guild_id = ? AND user_id = ? AND xp <=> ? AND level <=> ?',
            [currentXP, newLevel, guildId, userId, row.xp, row.level])
          : await pool.execute(
            'INSERT IGNORE INTO user_levels (guild_id, user_id, xp, level) VALUES (?, ?, ?, ?)',
            [guildId, userId, currentXP, newLevel]);
        if (saved.affectedRows) break;
        if (attempt === 10) throw new Error('the row changed ten times in a row');
      }
      await countXp(guildId, userId, xpAmount);

      // Bonus XP (achievements, daily challenges, games) can level a user up without a message: the
      // level-up still earns its reward roles and is announced, like a message level-up.
      if (logLevelUp && newLevel > currentLevel) {
        void this.announceBonusLevelUp(guildId, userId, currentLevel, newLevel, xpAmount);
      }

      return currentLevel;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to add XP: ${error.message}`, { guildId, userId });
      return 0;
    }
  }

  /**
   * Set a member's total XP. On the boards of this week and this month a lower total comes off their latest days; a higher one counts
   * there only when it was `earned` (staff added XP), not when somebody was put on it.
   */
  async setXP(guildId, userId, xpAmount, { earned = false } = {}) {
    try {
      const curve = await this.curveFor(guildId);
      const [[was]] = await pool.execute('SELECT level, xp FROM user_levels WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
      const change = xpAmount - (was ? this.getTotalXP(Number(was.level) || 0, Number(was.xp) || 0, curve) : 0);
      // Calculate level from total XP
      const { level: currentLevel, xp: remainingXP } = levelFromTotal(xpAmount, curve);

      await pool.execute(
        `INSERT INTO user_levels (guild_id, user_id, xp, level)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE xp = VALUES(xp), level = VALUES(level)`,
        [guildId, userId, remainingXP, currentLevel]
      );
      if (change < 0) await takeXp(guildId, userId, -change);
      else if (earned) await countXp(guildId, userId, change);

      logger.info('[LevelingManager] Set user XP', { guildId, userId, xp: remainingXP, level: currentLevel });
      return { level: currentLevel, xp: remainingXP };
    } catch (error) {
      logger.error(`[LevelingManager] Failed to set XP: ${error.message}`, { guildId, userId });
      return null;
    }
  }

  /**
   * Remove XP from a user
   */
  async removeXP(guildId, userId, xpAmount) {
    try {
      const [rows] = await pool.execute(
        'SELECT * FROM user_levels WHERE guild_id = ? AND user_id = ?',
        [guildId, userId]
      );

      if (rows.length === 0) return null;

      let totalXP = this.getTotalXP(rows[0].level, rows[0].xp, await this.curveFor(guildId));
      totalXP = Math.max(0, totalXP - xpAmount);

      return await this.setXP(guildId, userId, totalXP);
    } catch (error) {
      logger.error(`[LevelingManager] Failed to remove XP: ${error.message}`, { guildId, userId });
      return null;
    }
  }

  /**
   * Put one member back to level 0 and take back their level reward roles, as a reset of everybody does.
   * @returns {Promise<{removed: import('discord.js').Role[], skipped: string[]}|null>} the roles taken and the ones the bot could
   *          not take; null when the reset failed
   */
  async resetUser(guildId, userId) {
    try {
      await pool.execute(
        'DELETE FROM user_levels WHERE guild_id = ? AND user_id = ?',
        [guildId, userId]
      );
      await forgetDays(guildId, { userId });
      logger.info('[LevelingManager] Reset user levels', { guildId, userId });
    } catch (error) {
      logger.error(`[LevelingManager] Failed to reset user: ${error.message}`, { guildId, userId });
      return null;
    }
    const member = await this.client.guilds.cache.get(guildId)?.members.fetch(userId).catch(() => null);
    if (!member) return { removed: [], skipped: [] };
    // Whatever "take back rewards" says: that is about losing levels, this is starting over.
    const { removed, skipped } = await this.applyRewardRoles(member, 0, { ...await this.getConfig(guildId), remove_reward_on_loss: 1 }, { reason: 'Levels reset' });
    return { removed, skipped };
  }

  /**
   * "Reset all levels" on the Leveling page: what the scheduled reset does, now and in the background
   * (jobs/leveling-monthly-reset.js levelResetStatus has the progress).
   * @returns {Promise<{started: boolean}>} false while a reset of this server is running
   */
  async resetServer(guildId) {
    const { startLevelReset } = await import('../jobs/leveling-monthly-reset.js');
    const [[config]] = await pool.execute('SELECT reset_exempt_staff FROM level_config WHERE guild_id = ?', [guildId]);
    const run = await startLevelReset(this.client, guildId, { exemptStaff: isOn(Number(config?.reset_exempt_staff)) });
    run?.done.catch((error) => logger.error(`[LevelingManager] Reset of all levels failed: ${error.message}`, { guildId }));
    return { started: !!run };
  }

  /**
   * XP needed to reach `level` from the level below, on the server's curve (core/xp-curve.js).
   * Without a curve: CertiFried's default.
   */
  getXPForLevel(level, curve = 'default') {
    return xpForLevel(level, curve);
  }

  /**
   * Get total XP from level and current XP
   */
  getTotalXP(level, currentXP, curve = 'default') {
    return totalXp(level, currentXP, curve);
  }

  /** The server's XP curve (level_config.xp_curve, migration 560). */
  async curveFor(guildId) {
    const config = await this.getConfig(guildId);
    return normalizeCurve(config?.xp_curve);
  }

  /**
   * Reaction XP (level_config.reaction_xp_*): the member who reacts, the author of the message, or
   * both earn a random amount in the server's range, once per cooldown each. No XP for bots, for
   * reactions on bot or webhook messages (role panels and the like), for reacting to your own
   * message, or where no-XP channels and roles apply; boosts apply as for messages. A level-up earns its reward roles and is announced like a message level-up, for the
   * author and for the member who reacted (the reacted message stands in for theirs).
   */
  async handleReactionXP(reaction, user) {
    const message = reaction?.message;
    if (!message?.guild || !user || user.bot) return;
    const guildId = message.guild.id;
    const config = await this.getConfig(guildId);
    if (!(config.enabled === true || config.enabled === 1)) return;
    if (!(config.reaction_xp_enabled === true || Number(config.reaction_xp_enabled) === 1)) return;
    if (message.partial) await message.fetch().catch(() => null);
    const author = message.author;
    if (!author || author.id === user.id) return;

    const targets = reactionXpTargets(config, { giverId: user.id, authorId: author.id, authorIsBot: Boolean(author.bot || message.webhookId) });
    const now = Date.now();
    const cooldownMs = Math.max(0, Number(config.reaction_xp_cooldown_seconds) || 0) * 1000;
    const eventMult = await this.getActiveMultiplier(guildId);

    for (const userId of targets) {
      const key = `r_${guildId}_${userId}`;
      const last = this.xpCooldowns.get(key);
      if (last && now - last < cooldownMs) continue;
      const member = await message.guild.members.fetch(userId).catch(() => null);
      if (!member) continue;
      const scope = xpScope(member, message.channel);
      if (isNoXp(config, scope)) continue;
      const min = Math.max(0, Number(config.reaction_xp_min) || 0);
      const max = Math.max(min, Number(config.reaction_xp_max) || min);
      const base = min + Math.floor(Math.random() * (max - min + 1));
      const xpToAdd = Math.floor(base * eventMult * boostMultiplier(config, scope));
      if (xpToAdd <= 0) continue;
      this.xpCooldowns.set(key, now);
      // Both the author and the member who reacted get a level-up post, like a message level-up.
      // The reacted message gives the channel and link; `member` says who leveled up.
      const oldLevel = await this.addXP(guildId, userId, xpToAdd, false);
      await this.checkLevelUp(message, oldLevel, userId === author.id ? {} : { member });
    }
  }

  /**
   * Check for level up and send notification
   * @param {import('discord.js').Message} message the message that earned the XP (channel, link)
   * @param {number} oldLevel level before the XP was added
   * @param {{member?: import('discord.js').GuildMember}} [opts] who leveled up, when it is not the
   *        message's author (reaction XP for the member who reacted)
   */
  async checkLevelUp(message, oldLevel, { member: subject } = {}) {
    try {
      const who = subject?.user ?? message.author;
      const whoMember = subject ?? message.member;
      const [rows] = await pool.execute(
        'SELECT level FROM user_levels WHERE guild_id = ? AND user_id = ?',
        [message.guild.id, who.id]
      );

      if (rows.length === 0 || rows[0].level <= oldLevel) return;

      await this.announceLevelUp(message.guild, {
        user: who, member: whoMember, oldLevel, newLevel: Number(rows[0].level),
        sourceChannel: message.channel, url: message.url
      });
    } catch (error) {
      logger.error(`[LevelingManager] Failed to check level up: ${error.message}`, { error: error.stack });
    }
  }

  /**
   * A member reached a new level: give the reward roles for every level crossed, resume level-gated
   * stream subscriptions, post the level-up (channel, DM or off, as the server set it) and log it.
   * Every level-up comes through here, whatever earned the XP, so none is silent.
   * @param {import('discord.js').Guild} guild
   * @param {Object} opts
   * @param {import('discord.js').User} opts.user who leveled up
   * @param {import('discord.js').GuildMember|null} [opts.member] fetched when not given
   * @param {number} opts.oldLevel
   * @param {number} opts.newLevel
   * @param {import('discord.js').TextBasedChannel|null} [opts.sourceChannel] where the XP was earned
   * @param {string|null} [opts.url] link to the message that earned it
   * @param {number|null} [opts.xpAdded] bonus XP amount, for the server log
   */
  async announceLevelUp(guild, { user: who, member: whoMember = null, oldLevel, newLevel, sourceChannel = null, url = null, xpAdded = null }) {
    try {
      if (!guild || !who || !(newLevel > oldLevel)) return;
      // Claimed before any await, so a second check for the same level-up returns here
      const key = `${guild.id}_${who.id}`;
      const now = Date.now();
      const last = this.announcedLevels.get(key);
      if (last && last.level >= newLevel && now - last.at < ANNOUNCE_DEDUPE_MS) return;
      this.announcedLevels.set(key, { level: newLevel, at: now });

      const config = await this.getConfig(guild.id);
      const mode = levelUpMode(config);

      const levelUpMessage = renderLevelUpMessage(config.level_up_message, {
        userId: who.id,
        username: who.username,
        level: newLevel,
        serverName: guild.name
      });

      const embed = new EmbedBuilder()
        .setColor(themeColor(guild.id, 'warning'))
        .setTitle('Level Up!')
        .setDescription(levelUpMessage)
        .setThumbnail(who.displayAvatarURL())
        .setFooter({ text: mode === 'dm' ? `Level ${newLevel} in ${guild.name}`.slice(0, 2048) : `You are now level ${newLevel}!` });

      // Role rewards for every level crossed, stacked or replacing the previous one (reward_mode)
      const rewards = await this.getRoleRewards(guild.id);
      const crossedReward = rewards.some(r => Number(r.level) > oldLevel && Number(r.level) <= newLevel);
      const member = whoMember ?? await guild.members.fetch(who.id).catch(() => null);
      if (member && crossedReward) {
        const { added } = await this.applyRewardRoles(member, newLevel, config, { rewards, fromLevel: oldLevel });
        if (added.length > 0) {
          embed.addFields({ name: added.length > 1 ? 'Role Rewards' : 'Role Reward', value: rewardText(added, rewards, newLevel, mode).slice(0, 1024) });
        }
      }

      // Auto-resume paused stream subscriptions — only in servers that run the level-gated stream
      // signup, and only the subs that signup manages (its announcement channel), once the member
      // first reaches that server's gate. Anywhere else a paused sub was paused by staff on purpose
      // (e.g. a hand-picked list) and a level-up must never undo it.
      try {
        const [[signup]] = await pool.execute(
          'SELECT stream_announcement_channel_id, level_gate FROM stream_signup_config WHERE guild_id = ?',
          [guild.id]
        );
        const gate = Number(signup?.level_gate ?? 3);
        if (signup && oldLevel < gate && newLevel >= gate) {
          const [resumed] = await pool.execute(
            `UPDATE subscriptions sub
             JOIN streamers s ON s.streamer_id = sub.streamer_id
             SET sub.paused = 0
             WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ? AND sub.paused = 1 AND sub.departed_at IS NULL AND sub.announcement_channel_id = ?`,
            [guild.id, who.id, signup.stream_announcement_channel_id]
          );
          if (resumed.affectedRows > 0) {
            logger.info(`[LevelingManager] Resumed ${resumed.affectedRows} paused subs for ${who.tag} at level ${newLevel}`);
          }
        }
      } catch (e) {
        logger.error('[LevelingManager] Failed to resume paused subs on level-up', { error: e.message });
      }

      // Announce: to the level-up channel, by DM, or not at all (level_up_mode);
      // and only on the levels the server picked (every Nth, from a minimum, reward levels).
      let channel = null;
      if (shouldAnnounce(config, newLevel, crossedReward)) {
        if (mode === 'dm') {
          await who.send({ embeds: [embed] }).catch((error) => {
            // Closed DMs (50007) are the member's choice, not a fault
            logger.debug('[LevelingManager] Level-up DM not delivered', { guildId: guild.id, userId: who.id, error: error.message });
          });
        } else {
          // The server's level-up channel; else where the XP was earned; else (bonus XP, no
          // message) the server's system channel. A level-up is never dropped for want of a channel.
          const channelId = config.level_up_channel_id || sourceChannel?.id || guild.systemChannelId;
          channel = channelId ? guild.channels.cache.get(channelId) : null;

          if (channel && channel.isTextBased()) {
            await channel.send({ embeds: [embed] }).catch((error) => {
              logger.error('[LevelingManager] Failed to send level up message', { guildId: guild.id, channelId, error: error.message });
            });
          } else {
            logger.warn('[LevelingManager] Level-up not posted: no level-up channel the bot can see', { guildId: guild.id, userId: who.id, level: newLevel, channelId });
          }
        }
      }

      void logFeatureEvent(() => guild, 'xp.levelUp', () => ({
        title: '⬆️ Level Up',
        description: `${userLabel(whoMember ?? who)} reached **Level ${newLevel}**`,
        fields: [
          ['Level', `${oldLevel} → ${newLevel}`],
          sourceChannel ? ['Channel', `<#${sourceChannel.id}>`] : null,
          xpAdded ? ['XP Added', xpAdded] : null,
        ].filter(Boolean),
        ...(url ? { url } : {}),
        avoidChannelIds: [channel?.isTextBased() ? channel.id : null],
      }));

      logger.info(`[LevelingManager] ${who.tag} leveled up to ${newLevel}`, {
        guildId: guild.id,
        userId: who.id,
        level: newLevel
      });
    } catch (error) {
      logger.error(`[LevelingManager] Failed to announce level up: ${error.message}`, { guildId: guild?.id, userId: who?.id, error: error.stack });
    }
  }

  /**
   * Give and take level reward roles so they match `level` (core/leveling-settings.js rewardRolePlan).
   * @param {import('discord.js').GuildMember} member
   * @param {Object} opts
   * @param {Array} [opts.rewards]     level_role_rewards rows, when the caller already has them
   * @param {number|null} [opts.fromLevel] level before a level-up (only rewards above it are given);
   *        null = full sync (dashboard XP edits), which also applies remove_reward_on_loss
   * @param {boolean} [opts.quiet]     no log entry per role (core/level-reward-run.js posts one for everybody)
   * @returns {Promise<{added: import('discord.js').Role[], removed: import('discord.js').Role[], skipped: string[]}>}
   */
  async applyRewardRoles(member, level, config, { rewards = null, fromLevel = null, reason = 'Level role reward', quiet = false } = {}) {
    const result = { added: [], removed: [], skipped: [] };
    try {
      const list = rewards ?? await this.getRoleRewards(member.guild.id);
      if (!list.length) return result;
      const plan = rewardRolePlan(list, {
        level,
        fromLevel,
        mode: config.reward_mode === 'replace' ? 'replace' : 'stack',
        removeOnLoss: isOn(config.remove_reward_on_loss),
        heldRoleIds: new Set(member.roles.cache.keys())
      });
      for (const [ids, verb] of [[plan.add, 'add'], [plan.remove, 'remove']]) {
        for (const id of ids) {
          const role = member.guild.roles.cache.get(id);
          // Deleted roles, and roles above the bot's own, cannot be given or taken
          if (!role || !role.editable) { result.skipped.push(id); continue; }
          try {
            await member.roles[verb](role, reason);
            (verb === 'add' ? result.added : result.removed).push(role);
          } catch (error) {
            result.skipped.push(id);
            logger.error(`[LevelingManager] Failed to ${verb} reward role`, { guildId: member.guild.id, roleId: id, error: error.message });
          }
        }
      }
      for (const role of quiet ? [] : result.added) {
        void logFeatureEvent(() => (member.guild), 'xp.roleReward', () => ({
          title: '🏅 Level Role Granted',
          fields: [['Member', userLabel(member)], ['Role', `<@&${role.id}>`], ['Level', level]],
        }));
      }
      if (result.removed.length) {
        logger.info('[LevelingManager] Reward roles removed', { guildId: member.guild.id, userId: member.id, level, roles: result.removed.map(r => r.id) });
      }
    } catch (error) {
      logger.error(`[LevelingManager] Reward role sync failed: ${error.message}`, { guildId: member?.guild?.id, userId: member?.id });
    }
    return result;
  }

  /**
   * A level-up that did not come from a message (achievement, daily challenge or game XP): reward
   * roles and the level-up post, through announceLevelUp like any other level-up.
   */
  async announceBonusLevelUp(guildId, userId, oldLevel, newLevel, xpAdded = null) {
    try {
      const guild = this.client?.guilds?.cache?.get(guildId);
      if (!guild) return;
      const member = await guild.members.fetch(userId).catch(() => null);
      const user = member?.user ?? await this.client.users.fetch(userId).catch(() => null);
      if (!user) return;
      await this.announceLevelUp(guild, { user, member, oldLevel, newLevel, xpAdded });
    } catch (error) {
      logger.error(`[LevelingManager] Bonus level-up announce failed: ${error.message}`, { guildId, userId });
    }
  }

  /**
   * Change a member's XP from the dashboard and bring their reward roles in line. The dashboard asks for this from another
   * process (core/bot-bridge), so the server comes as its id and the roles go back as { id }.
   * @param {string} guildId
   * @param {string} userId
   * @param {{action: 'set'|'add'|'remove'|'set-level', amount: number}} op
   *        set/add/remove work on total XP; set-level puts them at the start of that level
   * @returns {Promise<{before, after, roles, inServer: boolean}>}
   */
  async adjustMemberXP(guildId, userId, { action, amount }) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) throw new Error('The bot is not in this server');
    const [rows] = await pool.execute(
      'SELECT level, xp FROM user_levels WHERE guild_id = ? AND user_id = ?',
      [guildId, userId]
    );
    const before = rows.length > 0 ? { level: Number(rows[0].level) || 0, xp: Number(rows[0].xp) || 0 } : { level: 0, xp: 0 };
    const curve = await this.curveFor(guildId);
    before.totalXP = this.getTotalXP(before.level, before.xp, curve);

    const n = Math.max(0, Math.floor(Number(amount) || 0));
    let target;
    switch (action) {
      case 'set': target = n; break;
      case 'add': target = before.totalXP + n; break;
      case 'remove': target = before.totalXP - n; break;
      case 'set-level': target = this.getTotalXP(Math.min(n, MAX_LEVEL), 0, curve); break;
      default: throw new Error(`Unknown XP action: ${action}`);
    }
    target = Math.min(MAX_TOTAL_XP, Math.max(0, target));

    const saved = await this.setXP(guildId, userId, target, { earned: action === 'add' });
    if (!saved) throw new Error('The new XP could not be saved');
    const after = { level: saved.level, xp: saved.xp, totalXP: target };

    const { roles, inServer } = await this.syncMemberRewards(guild, userId, after.level, 'Level reward roles updated after an XP change on the dashboard');
    return { before, after, roles, inServer };
  }

  /**
   * Full reward-role sync for one member after an admin XP change (dashboard or /level set-xp,
   * add-xp, remove-xp). `level` is read from user_levels when not given.
   */
  async syncMemberRewards(guild, userId, level = null, reason = 'Level reward roles updated after an XP change') {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return { roles: { added: [], removed: [], skipped: [] }, inServer: false };
    if (level === null) {
      const [rows] = await pool.execute('SELECT level FROM user_levels WHERE guild_id = ? AND user_id = ?', [guild.id, userId]);
      level = rows.length > 0 ? Number(rows[0].level) || 0 : 0;
    }
    const config = await this.getConfig(guild.id);
    const roles = await this.applyRewardRoles(member, level, config, { reason });
    return { roles, inServer: true };
  }

  /** "Give to everyone who qualifies" on the Leveling page (core/level-reward-run.js). */
  async giveEarnedRewards(guildId, startedBy = null) {
    const { startRewardRun } = await import('./level-reward-run.js');
    return startRewardRun(this, guildId, startedBy);
  }

  /**
   * Get active XP multiplier for a guild
   */
  async getActiveMultiplier(guildId) {
    const config = await this.getConfig(guildId);
    let multiplier = 1.0;

    // Weekend multiplier
    const now = new Date();
    if (now.getDay() === 0 || now.getDay() === 6) {
      multiplier *= parseFloat(config.xp_multiplier_weekends || 1.0);
    }

    // Check for active events
    try {
      const [events] = await pool.execute(
        'SELECT multiplier FROM xp_multiplier_events WHERE guild_id = ? AND enabled = 1 AND start_time <= NOW() AND end_time >= NOW() LIMIT 1',
        [guildId]
      );

      if (events.length > 0) {
        multiplier *= parseFloat(events[0].multiplier);
      }
    } catch (error) {
      logger.error('[LevelingManager] Failed to get multiplier events', { error: error.message });
    }

    return multiplier;
  }

  // ============================================
  // XP MULTIPLIER EVENTS (/level xp-event) — rows getActiveMultiplier() applies
  // ============================================

  /**
   * The guild's running (or not yet ended) XP event, if any.
   */
  async getActiveXPEvent(guildId) {
    const [rows] = await pool.execute(
      `SELECT id, event_name, multiplier, UNIX_TIMESTAMP(start_time) AS start_ts, UNIX_TIMESTAMP(end_time) AS end_ts
       FROM xp_multiplier_events
       WHERE guild_id = ? AND enabled = 1 AND end_time >= NOW()
       ORDER BY start_time ASC
       LIMIT 1`,
      [guildId]
    );
    return rows[0] || null;
  }

  /**
   * Start an XP multiplier event now. One event at a time: getActiveMultiplier() applies a single row.
   * @returns {Promise<{event?: Object, conflict?: Object}>}
   */
  async startXPEvent(guildId, { name, multiplier, durationSeconds }) {
    const conflict = await this.getActiveXPEvent(guildId);
    if (conflict) return { conflict };

    // Times come from the DB clock so they compare cleanly with NOW() in getActiveMultiplier()
    const [result] = await pool.execute(
      `INSERT INTO xp_multiplier_events (guild_id, event_name, multiplier, start_time, end_time, enabled)
       VALUES (?, ?, ?, NOW(), NOW() + INTERVAL ? SECOND, 1)`,
      [guildId, name, multiplier, durationSeconds]
    );

    const [rows] = await pool.execute(
      `SELECT id, event_name, multiplier, UNIX_TIMESTAMP(start_time) AS start_ts, UNIX_TIMESTAMP(end_time) AS end_ts
       FROM xp_multiplier_events WHERE id = ?`,
      [result.insertId]
    );

    logger.info('[LevelingManager] XP event started', { guildId, name, multiplier, durationSeconds });
    return { event: rows[0] };
  }

  /**
   * End every running/pending XP event for the guild now.
   * @returns {Promise<number>} How many events were stopped
   */
  async stopXPEvents(guildId) {
    const [result] = await pool.execute(
      `UPDATE xp_multiplier_events
       SET enabled = 0, end_time = LEAST(end_time, NOW())
       WHERE guild_id = ? AND enabled = 1 AND end_time >= NOW()`,
      [guildId]
    );

    logger.info('[LevelingManager] XP events stopped', { guildId, stopped: result.affectedRows });
    return result.affectedRows;
  }

  /**
   * Recent XP events for the guild, newest first.
   */
  async listXPEvents(guildId, limit = 10) {
    const [rows] = await pool.execute(
      `SELECT id, event_name, multiplier, enabled,
              UNIX_TIMESTAMP(start_time) AS start_ts, UNIX_TIMESTAMP(end_time) AS end_ts,
              (enabled = 1 AND start_time <= NOW() AND end_time >= NOW()) AS is_active
       FROM xp_multiplier_events
       WHERE guild_id = ?
       ORDER BY end_time DESC
       LIMIT ?`,
      [guildId, limit]
    );
    return rows;
  }

  /**
   * Get user rank data
   */
  async getUserRank(guildId, userId) {
    try {
      const [rows] = await pool.execute(
        'SELECT * FROM user_levels WHERE guild_id = ? AND user_id = ?',
        [guildId, userId]
      );

      const curve = await this.curveFor(guildId);
      if (rows.length === 0) {
        return {
          xp: 0,
          level: 0,
          rank: 0,
          totalXP: 0,
          xpForNextLevel: this.getXPForLevel(1, curve)
        };
      }

      const user = rows[0];
      const totalXP = this.getTotalXP(user.level, user.xp, curve);

      // Get rank position
      const [rankRows] = await pool.execute(
        `SELECT COUNT(*) as rank FROM user_levels
         WHERE guild_id = ? AND (level > ? OR (level = ? AND xp > ?))`,
        [guildId, user.level, user.level, user.xp]
      );

      const rank = (rankRows[0]?.rank || 0) + 1;
      const xpForNextLevel = this.getXPForLevel(user.level + 1, curve);

      return {
        xp: user.xp,
        level: user.level,
        rank,
        totalXP,
        xpForNextLevel,
        voiceXP: user.voice_xp || 0,
        totalVoiceMinutes: user.total_voice_minutes || 0
      };
    } catch (error) {
      logger.error(`[LevelingManager] Failed to get user rank: ${error.message}`, { guildId, userId });
      return null;
    }
  }

  /**
   * Get leaderboard
   */
  async getLeaderboard(guildId, page = 1, limit = 10) {
    try {
      const offset = (page - 1) * limit;

      const [rows] = await pool.execute(
        `SELECT user_id, xp, level, voice_xp, total_voice_minutes
         FROM user_levels
         WHERE guild_id = ? AND user_id NOT IN (SELECT user_id FROM user_privacy_settings WHERE opt_out_leaderboards = 1)
         ORDER BY level DESC, xp DESC
         LIMIT ? OFFSET ?`,
        [guildId, limit, offset]
      );

      // Get total count
      const [countRows] = await pool.execute(
        'SELECT COUNT(*) as total FROM user_levels WHERE guild_id = ? AND user_id NOT IN (SELECT user_id FROM user_privacy_settings WHERE opt_out_leaderboards = 1)',
        [guildId]
      );

      const totalUsers = countRows[0]?.total || 0;
      const totalPages = Math.ceil(totalUsers / limit);

      return {
        users: rows,
        page,
        totalPages,
        totalUsers
      };
    } catch (error) {
      logger.error(`[LevelingManager] Failed to get leaderboard: ${error.message}`, { guildId });
      return null;
    }
  }

  /**
   * Add role reward for a level
   */
  async addRoleReward(guildId, level, roleId) {
    try {
      await pool.execute(
        `INSERT INTO level_role_rewards (guild_id, level, role_id)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE role_id = VALUES(role_id)`,
        [guildId, level, roleId]
      );

      logger.info('[LevelingManager] Added role reward', { guildId, level, roleId });
      return true;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to add role reward: ${error.message}`, { guildId });
      return false;
    }
  }

  /**
   * Remove role reward for a level
   */
  async removeRoleReward(guildId, level) {
    try {
      await pool.execute(
        'DELETE FROM level_role_rewards WHERE guild_id = ? AND level = ?',
        [guildId, level]
      );

      logger.info('[LevelingManager] Removed role reward', { guildId, level });
      return true;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to remove role reward: ${error.message}`, { guildId });
      return false;
    }
  }

  /**
   * Get all role rewards for a guild
   */
  async getRoleRewards(guildId) {
    try {
      const [rows] = await pool.execute(
        'SELECT level, role_id FROM level_role_rewards WHERE guild_id = ? ORDER BY level ASC',
        [guildId]
      );

      return rows;
    } catch (error) {
      logger.error(`[LevelingManager] Failed to get role rewards: ${error.message}`, { guildId });
      return [];
    }
  }

  /**
   * Handle voice state updates for voice XP
   */
  async handleVoiceStateUpdate(oldState, newState) {
    try {
      const member = newState.member;
      if (!member || member.user.bot) return;

      const guildId = newState.guild.id;
      const userId = member.id;
      const key = `${guildId}_${userId}`;

      // Join, leave or move. Mute, deafen, stream and camera changes keep the channel.
      const step = voiceTransition(oldState.channelId, newState.channelId);
      if (!step.end && !step.start) return;

      const config = await this.getConfig(guildId);
      // Voice XP is part of leveling: off when leveling is off, as well as when voice XP is
      const voiceOn = isOn(config.enabled) && isOn(config.voice_xp_enabled);
      const now = Date.now();

      // Leaving a channel (or moving out of it) ends the session there. The session may only be in
      // the database, when it began before a restart.
      if (step.end) {
        let session = this.voiceSessions.get(key);
        if (!session) {
          const row = await loadSession(guildId, userId).catch(() => null);
          if (row) session = { startedAt: new Date(row.started_at).getTime(), channelId: row.channel_id };
        }
        this.voiceSessions.delete(key);
        if (session && voiceOn) {
          // The channel the time was spent in decides no-XP and boost, like the channel of a message does
          const channel = oldState.channel || newState.guild.channels.cache.get(session.channelId) || null;
          await this.creditVoiceTime(guildId, userId, member, channel, session.startedAt, now, config);
        }
        if (session && !step.start) await deleteSession(guildId, userId).catch(() => {});
      }

      if (step.start) {
        if (!voiceOn) {
          if (step.end) await deleteSession(guildId, userId).catch(() => {});
          return;
        }
        this.voiceSessions.set(key, { startedAt: now, channelId: newState.channelId });
        await saveSession(guildId, userId, newState.channelId, now);
        logger.debug(`[LevelingManager] ${member.user.tag} started voice session in ${newState.channelId}`, { guildId, userId });
      }
    } catch (error) {
      logger.error(`[LevelingManager] Voice state update error: ${error.message}`, { error: error.message });
    }
  }

  /** Credit the whole minutes from startMs to endMs spent in `channel`, unless it is a no-XP place. */
  async creditVoiceTime(guildId, userId, member, channel, startMs, endMs, config) {
    const minutes = sessionMinutes(startMs, endMs);
    if (minutes <= 0) return 0;
    const scope = xpScope(member, channel);
    if (isNoXp(config, scope)) return 0;
    await this.addVoiceXP(guildId, userId, minutes, config, boostMultiplier(config, scope), { startMs, endMs });
    return minutes;
  }

  /**
   * After a (re)start: credit stored sessions whose member has left voice since (up to the last
   * heartbeat), carry on the ones still in the same channel, restart the ones that moved, and open
   * sessions for members already in voice that have none.
   */
  async reconcileVoiceSessions() {
    const guilds = this.client?.guilds?.cache;
    if (!guilds?.size) return;
    const now = Date.now();
    const owned = async (guild) => !(this.client.isDefaultBot && await shouldIgnoreGuild(guild.id).catch(() => false));

    const rows = await listSessions([...guilds.keys()]);
    const seen = new Set();
    let credited = 0;
    for (const row of rows) {
      const guild = guilds.get(row.guild_id);
      if (!guild || !(await owned(guild))) continue;
      const key = `${row.guild_id}_${row.user_id}`;
      seen.add(key);
      const live = guild.voiceStates.cache.get(row.user_id)?.channelId || null;
      const plan = reconcileSession(row, live, now);
      if (plan.keep) {
        this.voiceSessions.set(key, { startedAt: new Date(row.started_at).getTime(), channelId: row.channel_id });
        continue;
      }
      const config = await this.getConfig(row.guild_id);
      if (isOn(config.enabled) && isOn(config.voice_xp_enabled)) {
        const member = guild.members.cache.get(row.user_id) || await guild.members.fetch(row.user_id).catch(() => null);
        const channel = guild.channels.cache.get(row.channel_id) || null;
        credited += await this.creditVoiceTime(row.guild_id, row.user_id, member, channel,
          new Date(row.started_at).getTime(), plan.creditUntil, config).catch(() => 0);
      }
      if (plan.restartIn) {
        this.voiceSessions.set(key, { startedAt: now, channelId: plan.restartIn });
        await saveSession(row.guild_id, row.user_id, plan.restartIn, now).catch(() => {});
      } else {
        await deleteSession(row.guild_id, row.user_id).catch(() => {});
      }
    }

    // Members who were already in voice with no stored session: count from now.
    let opened = 0;
    for (const guild of guilds.values()) {
      const inVoice = [...guild.voiceStates.cache.values()].filter(vs => vs.channelId && !isBotState(vs, guild.client));
      if (!inVoice.length || !(await owned(guild))) continue;
      const config = await this.getConfig(guild.id);
      if (!isOn(config.enabled) || !isOn(config.voice_xp_enabled)) continue;
      for (const vs of inVoice) {
        const key = `${guild.id}_${vs.id}`;
        if (seen.has(key) || this.voiceSessions.has(key)) continue;
        this.voiceSessions.set(key, { startedAt: now, channelId: vs.channelId });
        await saveSession(guild.id, vs.id, vs.channelId, now).catch(() => {});
        opened++;
      }
    }
    logger.info(`[LevelingManager] Voice sessions restored: ${rows.length} stored, ${credited} minutes credited, ${opened} opened`);
  }

  /**
   * Add voice XP to a user, for the time from startMs to endMs
   */
  async addVoiceXP(guildId, userId, minutes, config, boost, { startMs, endMs }) {
    try {
      const xpPerMinute = config.xp_per_voice_minute;
      const multiplier = (await this.getActiveMultiplier(guildId)) * boost;
      const voiceXP = Math.floor(xpPerMinute * minutes * multiplier);

      await pool.execute(
        `INSERT INTO user_levels (guild_id, user_id, voice_xp, total_voice_minutes, xp, level)
         VALUES (?, ?, ?, ?, 0, 0)
         ON DUPLICATE KEY UPDATE
           voice_xp = voice_xp + VALUES(voice_xp),
           total_voice_minutes = total_voice_minutes + VALUES(total_voice_minutes)`,
        [guildId, userId, voiceXP, minutes]
      );
      await countVoiceXp(guildId, userId, voiceXP, startMs, endMs);

      logger.info(`[LevelingManager] Added ${voiceXP} voice XP for ${minutes} minutes`, {
        guildId,
        userId,
        minutes,
        voiceXP
      });
    } catch (error) {
      logger.error(`[LevelingManager] Failed to add voice XP: ${error.message}`, { guildId, userId });
    }
  }

  /**
   * Format voice time for display
   */
  formatVoiceTime(minutes) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
  }
}

export default LevelingManager;
