import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionsBitField } from 'discord.js';
import crypto from 'crypto';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import configCache from '../utils/configCache.js';
import {
  validateBirthday, computeAge, dateInZone, isoDate, birthdayZone, candidateDates, birthdaysDue,
  upcomingCardsDue, daysUntilBirthday, signingLine, CARD_LEAD_DAYS,
} from './birthday-helpers.js';
import { themeColor } from './guild-theme.js';
import { buildValues, render } from './template-resolver.js';
import { awardAchievement } from './achievement-hooks.js';

/**
 * Birthday Manager - Handles birthday tracking and announcements
 */
/**
 * The birthday announcement text: the server's message (dashboard "Birthday message") rendered with
 * the shared placeholder resolver (core/template-resolver.js), so every spelling the bot accepts
 * elsewhere works here too: {user} and {mention} both mention the member (birthdays have always
 * read bare {user} as a mention), {user.mention}, {user.display}, {server} / {server.name},
 * {server.members}, {random:1-6}, {choice:a|b}. Birthday extras: {username} is the member's display
 * name and {age} their new age. Empty message: the default. When the age is known and the message
 * does not use {age}, the "Turning N today" line is added under it. Pass the real member and guild
 * when you have them; userId/name/server alone are enough for the basics.
 */
export function birthdayText(template, { userId, name, server, age, member = null, guild = null }) {
  const own = String(template || '').trim();
  const known = age !== null && age !== undefined;
  const ageLine = known ? `\n🎂 Turning **${age}** today!` : '';
  if (!own) return `Join us in wishing <@${userId}> a very happy birthday!${ageLine}`;
  const user = member?.user ?? { id: String(userId), username: String(name ?? ''), displayName: String(name ?? '') };
  const values = buildValues({
    user,
    member,
    guild: guild ?? { id: '', name: String(server ?? '') },
    legacyUser: 'mention',
    extra: { username: String(name ?? ''), age: known ? String(age) : '' },
  });
  const text = render(own, values);
  return (own.includes('{age}') ? text : text + ageLine).slice(0, 4096);
}

/**
 * The card type for a card the bot opens itself: the server's "Card type" (birthday page,
 * birthday_config.default_card_type). The legacy value 'classic', and anything else unknown, is the
 * group board, which is what the card page shows for it.
 */
export const BOT_CARD_TYPES = Object.freeze(['board', 'greeting_card', 'one_person']);
export function cardTypeFor(config) {
  const type = String(config?.default_card_type ?? '').trim();
  return BOT_CARD_TYPES.includes(type) ? type : 'board';
}

class BirthdayManager {
  constructor(client) {
    this.client = client;
    this.checkScheduled = false;
    this.intervals = [];
    this.timeouts = [];
  }

  /**
   * Stop all scheduled tasks (call on shutdown)
   */
  stop() {
    for (const interval of this.intervals) {
      clearInterval(interval);
    }
    for (const timeout of this.timeouts) {
      clearTimeout(timeout);
    }
    this.intervals = [];
    this.timeouts = [];
    this.checkScheduled = false;
    logger.info('[BirthdayManager] Stopped and cleaned up');
  }

  /**
   * Start the birthday checker (runs daily at midnight)
   */
  async start() {
    if (this.checkScheduled) {
      logger.warn('[BirthdayManager] Birthday checker already scheduled');
      return;
    }

    // Calculate time until next midnight
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    const msUntilMidnight = tomorrow.getTime() - now.getTime();

    logger.info(`[BirthdayManager] Scheduling first birthday check in ${Math.floor(msUntilMidnight / 1000 / 60)} minutes`);

    // Schedule first check at midnight
    const initialTimeout = setTimeout(() => {
      this.checkBirthdays();
      // Then check daily
      const dailyInterval = setInterval(() => this.checkBirthdays(), 24 * 60 * 60 * 1000);
      this.intervals.push(dailyInterval);
    }, msUntilMidnight);
    this.timeouts.push(initialTimeout);

    this.checkScheduled = true;
  }

  /**
   * The time zone each of these servers' birthdays follow (guild_settings.timezone, else New York).
   * @returns {Promise<(guildId: string) => string>}
   */
  async zonesFor(guildIds) {
    const ids = [...new Set(guildIds.map(String))];
    const zones = new Map();
    if (ids.length) {
      const [rows] = await pool.query('SELECT guild_id, timezone FROM guild_settings WHERE guild_id IN (?)', [ids]);
      for (const r of rows) zones.set(String(r.guild_id), birthdayZone(r.timezone));
    }
    return (guildId) => zones.get(String(guildId)) ?? birthdayZone(null);
  }

  /** The servers among `guildIds` with birthdays on (and, with `cards`, birthday cards not turned off). */
  async enabledGuilds(guildIds, { cards = false } = {}) {
    const ids = [...new Set(guildIds.map(String))];
    if (!ids.length) return new Set();
    const [rows] = await pool.query(
      `SELECT guild_id FROM birthday_config WHERE enabled = 1 ${cards ? 'AND (cards_enabled IS NULL OR cards_enabled <> 0)' : ''} AND guild_id IN (?)`,
      [ids]);
    return new Set(rows.map(r => String(r.guild_id)));
  }

  /** SQL narrowing user_birthdays (alias ub) to the guilds this client serves; pushes its params. */
  guildFilterFor(client, params) {
    if (client.isDefaultBot) {
      // Default bot handles guilds NOT assigned to any custom bot (COLLATE: the two tables differ).
      return `AND ub.guild_id COLLATE utf8mb4_unicode_ci NOT IN (SELECT guild_id COLLATE utf8mb4_unicode_ci FROM guild_bot_mapping)`;
    }
    if (client.botId) {
      params.push(client.botId);
      return `AND ub.guild_id COLLATE utf8mb4_unicode_ci IN (SELECT guild_id COLLATE utf8mb4_unicode_ci FROM guild_bot_mapping WHERE bot_id = ?)`;
    }
    return '';
  }

  /**
   * Announce the birthdays that are today in their own server's time zone and not yet announced for
   * that date. Runs every 15 minutes (jobs/birthday-scheduler.js), so each server's announcements land
   * at its local midnight (every real zone is a whole quarter-hour off UTC). A failed announcement is
   * tried again an hour later, not every run.
   * @param {Client} client - The bot client to use (default or custom bot)
   */
  async checkBirthdays(client = this.client, now = new Date()) {
    const botInfo = client.isDefaultBot ? 'default bot' : `custom bot ${client.botId}`;
    try {
      const dates = candidateDates(now, 0, 0);
      const params = dates.flatMap(d => [d.month, d.day]);
      const guildFilter = this.guildFilterFor(client, params);
      const [rows] = await pool.execute(
        `SELECT ub.user_id, ub.guild_id, ub.month, ub.day, ub.year,
                DATE_FORMAT(ub.last_announced, '%Y-%m-%d') AS last_announced
           FROM user_birthdays ub
          WHERE (${dates.map(() => '(ub.month = ? AND ub.day = ?)').join(' OR ')}) ${guildFilter}`,
        params
      );
      if (!rows.length) return;

      const enabled = await this.enabledGuilds(rows.map(r => r.guild_id));
      const live = rows.filter(r => enabled.has(String(r.guild_id)));
      if (!live.length) return;
      const due = birthdaysDue(live, await this.zonesFor(live.map(r => r.guild_id)), now);
      if (!due.length) return;

      this.retryAfter ??= new Map();
      logger.info(`[BirthdayManager] ${due.length} birthday(s) due for ${botInfo}`);
      for (const row of due) {
        const key = `${row.guild_id}:${row.user_id}:${row.dayIso}`;
        if ((this.retryAfter.get(key) ?? 0) > now.getTime()) continue;
        const guildClient = global.botManager?.getClientForGuild(row.guild_id) || client;
        const posted = await this.announceBirthday(row.user_id, row.guild_id, guildClient, row.dayIso, row.today, row.year ?? null);
        if (posted) this.retryAfter.delete(key);
        else this.retryAfter.set(key, now.getTime() + 60 * 60 * 1000);
      }
      for (const [key, at] of this.retryAfter) if (at < now.getTime() - 2 * 24 * 60 * 60 * 1000) this.retryAfter.delete(key);
    } catch (error) {
      logger.error(`[BirthdayManager] Error checking birthdays (${botInfo}): ${error.message}`);
    }
  }

  /**
   * Announce a birthday
   * @param {string} userId - The user ID
   * @param {string} guildId - The guild ID
   * @param {Client} guildClient - The bot client for this guild (supports multi-bot)
   */
  async announceBirthday(userId, guildId, guildClient = this.client, dayIso = null, today = null, birthYear = undefined) {
    try {
      // The server's own local date, unless the caller (checkBirthdays) already worked it out.
      if (!today || !dayIso) {
        const zoneOf = await this.zonesFor([guildId]);
        today = dateInZone(zoneOf(guildId));
        dayIso = isoDate(today);
      }
      const guild = await guildClient.guilds.fetch(guildId).catch(() => null);
      if (!guild) {
        logger.warn(`[BirthdayManager] Guild ${guildId} not found`);
        return false;
      }

      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) {
        logger.warn(`[BirthdayManager] Member ${userId} not found in guild ${guildId}`);
        return false;
      }

      // Get birthday config (cached - 60s TTL)
      const config = await configCache.get('birthday_config', guildId, async () => {
        const [configRows] = await pool.execute(
          'SELECT announcement_channel_id, enabled, message_template, birthday_role_id FROM birthday_config WHERE guild_id = ?',
          [guildId]
        );
        // No config = disabled by default — guilds must explicitly configure birthdays
        return configRows[0] || { enabled: false, announcement_channel_id: null, message_template: null, birthday_role_id: null };
      });

      if (!config.enabled) {
        logger.info(`[BirthdayManager] Birthdays disabled for guild ${guildId}`);
        return false;
      }

      let channelId = config.announcement_channel_id;

      // If no announcement channel is configured, do NOT post anywhere
      if (!channelId) {
        logger.info(`[BirthdayManager] No announcement channel configured for guild ${guildId} — skipping`);
        return false;
      }


      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.isTextBased()) {
        logger.warn(`[BirthdayManager] Invalid channel ${channelId} for guild ${guildId}`);
        return false;
      }

      // The (optional) birth year shows the age, counted from the server's local year: a 31 December
      // birthday is not a year older because UTC has already reached 1 January.
      let age = null;
      try {
        let year = birthYear;
        if (year === undefined) {
          const [yrRows] = await pool.execute(
            'SELECT year FROM user_birthdays WHERE user_id = ? AND guild_id = ?',
            [userId, guildId]
          );
          year = yrRows[0]?.year ?? null;
        }
        age = computeAge(year ?? null, new Date(today.year, 6, 1));
      } catch { /* age is optional — ignore lookup failure */ }

      // Create birthday embed
      const embed = new EmbedBuilder()
        .setTitle(`Happy Birthday ${member.displayName}!`)
        .setDescription(birthdayText(config.message_template, { userId, name: member.displayName, server: guild.name, age, member, guild }))
        .setColor('#FF69B4')
        .setThumbnail(member.user.displayAvatarURL({ extension: 'png', size: 256 }))
        .setFooter({ text: `${guild.name} • Birthday Celebration` })
        .setTimestamp();

      await channel.send({
        content: `<@${userId}>`,
        embeds: [embed]
      });

      // Assign birthday role if configured. birthday_role_given_at starts its 24 hours
      // (jobs/birthday-scheduler.js takes it back).
      let roleGiven = false;
      if (config.birthday_role_id) {
        const role = guild.roles.cache.get(config.birthday_role_id);
        if (role) {
          roleGiven = await member.roles.add(role).then(() => true).catch(err => {
            logger.warn(`[BirthdayManager] Failed to add birthday role: ${err.message}`);
            return false;
          });
          if (roleGiven) logger.info(`[BirthdayManager] Assigned birthday role to ${userId} in ${guildId}`);
        }
      }

      // Mark as announced for this server-local day to prevent duplicates on restart
      await pool.execute(
        'UPDATE user_birthdays SET last_announced = ?, birthday_role_given_at = IF(?, NOW(), birthday_role_given_at) WHERE user_id = ? AND guild_id = ?',
        [dayIso, roleGiven ? 1 : 0, userId, guildId]
      );

      logger.info(`[BirthdayManager] Announced birthday for ${member.user.tag} in ${guild.name}`);
      // Birthday Star, once per server (H-817); after the day is marked, so a restart cannot post it twice
      awardAchievement(null, 'birthday_celebration', { userId, guildId, client: guildClient, eventData: { value: 1 } });

      // Post the birthday card if one exists
      await this.postBirthdayCard(userId, guildId, channel, guildClient);
      return true;
    } catch (error) {
      logger.error(`[BirthdayManager] Error announcing birthday: ${error.message}`);
      return false;
    }
  }

  /**
   * Open a birthday card for each birthday 1 to 14 days away, counted on its server's local date, and
   * hide the card channel from that person until the card is delivered. Runs every 15 minutes with
   * checkBirthdays; a card already open for the birthday is left alone.
   */
  async createUpcomingCards(client, now = new Date()) {
    try {
      const baseUrl = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');

      // Every date that is 1 to 14 days ahead somewhere on earth; upcomingCardsDue decides per server.
      const dates = candidateDates(now, 1, CARD_LEAD_DAYS);
      const params = dates.flatMap(d => [d.month, d.day]);
      const guildFilter = this.guildFilterFor(client, params);
      const [rows] = await pool.execute(
        `SELECT ub.user_id, ub.guild_id, ub.month, ub.day FROM user_birthdays ub
         WHERE (${dates.map(() => '(ub.month = ? AND ub.day = ?)').join(' OR ')}) ${guildFilter}`,
        params
      );
      if (!rows.length) return;
      const withCards = await this.enabledGuilds(rows.map(r => r.guild_id), { cards: true });
      const live = rows.filter(r => withCards.has(String(r.guild_id)));
      if (!live.length) return;
      const upcoming = upcomingCardsDue(live, await this.zonesFor(live.map(r => r.guild_id)), now);

      for (const birthday of upcoming) {
        // A card already open for this birthday. Only a recent one counts: a card that was never
        // delivered (they left, say) must not block next year's card, nor be delivered in its place.
        const [existing] = await pool.execute(
          'SELECT id FROM birthday_cards WHERE guild_id = ? AND user_id = ? AND birthday_month = ? AND birthday_day = ? AND is_posted = 0 AND created_at >= NOW() - INTERVAL ? DAY',
          [birthday.guild_id, birthday.user_id, birthday.month, birthday.day, CARD_LEAD_DAYS + 2]
        );

        if (existing.length > 0) continue; // Already created

        // The server's birthday settings (enabled with cards on: checked above)
        const config = await configCache.get('birthday_config', birthday.guild_id, async () => {
          const [rows] = await pool.execute('SELECT * FROM birthday_config WHERE guild_id = ?', [birthday.guild_id]);
          return rows[0] || { enabled: false, announcement_channel_id: null, card_channel_id: null, birthday_role_id: null, cards_enabled: 0 };
        });
        if (!config.enabled) continue;
        if (config.cards_enabled === 0) continue; // Cards explicitly disabled

        // Resolve the member BEFORE writing anything. Both the card name and the slug are
        // built from their display name, and `member` used to be read here while still in
        // its temporal dead zone — it was declared below, after the INSERT — so every
        // upcoming card threw "Cannot access 'member' before initialization" and no card
        // was ever created. Resolving first also stops us inserting an orphan
        // birthday_cards row for someone who has since left the guild.
        const guildClient = global.botManager?.getClientForGuild(birthday.guild_id) || client;
        const guild = guildClient.guilds.cache.get(birthday.guild_id);
        if (!guild) continue;

        const member = await guild.members.fetch(birthday.user_id).catch(() => null);
        if (!member) continue;

        // Create the card
        const shareToken = crypto.randomBytes(16).toString('hex');
        await pool.execute(
          'INSERT INTO birthday_cards (guild_id, user_id, card_name, birthday_month, birthday_day, share_token, card_type, slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [birthday.guild_id, birthday.user_id, `Happy Birthday ${member.displayName}`, birthday.month, birthday.day, shareToken, cardTypeFor(config), `happy-birthday-${member.displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').substring(0, 40)}-${shareToken.substring(0, 12)}`]
        );

        // Post "card is open" announcement

        // Use card_channel_id for the "sign the card" post (hidden from birthday person)
        // Falls back to announcement_channel_id if no separate card channel is set
        let channelId = config.card_channel_id || config.announcement_channel_id;
        if (!channelId) continue; // No channel configured — don't guess

        const channel = await guild.channels.fetch(channelId).catch(() => null);
        if (!channel) continue;

        // Hide the signing channel from the birthday person so the card is a surprise
        if (config.card_channel_id && channel.permissionOverwrites) {
          try {
            await channel.permissionOverwrites.edit(birthday.user_id, {
              ViewChannel: false
            }, { reason: `Birthday card surprise — hiding from ${member.displayName} until their birthday` });
            logger.info(`[BirthdayManager] Hidden card channel from ${member.user.tag} in ${guild.name}`);
          } catch (permErr) {
            logger.warn(`[BirthdayManager] Could not hide channel from birthday person: ${permErr.message}`);
          }
        }

        const cardUrl = `${baseUrl}/card/${shareToken}`;
        const embed = new EmbedBuilder()
          .setTitle(`🎂 ${member.displayName}'s Birthday is Coming Up!`)
          .setDescription(`${signingLine(member.displayName, birthday.daysUntil)}\n\nSign their digital birthday card before the big day:`)
          .setColor('#FF69B4')
          .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
          .setFooter({ text: `${guild.name} • Birthday Cards` })
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel('Sign the Card!')
            .setURL(cardUrl)
            .setStyle(ButtonStyle.Link)
            .setEmoji('✍️')
        );

        const signMsg = await channel.send({ embeds: [embed], components: [row] });

        // Save the signing message ID so we can delete it when the card is delivered
        await pool.execute(
          'UPDATE birthday_cards SET signing_message_id = ?, signing_channel_id = ? WHERE share_token = ?',
          [signMsg.id, channelId, shareToken]
        );

        logger.info(`[BirthdayManager] Created card for ${member.user.tag} in ${guild.name} (token: ${shareToken}, signMsg: ${signMsg.id})`);
      }
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') {
        logger.error(`[BirthdayManager] Error creating upcoming cards: ${error.message}`);
      }
    }
  }

  /**
   * Post a birthday card on the birthday (if one exists)
   */
  async postBirthdayCard(userId, guildId, channel, guildClient) {
    try {
      const baseUrl = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');

      const [cards] = await pool.execute(
        'SELECT * FROM birthday_cards WHERE guild_id = ? AND user_id = ? AND is_posted = 0 ORDER BY created_at DESC LIMIT 1',
        [guildId, userId]
      );

      if (cards.length === 0) return;
      const card = cards[0];

      const [signatures] = await pool.execute(
        'SELECT COUNT(*) as count FROM birthday_card_signatures WHERE card_id = ?',
        [card.id]
      );
      const sigCount = signatures[0]?.count || 0;

      const cardUrl = `${baseUrl}/card/${card.share_token}`;
      const embed = new EmbedBuilder()
        .setTitle('🎁 Your Birthday Card Has Arrived!')
        .setDescription(`**${sigCount}** people signed your birthday card! Open it to see all the messages:`)
        .setColor(themeColor(guildId, 'warning'))
        .setFooter({ text: 'Happy Birthday!' })
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setLabel(`Open Card (${sigCount} signatures)`)
          .setURL(cardUrl)
          .setStyle(ButtonStyle.Link)
          .setEmoji('🎂')
      );

      const msg = await channel.send({ embeds: [embed], components: [row] });

      await pool.execute(
        'UPDATE birthday_cards SET is_posted = 1, posted_message_id = ? WHERE id = ?',
        [msg.id, card.id]
      );

      // DM the birthday person with their card link
      try {
        const recipient = await guildClient.users.fetch(userId).catch(() => null);
        if (recipient) {
          const dmEmbed = new EmbedBuilder()
            .setTitle('🎂 Happy Birthday!')
            .setDescription(`Your community made you a birthday card with **${sigCount}** signature${sigCount !== 1 ? 's' : ''}! Open it to see all the love:`)
            .setColor('#FF69B4')
            .setFooter({ text: 'From your friends' })
            .setTimestamp();
          const dmRow = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setLabel('Open My Card').setURL(`${baseUrl}/card/${card.slug || card.share_token}/view`).setStyle(ButtonStyle.Link).setEmoji('🎁')
          );
          await recipient.send({ embeds: [dmEmbed], components: [dmRow] }).catch(() => {});
          logger.info(`[BirthdayManager] DM'd card link to ${recipient.tag}`, { guildId, userId });
        }
      } catch { /* DMs may be disabled */ }

      // Clean up the signing channel: delete the "Sign the Card!" embed and restore access
      try {
        const guild = guildClient.guilds.cache.get(guildId);

        // Delete the signing embed from the signing channel
        if (card.signing_channel_id && card.signing_message_id && guild) {
          const signingChannel = await guild.channels.fetch(card.signing_channel_id).catch(() => null);
          if (signingChannel) {
            const signMsg = await signingChannel.messages.fetch(card.signing_message_id).catch(() => null);
            if (signMsg) {
              await signMsg.delete().catch(() => {});
              logger.info(`[BirthdayManager] Deleted signing embed from channel ${card.signing_channel_id}`);
            }
          }
        }

        // Restore the birthday person's access to the signing channel
        const config = await configCache.get('birthday_config', guildId, async () => {
          const [rows] = await pool.execute('SELECT * FROM birthday_config WHERE guild_id = ?', [guildId]);
          return rows[0] || {};
        });

        const hideChannelId = card.signing_channel_id || config.card_channel_id;
        if (hideChannelId && guild) {
          const signingChannel = await guild.channels.fetch(hideChannelId).catch(() => null);
          if (signingChannel?.permissionOverwrites) {
            await signingChannel.permissionOverwrites.delete(userId,
              'Birthday card delivered — restoring channel access'
            ).catch(() => {});
            logger.info(`[BirthdayManager] Restored card channel access for user ${userId} in guild ${guildId}`);
          }
        }
      } catch (restoreErr) {
        logger.warn(`[BirthdayManager] Could not clean up signing channel: ${restoreErr.message}`);
      }

      logger.info(`[BirthdayManager] Posted birthday card for user ${userId} in guild ${guildId} (${sigCount} signatures)`);
    } catch (error) {
      if (error.code !== 'ER_NO_SUCH_TABLE') {
        logger.error(`[BirthdayManager] Error posting birthday card: ${error.message}`);
      }
    }
  }

  /**
   * Set a user's birthday
   */
  async setBirthday(userId, guildId, month, day, year = null) {
    const check = validateBirthday(month, day, year);
    if (!check.ok) {
      throw new Error(check.error);
    }

    try {
      const [before] = await pool.execute(
        'SELECT month, day FROM user_birthdays WHERE user_id = ? AND guild_id = ?', [userId, guildId]);
      await pool.execute(
        `INSERT INTO user_birthdays (user_id, guild_id, month, day, year)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE month = VALUES(month), day = VALUES(day), year = VALUES(year)`,
        [userId, guildId, month, day, year ?? null]
      );

      // A moved birthday closes the card opened for the old date (the next pass opens one for the new
      // date if it is within 14 days). Changing only the year keeps it.
      if (before[0] && (Number(before[0].month) !== month || Number(before[0].day) !== day)) {
        await this.closeOpenCards(guildId, userId, { keep: { month, day } });
      }

      logger.info(`[BirthdayManager] Set birthday for user ${userId} in guild ${guildId}: ${month}/${day}${year ? '/' + year : ''}`);
      return true;
    } catch (error) {
      logger.error(`[BirthdayManager] Error setting birthday: ${error.message}`);
      throw error;
    }
  }

  /**
   * Close the birthday cards the bot opened for this member and has not delivered (those with a "sign
   * the card" post; cards imported on the dashboard or made on the website are left alone), except one
   * for `keep`'s date. Each one's post is deleted, the member gets the card channel back (only the
   * configured card channel is ever hidden), and the card goes (its signatures cascade).
   * @returns {Promise<number>} cards closed
   */
  async closeOpenCards(guildId, userId, { keep = null } = {}) {
    const [cards] = await pool.execute(
      `SELECT id, birthday_month, birthday_day, signing_channel_id, signing_message_id FROM birthday_cards
        WHERE guild_id = ? AND user_id = ? AND is_posted = 0 AND signing_message_id IS NOT NULL`,
      [guildId, userId]);
    const stale = cards.filter(c => !(keep && Number(c.birthday_month) === keep.month && Number(c.birthday_day) === keep.day));
    if (!stale.length) return 0;

    const [[config]] = await pool.execute('SELECT card_channel_id FROM birthday_config WHERE guild_id = ?', [guildId]);
    const client = global.botManager?.getClientForGuild?.(guildId) || this.client;
    const guild = client?.guilds?.cache?.get(guildId) ?? null;
    for (const card of stale) {
      if (guild && card.signing_channel_id) {
        const channel = await guild.channels.fetch(card.signing_channel_id).catch(() => null);
        if (channel) {
          const post = await channel.messages?.fetch(card.signing_message_id).catch(() => null);
          await post?.delete().catch(() => {});
          if (config?.card_channel_id && card.signing_channel_id === config.card_channel_id) {
            await channel.permissionOverwrites?.delete(userId, 'Birthday removed or changed: card closed, channel access restored').catch(() => {});
          }
        }
      }
      await pool.execute('DELETE FROM birthday_cards WHERE id = ?', [card.id]);
    }
    logger.info(`[BirthdayManager] Closed ${stale.length} open card(s) for user ${userId} in guild ${guildId}`);
    return stale.length;
  }

  /**
   * Get a user's birthday
   */
  async getBirthday(userId, guildId) {
    try {
      const [rows] = await pool.execute(
        'SELECT month, day, year FROM user_birthdays WHERE user_id = ? AND guild_id = ?',
        [userId, guildId]
      );

      return rows[0] || null;
    } catch (error) {
      logger.error(`[BirthdayManager] Error getting birthday: ${error.message}`);
      return null;
    }
  }

  /**
   * Remove a user's birthday
   */
  async removeBirthday(userId, guildId) {
    try {
      const [result] = await pool.execute(
        'DELETE FROM user_birthdays WHERE user_id = ? AND guild_id = ?',
        [userId, guildId]
      );

      // Report the truth: nothing deleted means they had no birthday stored, and the
      // caller says so instead of claiming a removal that never happened.
      if (result.affectedRows === 0) return false;

      // The card the bot opened is scaffolding for a birthday that no longer exists: close it so nobody
      // signs a card that will never be delivered, and they can see the card channel again.
      await this.closeOpenCards(guildId, userId);

      logger.info(`[BirthdayManager] Removed birthday for user ${userId} in guild ${guildId}`);
      return true;
    } catch (error) {
      logger.error(`[BirthdayManager] Error removing birthday: ${error.message}`);
      return false;
    }
  }

  /**
   * Get all upcoming birthdays for a guild
   */
  async getUpcomingBirthdays(guildId, days = 7) {
    try {
      // Counted on the server's local date, the one its announcements use.
      const today = dateInZone((await this.zonesFor([guildId]))(guildId));
      const upcomingBirthdays = [];

      // `year` is optional (nobody is forced to reveal their age), but it must be SELECTed so it can
      // be shown for the members who set one.
      const [allBirthdays] = await pool.execute(
        'SELECT user_id, month, day, year FROM user_birthdays WHERE guild_id = ?',
        [guildId]
      );

      for (const birthday of allBirthdays) {
        const daysUntil = daysUntilBirthday(birthday.month, birthday.day, today);
        if (daysUntil <= days) {
          const year = birthday.year ?? null;
          // The age they turn ON that birthday, which may fall next year.
          const upcomingYear = birthday.month > today.month || (birthday.month === today.month && birthday.day >= today.day)
            ? today.year : today.year + 1;
          upcomingBirthdays.push({
            userId: birthday.user_id,
            month: birthday.month,
            day: birthday.day,
            year,
            turningAge: year ? upcomingYear - year : null,
            daysUntil
          });
        }
      }

      return upcomingBirthdays.sort((a, b) => a.daysUntil - b.daysUntil);
    } catch (error) {
      logger.error(`[BirthdayManager] Error getting upcoming birthdays: ${error.message}`);
      return [];
    }
  }

  /**
   * Configure birthday settings for a guild
   */
  async configureBirthdays(guildId, channelId, enabled = true, roleId = undefined, template = undefined) {
    try {
      // roleId / template left undefined keep what is saved (set on the dashboard, say); null clears.
      const keep = (col, value) => (value === undefined ? `${col} = ${col}` : `${col} = VALUES(${col})`);
      await pool.execute(
        `INSERT INTO birthday_config (guild_id, announcement_channel_id, enabled, birthday_role_id, message_template)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
            announcement_channel_id = VALUES(announcement_channel_id),
            enabled = VALUES(enabled),
            ${keep('birthday_role_id', roleId)},
            ${keep('message_template', template)}`,
        [guildId, channelId, enabled ? 1 : 0, roleId ?? null, template ?? null]
      );

      logger.info(`[BirthdayManager] Configured birthdays for guild ${guildId}`);
      return true;
    } catch (error) {
      logger.error(`[BirthdayManager] Error configuring birthdays: ${error.message}`);
      return false;
    }
  }

  /**
   * Disable birthday system for a guild
   */
  async disableBirthdays(guildId) {
    try {
      await pool.execute(
        'UPDATE birthday_config SET enabled = 0 WHERE guild_id = ?',
        [guildId]
      );

      logger.info(`[BirthdayManager] Disabled birthdays for guild ${guildId}`);
      return true;
    } catch (error) {
      logger.error(`[BirthdayManager] Error disabling birthdays: ${error.message}`);
      return false;
    }
  }

  /**
   * Get birthday configuration for a guild
   */
  async getConfig(guildId) {
    try {
      const [rows] = await pool.execute(
        'SELECT * FROM birthday_config WHERE guild_id = ?',
        [guildId]
      );
      return rows[0] || null;
    } catch (error) {
      logger.error(`[BirthdayManager] Error getting config: ${error.message}`);
      return null;
    }
  }
}

export default BirthdayManager;
