import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import configCache from '../../../utils/configCache.js';
import { getGuildTimezone } from '../../../utils/guild-timezone.js';
import { parseLocalDateTime } from '../../../core/recurrence-rule.js';
import { zonedTimeToUtc } from '../../../core/scheduled-announcements-manager.js';
import { postingChannel } from '../../services/guild-route.js';
import { sealCapsule } from '../../../core/time-capsules.js';
import { rowName } from '../../../core/hidden-channels.js';

const router = express.Router();

// ============================================
// STICKY MESSAGES
// ============================================

// Get sticky messages for guild
router.get('/manage/:guildId/sticky', async (req, res) => {
  try {
    const { guildId } = req.params;

    const [stickyMessages] = await pool.execute(
      `SELECT * FROM sticky_messages
       WHERE guild_id = ?
       ORDER BY created_at DESC`,
      [guildId]
    );

    res.json({ stickyMessages });
  } catch (error) {
    logger.error('[ContentManagement] Error fetching sticky messages', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch sticky messages' });
  }
});

// Create/Update sticky message
router.post('/manage/:guildId/sticky', async (req, res) => {
  try {
    const { guildId } = req.params;
    const { channel_id } = req.body;
    const message_content = typeof req.body.message_content === 'string' ? req.body.message_content.trim() : '';

    if (!channel_id || !message_content) {
      return res.status(400).json({ error: 'Pick a channel and write the message.' });
    }
    // The bot reposts this as a plain message, so it has Discord's 2,000-character limit.
    if (message_content.length > 2000) {
      return res.status(400).json({ error: 'The message can be at most 2,000 characters.' });
    }
    // The channel must be a text or announcement channel in this server.
    if (!/^\d{15,25}$/.test(String(channel_id))) {
      return res.status(400).json({ error: 'Invalid channel.' });
    }
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
    if (guild) {
      const channel = guild.channels.cache.get(String(channel_id));
      if (!channel || ![0, 5].includes(channel.type)) {
        return res.status(400).json({ error: 'Pick a text or announcement channel in this server.' });
      }
    }

    await pool.execute(
      `INSERT INTO sticky_messages (guild_id, channel_id, message_content, created_by)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
       message_content = VALUES(message_content)`,
      [guildId, channel_id, message_content, req.user?.id || 'dashboard']
    );
    // last_message_id is kept so the next repost deletes the old sticky (it used to be cleared, leaving the
    // old one behind), and the cached row is dropped so the new text is used at once (H-806).
    configCache.invalidate('sticky_messages', `${guildId}:${channel_id}`);

    res.json({ success: true });
  } catch (error) {
    logger.error('[ContentManagement] Error creating sticky message', { error: error.message });
    res.status(500).json({ error: 'Failed to create sticky message' });
  }
});

// Delete sticky message
router.delete('/manage/:guildId/sticky/:channelId', async (req, res) => {
  try {
    const { guildId, channelId } = req.params;

    configCache.invalidate('sticky_messages', `${guildId}:${channelId}`);
    await pool.execute(
      'DELETE FROM sticky_messages WHERE guild_id = ? AND channel_id = ?',
      [guildId, channelId]
    );

    res.json({ success: true });
  } catch (error) {
    logger.error('[ContentManagement] Error deleting sticky message', { error: error.message });
    res.status(500).json({ error: 'Failed to delete sticky message' });
  }
});

// ============================================
// TIME CAPSULES
// ============================================

// Get time capsules for guild
router.get('/manage/:guildId/timecapsules', async (req, res) => {
  try {
    const { guildId } = req.params;

    const [capsules] = await pool.execute(
      `SELECT * FROM time_capsules
       WHERE guild_id = ?
       ORDER BY reveal_date DESC
       LIMIT 100`,
      [guildId]
    );

    // Names for the page (the bot that serves this guild); ids only when it cannot see them.
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || null;
    const named = capsules.map((c) => {
      const member = guild?.members.cache.get(String(c.creator_id));
      const user = member?.user || guild?.client?.users.cache.get(String(c.creator_id));
      return {
        ...c,
        creator_name: member?.displayName || user?.username || null,
        channel_name: rowName(guild?.channels.cache.get(String(c.channel_id))),
      };
    });

    res.json({ capsules: named, timezone: await getGuildTimezone(guildId) });
  } catch (error) {
    logger.error('[ContentManagement] Error fetching time capsules', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch time capsules' });
  }
});

// Seal a capsule: { message, channel_id, date: 'YYYY-MM-DD', time: 'HH:MM' }, in the server's own time zone.
router.post('/manage/:guildId/timecapsules', async (req, res) => {
  const { guildId } = req.params;
  try {
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
    if (!guild) return res.status(404).json({ error: 'The bot is not in this server, or is still starting.' });
    const { channel, error: no } = await postingChannel(guild, req.user.id, req.body?.channel_id);
    if (no) return res.status(400).json({ error: no });
    const at = parseLocalDateTime(`${req.body?.date ?? ''} ${req.body?.time ?? ''}`);
    const opensAt = at ? zonedTimeToUtc(at.year, at.month - 1, at.day, at.hour, at.minute, await getGuildTimezone(guildId)) : null;
    const { error } = await sealCapsule({ guild, userId: req.user.id, channel, message: req.body?.message, opensAt });
    if (error) return res.status(400).json({ error });
    res.locals.changeSummary = `Sealed a time capsule for #${channel.name}`;
    res.json({ success: true });
  } catch (error) {
    logger.error('[ContentManagement] Error sealing a time capsule', { guildId, error: error.message });
    res.status(500).json({ error: 'Could not seal the capsule. Try again in a moment.' });
  }
});

// Delete a capsule that has not been posted yet (behind /manage/:guildId checkAuth + checkGuildAdmin).
router.delete('/manage/:guildId/timecapsules/:id', async (req, res) => {
  try {
    const { guildId } = req.params;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid capsule' });
    const [result] = await pool.execute(
      'DELETE FROM time_capsules WHERE id = ? AND guild_id = ? AND revealed = 0',
      [id, guildId]
    );
    if (!result.affectedRows) return res.status(404).json({ error: 'That capsule was not found or has already been posted.' });
    logger.info('[ContentManagement] Time capsule deleted from the dashboard', { guildId, id, by: req.user?.id });
    res.json({ success: true });
  } catch (error) {
    logger.error('[ContentManagement] Error deleting time capsule', { error: error.message });
    res.status(500).json({ error: 'Failed to delete the capsule' });
  }
});

export default router;
