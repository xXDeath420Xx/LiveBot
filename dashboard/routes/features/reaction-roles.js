import express from 'express';
import pool from '../../../utils/db.js';
import { ensureAuth, ensureGuildPerms } from '../api.js';
import logger from '../../../utils/logger.js';
import { guildChannel } from '../../../utils/guild-channel.js';
import { preparePanelSave, isPanelColumnsUnknown } from '../../../core/reaction-role-embed.js';
import { postStoredPanel } from '../../../core/reaction-role-manager.js';
import { scheduleOnboardingSync } from '../../../core/onboarding-sync.js';
import { refuseNewRewards } from '../../../core/reward-roles.js';
import { refusePanel } from '../../services/given-roles.js';

const router = express.Router();

// Panels shown in Discord Onboarding follow every change made here too (core/onboarding-sync.js).
router.use((req, res, next) => {
    const guildId = (String(req.originalUrl).match(/\/(\d{15,25})\/reaction-roles/) || [])[1];
    if (req.method !== 'GET' && guildId) res.on('finish', () => { if (res.statusCode < 400) scheduleOnboardingSync(guildId); });
    next();
});

// POST /api/guilds/:guildId/reaction-roles - Create new reaction role panel
router.post('/:guildId/reaction-roles', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const {
      channel_id,
      message_id,
      panel_name,
      description,
      embed_color,
      thumbnail_url,
      image_url,
      panel_mode,
      interaction_type,
      max_selections,
      placeholder_text,
      roles
    } = req.body;

    // Validate required fields
    if (!channel_id) {
      return res.status(400).json({ error: 'Channel ID is required' });
    }

    const guild = global.botManager?.getClientForGuild?.(req.guildId)?.guilds.cache.get(req.guildId);
    if (!(await guildChannel(guild, channel_id))) {
      return res.status(400).json({ error: 'That channel is not in this server.' });
    }

    if (!panel_name) {
      return res.status(400).json({ error: 'Panel name is required' });
    }

    // Validate roles array
    if (!roles || !Array.isArray(roles) || roles.length === 0) {
      return res.status(400).json({ error: 'Roles must be a non-empty array' });
    }

    // Validate individual role entries
    for (const role of roles) {
      if (!role.role_id || !role.emoji_id) {
        return res.status(400).json({ error: 'Each role must have a role_id and emoji_id' });
      }
    }

    // Members take these roles themselves: only ones this person could give by hand (core/reward-roles.js)
    const no = await refuseNewRewards(guild || null, req.user.id, { panel: roles.map((role) => role.role_id) });
    if (no) return res.status(400).json({ error: no });

    // Validate panel_mode
    const validModes = ['normal', 'unique'];
    const mode = panel_mode || 'normal';
    if (!validModes.includes(mode)) {
      return res.status(400).json({ error: 'Invalid panel_mode. Must be "normal" or "unique"' });
    }

    // Validate interaction_type
    const validTypes = ['button', 'select_menu', 'reaction'];
    const type = interaction_type || 'button';
    if (!validTypes.includes(type)) {
      return res.status(400).json({ error: 'Invalid interaction_type. Must be "button", "select_menu", or "reaction"' });
    }

    // Check if panel already exists for this message
    if (message_id) {
      const [existing] = await pool.execute(
        'SELECT * FROM reaction_role_panels WHERE guild_id = ? AND message_id = ?',
        [req.guildId, message_id]
      );

      if (existing.length > 0) {
        return res.status(400).json({ error: 'Reaction role panel already exists for this message' });
      }
    }

    // Links are http(s) only (anything else is saved empty). Author, title link, footer, "list the
    // roles" (migration 515): written only when set, and only into columns this database has.
    const { images, embed: embedExtras, ignored, unsupported } = await preparePanelSave(pool, req.body, { create: true });
    if (unsupported.length) logger.warn(`[ReactionRoles] Migration 515 not applied; not saved: ${unsupported.join(', ')}`, { guildId: req.guildId });
    const extraCols = Object.keys(embedExtras);

    // Insert new panel
    const [result] = await pool.execute(
      `INSERT INTO reaction_role_panels (
        guild_id, channel_id, message_id, panel_name, description, embed_color, thumbnail_url, image_url, panel_mode, interaction_type, max_selections, placeholder_text${extraCols.map(c => `, ${c}`).join('')}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${extraCols.map(() => ', ?').join('')})`,
      [
        req.guildId,
        channel_id,
        message_id || null,   // NULL = not posted; 'PENDING' collided on the UNIQUE message_id
        panel_name,
        description || null,
        embed_color || '#a78bfa',
        images.thumbnail_url ?? null,
        images.image_url ?? null,
        mode,
        type,
        max_selections || 1,
        placeholder_text || 'Choose your roles',
        ...extraCols.map(c => embedExtras[c])
      ]
    );

    const panelId = result.insertId;

    // Insert role mappings
    const roleValues = roles.map(role => [
      panelId,
      role.role_id,
      role.emoji_id,
      role.description || null
    ]);

    await pool.query(
      `INSERT INTO reaction_role_mappings (panel_id, role_id, emoji_id, description) VALUES ?`,
      [roleValues]
    );

    // Fetch and return created panel with roles
    const [created] = await pool.execute(
      'SELECT * FROM reaction_role_panels WHERE id = ?',
      [panelId]
    );

    const [createdRoles] = await pool.execute(
      'SELECT * FROM reaction_role_mappings WHERE panel_id = ?',
      [panelId]
    );

    res.status(201).json({
      success: true,
      message: 'Reaction role panel created',
      panel: {
        ...created[0],
        roles: createdRoles
      },
      ...(ignored.length ? { ignored, unsupported } : {})
    });
  } catch (error) {
    if (isPanelColumnsUnknown(error)) return res.status(503).json({ error: error.message, retryable: true });
    logger.error('[ReactionRoles] Create reaction role panel error', { error: error.message });
    res.status(500).json({ error: 'Failed to create reaction role panel' });
  }
});

// PATCH /api/guilds/:guildId/reaction-roles/:panelId - Update reaction role panel
router.patch('/:guildId/reaction-roles/:panelId', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const { panelId } = req.params;

    // Verify panel exists and belongs to guild
    const [existing] = await pool.execute(
      'SELECT * FROM reaction_role_panels WHERE id = ? AND guild_id = ?',
      [panelId, req.guildId]
    );

    if (existing.length === 0) {
      return res.status(404).json({ error: 'Reaction role panel not found' });
    }

    const {
      panel_name,
      description,
      embed_color,
      thumbnail_url,
      image_url,
      panel_mode,
      interaction_type,
      max_selections,
      placeholder_text,
      message_id,
      roles
    } = req.body;

    // On another message other people see the panel, so then all its roles are asked about as if they were new.
    const moving = message_id !== undefined && String(message_id ?? '') !== String(existing[0].message_id ?? '');
    const [held] = moving || Array.isArray(roles) ? await pool.execute('SELECT role_id, min_level FROM reaction_role_mappings WHERE panel_id = ?', [panelId]) : [[]];
    const no = await refuseNewRewards(req.guildObject, req.user.id,
      { panel: (Array.isArray(roles) ? roles : held).map((role) => role?.role_id) }, { panel: held.map((role) => role.role_id) }, { anew: moving });
    if (no) return res.status(400).json({ error: no });

    // Build dynamic update query for panel
    const updates = [];
    const values = [];

    if (panel_name !== undefined) {
      updates.push('panel_name = ?');
      values.push(panel_name);
    }
    if (description !== undefined) {
      updates.push('description = ?');
      values.push(description);
    }
    if (embed_color !== undefined) {
      updates.push('embed_color = ?');
      values.push(embed_color);
    }
    // Links are http(s) only; anything else is saved empty and reported in `ignored`.
    const { images, embed: embedWritable, ignored, unsupported } = await preparePanelSave(pool, req.body);
    if (unsupported.length) logger.warn(`[ReactionRoles] Migration 515 not applied; not saved: ${unsupported.join(', ')}`, { guildId: req.guildId, panelId });
    if (thumbnail_url !== undefined) {
      updates.push('thumbnail_url = ?');
      values.push(images.thumbnail_url);
    }
    if (image_url !== undefined) {
      updates.push('image_url = ?');
      values.push(images.image_url);
    }
    if (panel_mode !== undefined) {
      const validModes = ['normal', 'unique'];
      if (!validModes.includes(panel_mode)) {
        return res.status(400).json({ error: 'Invalid panel_mode. Must be "normal" or "unique"' });
      }
      updates.push('panel_mode = ?');
      values.push(panel_mode);
    }
    if (interaction_type !== undefined) {
      const validTypes = ['button', 'select_menu', 'reaction'];
      if (!validTypes.includes(interaction_type)) {
        return res.status(400).json({ error: 'Invalid interaction_type. Must be "button", "select_menu", or "reaction"' });
      }
      updates.push('interaction_type = ?');
      values.push(interaction_type);
    }
    if (max_selections !== undefined) {
      updates.push('max_selections = ?');
      values.push(max_selections);
    }
    if (placeholder_text !== undefined) {
      updates.push('placeholder_text = ?');
      values.push(placeholder_text);
    }
    if (message_id !== undefined) {
      updates.push('message_id = ?');
      values.push(message_id);
    }
    // Author, title link, footer, "list the roles" (migration 515): only the keys sent, checked the
    // same way as the dashboard's own save, and only into columns this database has.
    for (const [col, val] of Object.entries(embedWritable)) {
      updates.push(`${col} = ?`);
      values.push(val);
    }

    if (updates.length > 0) {
      values.push(panelId, req.guildId);
      await pool.execute(
        `UPDATE reaction_role_panels SET ${updates.join(', ')} WHERE id = ? AND guild_id = ?`,
        values
      );
    }

    // Update roles if provided
    if (roles && Array.isArray(roles)) {
      // Delete existing roles for this panel
      await pool.execute(
        'DELETE FROM reaction_role_mappings WHERE panel_id = ?',
        [panelId]
      );

      // Insert new roles
      if (roles.length > 0) {
        const levels = new Map(held.map((role) => [String(role.role_id), role.min_level]));   // the level a role needs is not sent here: it stays
        const roleValues = roles.map(role => [
          panelId,
          role.role_id,
          role.emoji_id,
          role.description || null,
          levels.get(String(role.role_id)) ?? null
        ]);

        await pool.query(
          `INSERT INTO reaction_role_mappings (panel_id, role_id, emoji_id, description, min_level) VALUES ?`,
          [roleValues]
        );
      }
    }

    // Fetch and return updated panel with roles
    const [updated] = await pool.execute(
      'SELECT * FROM reaction_role_panels WHERE id = ?',
      [panelId]
    );

    const [updatedRoles] = await pool.execute(
      'SELECT * FROM reaction_role_mappings WHERE panel_id = ?',
      [panelId]
    );

    res.json({
      success: true,
      message: 'Reaction role panel updated',
      panel: {
        ...updated[0],
        roles: updatedRoles
      },
      ...(ignored.length ? { ignored, unsupported } : {})
    });
  } catch (error) {
    if (isPanelColumnsUnknown(error)) return res.status(503).json({ error: error.message, retryable: true });
    logger.error('[ReactionRoles] Update reaction role panel error', { error: error.message });
    res.status(500).json({ error: 'Failed to update reaction role panel' });
  }
});

// POST /api/guilds/:guildId/reaction-roles/:panelId/post - Post panel to Discord
//
// Posts the EXISTING row (postStoredPanel → postPanelMessage). It used to call createReactionPanel,
// which inserted a duplicate row holding the message id; the UPDATE of this row then hit the UNIQUE
// message_id and failed with a 500, leaving the live message tied to the duplicate.
router.post('/:guildId/reaction-roles/:panelId/post', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const { panelId } = req.params;
    const no = await refusePanel(req, panelId);
    if (no) return res.status(400).json({ error: no });

    // Get bot client for this guild
    if (!global.botManager) {
      return res.status(503).json({ error: 'Bot manager not available' });
    }

    const botClient = global.botManager.getClientForGuild(req.guildId);
    if (!botClient) {
      return res.status(503).json({ error: 'Bot client not available for this guild' });
    }

    const result = await postStoredPanel({ guildId: req.guildId, panelId, botClient });
    if (!result.ok) return res.status(result.status).json({ error: result.error });

    res.json({
      success: true,
      message: 'Reaction role panel posted to Discord',
      panel: {
        ...result.panel,
        roles: result.mappings
      },
      messageId: result.message.id
    });
  } catch (error) {
    logger.error('[ReactionRoles] Post reaction role panel error', { error: error.message });
    res.status(500).json({
      error: 'Failed to post reaction role panel',
      details: error.message
    });
  }
});

// DELETE /api/guilds/:guildId/reaction-roles/:panelId - Delete reaction role panel
router.delete('/:guildId/reaction-roles/:panelId', ensureAuth, ensureGuildPerms, async (req, res) => {
  try {
    const { panelId } = req.params;

    // Verify panel exists and belongs to guild
    const [existing] = await pool.execute(
      'SELECT * FROM reaction_role_panels WHERE id = ? AND guild_id = ?',
      [panelId, req.guildId]
    );

    if (existing.length === 0) {
      return res.status(404).json({ error: 'Reaction role panel not found' });
    }

    // Delete associated roles first (if not handled by CASCADE)
    await pool.execute(
      'DELETE FROM reaction_role_mappings WHERE panel_id = ?',
      [panelId]
    );

    // Delete panel
    await pool.execute(
      'DELETE FROM reaction_role_panels WHERE id = ? AND guild_id = ?',
      [panelId, req.guildId]
    );

    res.json({
      success: true,
      message: 'Reaction role panel deleted'
    });
  } catch (error) {
    logger.error('[ReactionRoles] Delete reaction role panel error', { error: error.message });
    res.status(500).json({ error: 'Failed to delete reaction role panel' });
  }
});

export default router;
