import express from 'express';
import pool from '../../../utils/db.js';
import { ensureAuth, ensureGuildPerms } from '../api.js';
import logger from '../../../utils/logger.js';
import { rescanServer } from '../../../core/live-members.js';
import { listDeparted, restartSubscriptions } from '../../../core/streamer-departure.js';
import { validateAnnounceTemplate } from '../../../utils/announce-template.js';
import { createRescanJobs } from '../../services/rescan-jobs.js';
import { refuseGiven } from '../../services/given-roles.js';

const router = express.Router();

// POST /api/guilds/:guildId/streaming/subscriptions/bulk-update - Bulk update streaming subscriptions
router.post('/:guildId/streaming/subscriptions/bulk-update', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const { subscriptionIds, announcement_channel_id, live_role_id, custom_message } = req.body;
    // role_to_mention: the name a page opened before this change still sends. It was saved as the live role until 2026-12-29.
    const ping_role_id = req.body.ping_role_id !== undefined ? req.body.ping_role_id : req.body.role_to_mention;

    if (!Array.isArray(subscriptionIds) || subscriptionIds.length === 0) {
      return res.status(400).json({ error: 'subscriptionIds must be a non-empty array' });
    }
    const msgCheck = validateAnnounceTemplate(custom_message);
    if (!msgCheck.ok) return res.status(400).json({ error: msgCheck.error });
    const isRole = (v) => v == null || (/^\d{17,20}$/.test(String(v)) && String(v) !== String(req.guildId));
    if (!isRole(live_role_id) || !(ping_role_id === 'everyone' || isRole(ping_role_id))) {
      return res.status(400).json({ error: 'Choose a role of this server.' });
    }

    // Validate all subscription IDs belong to this guild
    const placeholders = subscriptionIds.map(() => '?').join(',');
    const [owned] = await pool.execute(
      `SELECT subscription_id FROM subscriptions WHERE subscription_id IN (${placeholders}) AND guild_id = ?`,
      [...subscriptionIds, req.guildId]
    );

    if (owned.length !== subscriptionIds.length) {
      return res.status(403).json({ error: 'Some subscription IDs do not belong to this guild' });
    }

    const no = await refuseGiven(req, 'streamer live roles', Object.fromEntries(subscriptionIds.map((id) => [id, live_role_id])));
    if (no) return res.status(400).json({ error: no });

    // Build dynamic update query — only update provided fields
    const updates = [];
    const values = [];

    if (announcement_channel_id !== undefined) {
      updates.push('announcement_channel_id = ?');
      values.push(announcement_channel_id);
    }
    // The role mentioned in the post, and the role the streamer wears while live: two different things.
    if (ping_role_id !== undefined) {
      updates.push('ping_role_id = ?');
      values.push(ping_role_id);
    }
    if (live_role_id !== undefined) {
      updates.push('live_role_id = ?');
      values.push(live_role_id);
    }
    if (custom_message !== undefined) {
      updates.push('custom_message = ?');
      values.push(custom_message);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update. Provide at least one of: announcement_channel_id, ping_role_id, live_role_id, custom_message' });
    }

    values.push(...subscriptionIds, req.guildId);
    const [result] = await pool.execute(
      `UPDATE subscriptions SET ${updates.join(', ')} WHERE subscription_id IN (${placeholders}) AND guild_id = ?`,
      values
    );

    logger.info('[Streaming] Changed several streamers', { guildId: req.guildId, count: result.affectedRows, fields: updates.map(u => u.split(' ')[0]) });
    res.json({
      success: true,
      message: `Updated ${result.affectedRows} subscription(s)`,
      updatedCount: result.affectedRows
    });
  } catch (error) {
    logger.error('[Streaming] Bulk update subscriptions error', { error: error.message });
    res.status(500).json({ error: 'Failed to bulk update subscriptions' });
  }
});


// POST /api/guilds/:guildId/streaming/rescan — force a Twitch/Kick/YouTube live-check
// for every tracked streamer in this guild. Mirrors the /livecheck slash command.
//
// A rescan can outlast Cloudflare's ~100s proxy timeout, which then hands the browser an HTML
// error page. So the POST only starts the job and returns 202; the page polls the GET below.
// One job per guild: repeat clicks while it runs attach to the running job instead of stacking.
const rescanJobs = createRescanJobs();

router.post('/:guildId/streaming/rescan', ensureAuth, ensureGuildPerms, async (req, res) => {
  const guildId = req.guildId;
  const existing = rescanJobs.get(guildId);
  if (existing?.status === 'running') {
    return res.status(202).json({ status: 'running', startedAt: existing.startedAt, alreadyRunning: true });
  }
  const startedAt = Date.now();
  rescanJobs.set(guildId, { status: 'running', startedAt });
  rescanServer(guildId, global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null)
    .then(result => rescanJobs.set(guildId, { status: 'done', startedAt, finishedAt: Date.now(), result }))
    .catch(error => {
      logger.error('[Streaming] rescan error', { error: error.message, guildId });
      rescanJobs.set(guildId, { status: 'error', startedAt, finishedAt: Date.now(), error: 'Rescan failed. Try again in a moment.' });
    });
  res.status(202).json({ status: 'running', startedAt });
});

// GET /api/guilds/:guildId/streaming/rescan — status of this guild's latest rescan job
router.get('/:guildId/streaming/rescan', ensureAuth, ensureGuildPerms, (req, res) => {
  const job = rescanJobs.get(req.guildId);
  if (!job) return res.json({ status: 'idle' });
  res.json({
    status: job.status,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
    ...(job.result || {}),
    ...(job.error ? { error: job.error } : {}),
  });
});

// GET /api/guilds/:guildId/streaming/departed — rows for the "Recently removed" panel
router.get('/:guildId/streaming/departed', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const rows = await listDeparted(req.guildId);
    res.json({ departed: rows });
  } catch (error) {
    logger.error('[Streaming] listDeparted error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'Could not load departed subscriptions.' });
  }
});

// POST /api/guilds/:guildId/streaming/restore — body: { mode: 'all' | 'except-manual' }
// Mirrors /subs restore. Returns affectedRows so the UI can show how many were revived.
router.post('/:guildId/streaming/restore', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const mode = req.body?.mode;
    if (mode !== 'all' && mode !== 'except-manual') {
      return res.status(400).json({ error: 'mode must be "all" or "except-manual"' });
    }
    const restored = await restartSubscriptions(req.guildId, { departedOnly: true, exceptManual: mode === 'except-manual' });
    res.json({ success: true, mode, restored });
  } catch (error) {
    logger.error('[Streaming] restore error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'Restore failed.' });
  }
});


// POST /api/guilds/:guildId/streaming/restore-one — quick-restore a single subscription
// by subscription_id. Mirrors "all" but scoped to one row — needed for the per-row
// Restore button on the "Recently removed" panel.
router.post('/:guildId/streaming/restore-one', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const subscriptionId = Number(req.body?.subscriptionId);
    if (!Number.isInteger(subscriptionId) || subscriptionId <= 0) {
      return res.status(400).json({ error: 'subscriptionId must be a positive integer' });
    }
    const restored = await restartSubscriptions(req.guildId, { subscriptionIds: [subscriptionId], departedOnly: true });
    res.json({ success: true, restored });
  } catch (error) {
    logger.error('[Streaming] restore-one error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'Restore failed.' });
  }
});


// POST /api/guilds/:guildId/streaming/restart — body: { subscriptionIds }. "Start again" beside a paused streamer on the
// list and in the edit window: announces them again, whatever paused them.
router.post('/:guildId/streaming/restart', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const subscriptionIds = [].concat(req.body?.subscriptionIds ?? []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 200);
    if (!subscriptionIds.length) return res.status(400).json({ error: 'Choose a streamer first.' });
    const restarted = await restartSubscriptions(req.guildId, { subscriptionIds });
    logger.info(`[Streaming] ${restarted} paused subscription(s) started again`, { guildId: req.guildId, userId: req.user?.id });
    res.json({ success: true, restarted });
  } catch (error) {
    logger.error('[Streaming] restart error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'Could not start it again. Try once more in a moment.' });
  }
});

export default router;
