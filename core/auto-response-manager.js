import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { EmbedBuilder } from 'discord.js';
import { pingsOf } from './ping-rules.js';
import { safeRegexTest } from './automod-patterns.js';
import { logFeatureEvent } from './feature-log.js';

/**
 * Auto-Response Manager — triggers on user messages matching configured phrases
 * Uses the `autoresponders` table (rich schema with regex, embeds, reactions, cooldowns, restrictions)
 */
class AutoResponseManager {
  constructor(client) {
    this.client = client;
    this.responseCache = new Map(); // guild_id -> array of autoresponders
    this.cacheExpiry = new Map();
    this.cooldowns = new Map(); // "guildId:arId:scope:scopeId" -> timestamp
    this.CACHE_TTL = 60000;
    logger.info('[AutoResponseManager] Initialized');
  }

  async loadResponses(guildId) {
    try {
      const expiry = this.cacheExpiry.get(guildId);
      if (expiry && Date.now() < expiry && this.responseCache.has(guildId)) {
        return this.responseCache.get(guildId);
      }

      const [rows] = await pool.execute(
        'SELECT * FROM autoresponders WHERE guild_id = ? AND enabled = 1',
        [guildId]
      );

      // Pre-compile regex patterns
      for (const ar of rows) {
        if (ar.match_type === 'regex') {
          try { ar._regex = new RegExp(ar.trigger_text, ar.case_sensitive ? '' : 'i'); }
          catch { ar._regex = null; }
        } else if (ar.match_type === 'wildcard') {
          try {
            const escaped = ar.trigger_text.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
            ar._regex = new RegExp(`^${escaped}$`, ar.case_sensitive ? '' : 'i');
          } catch { ar._regex = null; }
        }
        // Parse JSON fields once
        ar._allowedChannels = parseJson(ar.allowed_channels);
        ar._blockedChannels = parseJson(ar.blocked_channels);
        ar._allowedRoles = parseJson(ar.allowed_roles);
        ar._blockedRoles = parseJson(ar.blocked_roles);
        ar._reactions = parseJson(ar.reactions);
      }

      this.responseCache.set(guildId, rows);
      this.cacheExpiry.set(guildId, Date.now() + this.CACHE_TTL);
      return rows;
    } catch (error) {
      logger.error(`[AutoResponseManager] Failed to load: ${error.message}`, { guildId });
      return [];
    }
  }

  async checkMessage(message) {
    try {
      const responses = await this.loadResponses(message.guild.id);
      if (responses.length === 0) return false;

      const content = message.content;

      for (const ar of responses) {
        const matched = this.matchesTrigger(ar, content);
        if (matched === null) await this.switchOffSlow(ar, message.guild);
        if (!matched) continue;
        if (!this.passesRestrictions(ar, message)) continue;
        if (this.isOnCooldown(ar, message)) continue;

        // Matched — execute the response
        await this.executeResponse(ar, message);
        this.setCooldown(ar, message);

        // Update stats (fire-and-forget)
        pool.execute(
          'UPDATE autoresponders SET use_count = use_count + 1, last_triggered = NOW() WHERE id = ?',
          [ar.id]
        ).catch(() => {});

        return true;
      }

      return false;
    } catch (error) {
      logger.error(`[AutoResponseManager] Error: ${error.message}`, { guildId: message.guild?.id });
      return false;
    }
  }

  /**
   * Whether the message sets this response off; null when its pattern ran out of time. A pattern is an admin's own, and
   * one that never finishes would hold up every server this process serves (core/automod-patterns.js).
   */
  matchesTrigger(ar, content) {
    if (ar.match_type === 'regex' || ar.match_type === 'wildcard') {
      if (!ar._regex) return false;
      let result = safeRegexTest(ar._regex, content);
      // The limit is wall-clock time, so a busy machine can use it up once. Twice in a row is the pattern.
      if (result.timedOut) result = safeRegexTest(ar._regex, content);
      return result.timedOut ? null : result.matched;
    }

    const check = ar.case_sensitive ? content : content.toLowerCase();
    const trigger = ar.case_sensitive ? ar.trigger_text : ar.trigger_text.toLowerCase();

    switch (ar.match_type) {
      case 'exact': return check === trigger;
      case 'contains': return check.includes(trigger);
      case 'starts_with': return check.startsWith(trigger);
      case 'ends_with': return check.endsWith(trigger);
      default: return check.includes(trigger);
    }
  }

  /** It would take as long again on the next message, so it goes off. The page shows why, and the server's log says so. */
  async switchOffSlow(ar, guild) {
    ar._regex = null; // this copy stops at once
    logger.warn(`[AutoResponseManager] The pattern of auto-response ${ar.id} timed out, switching it off`, { guildId: guild.id });
    const off = (reason, params) => pool.execute(`UPDATE autoresponders SET enabled = 0${reason} WHERE id = ? AND guild_id = ?`, [...params, ar.id, guild.id]);
    await off(', disabled_reason = ?', ['Its pattern took too long to check a message']).catch((error) => {
      if (error.code !== 'ER_BAD_FIELD_ERROR') throw error; // before migration 610
      return off('', []);
    });
    this.invalidateCache(guild.id);
    const trigger = ar.trigger_text.replaceAll('`', "'").slice(0, 200);
    void logFeatureEvent(() => guild, 'system.featureDisabled', () => ({
      title: 'Auto-response switched off',
      description: 'Its pattern took too long to check a message. Write it more simply on the Auto-responses page, then turn it on again.',
      fields: [['Trigger', `\`${trigger}\``, false]],
    }));
  }

  passesRestrictions(ar, message) {
    // Channel restrictions
    if (ar._allowedChannels.length > 0 && !ar._allowedChannels.includes(message.channel.id)) return false;
    if (ar._blockedChannels.length > 0 && ar._blockedChannels.includes(message.channel.id)) return false;

    // Role restrictions
    const memberRoles = message.member?.roles?.cache?.map(r => r.id) || [];
    if (ar._blockedRoles.length > 0 && ar._blockedRoles.some(r => memberRoles.includes(r))) return false;
    if (ar._allowedRoles.length > 0) {
      if (ar.require_all_roles) {
        if (!ar._allowedRoles.every(r => memberRoles.includes(r))) return false;
      } else {
        if (!ar._allowedRoles.some(r => memberRoles.includes(r))) return false;
      }
    }

    return true;
  }

  isOnCooldown(ar, message) {
    if (!ar.cooldown_seconds || ar.cooldown_seconds <= 0) return false;

    const now = Date.now();
    const cooldownMs = ar.cooldown_seconds * 1000;

    if (ar.cooldown_per_user) {
      const key = `${ar.id}:u:${message.author.id}`;
      const last = this.cooldowns.get(key);
      if (last && now - last < cooldownMs) return true;
    }

    if (ar.cooldown_per_channel) {
      const key = `${ar.id}:c:${message.channel.id}`;
      const last = this.cooldowns.get(key);
      if (last && now - last < cooldownMs) return true;
    }

    // Global cooldown (neither per-user nor per-channel)
    if (!ar.cooldown_per_user && !ar.cooldown_per_channel) {
      const key = `${ar.id}:g`;
      const last = this.cooldowns.get(key);
      if (last && now - last < cooldownMs) return true;
    }

    return false;
  }

  setCooldown(ar, message) {
    if (!ar.cooldown_seconds || ar.cooldown_seconds <= 0) return;
    const now = Date.now();

    if (ar.cooldown_per_user) this.cooldowns.set(`${ar.id}:u:${message.author.id}`, now);
    if (ar.cooldown_per_channel) this.cooldowns.set(`${ar.id}:c:${message.channel.id}`, now);
    if (!ar.cooldown_per_user && !ar.cooldown_per_channel) this.cooldowns.set(`${ar.id}:g`, now);
  }

  async executeResponse(ar, message) {
    try {
      // Delete the trigger message if configured
      if (ar.delete_trigger) {
        message.delete().catch(() => {});
      }

      if (ar.response_type === 'react') {
        // Add reactions to the message
        for (const emoji of ar._reactions) {
          await message.react(emoji).catch(() => {});
        }
        return;
      }

      if (ar.response_type === 'embed') {
        // Send embed from JSON
        let embedData;
        try { embedData = JSON.parse(ar.embed_json); } catch { return; }
        // The same {user}/{server}/… variables as a text reply.
        if (typeof embedData.title === 'string') embedData.title = this.parseVariables(embedData.title, message).slice(0, 256);
        if (typeof embedData.description === 'string') embedData.description = this.parseVariables(embedData.description, message).slice(0, 4096);
        const embed = new EmbedBuilder(embedData);
        if (ar.reply_to_user) {
          await message.reply({ embeds: [embed] });
        } else {
          await message.channel.send({ embeds: [embed] });
        }
        return;
      }

      // Default: text response. It may ping what the person who wrote it may ping; {displayname} and the other variables,
      // which the member who set it off chose, never ping more than people (core/ping-rules.js).
      const reply = {
        content: this.parseVariables(ar.response_text, message),
        allowedMentions: await pingsOf(ar.response_text, { guild: message.guild, channel: message.channel, authorId: ar.created_by })
      };
      if (ar.reply_to_user) {
        await message.reply(reply);
      } else {
        await message.channel.send(reply);
      }
    } catch (error) {
      logger.error(`[AutoResponseManager] Failed to execute response: ${error.message}`, {
        guildId: message.guild.id, arId: ar.id
      });
    }
  }

  parseVariables(text, message) {
    return text
      .replace(/{user}/g, `<@${message.author.id}>`)
      .replace(/{username}/g, message.author.username)
      .replace(/{displayname}/g, message.member?.displayName || message.author.username)
      .replace(/{server}/g, message.guild.name)
      .replace(/{channel}/g, `<#${message.channel.id}>`)
      .replace(/{membercount}/g, message.guild.memberCount.toString())
      .replace(/\{#([^}]+)\}/g, (match, name) => {
        const ch = message.guild.channels.cache.find(c => c.name.toLowerCase() === name.toLowerCase());
        return ch ? `<#${ch.id}>` : match;
      });
  }

  // CRUD methods for dashboard API

  async createResponse(guildId, data, createdBy) {
    try {
      await pool.execute(
        `INSERT INTO autoresponders (guild_id, trigger_text, response_text, match_type, case_sensitive,
         response_type, embed_json, reactions, delete_trigger, reply_to_user,
         allowed_channels, blocked_channels, allowed_roles, blocked_roles, require_all_roles,
         cooldown_seconds, cooldown_per_user, cooldown_per_channel, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          guildId, data.trigger_text, data.response_text || null,
          data.match_type || 'contains', data.case_sensitive ? 1 : 0,
          data.response_type || 'text', data.embed_json || null, data.reactions || null,
          data.delete_trigger ? 1 : 0, data.reply_to_user !== false ? 1 : 0,
          data.allowed_channels || null, data.blocked_channels || null,
          data.allowed_roles || null, data.blocked_roles || null, data.require_all_roles ? 1 : 0,
          data.cooldown_seconds || 0, data.cooldown_per_user !== false ? 1 : 0, data.cooldown_per_channel ? 1 : 0,
          createdBy
        ]
      );
      this.invalidateCache(guildId);
      return { success: true };
    } catch (error) {
      logger.error(`[AutoResponseManager] Create failed: ${error.message}`, { guildId });
      return { success: false, error: error.code === 'ER_DUP_ENTRY' ? 'Trigger already exists' : 'Failed to create' };
    }
  }

  async updateResponse(guildId, id, data) {
    try {
      const sets = [];
      const params = [];

      for (const [key, value] of Object.entries(data)) {
        if (key === 'id' || key === 'guild_id') continue;
        sets.push(`\`${key}\` = ?`);
        params.push(value);
      }

      if (sets.length === 0) return { success: false, error: 'Nothing to update' };

      params.push(id, guildId);
      await pool.execute(`UPDATE autoresponders SET ${sets.join(', ')} WHERE id = ? AND guild_id = ?`, params);
      this.invalidateCache(guildId);
      return { success: true };
    } catch (error) {
      logger.error(`[AutoResponseManager] Update failed: ${error.message}`, { guildId, id });
      return { success: false, error: 'Failed to update' };
    }
  }

  async deleteResponse(guildId, id) {
    try {
      const [result] = await pool.execute('DELETE FROM autoresponders WHERE id = ? AND guild_id = ?', [id, guildId]);
      this.invalidateCache(guildId);
      return { success: result.affectedRows > 0, error: result.affectedRows === 0 ? 'Not found' : undefined };
    } catch (error) {
      logger.error(`[AutoResponseManager] Delete failed: ${error.message}`, { guildId, id });
      return { success: false, error: 'Failed to delete' };
    }
  }

  async listResponses(guildId) {
    try {
      const [rows] = await pool.execute('SELECT * FROM autoresponders WHERE guild_id = ? ORDER BY created_at DESC', [guildId]);
      return rows;
    } catch (error) {
      logger.error(`[AutoResponseManager] List failed: ${error.message}`, { guildId });
      return [];
    }
  }

  invalidateCache(guildId) {
    this.invalidateCacheInProcess(guildId);
    publishInvalidate('core/auto-response-manager.js#invalidateCache', [guildId]);
  }

  invalidateCacheInProcess(guildId) {
    this.responseCache.delete(guildId);
    this.cacheExpiry.delete(guildId);
  }
}

function parseJson(val) {
  if (!val) return [];
  try { const arr = JSON.parse(val); return Array.isArray(arr) ? arr : []; }
  catch { return []; }
}

export default AutoResponseManager;

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js):
// one manager per bot client, so a message from another process clears it on every client this process runs.
function dropInProcess(guildId) {
  for (const client of global.botManager?.clients?.values?.() || []) client.autoResponseManager?.invalidateCacheInProcess?.(guildId);
}
registerInvalidator('core/auto-response-manager.js#invalidateCache', dropInProcess);

/** The dashboard's "something changed": it runs in a process without a manager of its own, so the bots are told over the bus. */
export function invalidateAutoResponses(guildId) {
  dropInProcess(guildId);
  publishInvalidate('core/auto-response-manager.js#invalidateCache', [String(guildId)]);
}
