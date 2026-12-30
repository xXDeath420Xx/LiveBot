import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { displayNameFor } from '../utils/display-name.js';
import { EmbedBuilder } from 'discord.js';
import { themeColor } from './guild-theme.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { drawWinners, earlierWinners } from './giveaway-draw.js';

// What a giveaway posts, from its start to its end. The Giveaways page shows the same (core/post-previews/giveaways.js).

/** The giveaway itself. `host`: the member who starts it. */
export function giveawayPost(guildId, { prize, winnerCount, endsAt, host, description }) {
  const embed = new EmbedBuilder()
    .setColor(themeColor(guildId, 'primary'))
    .setTitle('🎉 GIVEAWAY 🎉')
    .setDescription(`Prize: **${prize}**\nWinners: **${winnerCount}**\nReact with 🎉 to enter!`)
    .addFields({ name: 'Ends', value: `<t:${Math.floor(endsAt.getTime() / 1000)}:R>` })
    .setFooter({ text: `Hosted by ${displayNameFor(host)}`, iconURL: host.user.displayAvatarURL() })
    .setTimestamp();
  const details = typeof description === 'string' ? description.trim().slice(0, 1000) : '';
  if (details) embed.spliceFields(0, 0, { name: 'Details', value: details });
  return { embeds: [embed] };
}

/** What the winners are told under it. */
export const winnersText = (prize, winners, isReroll = false) => (isReroll
  ? `A new winner has been drawn! Congratulations ${winners}!`
  : `Congratulations ${winners}! You won the **${prize}**!`);

/** What is said when there is nobody to win. */
export const noWinnerText = (prize, entries) => (entries
  ? `The giveaway for **${prize}** has ended. Nobody who entered is still in the server, so there is no winner.`
  : `The giveaway for **${prize}** ended with no entries.`);

/** What the giveaway itself is changed into. */
export function endedPost(embed, winners) {
  return {
    embeds: [EmbedBuilder.from(embed).setColor('#95A5A6').setDescription(`Giveaway has ended.\n\n**Winner(s):** ${winners}`).setFields([])],   // the old fields go
    components: [],
  };
}

class GiveawayManager {
  constructor(client) {
    this.client = client;
    // giveaway id -> { at, delayMs }: a giveaway that failed for a temporary reason waits before the next try
    // (15 s, doubling to 30 min) instead of being retried and logged every 15 s.
    this.retryAt = new Map();
    logger.info('[GiveawayManager] Giveaway manager initialized');
  }

  async checkGiveaways() {
    if (this.checking) return;   // a draw with very many entries takes longer than the 15 s between two checks
    this.checking = true;
    try {
      // Cleanup stale giveaways that no bot could end (e.g., bot left guild)
      await pool.execute(
        'UPDATE giveaways SET is_active = 0 WHERE is_active = 1 AND ends_at <= DATE_SUB(NOW(), INTERVAL 7 DAY)'
      );

      // Only the giveaways of servers THIS bot serves (audit B-10): every client (44) used to select every due
      // giveaway every 15 s, so one that could not end was retried ~3 times a second network-wide.
      const mine = this.ownedGuildIds();
      if (!mine.length) return;
      const [activeGiveaways] = await pool.query(
        'SELECT * FROM giveaways WHERE is_active = 1 AND ends_at <= NOW() AND guild_id IN (?)', [mine]
      );

      const now = Date.now();
      const due = activeGiveaways.filter((g) => !(this.retryAt.get(g.id)?.at > now));
      if (due.length === 0) return;

      logger.info(`[GiveawayManager] Found ${due.length} giveaways to end.`);

      for (const giveaway of due) {
        await this.endGiveaway(giveaway, false);
      }
    } catch (error) {
      logger.error('[GiveawayManager] Error checking for giveaways to end.', {
        error: error.stack
      });
    } finally {
      this.checking = false;
    }
  }

  /** Guild ids whose giveaways this client ends: in its cache AND mapped to it (the server's own bot). */
  ownedGuildIds() {
    const ids = [...(this.client?.guilds?.cache?.keys?.() || [])];
    const bm = global.botManager;
    if (!bm?.getClientForGuild) return ids;
    return ids.filter((id) => {
      const owner = bm.getClientForGuild(id);
      return !owner || owner === this.client || (owner.user?.id && owner.user.id === this.client.user?.id);
    });
  }

  /** A temporary failure: try this giveaway again later, backing off. */
  deferRetry(id) {
    const prev = this.retryAt.get(id);
    const delayMs = Math.min(30 * 60_000, prev ? prev.delayMs * 2 : 15_000);
    this.retryAt.set(id, { at: Date.now() + delayMs, delayMs });
  }

  /** Close a giveaway that can never be drawn (its message or channel was deleted) and say why on the dashboard. */
  async closeUnendable(giveaway, reason) {
    try {
      await pool.execute('UPDATE giveaways SET is_active = 0, end_reason = ? WHERE id = ? AND is_active = 1', [reason.slice(0, 120), giveaway.id]);
    } catch (err) {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
      await pool.execute('UPDATE giveaways SET is_active = 0 WHERE id = ? AND is_active = 1', [giveaway.id]);   // before migration 500
    }
    logger.info(`[GiveawayManager] Closed giveaway ${giveaway.id} in ${giveaway.guild_id} without a draw: ${reason}`, { guildId: giveaway.guild_id, giveawayId: giveaway.id });
  }

  /**
   * End a giveaway and draw its winners, or draw new ones for one that has ended.
   * @param {Object|null} [actor=null] who ended/rerolled it (User/GuildMember/id) — null = the scheduler ('Automatic')
   * @returns {Promise<{ winners: string[], problem?: 'noEntries'|'nobodyLeft'|'unavailable'|'drawnAlready' }>} the winners' ids; a reroll
   *          that finds nobody changes nothing and posts nothing (core/giveaway-draw.js DRAW_PROBLEMS has the words)
   */
  async endGiveaway(giveaway, isReroll, actor = null) {
    const guildId = giveaway.guild_id;

    try {
      const guild = this.client.guilds.cache.get(guildId);

      if (!guild) {
        logger.debug(`[GiveawayManager] Guild ${guildId} not in cache for bot — skipping giveaway ${giveaway.id}`);
        this.deferRetry(giveaway.id);
        return { winners: [], problem: 'unavailable' }; // Don't mark inactive — another bot may handle this guild
      }

      let channelError = null;
      const channel = await guild.channels.fetch(giveaway.channel_id).catch((e) => { channelError = e; return null; });

      if (!channel) {
        // Unknown Channel from the server's own bot: it was deleted, and the giveaway can never be drawn.
        if (channelError?.code === 10003 && this.ownedGuildIds().includes(guildId)) {
          await this.closeUnendable(giveaway, 'Its channel was deleted, so no winner could be drawn.');
          return { winners: [], problem: 'unavailable' };
        }
        logger.debug(`[GiveawayManager] Channel not found for giveaway ${giveaway.id} in guild ${guildId} — skipping`);
        this.deferRetry(giveaway.id);
        return { winners: [], problem: 'unavailable' }; // a temporary failure: retried later
      }

      let messageError = null;
      const message = await channel.messages.fetch(giveaway.message_id).catch((e) => { messageError = e; return null; });

      if (!message) {
        // Unknown Message: the giveaway post was deleted (2026-11-20, giveaway 20 in one server was retried
        // every 15 s by every bot for days). Close it and show why on the dashboard; nothing is posted.
        if (messageError?.code === 10008 && this.ownedGuildIds().includes(guildId)) {
          await this.closeUnendable(giveaway, 'Its message was deleted, so no winner could be drawn.');
          return { winners: [], problem: 'unavailable' };
        }
        logger.debug(`[GiveawayManager] Message not found for giveaway ${giveaway.id} in guild ${guildId} — skipping`);
        this.deferRetry(giveaway.id);
        return { winners: [], problem: 'unavailable' }; // a temporary failure: retried later
      }

      const earlier = isReroll ? earlierWinners(giveaway) : [];
      const { winners: winnersArray, entries } = await drawWinners(guild, message.reactions.cache.get('🎉'), giveaway.winner_count, earlier);

      const problem = winnersArray.length ? undefined : entries ? 'nobodyLeft' : 'noEntries';
      if (isReroll && problem) return { winners: [], problem };

      // Written down before anybody is told, and by one only of those who draw in the same moment (the check, "End now", another reroll).
      const winnerIds = winnersArray.map(u => u.id);
      if (!await this.saveDraw(giveaway, winnerIds, isReroll && { earlier, actor })) return { winners: [], problem: 'drawnAlready' };
      const tell = (post) => channel.send(post).catch(async (err) => {
        // Nobody knows yet: as if nothing had been drawn, so that it can be tried again.
        await this.takeBack(giveaway, isReroll).catch((e) => logger.error(`[GiveawayManager] The draw of giveaway ${giveaway.id} was saved but could not be posted: ${e.message}`, { guildId }));
        if (!isReroll) this.deferRetry(giveaway.id);
        throw err;
      });

      if (problem) {
        await tell(noWinnerText(giveaway.prize, entries));
        logger.info(`[GiveawayManager] Giveaway ${giveaway.id} ended without a winner (${entries} entries).`, {
          guildId
        });
        void logFeatureEvent(() => (guild), 'giveaway.noEntries', () => ({
          title: '🎉 Giveaway Ended (No Entries)',
          fields: [['Prize', giveaway.prize], ['Channel', `<#${channel.id}>`], ['Ended By', userLabel(actor)]],
          url: message.url,
          avoidChannelIds: [channel.id],
        }));
        return { winners: [], problem };
      }

      const winnerMentions = winnersArray.map(u => u.toString()).join(', ');

      await tell({
        content: winnersText(giveaway.prize, winnerMentions, isReroll),
        reply: { messageReference: message }
      });

      // Update the original giveaway embed
      await message.edit(endedPost(message.embeds[0], winnerMentions))
        .catch((err) => logger.warn(`[GiveawayManager] The post of giveaway ${giveaway.id} still shows it as running: ${err.message}`, { guildId }));

      logger.info(`[GiveawayManager] ${isReroll ? 'Rerolled' : 'Ended'} giveaway ${giveaway.id}. Winners: ${winnersArray.map(u => u.tag).join(', ')}`, {
        guildId
      });

      void logFeatureEvent(() => (guild), () => (isReroll ? 'giveaway.rerolled' : 'giveaway.ended'), () => ({
        title: isReroll ? '🔄 Giveaway Rerolled' : '🏆 Giveaway Ended',
        fields: [
          ['Prize', giveaway.prize], [winnersArray.length === 1 ? 'Winner' : 'Winners', winnerMentions],
          ['Entries', entries], ['Channel', `<#${channel.id}>`], [isReroll ? 'Rerolled By' : 'Ended By', userLabel(actor)],
        ],
        url: message.url,
        avoidChannelIds: [channel.id],
      }));
      return { winners: winnerIds };

    } catch (error) {
      logger.error(`[GiveawayManager] Error ending giveaway ${giveaway.id}.`, {
        guildId,
        error: error.stack
      });
      return { winners: [], problem: 'unavailable' };
    }
  }

  /**
   * Save who has won; for a reroll also everybody who had won before them, and who asked for it. Only while the giveaway is as it was read:
   * false when somebody else has ended it or drawn again since.
   */
  async saveDraw(giveaway, winnerIds, reroll) {
    const winners = winnerIds.length ? JSON.stringify(winnerIds) : null;
    if (!reroll) {
      const [ended] = await pool.execute('UPDATE giveaways SET is_active = 0, winners = ? WHERE id = ? AND is_active = 1', [winners, giveaway.id]);
      return ended.affectedRows > 0;
    }
    const by = typeof reroll.actor === 'string' ? reroll.actor : reroll.actor?.id ?? null;
    const save = (column, values) => pool.execute(
      `UPDATE giveaways SET is_active = 0, winners = ?${column}, rerolled_count = rerolled_count + 1, last_rerolled_at = NOW(), last_rerolled_by = ? WHERE id = ? AND rerolled_count = ?`,
      [winners, ...values, by, giveaway.id, giveaway.rerolled_count || 0]);
    const [drawn] = await save(', earlier_winners = ?', [JSON.stringify(reroll.earlier)]).catch((err) => {
      if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;   // before migration 611
      return save('', []);
    });
    return drawn.affectedRows > 0;
  }

  /** Undo saveDraw(). */
  takeBack(giveaway, isReroll) {
    return isReroll
      ? pool.execute('UPDATE giveaways SET winners = ?, earlier_winners = ?, rerolled_count = ? WHERE id = ?', [giveaway.winners ?? null, giveaway.earlier_winners ?? null, giveaway.rerolled_count || 0, giveaway.id])
      : pool.execute('UPDATE giveaways SET is_active = 1, winners = NULL WHERE id = ?', [giveaway.id]);
  }

  /**
   * options.description: optional details shown in a "Details" field above "Ends" (up to 1000
   * characters; the field stays on the post when the giveaway ends).
   */
  async createGiveaway(guildId, channelId, hostId, prize, winnerCount, duration, options = {}) {
    try {
      const guild = this.client.guilds.cache.get(guildId);
      if (!guild) throw new Error('Guild not found');

      const channel = guild.channels.cache.get(channelId);
      if (!channel) throw new Error('Channel not found');

      const endsAt = new Date(Date.now() + duration * 1000);
      const host = await guild.members.fetch(hostId);

      const message = await channel.send(giveawayPost(guildId, { prize, winnerCount, endsAt, host, description: options?.description }));
      await message.react('🎉');

      const [result] = await pool.execute(
        'INSERT INTO giveaways (guild_id, channel_id, message_id, prize, winner_count, ends_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [guildId, channelId, message.id, prize, winnerCount, endsAt, hostId]
      );

      logger.info(`[GiveawayManager] Created giveaway "${prize}" in guild ${guildId}`, {
        guildId,
        giveawayId: result.insertId
      });

      void logFeatureEvent(() => (guild), 'giveaway.started', () => ({
        title: '🎉 Giveaway Started',
        fields: [
          ['Prize', prize], ['Winners', winnerCount], ['Host', userLabel(host)],
          ['Channel', `<#${channel.id}>`], ['Ends', `<t:${Math.floor(endsAt.getTime() / 1000)}:R>`],
        ],
        url: message.url,
        avoidChannelIds: [channel.id],
      }));

      return { giveawayId: result.insertId, messageId: message.id };
    } catch (error) {
      logger.error(`[GiveawayManager] Failed to create giveaway: ${error.message}`);
      throw error;
    }
  }

  async getActiveGiveaways(guildId) {
    try {
      const [giveaways] = await pool.execute(
        'SELECT * FROM giveaways WHERE guild_id = ? AND is_active = 1 ORDER BY ends_at ASC',
        [guildId]
      );
      return giveaways;
    } catch (error) {
      logger.error(`[GiveawayManager] Failed to get active giveaways: ${error.message}`);
      return [];
    }
  }

  async getGiveawayByMessageId(messageId) {
    try {
      const [[giveaway]] = await pool.execute(
        'SELECT * FROM giveaways WHERE message_id = ?',
        [messageId]
      );
      return giveaway || null;
    } catch (error) {
      logger.error(`[GiveawayManager] Failed to get giveaway: ${error.message}`);
      return null;
    }
  }

  /**
   * @param {Object|null} [actor=null] who cancelled it (User/GuildMember/id); null = 'Automatic'
   */
  async cancelGiveaway(giveawayId, actor = null) {
    try {
      const [[giveaway]] = await pool.execute(
        'SELECT * FROM giveaways WHERE id = ? AND is_active = 1',
        [giveawayId]
      );

      if (!giveaway) return false;

      await pool.execute('UPDATE giveaways SET is_active = 0 WHERE id = ?', [giveawayId]);

      const guild = this.client.guilds.cache.get(giveaway.guild_id);
      if (guild) {
        const channel = await guild.channels.fetch(giveaway.channel_id).catch(() => null);
        if (channel) {
          const message = await channel.messages.fetch(giveaway.message_id).catch(() => null);
          if (message) {
            const cancelledEmbed = EmbedBuilder.from(message.embeds[0])
              .setColor(themeColor(message.guild?.id, 'danger'))
              .setDescription(`**Giveaway Cancelled**\nThis giveaway has been cancelled by a moderator.`);
            await message.edit({ embeds: [cancelledEmbed], components: [] });
          }
        }
      }

      logger.info(`[GiveawayManager] Cancelled giveaway ${giveawayId}`);
      void logFeatureEvent(() => (guild), 'giveaway.cancelled', () => ({
        title: '🚫 Giveaway Cancelled',
        fields: [['Prize', giveaway.prize], ['Channel', `<#${giveaway.channel_id}>`], ['Cancelled By', userLabel(actor)]],
        url: `https://discord.com/channels/${giveaway.guild_id}/${giveaway.channel_id}/${giveaway.message_id}`,
        avoidChannelIds: [giveaway.channel_id],
      }));
      return true;
    } catch (error) {
      logger.error(`[GiveawayManager] Failed to cancel giveaway: ${error.message}`);
      return false;
    }
  }
}

export default GiveawayManager;
