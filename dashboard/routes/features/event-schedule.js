import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { DEFAULT_CATEGORIES } from '../../../migrations/117_event_schedules.js';
import { eventColumns, eventForm, saveEvent, zoneOf } from '../../../core/event-schedule-helpers.js';
import { getGuildTimezone } from '../../../utils/guild-timezone.js';

const router = express.Router({ mergeParams: true });

/** Post the timetable again with what was just saved. Not awaited: the page need not wait for the picture. */
const refresh = (guildId) => import('../../../jobs/event-schedule-checker.js').then((m) => m.refreshEventSchedule(guildId))
  .catch((e) => logger.warn(`[Dashboard] event schedule refresh failed: ${e.message}`, { guildId }));

/**
 * What staff typed in for an event: { error } or the fields core/event-schedule-helpers.js eventColumns() takes.
 * Lengths are the database's; an event lasts at most a week, the span of the picture.
 */
export function readEventInput(body = {}) {
  const title = String(body.title ?? '').trim().slice(0, 120);
  if (!title) return { error: 'Give the event a title.' };
  let time = null;
  if (String(body.time ?? '').trim()) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(body.time).trim());
    if (!m) return { error: 'Give the time as HH:MM on a 24-hour clock, or leave it empty.' };
    time = { hh: Number(m[1]), mm: Number(m[2]) };
  }
  const minutes = time ? Number(body.minutes) : 60;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) return { error: 'The length must be between 1 minute and 7 days (10080 minutes).' };
  const out = { title, emoji: String(body.emoji ?? '').trim().slice(0, 64) || null, category: Number(body.category_id) || null, weekly: !!body.weekly, dow: null, date: null, time, minutes };
  if (out.weekly) {
    if (!/^[0-6]$/.test(String(body.dow))) return { error: 'Choose a day of the week.' };
    out.dow = Number(body.dow);
  } else {
    const [year, month, day] = (/^(\d{4})-(\d{2})-(\d{2})$/.exec(String(body.date ?? '')) || []).slice(1).map(Number);
    if (!year || new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) !== body.date) return { error: 'Choose a date.' };
    out.date = { year, month, day };
  }
  return out;
}

/**
 * Best-effort resolution of Discord display names for a set of user IDs in a
 * guild, mirroring the membership-resolution pattern used by achievements.js.
 * Returns Map<userId, username>. Unresolved IDs are simply absent (callers fall
 * back to the raw user_id).
 */
async function resolveUsernames(guildId, userIds) {
  const info = new Map();
  const unique = [...new Set(userIds)].filter(Boolean);
  if (!unique.length) return info;

  const botClient = global.botManager?.getClientForGuild?.(guildId);
  const guild = botClient?.guilds?.cache?.get(guildId);
  if (!guild) return info;

  const misses = [];
  const record = (id, m) => {
    info.set(id, m.displayName || m.user?.username || null);
  };

  for (const id of unique) {
    const m = guild.members.cache.get(id);
    if (m) record(id, m); else misses.push(id);
  }

  if (misses.length) {
    try {
      const fetched = await guild.members.fetch({ user: misses, time: 10000 });
      for (const [id, m] of fetched) record(id, m);
    } catch {
      // Membership unknown — leave them unresolved (callers fall back to ID).
    }
  }

  return info;
}

// Get event-schedule config, categories and events for a guild
router.get('/event-schedule', async (req, res) => {
  try {
    const { guildId } = req.params;

    const [[config]] = await pool.execute(
      'SELECT * FROM event_schedule_config WHERE guild_id = ?',
      [guildId]
    );

    const [categories] = await pool.execute(
      'SELECT * FROM event_schedule_categories WHERE guild_id = ? ORDER BY sort_order ASC, id ASC',
      [guildId]
    );

    const [events] = await pool.execute(
      `SELECT e.*, c.name AS category_name, c.emoji AS category_emoji, c.color AS category_color
       FROM event_schedule_events e
       LEFT JOIN event_schedule_categories c ON e.category_id = c.id
       WHERE e.guild_id = ?
       ORDER BY e.id ASC`,
      [guildId]
    );

    // Resolve owner display names best-effort; fall back to raw user_id.
    const names = await resolveUsernames(guildId, events.map(e => e.user_id));
    // `form`: day, time and length on the server's clock, as the page shows and edits them.
    const timezone = zoneOf(await getGuildTimezone(guildId));
    const decorated = events.map(e => ({ ...e, username: names.get(e.user_id) || null, form: eventForm(e, timezone) }));

    res.json({
      config: config || null,
      timezone,
      categories,
      events: decorated
    });
  } catch (error) {
    logger.error('[Dashboard] Error fetching event-schedule', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch event schedule' });
  }
});

// Save event-schedule configuration (and seed default categories on first enable)
router.post('/event-schedule/config', async (req, res) => {
  try {
    const { guildId } = req.params;
    const { is_enabled, mode, title } = req.body;

    const safeMode = mode === 'per_user' ? 'per_user' : 'combined';
    // The channel must be a text channel of this server; text is capped (title 100, message 2000).
    const esGuild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
    const rawChannel = req.body.channel_id ? String(req.body.channel_id) : '';
    if (rawChannel && (!/^\d{17,20}$/.test(rawChannel) || (esGuild && !esGuild.channels.cache.get(rawChannel)?.isTextBased?.()))) {
      return res.status(400).json({ error: 'That channel is not a text channel in this server.' });
    }
    const channel_id = rawChannel || null;
    // On with no channel posts nothing (it used to save and say Saved).
    if (is_enabled && !channel_id) {
      return res.status(400).json({ error: 'Choose a channel for the calendar before switching it on.' });
    }
    // Older clients did not send the message; keep the saved one rather than wiping it.
    let custom_message;
    if (Object.prototype.hasOwnProperty.call(req.body, 'custom_message')) {
      custom_message = typeof req.body.custom_message === 'string' && req.body.custom_message.trim() ? req.body.custom_message.trim().slice(0, 2000) : null;
    } else {
      const [[prev]] = await pool.execute('SELECT custom_message FROM event_schedule_config WHERE guild_id = ?', [guildId]);
      custom_message = prev?.custom_message ?? null;
    }

    await pool.execute(
      `INSERT INTO event_schedule_config
         (guild_id, is_enabled, mode, channel_id, title, custom_message)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_enabled = VALUES(is_enabled),
         mode = VALUES(mode),
         channel_id = VALUES(channel_id),
         title = VALUES(title),
         custom_message = VALUES(custom_message)`,
      [
        guildId,
        is_enabled ? 1 : 0,
        safeMode,
        channel_id || null,
        (typeof title === 'string' && title.trim() ? title.trim().slice(0, 100) : 'Event Calendar'),
        custom_message || null
      ]
    );

    // Seed default category set when the guild has none yet.
    const [[{ cnt }]] = await pool.execute(
      'SELECT COUNT(*) AS cnt FROM event_schedule_categories WHERE guild_id = ?',
      [guildId]
    );
    if (cnt === 0) {
      for (const cat of DEFAULT_CATEGORIES) {
        await pool.execute(
          'INSERT INTO event_schedule_categories (guild_id, name, emoji, color, sort_order) VALUES (?, ?, ?, ?, ?)',
          [guildId, cat.name, cat.emoji || null, cat.color || '#3498DB', cat.sort_order || 0]
        );
      }
    }

    refresh(guildId);
    res.json({ success: true });
  } catch (error) {
    logger.error('[Dashboard] Error saving event-schedule config', { error: error.message });
    res.status(500).json({ error: 'Failed to save configuration' });
  }
});

// Add a custom category
router.post('/event-schedule/category', async (req, res) => {
  try {
    const { guildId } = req.params;
    const { name, emoji, color } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Category name is required' });
    }

    const [[{ maxOrder }]] = await pool.execute(
      'SELECT COALESCE(MAX(sort_order), -1) AS maxOrder FROM event_schedule_categories WHERE guild_id = ?',
      [guildId]
    );

    await pool.execute(
      'INSERT INTO event_schedule_categories (guild_id, name, emoji, color, sort_order) VALUES (?, ?, ?, ?, ?)',
      [guildId, String(name).trim().slice(0, 60), emoji || null, color || '#3498DB', maxOrder + 1]
    );

    res.json({ success: true });
  } catch (error) {
    logger.error('[Dashboard] Error adding event-schedule category', { error: error.message });
    res.status(500).json({ error: 'Failed to add category' });
  }
});

// Delete a category
router.delete('/event-schedule/category/:id', async (req, res) => {
  try {
    const { guildId, id } = req.params;

    await pool.execute(
      'DELETE FROM event_schedule_categories WHERE guild_id = ? AND id = ?',
      [guildId, id]
    );

    refresh(guildId);
    res.json({ success: true });
  } catch (error) {
    logger.error('[Dashboard] Error deleting event-schedule category', { error: error.message });
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// Change a member's event. Events from Twitch are changed there: the member's next sync would put the old values back.
router.put('/event-schedule/event/:id', async (req, res) => {
  try {
    const { guildId } = req.params;
    const id = Number(req.params.id) || 0;
    const input = readEventInput(req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const [[event]] = await pool.execute('SELECT id, source FROM event_schedule_events WHERE id = ? AND guild_id = ?', [id, guildId]);
    if (!event) return res.status(404).json({ error: 'That event is no longer there.' });
    if (event.source === 'twitch') return res.status(400).json({ error: 'This event comes from the member\'s Twitch schedule. It is changed on Twitch.' });
    const [[category]] = await pool.execute('SELECT id FROM event_schedule_categories WHERE id = ? AND guild_id = ?', [input.category || 0, guildId]);
    const tz = zoneOf(await getGuildTimezone(guildId));
    await saveEvent(pool, { id, guildId, title: input.title, emoji: input.emoji, category_id: category?.id ?? null, ...eventColumns(input, tz) });
    refresh(guildId);
    res.json({ success: true });
  } catch (error) {
    logger.error('[Dashboard] Error changing an event', { error: error.message });
    res.status(500).json({ error: 'Could not save the event' });
  }
});

// Remove a member's event
router.delete('/event-schedule/event/:id', async (req, res) => {
  try {
    const { guildId, id } = req.params;
    const [r] = await pool.execute('DELETE FROM event_schedule_events WHERE guild_id = ? AND id = ?', [guildId, Number(id) || 0]);
    if (r.affectedRows) refresh(guildId);
    res.json({ success: true });
  } catch (error) {
    logger.error('[Dashboard] Error removing an event', { error: error.message });
    res.status(500).json({ error: 'Could not remove the event' });
  }
});

export default router;
