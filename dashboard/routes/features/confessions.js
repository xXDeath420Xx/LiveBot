import express from 'express';
import { PermissionFlagsBits } from 'discord.js';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { decideConfession, readWarning, reviewerRoleIds, usableReviewerRoles, REVIEWER_ROLES_MAX, WARNING_MAX } from '../../../core/confession-review.js';
import { blockedWordIn } from '../../../core/word-filter.js';

const router = express.Router();

/*
 * Confession senders (confession_senders, migration 431) are shown only to server admins: the
 * owner, members with Administrator, and bot super-admins. Manage Server and bot-manager roles
 * can run the page but not reveal. Rows older than 30 days are ignored here even if the nightly
 * retention sweep has not removed them yet.
 */
const SENDER_DAYS = 30;
let senderTable = null; // true once confession_senders exists (cached; false is re-checked)

async function senderTableReady() {
  if (senderTable) return true;
  const [rows] = await pool.execute(
    "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'confession_senders'");
  senderTable = rows.length > 0;
  return senderTable;
}

export async function isServerAdmin(req, guildId) {
  if (req.isSuperAdmin) return true;
  const guild = req.guildObject || global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
  if (!guild || !req.user?.id) return false;
  if (guild.ownerId === req.user.id) return true;
  const member = await guild.members.fetch(req.user.id).catch(() => null);
  return !!member?.permissions?.has(PermissionFlagsBits.Administrator);
}

const liveGuild = (req, guildId) => req.guildObject || global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || null;

/*
 * Reviewer roles (confession_config.reviewer_role_ids, migration 796): their members may approve and reject from the card in the
 * review channel. They get nothing on the dashboard: not this page, not its settings, not the sender. Saved as a JSON list.
 */

/** For the page: the saved roles, how many of them are gone from the server, and which cannot see the review channel. */
function reviewerRolesFor(guild, config) {
  const ids = reviewerRoleIds(config);
  if (!guild) return { ids, removed: 0, cannotSee: [] };
  const usable = usableReviewerRoles(guild, ids);
  const review = config?.require_approval && config.mod_channel_id ? guild.channels.cache.get(config.mod_channel_id) : null;
  const cannotSee = review?.permissionsFor
    ? usable.map(id => guild.roles.cache.get(id)).filter(role => !review.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel)).map(role => role.name)
    : [];
  return { ids: usable, removed: ids.length - usable.length, cannotSee };
}

/** What the page sent as reviewer roles: { ids } to save, or { status, error }. A role that is gone is left out without a word. */
export function pickReviewerRoles(guild, guildId, sent) {
  if (!Array.isArray(sent)) return { status: 400, error: 'Choose the reviewer roles from the list.' };
  const ids = [...new Set(sent.map(String))];
  if (ids.length > REVIEWER_ROLES_MAX || ids.some(id => !/^\d{17,20}$/.test(id))) return { status: 400, error: `Choose up to ${REVIEWER_ROLES_MAX} reviewer roles.` };
  if (ids.includes(String(guildId))) return { status: 400, error: '@everyone cannot be a reviewer role: every member would decide on confessions.' };
  if (!ids.length) return { ids };
  if (!guild) return { status: 503, error: 'The bot is not connected to this server right now, so the reviewer roles could not be checked. Nothing was saved.' };
  const managed = ids.map(id => guild.roles.cache.get(id)).find(role => role?.managed);
  if (managed) return { status: 400, error: `@${managed.name} belongs to a bot or an integration and cannot be a reviewer role.` };
  return { ids: ids.filter(id => guild.roles.cache.has(id)) };
}

/** Confession rows for the page, with sender_available (never the sender) when the table exists. */
async function listConfessions(where, params, tail) {
  if (await senderTableReady()) {
    const [rows] = await pool.execute(
      `SELECT c.*, (s.confession_id IS NOT NULL) AS sender_available
         FROM confessions c
         LEFT JOIN confession_senders s
           ON s.confession_id = c.id AND s.created_at > NOW() - INTERVAL ${SENDER_DAYS} DAY
        WHERE ${where} ${tail}`, params);
    return rows;
  }
  const [rows] = await pool.execute(`SELECT c.* FROM confessions c WHERE ${where} ${tail}`, params);
  return rows;
}

// Get confession settings
router.get('/manage/:guildId/confessions', async (req, res) => {
  try {
    const { guildId } = req.params;

    // Get confession config
    const [[config]] = await pool.execute(
      'SELECT * FROM confession_config WHERE guild_id = ?',
      [guildId]
    );

    // Get pending confessions if approval is enabled
    let pendingConfessions = [];
    if (config && config.require_approval) {
      pendingConfessions = await listConfessions(
        'c.guild_id = ? AND c.approved = 0 AND c.message_id IS NULL', [guildId], 'ORDER BY c.submitted_at DESC');
    }

    // Recent decisions: approved and rejected
    const recentConfessions = await listConfessions(
      'c.guild_id = ? AND c.approved <> 0', [guildId], 'ORDER BY c.submitted_at DESC LIMIT 20');

    res.json({
      config: config || {
        enabled: false,
        require_approval: true,
        min_length: 10,
        max_length: 1000,
        cooldown_minutes: 5
      },
      pendingConfessions,
      recentConfessions,
      reviewerRoles: reviewerRolesFor(liveGuild(req, guildId), config),
      warningMax: WARNING_MAX,
      canRevealSender: await isServerAdmin(req, guildId),
      senderDays: SENDER_DAYS
    });
  } catch (error) {
    logger.error('[Dashboard] Error fetching confession settings', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch confession settings' });
  }
});

// Update confession settings
router.post('/manage/:guildId/confessions/config', async (req, res) => {
  try {
    const { guildId } = req.params;
    const body = req.body || {};

    // Partial update: the page only sends channel_id / require_approval / mod_channel_id, so
    // write just the fields that arrived. Omitted ones keep their stored value (or the column
    // default on first insert) instead of binding `undefined`, which mysql2 rejects outright.
    const normalizers = {
      enabled: v => (v ? 1 : 0),
      require_approval: v => (v ? 1 : 0),
      channel_id: v => (v ? String(v) : null),
      mod_channel_id: v => (v ? String(v) : null),
      // Discord's modal limits: at most 4000 characters, and the minimum never above the maximum.
      min_length: v => (v === null || v === '' ? null : Math.min(Math.max(1, Math.round(Number(v)) || 10), 1000, Math.max(10, Math.min(4000, Math.round(Number(body.max_length)) || 4000)))),
      max_length: v => (v === null || v === '' ? null : Math.max(10, Math.min(4000, Math.round(Number(v)) || 1000))),
      // Minutes between one member's confessions; 0 turns the wait off. At most a day.
      cooldown_minutes: v => (v === null || v === '' ? null : Math.min(Math.max(Math.round(Number(v)) || 0, 0), 1440))
    };
    if (body.reviewer_role_ids !== undefined) {
      const picked = pickReviewerRoles(liveGuild(req, guildId), guildId, body.reviewer_role_ids);
      if (picked.error) return res.status(picked.status).json({ error: picked.error });
      normalizers.reviewer_role_ids = () => (picked.ids.length ? JSON.stringify(picked.ids) : null);
    }
    const columns = Object.keys(normalizers).filter(k => body[k] !== undefined);
    if (!columns.length) {
      return res.status(400).json({ error: 'No settings provided' });
    }

    const save = (cols) => pool.execute(
      `INSERT INTO confession_config (guild_id, ${cols.join(', ')})
       VALUES (?, ${cols.map(() => '?').join(', ')})
       ON DUPLICATE KEY UPDATE ${cols.map(c => `${c} = VALUES(${c})`).join(', ')}`,
      [guildId, ...cols.map(c => normalizers[c](body[c]))]
    );
    let reviewerRolesSaved = true;
    try {
      await save(columns);
    } catch (error) {
      // A database from before migration 796 has no reviewer roles yet: the rest of the page is saved as it always was.
      const rest = columns.filter(c => c !== 'reviewer_role_ids');
      if (error?.code !== 'ER_BAD_FIELD_ERROR' || rest.length === columns.length) throw error;
      if (rest.length) await save(rest);
      reviewerRolesSaved = false;
    }
    // /confess appears in this server once confessions are on, and goes when they are off.
    import('../../../core/guild-shortcuts.js').then(m => m.refreshSoon(guildId)).catch(() => {});

    res.json(reviewerRolesSaved ? { success: true } : { success: true, reviewerRolesSaved: false });
  } catch (error) {
    logger.error('[Dashboard] Error updating confession settings', { error: error.message });
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

/**
 * Approve posts it in the confession channel; the buttons on the card in the review channel do the same. Approve takes
 * { warning } for "Approve with warning": the post then shows that line and hides the text. The warning is read by members, so it
 * passes the server's filtered words, as it does from the card (server admins are left out of that filter, as in the chat).
 */
async function decide(req, res, decision) {
  const { guildId, confessionId } = req.params;
  try {
    let warning = null;
    const sent = decision === 'approve' ? req.body?.warning : undefined;
    if (sent !== undefined && sent !== null) {
      const read = readWarning(sent);
      if (read.error) return res.status(400).json({ error: read.error });
      if (!(await isServerAdmin(req, guildId)) && await blockedWordIn(guildId, read.warning).catch(() => null)) {
        return res.status(400).json({ error: 'That warning has a word this server does not allow. Choose another one.' });
      }
      warning = read.warning;
    }
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) ?? null;
    const result = await decideConfession({ guild, guildId, confessionId, decision, warning });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ success: true });
  } catch (error) {
    logger.error(`[Dashboard] Error on confession ${decision}`, { error: error.message, guildId });
    res.status(500).json({ error: `Could not ${decision} the confession.` });
  }
}

router.post('/manage/:guildId/confessions/:confessionId/approve', (req, res) => decide(req, res, 'approve'));

// Reveal who sent a confession: server admins only, each reveal written to audit_logs first.
// The audit row names the admin and the confession, never the sender, so the sender still
// disappears with the 30-day retention.
router.post('/manage/:guildId/confessions/:confessionId/sender', async (req, res) => {
  try {
    const { guildId, confessionId } = req.params;
    if (!/^\d{1,20}$/.test(String(confessionId))) return res.status(400).json({ error: 'Unknown confession.' });
    if (!(await isServerAdmin(req, guildId))) {
      return res.status(403).json({ error: 'Only server admins can see who sent a confession.' });
    }
    if (!(await senderTableReady())) return res.status(410).json({ error: 'Senders are not recorded yet on this server.' });

    const [[row]] = await pool.execute(
      `SELECT c.id, c.confession_number, s.user_id
         FROM confessions c
         LEFT JOIN confession_senders s
           ON s.confession_id = c.id AND s.created_at > NOW() - INTERVAL ${SENDER_DAYS} DAY
        WHERE c.id = ? AND c.guild_id = ?`,
      [confessionId, guildId]
    );
    if (!row) return res.status(404).json({ error: 'That confession no longer exists.' });
    if (!row.user_id) return res.status(410).json({ error: `The sender is no longer kept (senders are kept for ${SENDER_DAYS} days).` });

    await pool.execute(
      `INSERT INTO audit_logs (guild_id, event_type, user_id, moderator_id, action, reason, metadata)
       VALUES (?, 'confession_sender_revealed', ?, ?, 'Confession sender revealed', ?, ?)`,
      [guildId, req.user.id, req.user.id, `Confession #${row.confession_number} sender viewed on the dashboard`,
       JSON.stringify({ confession_id: Number(row.id), confession_number: row.confession_number, via: 'dashboard' })]
    );

    const guild = req.guildObject || global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
    const member = guild ? await guild.members.fetch(row.user_id).catch(() => null) : null;
    const name = member ? `${member.displayName} (@${member.user.username})` : null;
    logger.info('[Dashboard] Confession sender revealed', { guildId, confessionId: Number(row.id), adminId: req.user.id });
    res.json({ sender: { id: String(row.user_id), name } });
  } catch (error) {
    logger.error('[Dashboard] Error revealing a confession sender', { error: error.message });
    res.status(500).json({ error: 'Could not look up the sender.' });
  }
});

router.post('/manage/:guildId/confessions/:confessionId/reject', (req, res) => decide(req, res, 'reject'));

export default router;
