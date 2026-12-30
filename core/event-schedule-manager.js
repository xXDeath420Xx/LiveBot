import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { weekStartFor, dayStarts, materializeWeek, groupByCategory, scheduleHash, formatTimeLabel, zoneOf } from './event-schedule-helpers.js';
import renderEventSchedule, { describeEventSchedule } from '../utils/event-schedule-renderer.js';
import { accessibleAttachment } from '../utils/accessible-attachment.js';
import { getGuildTimezone, formatTimeInZone, getZoneAbbreviation } from '../utils/guild-timezone.js';
import { channelIn } from '../utils/guild-channel.js';

const COOLDOWN_MS = 10 * 60 * 1000; // mirror the twitch manager's 10-min settle window
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

class EventScheduleManager {
  constructor(client, { db = pool, render = renderEventSchedule, now = () => new Date() } = {}) {
    Object.assign(this, { client, db, render, now });
    logger.info('[EventSchedule] Manager initialized');
  }

  async getConfig(guildId) {
    const [rows] = await this.db.execute('SELECT * FROM event_schedule_config WHERE guild_id = ?', [guildId]);
    return rows[0] || null;
  }

  /** Build the renderer model for a set of events + the guild's categories. Days and times are on the clock of config.tz. */
  async buildModel(config, events, categories) {
    const now = this.now();
    const tz = zoneOf(config.tz);
    const ws = weekStartFor(now, tz);
    const days = dayStarts(ws, tz);
    const segs = materializeWeek(events, ws, tz);
    // The picture marks today's column, so a board with events changes once a day; an empty one never does.
    const today = days.findIndex((ms, i) => now.getTime() >= ms && now.getTime() < days[i + 1]);
    const look = [config.title, config.custom_message, config.channel_id, config.mode, tz, segs.length ? today : '', segs.length ? categories.map(c => [c.id, c.name, c.emoji, c.color, c.sort_order]) : ''];
    const hash = scheduleHash(segs, JSON.stringify(look));
    if (!segs.length) return { model: null, hash };
    const colOf = (ms) => { for (let i = 6; i > 0; i--) if (ms >= days[i]) return i; return 0; };
    const sections = groupByCategory(segs, categories).map(sec => ({
      name: sec.name, emoji: sec.emoji, color: sec.color,
      items: sec.items.map(it => {
        const startCol = colOf(it.start);
        const endCol = Math.max(startCol, colOf(it.end - 1));
        return { startCol, span: endCol - startCol + 1, title: it.title, emoji: it.emoji, source: it.source, timeLabel: it.allDay ? 'Time TBD' : formatTimeLabel(it.start, it.end, tz) };
      }),
    }));
    const weekDays = days.slice(0, 7).map((ms, i) => ({ label: DAYS[i], date: formatTimeInZone(ms, tz, { month: '2-digit', day: '2-digit' }), isToday: i === today }));
    const model = {
      title: config.title || 'Event Calendar',
      timestampLabel: `${formatTimeInZone(now, tz, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} ${getZoneAbbreviation(tz, now)}`,
      weekDays, sections, footer: `Times are in ${tz.replace(/_/g, ' ')}. They are subject to change.`,
    };
    return { model, hash };
  }

  clientFor(guildId) { return global.botManager?.getClientForGuild?.(guildId) || this.client; }

  /** Take one of our posts out of its channel (gone already is fine). */
  async deletePost(post) {
    if (!post?.last_message_id || !post.channel_id) return;
    const channel = await channelIn(this.clientFor(post.guild_id), post.guild_id, post.channel_id);
    const msg = await channel?.messages?.fetch(post.last_message_id).catch(() => null);
    await msg?.delete().catch((e) => logger.warn(`[EventSchedule] could not delete the old post in guild ${post.guild_id}: ${e.message}`));
  }

  /** The post of one board; also what the Event schedules page shows (core/post-previews/timetable.js). `model` null: no events this week. */
  async boardPost(config, userId, model) {
    const buffer = model ? await this.render(model) : null;
    const text = [config.custom_message || (userId ? `<@${userId}>'s event schedule` : null), model ? null : 'No events this week.'].filter(Boolean).join('\n').slice(0, 2000);
    return {
      content: text || null,
      files: buffer ? [accessibleAttachment(buffer, { name: 'schedule.png', description: describeEventSchedule(model) })] : [],
      ...(config.custom_message ? {} : { allowedMentions: { parse: [] } }),
    };
  }

  /**
   * Render + post/edit a single board (combined: userId=null; per_user: a specific user).
   * `force`: somebody asked for it now, so it is posted again even when nothing changed (its message may be gone).
   */
  async syncBoard(config, userId, { force = false } = {}) {
    const guildId = config.guild_id;
    const [cats] = await this.db.execute('SELECT * FROM event_schedule_categories WHERE guild_id = ? ORDER BY sort_order', [guildId]);
    const [events] = userId
      ? await this.db.execute('SELECT * FROM event_schedule_events WHERE guild_id=? AND user_id=?', [guildId, userId])
      : await this.db.execute('SELECT * FROM event_schedule_events WHERE guild_id=?', [guildId]);

    const { model, hash } = await this.buildModel(config, events, cats);

    // Newest first: the server's own board has user_id NULL, which the table's unique key does not hold to one row.
    const [[post]] = await this.db.execute('SELECT * FROM event_schedule_posts WHERE guild_id=? AND user_id <=> ? ORDER BY id DESC LIMIT 1', [guildId, userId]);
    if (post && !force) {
      if (post.schedule_hash === hash) return;
      if (post.schedule_hash) {   // several changes in a row become one edit
        if (!post.change_detected_at) { await this.db.execute('UPDATE event_schedule_posts SET change_detected_at=NOW() WHERE id=?', [post.id]); return; }
        if (Date.now() - new Date(post.change_detected_at).getTime() < COOLDOWN_MS) return;
      }
    }

    const channel = await channelIn(this.clientFor(guildId), guildId, config.channel_id);
    if (!channel?.isTextBased?.()) { logger.warn(`[EventSchedule] No channel for guild ${guildId}`); return; }

    const payload = await this.boardPost(config, userId, model);

    const moved = !!post?.last_message_id && !!post.channel_id && post.channel_id !== config.channel_id;
    let messageId = null;
    try {
      if (post?.last_message_id && !moved) {
        const msg = await channel.messages.fetch(post.last_message_id).catch(() => null);
        // attachments: [] takes the earlier picture off; without it an edit adds a second one, or keeps the old one.
        if (msg) { await msg.edit({ ...payload, attachments: [] }); messageId = msg.id; }
      }
      if (!messageId) messageId = (await channel.send({ ...payload, content: payload.content || undefined })).id;
      if (moved) await this.deletePost(post);
    } catch (e) { logger.error(`[EventSchedule] post/edit failed for guild ${guildId}: ${e.message}`); return; }

    if (post) {
      await this.db.execute('UPDATE event_schedule_posts SET channel_id=?, last_message_id=?, schedule_hash=?, change_detected_at=NULL, last_synced=NOW() WHERE id=?', [config.channel_id, messageId, hash, post.id]);
      await this.db.execute('DELETE FROM event_schedule_posts WHERE guild_id=? AND user_id <=> ? AND id < ?', [guildId, userId, post.id]);
    } else {
      await this.db.execute('INSERT INTO event_schedule_posts (guild_id,user_id,channel_id,last_message_id,schedule_hash,last_synced) VALUES (?,?,?,?,?,NOW())', [guildId, userId, config.channel_id, messageId, hash]);
    }
  }

  async syncGuild(guildId) {
    const config = await this.getConfig(guildId);
    if (!config || !config.is_enabled || !config.channel_id) return;
    // A refresh asked for on the page or by command runs once, in the process that gets to it first.
    let force = false;
    if (config.force_refresh) {
      const [r] = await this.db.execute('UPDATE event_schedule_config SET force_refresh=0 WHERE guild_id=? AND force_refresh=1', [guildId]);
      force = r.affectedRows > 0;
      if (!force) return;
    }
    config.tz = await getGuildTimezone(guildId);
    let boards = [null];
    if (config.mode === 'per_user') {
      const [owners] = await this.db.execute('SELECT DISTINCT user_id FROM event_schedule_events WHERE guild_id=?', [guildId]);
      boards = owners.map((o) => String(o.user_id));
    }
    for (const b of boards) await this.syncBoard(config, b, { force }).catch(e => logger.error(`[EventSchedule] ${b ? `user board ${b}` : `guild ${guildId}`}: ${e.message}`));

    // Boards nobody draws any more: the layout was changed, or a member's last event is gone.
    const [posts] = await this.db.execute('SELECT * FROM event_schedule_posts WHERE guild_id=?', [guildId]);
    for (const p of posts.filter((x) => !boards.includes(x.user_id == null ? null : String(x.user_id)))) {
      await this.deletePost(p);
      await this.db.execute('DELETE FROM event_schedule_posts WHERE id=?', [p.id]);
    }
  }

  async processAll() {
    const [guilds] = await this.db.execute('SELECT guild_id FROM event_schedule_config WHERE is_enabled=1 AND channel_id IS NOT NULL');
    for (const { guild_id } of guilds) await this.syncGuild(guild_id).catch(e => logger.error(`[EventSchedule] guild ${guild_id}: ${e.message}`));
  }
}

export default EventScheduleManager;
