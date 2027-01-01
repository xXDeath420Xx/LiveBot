import express from 'express';
import pool from '../../../utils/db.js';
import { ensureAuth, ensureGuildPerms } from '../api.js';
import logger from '../../../utils/logger.js';
import { rescanServer } from '../../../core/live-members.js';
import { listDeparted, restartSubscriptions } from '../../../core/streamer-departure.js';
import { validateAnnounceTemplate } from '../../../utils/announce-template.js';
import { createRescanJobs } from '../../services/rescan-jobs.js';
import { refuseGiven } from '../../services/given-roles.js';
import { parsePastedStreamers, PASTE_PLATFORMS, validName, streamerKey } from '../../../core/streamer-paste.js';
import { checkPasted, addPasted, WINDOW, oneAtATime, BUSY } from '../../../core/streamer-add.js';
import { pausedPlatformText } from '../../../core/paused-platforms.js';
import { normalizePingRole } from '../../../core/auto-track-rules.js';
import { streamEndForNew } from '../../../core/stream-end-defaults.js';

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


/*
 * "Paste a list" on the Streamers page: many streamers at once, in two steps (core/streamer-paste.js reads the lines,
 * core/streamer-add.js looks the names up and adds them the way "Add a streamer" does).
 *
 * Nothing is kept between the two requests, so any of the dashboard's processes can answer either. A long list is done in parts: a
 * hundred Twitch names (one lookup) and twenty names of the platforms that are asked one by one. The answer says where to go on
 * (`next`), and the page asks again from there. That keeps every request far below the time the proxy waits.
 *
 * One list a server at a time, whichever process is asked (a database lock, core/streamer-add.js oneAtATime): a second request
 * while one runs is told so and changes nothing. Check hands each new name's lookup back signed, and Add takes it in place of a
 * second lookup; a name without this server's signature is looked up here again.
 */
const pasteLock = (guildId) => `cf:streamer-paste:${guildId}`;
const PASTE_BUSY = { error: 'Another list is being checked for this server. Try again in a moment.', code: 'busy' };

// POST /api/guilds/:guildId/streaming/paste/check: body { text, platform, from }. What each line is and what Add would do. Reads only.
router.post('/:guildId/streaming/paste/check', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const text = typeof req.body?.text === 'string' ? req.body.text : '';
    const { entries } = parsePastedStreamers(text, String(req.body?.platform || 'twitch').toLowerCase());
    if (!entries.length) return res.status(400).json({ error: 'Paste the list first, one streamer on each line.' });
    const out = await oneAtATime(pasteLock(req.guildId), () => checkPasted({ guildId: req.guildId, entries, from: req.body?.from }));
    if (out === BUSY) return res.status(409).json(PASTE_BUSY);
    res.json(out);
  } catch (error) {
    logger.error('[Streaming] paste check error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'The list could not be checked. Try again in a moment.' });
  }
});

// POST /api/guilds/:guildId/streaming/paste/add: body { items: [{ line, platform, name, proof }], announcement_channel_id, ping_role_id }.
// At most a hundred items a request. What the page sends is not taken on trust: a name is added from Check's signed answer, or looked up again.
router.post('/:guildId/streaming/paste/add', ensureAuth, ensureGuildPerms, async (req, res) => {
  res.locals.changeLogged = true;   // the history gets a line only when somebody was added (below)
  try {
    const guildId = req.guildId;
    const raw = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!raw.length) return res.status(400).json({ error: 'Check the list first.' });
    if (raw.length > WINDOW) return res.status(400).json({ error: `Send at most ${WINDOW} streamers at a time.` });
    const items = [];
    const seen = new Set();
    for (const it of raw) {
      const platform = String(it?.platform || '').toLowerCase();
      const name = typeof it?.name === 'string' ? it.name.trim() : '';
      if (!PASTE_PLATFORMS.includes(platform) || !validName(platform, name) || pausedPlatformText(platform)) {
        return res.status(400).json({ error: 'The list changed since it was checked. Check it again.' });
      }
      const key = streamerKey(platform, name);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ line: Number.isInteger(it.line) ? it.line : null, platform, name, key, proof: it.proof && typeof it.proof === 'object' ? it.proof : null });
    }

    // The channel and the role must be this server's. Without the server's channel list nothing is added.
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || req.app?.locals?.client?.guilds?.cache?.get(guildId) || null;
    if (!guild) return res.status(503).json({ error: 'The channels of this server could not be read. Try again in a moment.' });
    const channelId = String(req.body?.announcement_channel_id || '');
    if (!/^\d{17,20}$/.test(channelId) || !guild.channels.cache.get(channelId)?.isTextBased?.()) {
      return res.status(400).json({ error: 'Choose the channel the alerts are posted in.' });
    }
    const pingRoleId = normalizePingRole(req.body?.ping_role_id);
    if (req.body?.ping_role_id && (!pingRoleId || (pingRoleId !== 'everyone' && (pingRoleId === guildId || !guild.roles.cache.has(pingRoleId))))) {
      return res.status(400).json({ error: 'Choose a role of this server.' });
    }
    // When the stream ends: this server's default, as for a streamer added without the switches (core/stream-end-defaults.js).
    const { edit_on_end: editOnEnd, delete_on_end: deleteOnEnd } = await streamEndForNew(guildId, {});

    const out = await oneAtATime(pasteLock(guildId), () => addPasted({ guildId, items, settings: { channelId, pingRoleId, deleteOnEnd, editOnEnd } }));
    if (out === BUSY) return res.status(409).json(PASTE_BUSY);
    const { results, next, added } = out;
    if (added) {
      const names = results.filter((r) => r.status === 'added').map((r) => r.name);
      res.locals.changeLogged = false;
      res.locals.changeSummary = `Added ${added} streamer${added === 1 ? '' : 's'} from a pasted list: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ` and ${names.length - 20} more` : ''}.`;
    }
    logger.info('[Streaming] Pasted list added', { guildId, userId: req.user?.id, asked: items.length, added });
    res.json({ success: true, results, next, added });
  } catch (error) {
    logger.error('[Streaming] paste add error', { error: error.message, guildId: req.guildId });
    res.status(500).json({ error: 'The list could not be added. Check it again to see who is on the list now.' });
  }
});

export default router;
