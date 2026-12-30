import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { guildChannel } from '../../../utils/guild-channel.js';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { MIN_CLOSE_DAYS } from '../../../core/ticket-quiet.js';
import { MAX_ASK_HOURS } from '../../../core/ticket-ask-close.js';
import { CLOSED_TEXT_MAX, cleanOpenHours } from '../../../core/ticket-hours.js';

const router = express.Router();

// ── Input checks for create / update ────────────────────────────────────────────
// Lengths follow Discord (embed title 256, description 4096, button label 80) and the columns.
const TEXT_LIMITS = {
    panel_name: [100, 'Panel name'],
    embed_title: [256, 'Title'],
    embed_description: [4096, 'Description'],
    button_text: [80, 'Button text'],
    button_emoji: [100, 'Button emoji'],
    ticket_name_format: [100, 'Ticket channel name'],
    closed_name_format: [100, 'Closed ticket name'],
    claimed_name_format: [100, 'Claimed ticket name'],
};
// On/off settings of migration 514 (all off by default, which is how tickets worked before).
const NEW_FLAGS = ['confirm_close', 'claim_button', 'claim_locks_others', 'dm_transcript_on_close', 'close_on_member_leave'];
// Website application page (migration 533): its address and two switches, off by default.
const WEB_FLAGS = ['web_open', 'web_twitch_required'];
const WEB_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const MAX_EXTRA_ROLES = 25;
const MAX_PADDING = 10;
const MAX_OPEN_LIMIT = 50;
// Quiet tickets (migration 617, core/ticket-quiet.js): column -> [label, fewest days]. Empty is off.
const QUIET_DAYS = {
    remind_staff_days: ['Remind staff after', 1],
    close_quiet_days: ['Close quiet tickets after', MIN_CLOSE_DAYS],
};
const MAX_QUIET_DAYS = 365;
// Asking a member to close, and opening hours (migration 663; core/ticket-ask-close.js, core/ticket-hours.js).
const LATER_COLUMNS = [...Object.keys(QUIET_DAYS), 'ask_close_button', 'ask_close_hours', 'open_hours', 'closed_text', 'closed_action'];
const TEXT_KINDS = new Set([0, 5]);   // text and announcement channels
const CATEGORY = 4;

function guildFor(guildId) {
    return global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId) || null;
}
function flag(value) {
    return value === false || value === 0 || value === '0' || value === 'false' ? 0 : 1;
}
/** A switch that is off unless it was turned on (the new settings default to off). */
function onFlag(value) {
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on' ? 1 : 0;
}

/**
 * Check and tidy a panel body. With `partial` (PATCH) only the fields sent are checked; a required
 * field may not be cleared. Channels must be text channels of this server, the category a category
 * and the role one of its roles. Returns { data } or { error }.
 */
export function cleanPanel(guildId, body, partial) {
    const data = {};
    const sent = (k) => body[k] !== undefined;
    for (const [key, [max, label]] of Object.entries(TEXT_LIMITS)) {
        if (!sent(key)) continue;
        const value = body[key] == null ? '' : String(body[key]).trim();
        if (value.length > max) return { error: `${label} must be ${max} characters or fewer.` };
        data[key] = value || null;
    }
    if (sent('embed_color')) {
        const colour = String(body.embed_color || '').trim();
        if (colour && !/^#[0-9a-f]{6}$/i.test(colour)) return { error: 'Colour must be a hex value such as #5865F2.' };
        data.embed_color = colour || null;
    }
    if (sent('save_transcripts')) data.save_transcripts = flag(body.save_transcripts);
    if (sent('is_active')) data.is_active = flag(body.is_active);
    for (const key of NEW_FLAGS) if (sent(key)) data[key] = onFlag(body[key]);
    for (const key of WEB_FLAGS) if (sent(key)) data[key] = onFlag(body[key]);
    if (sent('web_slug')) {
        const slug = String(body.web_slug ?? '').trim().toLowerCase();
        if (slug && !WEB_SLUG_RE.test(slug)) return { error: 'Page address must be 3 to 40 lowercase letters, numbers and dashes, and cannot start or end with a dash.' };
        data.web_slug = slug || null;
    }
    if (sent('number_padding')) {
        const raw = body.number_padding == null ? '' : String(body.number_padding).trim();
        const n = raw === '' ? 0 : Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > MAX_PADDING) return { error: `Number padding must be a whole number from 0 to ${MAX_PADDING}.` };
        data.number_padding = n;
    }
    if (sent('max_open_per_user')) {
        // Empty (or 0) = no limit; the column's default, 1, is how tickets always worked.
        const raw = body.max_open_per_user == null ? '' : String(body.max_open_per_user).trim();
        const n = raw === '' ? 0 : Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > MAX_OPEN_LIMIT) return { error: `Open tickets per member must be a whole number from 1 to ${MAX_OPEN_LIMIT}, or empty for no limit.` };
        data.max_open_per_user = n === 0 ? null : n;
    }
    for (const [key, [label, min]] of Object.entries(QUIET_DAYS)) {
        if (!sent(key)) continue;
        const raw = body[key] == null ? '' : String(body[key]).trim();
        const n = raw === '' ? 0 : Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > MAX_QUIET_DAYS || (n > 0 && n < min)) {
            return { error: `${label} must be a whole number of days from ${min} to ${MAX_QUIET_DAYS}, or empty for off.` };
        }
        data[key] = n || null;
    }
    if (sent('ask_close_button')) data.ask_close_button = onFlag(body.ask_close_button);
    if (sent('ask_close_hours')) {
        const raw = body.ask_close_hours == null ? '' : String(body.ask_close_hours).trim();
        const n = raw === '' ? 0 : Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > MAX_ASK_HOURS) return { error: `Close without an answer after must be a whole number of hours from 1 to ${MAX_ASK_HOURS}, or empty to wait for one.` };
        data.ask_close_hours = n || null;
    }
    if (sent('open_hours')) {
        const hours = cleanOpenHours(body.open_hours);
        if (hours.error) return hours;
        data.open_hours = hours.value;
    }
    if (sent('closed_text')) {
        const text = String(body.closed_text ?? '').replace(/\r\n/g, '\n').trim();
        if (text.length > CLOSED_TEXT_MAX) return { error: `The text for closed hours must be ${CLOSED_TEXT_MAX} characters or fewer.` };
        data.closed_text = text || null;
    }
    if (sent('closed_action')) data.closed_action = body.closed_action === 'open' ? 'open' : null;

    const guild = guildFor(guildId);
    const ids = [
        ['panel_channel_id', 'Panel channel', (c) => TEXT_KINDS.has(c.type)],
        ['log_channel_id', 'Log channel', (c) => TEXT_KINDS.has(c.type)],
        ['alert_channel_id', 'Alert channel', (c) => TEXT_KINDS.has(c.type)],
        ['ticket_category_id', 'Ticket category', (c) => c.type === CATEGORY],
        ['closed_category_id', 'Closed category', (c) => c.type === CATEGORY],
    ];
    for (const [key, label, ok] of ids) {
        if (!sent(key)) continue;
        const id = body[key] == null ? '' : String(body[key]).trim();
        if (!id) { data[key] = null; continue; }
        if (!/^\d{17,20}$/.test(id)) return { error: `${label} is not valid.` };
        if (guild) {
            const channel = guild.channels.cache.get(id);
            if (!channel || !ok(channel)) return { error: `${label} is not a ${key.endsWith('category_id') ? 'category' : 'text channel'} in this server.` };
        }
        data[key] = id;
    }
    if (sent('support_role_id')) {
        const id = body.support_role_id == null ? '' : String(body.support_role_id).trim();
        if (id && !/^\d{17,20}$/.test(id)) return { error: 'Support role is not valid.' };
        if (id && guild && (!guild.roles.cache.has(id) || id === guildId)) return { error: 'Support role is not a role in this server.' };
        data.support_role_id = id || null;
    }
    if (sent('support_role_ids')) {
        // More staff roles (migration 514): an array of role ids (or "id, id"), stored as a JSON array.
        const list = Array.isArray(body.support_role_ids) ? body.support_role_ids
            : String(body.support_role_ids ?? '').split(/[\s,]+/);
        const roleIds = [];
        for (const item of list) {
            const id = String(item ?? '').trim();
            if (!/^\d{17,20}$/.test(id) || roleIds.includes(id)) continue;
            if (guild && (!guild.roles.cache.has(id) || id === guildId)) return { error: 'One of the extra staff roles is not a role in this server.' };
            roleIds.push(id);
        }
        if (roleIds.length > MAX_EXTRA_ROLES) return { error: `Choose at most ${MAX_EXTRA_ROLES} extra staff roles.` };
        data.support_role_ids = roleIds.length ? JSON.stringify(roleIds) : null;
    }

    for (const [key, label] of [['panel_name', 'Panel name'], ['ticket_category_id', 'Ticket category'], ['support_role_id', 'Support role']]) {
        if ((partial ? sent(key) : true) && !data[key]) return { error: `${label} is required.` };
    }
    return { data };
}

/** The columns of migrations 617 and 663 the table has: a panel must still save before they have run. */
async function laterColumns() {
    const [cols] = await pool.query('SHOW COLUMNS FROM ticket_panels');
    return cols.map((c) => c.Field).filter((name) => LATER_COLUMNS.includes(name));
}

/**
 * GET /manage/:guildId/ticket-panels - Get all ticket panels for a guild
 */
router.get('/:guildId/ticket-panels', async (req, res) => {
    try {
        const guildId = req.params.guildId;

        const [panels] = await pool.execute(
            'SELECT * FROM ticket_panels WHERE guild_id = ? ORDER BY created_at DESC',
            [guildId]
        );

        res.json({
            success: true,
            panels: panels
        });

    } catch (error) {
        logger.error('[Dashboard] Error fetching ticket panels:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch ticket panels'
        });
    }
});

/**
 * GET /manage/:guildId/ticket-panels/:panelId - Get single panel
 */
router.get('/:guildId/ticket-panels/:panelId', async (req, res) => {
    try {
        const { guildId, panelId } = req.params;

        const [panels] = await pool.execute(
            'SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ?',
            [panelId, guildId]
        );

        if (panels.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Panel not found'
            });
        }

        res.json({
            success: true,
            panel: panels[0]
        });

    } catch (error) {
        logger.error('[Dashboard] Error fetching ticket panel:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch ticket panel'
        });
    }
});

/**
 * POST /manage/:guildId/ticket-panels - Create new ticket panel
 */
router.post('/:guildId/ticket-panels', async (req, res) => {
    try {
        const guildId = req.params.guildId;
        const {
            panel_name,
            panel_channel_id,
            embed_title,
            embed_description,
            embed_color,
            button_text,
            button_emoji,
            ticket_category_id,
            support_role_id,
            ticket_name_format,
            save_transcripts,
            log_channel_id,
            max_open_per_user
        } = req.body;

        // Validate required fields
        if (!panel_name || !ticket_category_id || !support_role_id) {
            return res.status(400).json({
                success: false,
                error: 'Panel name, ticket category, and support role are required'
            });
        }
        const checked = cleanPanel(guildId, req.body, false);
        if (checked.error) return res.status(400).json({ success: false, error: checked.error });
        const d = checked.data;

        // Insert panel
        const later = await laterColumns();
        const [result] = await pool.execute(
            `INSERT INTO ticket_panels (
                guild_id, panel_name, panel_channel_id,
                embed_title, embed_description, embed_color,
                button_text, button_emoji,
                ticket_category_id, support_role_id, ticket_name_format,
                save_transcripts, log_channel_id, alert_channel_id, is_active,
                support_role_ids, closed_category_id, closed_name_format, claimed_name_format,
                confirm_close, claim_button, claim_locks_others, max_open_per_user,
                dm_transcript_on_close, close_on_member_leave, number_padding,
                web_slug, web_open, web_twitch_required${later.map((c) => `, ${c}`).join('')}
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${', ?'.repeat(later.length)})`,
            [
                guildId,
                d.panel_name,
                d.panel_channel_id || null,
                d.embed_title || 'Support Ticket',
                d.embed_description || 'Click the button below to create a support ticket. Our team will assist you shortly!',
                d.embed_color || '#a78bfa',
                d.button_text || 'Create Ticket',
                d.button_emoji || null,
                d.ticket_category_id,
                d.support_role_id,
                d.ticket_name_format || 'ticket-{username}',
                save_transcripts !== undefined ? d.save_transcripts : 1,
                d.log_channel_id || null,
                d.alert_channel_id || null,
                d.support_role_ids || null,
                d.closed_category_id || null,
                d.closed_name_format || null,
                d.claimed_name_format || null,
                d.confirm_close || 0,
                d.claim_button || 0,
                d.claim_locks_others || 0,
                // Not sent: one open ticket per member, as before. Sent empty: no limit.
                max_open_per_user !== undefined ? d.max_open_per_user : 1,
                d.dm_transcript_on_close || 0,
                d.close_on_member_leave || 0,
                d.number_padding || 0,
                d.web_slug || null,
                d.web_open || 0,
                d.web_twitch_required || 0,
                ...later.map((c) => d[c] ?? null)
            ]
        );

        logger.info(`[Dashboard] Ticket panel created: ${panel_name}`, {
            guildId,
            panelId: result.insertId,
            category: 'tickets'
        });

        res.json({
            success: true,
            message: 'Ticket panel created successfully',
            panel_id: result.insertId
        });

    } catch (error) {
        logger.error('[Dashboard] Error creating ticket panel:', error);

        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                error: /web_slug/.test(error.message || '')
                    ? 'That page address is taken. Choose another.'
                    : 'A panel with this name already exists'
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to create ticket panel'
        });
    }
});

/**
 * PATCH /manage/:guildId/ticket-panels/:panelId - Update ticket panel
 */
router.patch('/:guildId/ticket-panels/:panelId', async (req, res) => {
    try {
        const { guildId, panelId } = req.params;
        const checked = cleanPanel(guildId, req.body || {}, true);
        if (checked.error) return res.status(400).json({ success: false, error: checked.error });
        const updateData = checked.data;

        // Build dynamic UPDATE query
        const allowedFields = [
            'panel_name', 'panel_channel_id', 'embed_title', 'embed_description',
            'embed_color', 'button_text', 'button_emoji', 'ticket_category_id',
            'support_role_id', 'ticket_name_format', 'save_transcripts',
            'log_channel_id', 'alert_channel_id', 'is_active',
            'support_role_ids', 'closed_category_id', 'closed_name_format', 'claimed_name_format',
            'confirm_close', 'claim_button', 'claim_locks_others', 'max_open_per_user',
            'dm_transcript_on_close', 'close_on_member_leave', 'number_padding', ...await laterColumns(),
            'web_slug', 'web_open', 'web_twitch_required'
        ];

        const updates = [];
        const values = [];

        for (const field of allowedFields) {
            if (updateData[field] !== undefined) {
                updates.push(`${field} = ?`);
                values.push(updateData[field]);
            }
        }

        if (updates.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'No fields to update'
            });
        }

        values.push(panelId, guildId);

        await pool.execute(
            `UPDATE ticket_panels SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
             WHERE panel_id = ? AND guild_id = ?`,
            values
        );

        logger.info(`[Dashboard] Ticket panel updated: ${panelId}`, {
            guildId,
            category: 'tickets'
        });

        res.json({
            success: true,
            message: 'Ticket panel updated successfully'
        });

    } catch (error) {
        logger.error('[Dashboard] Error updating ticket panel:', error);

        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({
                success: false,
                error: /web_slug/.test(error.message || '')
                    ? 'That page address is taken. Choose another.'
                    : 'A panel with this name already exists'
            });
        }

        res.status(500).json({
            success: false,
            error: 'Failed to update ticket panel'
        });
    }
});

/**
 * DELETE /manage/:guildId/ticket-panels/:panelId - Delete ticket panel
 */
router.delete('/:guildId/ticket-panels/:panelId', async (req, res) => {
    try {
        const { guildId, panelId } = req.params;

        // Check if panel has active tickets
        const [activeTickets] = await pool.execute(
            "SELECT COUNT(*) as count FROM tickets WHERE panel_id = ? AND guild_id = ? AND status != 'closed'",
            [panelId, guildId]
        );

        if (activeTickets[0].count > 0) {
            return res.status(400).json({
                success: false,
                error: `Cannot delete panel with ${activeTickets[0].count} active ticket(s). Please close all tickets first.`
            });
        }

        // Get panel to delete message if exists
        const [panels] = await pool.execute(
            'SELECT panel_channel_id, panel_message_id FROM ticket_panels WHERE panel_id = ? AND guild_id = ?',
            [panelId, guildId]
        );

        if (panels.length > 0 && panels[0].panel_message_id && global.botManager) {
            const panel = panels[0];
            try {
                const channel = await guildChannel(guildFor(guildId), panel.panel_channel_id);
                await channel?.messages.delete(panel.panel_message_id).catch(() => {});
            } catch (err) {
                logger.warn('[Dashboard] Could not delete panel message:', err);
            }
        }

        // Delete panel
        await pool.execute(
            'DELETE FROM ticket_panels WHERE panel_id = ? AND guild_id = ?',
            [panelId, guildId]
        );

        logger.info(`[Dashboard] Ticket panel deleted: ${panelId}`, {
            guildId,
            category: 'tickets'
        });

        res.json({
            success: true,
            message: 'Ticket panel deleted successfully'
        });

    } catch (error) {
        logger.error('[Dashboard] Error deleting ticket panel:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete ticket panel'
        });
    }
});

/**
 * POST /manage/:guildId/ticket-panels/:panelId/deploy - Deploy panel to channel
 */
router.post('/:guildId/ticket-panels/:panelId/deploy', async (req, res) => {
    try {
        const { guildId, panelId } = req.params;

        // Get panel config
        const [panels] = await pool.execute(
            'SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ?',
            [panelId, guildId]
        );

        if (panels.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'Panel not found'
            });
        }

        const panel = panels[0];

        if (!panel.panel_channel_id) {
            return res.status(400).json({
                success: false,
                error: 'Panel channel is not configured'
            });
        }

        const guild = guildFor(guildId);
        if (!guild) {
            return res.status(500).json({
                success: false,
                error: 'Bot client not available'
            });
        }

        const channel = await guildChannel(guild, panel.panel_channel_id);
        if (!channel || !channel.isTextBased()) {
            return res.status(400).json({
                success: false,
                error: 'The panel\'s channel is not on this server, or the bot cannot see it. Choose another one.'
            });
        }

        // Delete old panel message if exists
        if (panel.panel_message_id) {
            try {
                await channel.messages.delete(panel.panel_message_id).catch(() => {});
            } catch (err) {
                logger.warn('[Dashboard] Could not delete old panel message:', err);
            }
        }

        // Create embed
        const embed = new EmbedBuilder()
            .setColor(panel.embed_color || '#a78bfa')
            .setTitle(panel.embed_title || 'Support Ticket')
            .setDescription(panel.embed_description || 'Click the button below to create a support ticket. Our team will assist you shortly!')
            .setTimestamp();

        // Create button
        const button = new ButtonBuilder()
            .setCustomId(`ticket_create_panel_${panelId}`)
            .setLabel(panel.button_text || 'Create Ticket')
            .setStyle(ButtonStyle.Primary);

        if (panel.button_emoji) {
            button.setEmoji(panel.button_emoji);
        }

        const row = new ActionRowBuilder().addComponents(button);

        // Send message
        const message = await channel.send({
            embeds: [embed],
            components: [row]
        });

        // Update panel with message ID
        await pool.execute(
            'UPDATE ticket_panels SET panel_message_id = ? WHERE panel_id = ?',
            [message.id, panelId]
        );

        logger.info(`[Dashboard] Ticket panel deployed: ${panel.panel_name}`, {
            guildId,
            panelId,
            channelId: channel.id,
            messageId: message.id,
            category: 'tickets'
        });

        res.json({
            success: true,
            message: 'Ticket panel deployed successfully',
            message_id: message.id,
            channel_id: channel.id
        });

    } catch (error) {
        logger.error('[Dashboard] Error deploying ticket panel:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to deploy ticket panel'
        });
    }
});

export default router;
