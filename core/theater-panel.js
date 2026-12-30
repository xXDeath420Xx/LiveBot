// core/theater-panel.js
// The film panel (/watch panel create): what Watch Together is playing in this server, buttons to pause, play, jump, skip and stop, and
// a click-only Browse menu. What is playing comes from the saved sessions (core/activities/watch/registry.js), so a panel works in the bot
// process and in the custom bots' processes alike. Every bot looks after the panels it posted: read every 10 seconds, edited only when
// something visible changed (the end of the film is a Discord timestamp, so the clock itself needs no edits).

import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, escapeMarkdown, time } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { fetchChannelIn } from '../utils/guild-channel.js';
import { liveSessions } from './activities/watch/registry.js';
import { themeColor } from './guild-theme.js';

const EVERY_MS = 10_000;
const MAX_SHOWN = 3;

export function clock(secs) {
  const s = Math.max(0, Math.floor(secs || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? `${h}:` : '') + `${String(m).padStart(h ? 2 : 1, '0')}:${String(ss).padStart(2, '0')}`;
}

function playingEmbed(guildId, s) {
  const total = s.runtimeSec ? ` of ${clock(s.runtimeSec)}` : '';
  const embed = new EmbedBuilder()
    .setTitle(`Now playing: ${s.label}`.slice(0, 256))
    .setColor(themeColor(guildId, s.paused ? 'warning' : 'success'))
    .setDescription(s.paused ? `Paused at ${clock(s.positionSec)}${total}.` : (s.endsAt ? `Playing. Ends at ${time(Math.round(s.endsAt / 1000), 't')}.` : 'Playing.'));
  const fields = [{ name: 'Channel', value: s.channelId ? `<#${s.channelId}>` : 'Unknown', inline: true }, { name: 'Host', value: `<@${s.hostId}>`, inline: true }];
  if (s.watching !== null) fields.push({ name: 'Watching', value: String(s.watching), inline: true });
  const left = s.queue.length - s.queueIndex - 1;
  if (left > 0) fields.push({ name: 'Up next', value: escapeMarkdown(s.queue[s.queueIndex + 1]).slice(0, 1024), inline: true }, { name: 'Queue', value: `${left} more`, inline: true });
  return embed.addFields(fields);
}

// Click-only Browse/Search dropdown right on the panel — pick a category and page through real titles, no typing. "Search by
// title" opens a modal for those who prefer to type. Wired to handleTheaterBrowse.
function browseRow() {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('theater_browse')
      .setPlaceholder('▶ Browse or search the library…')
      .addOptions([
        { label: 'Browse Movies', value: 'movies', emoji: '🎬', description: 'Page through every movie' },
        { label: 'Browse TV Shows', value: 'series', emoji: '📺', description: 'Page through every show' },
        { label: 'Search by title', value: 'search', emoji: '🔍', description: 'Type a title to find it' },
      ]),
  );
}

/** The panel for a server's running sessions (liveSessions), or the idle panel when nothing is playing. */
export function panelPayload(guildId, sessions) {
  const playing = (sessions || []).filter((s) => s.label);
  if (!playing.length) {
    const embed = new EmbedBuilder()
      .setColor(themeColor(guildId, 'primary'))
      .setTitle('🎬 Theater')
      .setDescription('Nothing is playing right now.\nUse the **Browse** dropdown below to pick a movie or show — click through, no typing — or search by title.')
      .setFooter({ text: 'This panel updates automatically when playback starts.' });
    return { content: '', embeds: [embed], components: [browseRow()] };
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('cinema_pause').setEmoji('⏸').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('cinema_resume').setEmoji('▶').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('cinema_seek').setEmoji('⏩').setStyle(ButtonStyle.Secondary),
    // Skip only when something is queued after this one.
    ...(playing.some((s) => s.queueIndex + 1 < s.queue.length) ? [new ButtonBuilder().setCustomId('cinema_skip').setEmoji('⏭').setStyle(ButtonStyle.Primary)] : []),
    new ButtonBuilder().setCustomId('cinema_stop').setEmoji('⏹').setStyle(ButtonStyle.Danger),
  );
  return { content: '', embeds: playing.slice(0, MAX_SHOWN).map((s) => playingEmbed(guildId, s)), components: [row, browseRow()] };
}

// Unknown channel, no access, unknown message, a message of another bot: this panel is over for this bot.
const GONE = new Set([10003, 50001, 10008, 50005]);

export class TheaterPanel {
  constructor(client, guildId, { read = liveSessions, db = pool } = {}) {
    this.client = client;
    this.guildId = guildId;
    this.read = read;
    this.db = db;
    this.message = null;
    this.gone = false;
    this.shown = null; // the payload on the message now, so an unchanged panel is not edited
  }

  async render() {
    const payload = panelPayload(this.guildId, await this.read(this.guildId));
    return { payload, shown: JSON.stringify(payload) };
  }

  async createPanel(channel) {
    const { payload, shown } = await this.render();
    this.message = await channel.send({ ...payload, allowedMentions: { parse: [] } });
    this.shown = shown;
    return this.message;
  }

  /** The panel's message, found again after a restart. Marks the panel gone when it is not there or not this bot's. */
  async find() {
    const [rows] = await this.db.execute('SELECT channel_id, message_id FROM theater_panels WHERE guild_id = ?', [this.guildId]);
    if (!rows.length) { this.gone = true; return; }
    const channel = await fetchChannelIn(this.client, this.guildId, rows[0].channel_id);
    const message = await channel?.messages?.fetch(rows[0].message_id);
    if (!message || (message.author?.id && message.author.id !== this.client.user?.id)) { this.gone = true; return; }
    this.message = message;
  }

  async refresh() {
    try {
      if (!this.message) await this.find();
      if (this.gone || !this.message) return;
      const { payload, shown } = await this.render();
      if (shown === this.shown) return;
      await this.message.edit({ ...payload, allowedMentions: { parse: [] } });
      this.shown = shown;
    } catch (e) {
      if (GONE.has(e?.code)) { this.gone = true; this.message = null; return; }
      logger.warn?.(`[TheaterPanel] update failed for guild ${this.guildId}: ${e.message}`);
    }
  }
}

/** Once per bot: pick up the panels it posted (only in servers it is in), then keep them up to date. */
export function startTheaterUpdater(client) {
  if (client._theaterUpdaterStarted) return;
  client._theaterUpdaterStarted = true;
  if (!client.theaterPanelManager) client.theaterPanelManager = new Map();

  (async () => {
    try {
      const [rows] = await pool.execute('SELECT guild_id FROM theater_panels');
      const mine = rows.filter((r) => client.guilds.cache.has(r.guild_id));
      for (const r of mine) if (!client.theaterPanelManager.has(r.guild_id)) client.theaterPanelManager.set(r.guild_id, new TheaterPanel(client, r.guild_id));
      if (mine.length) logger.info?.(`[TheaterPanel] rehydrated ${mine.length} panel(s)`);
    } catch (e) { logger.warn?.(`[TheaterPanel] rehydrate failed: ${e.message}`); }
  })();

  setInterval(() => {
    for (const [guildId, p] of client.theaterPanelManager) {
      if (p.gone) client.theaterPanelManager.delete(guildId);
      else p.refresh().catch(() => {});
    }
  }, EVERY_MS).unref?.();
}

export default TheaterPanel;
