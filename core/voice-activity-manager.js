import logger from '../utils/logger.js';
import { leaderboardOptOutClause } from './privacy-settings.js';
import pool from '../utils/db.js';
import { updateChallengeProgress } from './daily-challenges-manager.js';
import { HEARTBEAT_MS, reconcileSession, sessionTable } from './leveling-voice-sessions.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { isBotState } from './voice-people.js';

// Visits going on right now. They used to be in memory only, so every restart lost the visit of everybody in voice and
// did not count the rest of it either. A finished visit is a voice_activity row, as before.
const openVisits = sessionTable('voice_open_visits', 'VoiceActivityManager');
// When the bot was away for longer than this, somebody in the same channel is taken to have come back, not stayed.
const LONGEST_GAP_MS = 6 * 60 * 60 * 1000;
const failed = (what, fallback) => (err) => {
  if (err?.code !== 'ER_NO_SUCH_TABLE') logger.warn(`[VoiceActivityManager] ${what} an open visit failed: ${err.message}`);   // no table yet: migration 581 has not run
  return fallback;
};

/**
 * Voice Activity Manager - Tracks voice channel usage and statistics
 */
class VoiceActivityManager {
  constructor(client) {
    this.client = client;
    this.activeSessions = new Map();   // `${guildId}_${userId}` -> { joinedAt: Date, channelId }, a copy of voice_open_visits
    this.leftMeanwhile = new Set();    // who left while restoreOpenVisits() was still reading: their leave records the visit
    logger.info('[VoiceActivityManager] Voice activity manager initialized');

    // Mark the open visits as still going on, so after a restart a visit counts up to when the bot last saw it.
    setInterval(() => openVisits.touch([...new Set([...this.activeSessions.keys()].map(k => k.split('_')[0]))]), HEARTBEAT_MS).unref?.();

    // Pick up the visits of the last run once this client can see who is in voice.
    const restore = () => this.restoreOpenVisits().catch(err => logger.error(`[VoiceActivityManager] Restoring open visits failed: ${err.message}`));
    if (client?.isReady?.()) restore();
    else client?.once?.('clientReady', restore);
  }

  /**
   * Handle when a user joins a voice channel
   */
  async handleVoiceJoin(guildId, userId, channelId) {
    try {
      const joinedAt = new Date();
      this.activeSessions.set(`${guildId}_${userId}`, { joinedAt, channelId });
      await openVisits.save(guildId, userId, channelId, joinedAt.getTime()).catch(failed('Storing'));

      logger.info(`[VoiceActivityManager] User ${userId} joined voice channel ${channelId}`, { guildId, userId, channelId });
    } catch (error) {
      logger.error(`[VoiceActivityManager] Voice join error: ${error.message}`, { guildId, userId });
    }
  }

  /** One finished visit: the row the statistics read, and what counts voice time as it happens. */
  async recordVisit(guildId, userId, channelId, joinedAt, leftAt) {
    const duration = Math.max(0, Math.floor((leftAt.getTime() - joinedAt.getTime()) / 1000));

    await pool.execute(
      'INSERT INTO voice_activity (guild_id, user_id, channel_id, joined_at, left_at, duration) VALUES (?, ?, ?, ?, ?, ?)',
      [guildId, userId, channelId, joinedAt, leftAt, duration]
    );
    logger.info(`[VoiceActivityManager] Logged voice session for ${userId}: ${duration}s`, { guildId, userId });

    // Track voice achievements
    await this.trackVoiceAchievements(guildId, userId, duration);

    // Daily challenges: minutes in voice count toward the voice and "be active" challenges
    const minutes = Math.floor(duration / 60);
    if (minutes > 0) {
      for (const type of ['voice', 'activity']) {
        updateChallengeProgress(guildId, userId, type, minutes)
          .catch(err => logger.warn(`[DailyChallenges] ${type} progress failed`, { error: err.message }));
      }
    }
  }

  /**
   * After a (re)start: the visits of people still in the same channel go on from when they joined, the others are
   * recorded up to when the bot last saw them, and whoever is in voice without a stored visit counts from now.
   */
  async restoreOpenVisits() {
    const guilds = this.client?.guilds?.cache;
    if (!guilds?.size) return;
    const now = Date.now();
    // The main bot stands back where a custom bot serves the server, as for every voice event (events/voiceStateUpdate.js).
    const owned = new Map();
    for (const guild of guilds.values()) owned.set(guild.id, !(this.client.isDefaultBot && await shouldIgnoreGuild(guild.id).catch(() => false)));

    const rows = await openVisits.list([...guilds.keys()].filter(id => owned.get(id))).catch(failed('Reading', []));
    const seen = new Set();
    let kept = 0, closed = 0, opened = 0;
    const open = async (guildId, userId, channelId) => {
      this.activeSessions.set(`${guildId}_${userId}`, { joinedAt: new Date(now), channelId });
      await openVisits.save(guildId, userId, channelId, now).catch(failed('Storing'));
      opened++;
    };
    for (const row of rows) {
      const guild = guilds.get(row.guild_id);
      const key = `${row.guild_id}_${row.user_id}`;
      if (!guild || this.activeSessions.has(key) || this.leftMeanwhile.has(key)) continue;   // they came or went while this was reading: the event has it
      seen.add(key);
      const live = guild.voiceStates.cache.get(row.user_id)?.channelId || null;
      const joinedAt = new Date(row.started_at);
      const lastSeen = new Date(row.last_seen_at).getTime();
      const plan = reconcileSession(row, live, now);
      if (plan.keep && now - lastSeen <= LONGEST_GAP_MS) {
        this.activeSessions.set(key, { joinedAt, channelId: row.channel_id });
        kept++;
        continue;
      }
      const until = plan.creditUntil ?? Math.max(joinedAt.getTime(), Math.min(lastSeen, now));
      await openVisits.remove(row.guild_id, row.user_id).catch(failed('Removing'));
      await this.recordVisit(row.guild_id, row.user_id, row.channel_id, joinedAt, new Date(until));
      closed++;
      if (live) await open(row.guild_id, row.user_id, live);
    }
    for (const guild of guilds.values()) {
      if (!owned.get(guild.id)) continue;
      for (const state of [...guild.voiceStates.cache.values()]) {
        const key = `${guild.id}_${state.id}`;
        if (!state.channelId || seen.has(key) || this.activeSessions.has(key)) continue;
        if (isBotState(state, this.client)) continue;
        await open(guild.id, state.id, state.channelId);
      }
    }
    this.leftMeanwhile.clear();
    if (kept || closed || opened) logger.info(`[VoiceActivityManager] Open visits after the start: ${kept} go on, ${closed} recorded, ${opened} counted from now`);
  }

  /**
   * Handle when a user leaves a voice channel
   */
  async handleVoiceLeave(guildId, userId, channelId) {
    try {
      const key = `${guildId}_${userId}`;
      let session = this.activeSessions.get(key);
      if (!session) {   // it began before a restart that restoreOpenVisits() has not dealt with yet
        this.leftMeanwhile.add(key);
        const row = await openVisits.load(guildId, userId).catch(failed('Reading', null));
        if (row && String(row.channel_id) === String(channelId)) session = { joinedAt: new Date(row.started_at), channelId };
      }
      if (!session) return;
      this.activeSessions.delete(key);
      await openVisits.remove(guildId, userId).catch(failed('Removing'));
      await this.recordVisit(guildId, userId, channelId, session.joinedAt, new Date());
    } catch (error) {
      logger.error(`[VoiceActivityManager] Voice leave error: ${error.message}`, { guildId, userId });
    }
  }

  /**
   * Track voice-related achievements
   */
  async trackVoiceAchievements(guildId, userId, sessionDuration) {
    try {
      const achievementManager = this.client.achievementManager;
      if (!achievementManager) return;

      // Get total voice time for this user
      const stats = await this.getVoiceActivityStats(guildId, userId);
      const totalMinutes = Math.floor(stats.total_time / 60);

      // Voice Novice (1 hour) and Voice Expert (100 hours): progress is the voice total, raised to it and never added
      // (fix wave 7: trackAchievement added the whole total after every session, so the count grew past the real time).
      if (totalMinutes > 0) {
        await achievementManager.recordTotal(userId, guildId, 'voice_novice', totalMinutes);
        await achievementManager.recordTotal(userId, guildId, 'voice_expert', totalMinutes);
      }
    } catch (error) {
      logger.error(`[VoiceActivityManager] Achievement tracking error: ${error.message}`, { guildId, userId });
    }
  }

  /**
   * Handle voice state updates
   */
  async handleVoiceStateUpdate(oldState, newState) {
    try {
      const member = newState.member;
      if (!member || member.user.bot) return;

      const guildId = newState.guild.id;
      const userId = member.id;

      // User joined a voice channel
      if (!oldState.channelId && newState.channelId) {
        await this.handleVoiceJoin(guildId, userId, newState.channelId);
      }
      // User left a voice channel
      else if (oldState.channelId && !newState.channelId) {
        await this.handleVoiceLeave(guildId, userId, oldState.channelId);
      }
      // User moved between voice channels
      else if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
        await this.handleVoiceLeave(guildId, userId, oldState.channelId);
        await this.handleVoiceJoin(guildId, userId, newState.channelId);
      }
    } catch (error) {
      logger.error(`[VoiceActivityManager] Voice state update error: ${error.message}`, { error: error.message });
    }
  }

  /**
   * Get voice activity stats for a user
   */
  async getVoiceActivityStats(guildId, userId = null, period = 'all') {
    try {
      let query = 'SELECT SUM(duration) as total_time, COUNT(*) as session_count FROM voice_activity WHERE guild_id = ?';
      const params = [guildId];

      if (userId) {
        query += ' AND user_id = ?';
        params.push(userId);
      }

      // Add period filtering
      if (period === 'daily') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)';
      } else if (period === 'weekly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
      } else if (period === 'monthly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)';
      }

      const [rows] = await pool.execute(query, params);
      const stats = rows[0];
      let total = Number(stats.total_time) || 0;
      let sessions = Number(stats.session_count) || 0;
      // All-time includes what the retention sweep rolled up before deleting sessions older than 365 days.
      if (period === 'all') {
        const [[t]] = await pool.execute(
          `SELECT COALESCE(SUM(voice_seconds), 0) AS s, COALESCE(SUM(voice_sessions), 0) AS c FROM member_activity_totals WHERE guild_id = ?${userId ? ' AND user_id = ?' : ''}`,
          userId ? [guildId, userId] : [guildId]).catch(() => [[{ s: 0, c: 0 }]]);
        total += Number(t?.s) || 0;
        sessions += Number(t?.c) || 0;
      }

      return {
        total_time: total,
        session_count: sessions
      };
    } catch (error) {
      logger.error(`[VoiceActivityManager] Stats error: ${error.message}`, { guildId, userId });
      return { total_time: 0, session_count: 0 };
    }
  }

  /**
   * Get top voice users leaderboard (without members who hid themselves from leaderboards)
   */
  async getTopVoiceUsers(guildId, limit = 10, period = 'all') {
    try {
      let query = `
        SELECT user_id, SUM(duration) as total_time, COUNT(*) as sessions
        FROM voice_activity
        WHERE guild_id = ? AND ${leaderboardOptOutClause()}
      `;
      const params = [guildId];
      if (period === 'all') {
        // All-time: sessions in the window plus the rolled-up totals (member_activity_totals, retention 2026-11-22).
        const [users] = await pool.execute(
          `SELECT user_id, SUM(t) AS total_time, SUM(n) AS sessions FROM (
             SELECT user_id, SUM(duration) AS t, COUNT(*) AS n FROM voice_activity WHERE guild_id = ? AND user_id IS NOT NULL GROUP BY user_id
             UNION ALL SELECT user_id, voice_seconds AS t, voice_sessions AS n FROM member_activity_totals WHERE guild_id = ? AND voice_seconds > 0
           ) x WHERE ${leaderboardOptOutClause('x.user_id')} GROUP BY user_id ORDER BY total_time DESC LIMIT ?`, [guildId, guildId, limit]);
        return users;
      }

      // Add period filtering
      if (period === 'daily') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)';
      } else if (period === 'weekly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
      } else if (period === 'monthly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)';
      }

      query += ' GROUP BY user_id ORDER BY total_time DESC LIMIT ?';
      params.push(limit);

      const [users] = await pool.execute(query, params);
      return users;
    } catch (error) {
      logger.error(`[VoiceActivityManager] Top users error: ${error.message}`, { guildId });
      return [];
    }
  }

  /**
   * Get most active voice channels
   */
  async getTopVoiceChannels(guildId, limit = 10, period = 'all') {
    try {
      let query = `
        SELECT channel_id, COUNT(*) as session_count, SUM(duration) as total_time
        FROM voice_activity
        WHERE guild_id = ?
      `;
      const params = [guildId];

      // Add period filtering
      if (period === 'daily') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 1 DAY)';
      } else if (period === 'weekly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)';
      } else if (period === 'monthly') {
        query += ' AND joined_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)';
      }

      query += ' GROUP BY channel_id ORDER BY total_time DESC LIMIT ?';
      params.push(limit);

      const [channels] = await pool.execute(query, params);
      return channels;
    } catch (error) {
      logger.error(`[VoiceActivityManager] Top channels error: ${error.message}`, { guildId });
      return [];
    }
  }

  /**
   * Format duration in seconds to human readable format
   */
  formatDuration(seconds) {
    if (!seconds || seconds === 0) return '0m';

    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;

    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    } else if (minutes > 0) {
      return `${minutes}m ${secs}s`;
    } else {
      return `${secs}s`;
    }
  }
}

export default VoiceActivityManager;
