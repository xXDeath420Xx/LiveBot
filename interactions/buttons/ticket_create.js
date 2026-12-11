import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    PermissionsBitField,
    OverwriteType
} from 'discord.js';
import pool from '../../utils/db.js';
import { nextTicketNumber } from '../../core/ticket-number.js';
import { rememberTicketChannel } from '../../core/ticket-activity.js';
import { markTicketChannelGone } from '../../core/ticket-manager.js';
import {
    flagOn, maxOpenFor, openTicketBlock, panelStaffRoleIds, splitExistingRoles, ticketButtonId, ticketChannelNameFor,
} from '../../core/ticket-rules.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { buildFormModal, MODAL_FIELD_LIMIT } from '../../core/form-questions.js';
import { loadForm, openSession, renderStep } from '../../core/form-flow.js';
import { answerEmbeds } from '../../core/ticket-answers.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';

const UNKNOWN_CHANNEL = 10003;

/** Is this ticket channel gone from the server? Only Discord's "Unknown Channel" counts; any other error does not. */
async function ticketChannelGone(guild, channelId) {
    if (!guild?.channels) return false;
    if (guild.channels.cache?.has?.(channelId)) return false;
    try {
        return !(await guild.channels.fetch(channelId));
    } catch (err) {
        return err?.code === UNKNOWN_CHANNEL;
    }
}

/**
 * Why this member may not open another ticket (their open tickets are at the panel's max_open_per_user;
 * no panel = one, as always), or null. Counts open tickets from every panel of the server, as before.
 * A counted ticket whose channel no longer exists (deleted while the bot was offline, say) is closed and
 * not counted: channelDelete normally does that, this is the fallback so nobody is locked out.
 * @param {Guild} guild
 * @param {object|null} config  the ticket_panels row (active panel) or null / the ticket_config row
 * @param {{ db?: { execute: Function }, isGone?: (guild, channelId) => Promise<boolean>, markGone?: Function }} [deps]
 */
export async function openTicketLimitMessage(guild, userId, config, { db = pool, isGone = ticketChannelGone, markGone = markTicketChannelGone } = {}) {
    const limit = maxOpenFor(config);
    if (limit === null) return null;
    const [existingTickets] = await db.execute(
        "SELECT channel_id FROM tickets WHERE guild_id = ? AND user_id = ? AND status != 'closed' ORDER BY id",
        [guild.id, userId]
    );
    if (!openTicketBlock(limit, existingTickets)) return null;
    const live = [];
    for (const t of existingTickets) {
        if (await isGone(guild, t.channel_id)) {
            logger.info(`[ticket] open ticket in a deleted channel ${t.channel_id} closed while checking the limit`, { guildId: guild.id, category: 'tickets' });
            await markGone(t.channel_id, db);
        } else {
            live.push(t);
        }
    }
    return openTicketBlock(limit, live);
}

/**
 * Overwrites for a new ticket channel. Every id gets an explicit type, so discord.js never has to find it in
 * its cache (it throws for an id it cannot resolve). Roles the server no longer has are left out and logged:
 * one deleted role must not stop the whole panel from opening tickets.
 */
export async function ticketChannelOverwrites(guild, { openerId, staffRoleIds, extraViewerId }) {
    const OPEN = [
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.SendMessages,
        PermissionsBitField.Flags.ReadMessageHistory
    ];
    const overwrites = [
        { id: guild.id, type: OverwriteType.Role, deny: [PermissionsBitField.Flags.ViewChannel] },
        { id: openerId, type: OverwriteType.Member, allow: OPEN },
    ];
    const { kept, dropped } = splitExistingRoles(staffRoleIds, guild);
    if (dropped.length) {
        logger.warn(`[ticket] support role(s) no longer in the server, left out of the ticket: ${dropped.join(', ')}`, { guildId: guild.id, category: 'tickets' });
    }
    for (const id of kept) overwrites.push({ id, type: OverwriteType.Role, allow: OPEN });
    if (extraViewerId) {
        // Usually a member (the server owner on application panels); a role id works too.
        if (guild.roles?.cache?.has?.(extraViewerId)) {
            overwrites.push({ id: extraViewerId, type: OverwriteType.Role, allow: OPEN });
        } else {
            const member = guild.members?.cache?.get?.(extraViewerId)
                || await guild.members?.fetch?.(extraViewerId).catch(() => null);
            if (member) overwrites.push({ id: extraViewerId, type: OverwriteType.Member, allow: OPEN });
            else logger.warn(`[ticket] extra viewer ${extraViewerId} is not in the server, left out of the ticket`, { guildId: guild.id, category: 'tickets' });
        }
    }
    return { overwrites, staffRoleIds: kept };
}

/**
 * Handle ticket creation button clicks
 * @param {ButtonInteraction} interaction
 */
export async function handleTicketCreate(interaction) {
    try {
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;

        // Extract panel_id from custom ID (format: ticket_create_panel_{panel_id})
        const customId = interaction.customId;
        let panelId = null;
        let panel = null;
        if (customId.startsWith('ticket_create_panel_')) {
            panelId = customId.split('_')[3];
            const [prows] = await pool.execute(
                "SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ?",
                [panelId, guildId]
            );
            panel = prows[0] || null;
        }

        // Check if user already has an open ticket (or as many as the panel allows). An inactive panel
        // opens tickets with the one-panel setup, so its limit does not apply.
        const blocked = await openTicketLimitMessage(interaction.guild, userId, panel && Number(panel.is_active) === 1 ? panel : null);
        if (blocked) {
            await interaction.reply({
                content: blocked,
                ephemeral: true
            });
            return;
        }

        if (panel) {
            // If this panel has an attached form, open it as a modal — and thread the
            // panelId into the modal customId so the ticket uses THIS panel's config
            // (category, support role, extra viewer), not the guild-wide fallback.
            const panelFormId = panel.form_id;
            if (panelFormId) {
                // More questions than a pop-up holds (5): ask them one at a time, like a form panel, and open this
                // panel's ticket on Submit (interactions/buttons/form_flow.js submitTicketApplication). Before,
                // questions 6 and on were never asked.
                const loaded = await loadForm(guildId, panelFormId);
                if (loaded && loaded.questions.length > MODAL_FIELD_LIMIT) {
                    const session = await openSession(guildId, panelFormId, userId, panel.panel_id);
                    await interaction.reply({ ...renderStep({ ...loaded, session, guildId }), ephemeral: true });
                    return;
                }
                const [questions] = await pool.execute(
                    `SELECT * FROM ticket_form_questions WHERE form_id = ?
                      ORDER BY question_order ASC, question_id ASC LIMIT ${MODAL_FIELD_LIMIT}`,
                    [panelFormId]
                );
                if (questions.length > 0) {
                    await interaction.showModal(
                        buildFormModal(questions, `ticket_form_submit_${panelFormId}_${panelId}`, 'Application'));
                    return;
                }
            }
        } else if (customId.startsWith('ticket_create_form_')) {
            const formId = customId.split('_')[3];

            // Get form questions
            const [questions] = await pool.execute(
                `SELECT * FROM ticket_form_questions WHERE form_id = ?
                  ORDER BY question_order ASC, question_id ASC LIMIT ${MODAL_FIELD_LIMIT}`,
                [formId]
            );

            if (questions.length === 0) {
                // No questions, create ticket directly
                await createTicket(interaction, null, formId, panelId);
                return;
            }

            await interaction.showModal(
                buildFormModal(questions, `ticket_form_submit_${formId}_${panelId || ''}`, 'Create Ticket'));
            return;
        }

        // Standard ticket creation (no form)
        await createTicket(interaction, null, null, panelId);

    } catch (error) {
        logger.error('[Ticket Create Button Error]', error);
        await interaction.reply({
            content: 'An error occurred while creating your ticket. Please try again later.',
            ephemeral: true
        }).catch(() => {});
    }
}

/**
 * Create a ticket channel
 * @param {Interaction} interaction
 * @param {string|null} formResponses - JSON string of form responses
 * @param {number|null} formId - Form ID if using a form
 * @param {number|null} panelId - Panel ID for panel-specific settings
 */
export async function createTicket(interaction, formResponses = null, formId = null, panelId = null) {
    try {
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;
        let config = null;

        // Try to get panel-specific config first (new system)
        if (panelId) {
            const [panels] = await pool.execute(
                "SELECT * FROM ticket_panels WHERE panel_id = ? AND guild_id = ? AND is_active = 1",
                [panelId, guildId]
            );
            if (panels.length > 0) {
                config = panels[0];
                config.category_id = config.ticket_category_id; // Map to expected field name
            }
        }

        // Fallback to old ticket_config system
        if (!config) {
            const [configs] = await pool.execute(
                "SELECT * FROM ticket_config WHERE guild_id = ?",
                [guildId]
            );

            if (configs.length === 0) {
                await interaction.reply({
                    content: 'The ticket system has not been configured on this server yet.',
                    ephemeral: true
                });
                return;
            }

            config = configs[0];
        }

        // A form's modal opens before the ticket does: check the open-ticket limit again on submit.
        if (formResponses) {
            const blocked = await openTicketLimitMessage(interaction.guild, userId, config.panel_id ? config : null);
            if (blocked) {
                const payload = { content: blocked, ephemeral: true };
                if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
                else await interaction.reply(payload);
                return;
            }
        }

        // Defer reply if not already deferred
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferReply({ ephemeral: true });
        }

        // The server's next ticket number (core/ticket-number.js): stored on the ticket and shown everywhere,
        // never reused. It used to be the server's ticket count + 1, which repeats after deletions (H-661).
        const ticketNumber = await nextTicketNumber(guildId);

        // Generate channel name using format from panel (or default), {number} padded to number_padding
        const channelName = ticketChannelNameFor(config, {
            state: 'open',
            username: interaction.user.username,
            userId,
            number: ticketNumber,
        });

        // Create ticket channel: @everyone denied, the opener, every support role of the panel
        // (support_role_id plus support_role_ids, migration 514; none configured = no role overwrite, as
        // before; roles since deleted left out), and the extra viewer (e.g. the server owner for
        // application-style panels; with support_role_id NULL the ticket is opener + this-user-only).
        const { overwrites: permissionOverwrites, staffRoleIds } = await ticketChannelOverwrites(interaction.guild, {
            openerId: userId,
            staffRoleIds: panelStaffRoleIds(config),
            extraViewerId: config.extra_viewer_id || null,
        });

        const channel = await interaction.guild.channels.create({
            name: channelName,
            type: 0, // Text channel
            parent: config.category_id,
            permissionOverwrites: permissionOverwrites
        });

        // Insert ticket into database
        const [result] = await pool.execute(
            "INSERT INTO tickets (guild_id, ticket_number, panel_id, user_id, channel_id, status, form_id, form_responses) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
            [guildId, ticketNumber, panelId, userId, channel.id, formId, formResponses]
        );

        const ticketId = result.insertId;
        // Count the opener's first messages towards "Waiting on staff" straight away (core/ticket-activity.js).
        rememberTicketChannel(channel.id, ticketId, userId);

        // Create welcome embed
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`Ticket #${ticketNumber}`)
            .setDescription(`Welcome ${interaction.user}! A support staff member will be with you shortly.\n\nPlease describe your issue in detail.`)
            .setTimestamp();

        // Form answers, every one in full: one field per question, continuing into more embeds when they do not
        // fit (core/ticket-answers.js). One "Form Responses" field made Discord refuse the message past 1024.
        let embeds = [embed];
        if (formResponses) {
            const responses = JSON.parse(formResponses);
            embeds = answerEmbeds(embed, responses, () => new EmbedBuilder().setColor(themeColor(interaction.guildId, 'primary')));
        }

        // Create close button (and Claim, when the panel has claim_button on)
        const row = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setCustomId(`ticket_close_${ticketId}`)
                    .setLabel('Close Ticket')
                    .setStyle(ButtonStyle.Danger)
                    .setEmoji('🔒')
            );
        if (flagOn(config.claim_button)) {
            row.addComponents(
                new ButtonBuilder()
                    .setCustomId(ticketButtonId('claim', ticketId))
                    .setLabel('Claim')
                    .setStyle(ButtonStyle.Success)
                    .setEmoji('🙋')
            );
        }

        // Build content with optional support role / extra-viewer ping
        let messageContent = `${interaction.user}`;
        if (staffRoleIds.length) {
            messageContent += ` - ${staffRoleIds.map((id) => `<@&${id}>`).join(' ')}`;
        } else if (config.extra_viewer_id) {
            messageContent += ` - <@${config.extra_viewer_id}>`;
        }

        await channel.send({
            content: messageContent,
            embeds,
            components: [row]
        });

        // Reply to user
        const replyMessage = interaction.replied || interaction.deferred
            ? await interaction.editReply({ content: `Your ticket has been created: ${channel}` })
            : await interaction.reply({ content: `Your ticket has been created: ${channel}`, ephemeral: true });

        logger.info(`Ticket #${ticketNumber} (id ${ticketId}) created by ${interaction.user.tag}`, { guildId, category: 'tickets' });

        void logFeatureEvent(() => (interaction.guild), 'tickets.opened', () => ({
            title: '🎫 Ticket Opened',
            fields: [
                ['Opened By', userLabel(interaction.user)], ['Ticket', `<#${channel.id}> (#${ticketNumber})`],
                ['Panel', config.panel_name || 'Default'], ['Form', formResponses ? 'Answered' : null],
            ],
            url: `https://discord.com/channels/${guildId}/${channel.id}`,
            avoidChannelIds: [config.alert_channel_id],
        }));

        // "New Ticket Opened" to the panel's alert channel (ticket_panels or, for the default panel, ticket_config).
        await sendTicketAlert({ guild: interaction.guild, config, user: interaction.user, channelId: channel.id, channelName, ticketNumber });

    } catch (error) {
        logger.error('[Create Ticket Error]', error);
        const errorMsg = { content: 'An error occurred while creating your ticket.', ephemeral: true };

        if (interaction.deferred || interaction.replied) {
            await interaction.editReply(errorMsg).catch(() => {});
        } else {
            await interaction.reply(errorMsg).catch(() => {});
        }
    }
}

/**
 * Post "New Ticket Opened" with a Join Ticket link to config.alert_channel_id (H-714). Set on the Tickets page
 * (each panel, and the default panel) or with /support ticket setup alert-channel. Never throws.
 * @returns {Promise<boolean>} whether the alert was posted
 */
export async function sendTicketAlert({ guild, config, user, channelId, channelName, ticketNumber }) {
    if (!config?.alert_channel_id || !guild) return false;
    try {
        const alertChannel = await guild.channels.fetch(config.alert_channel_id).catch(() => null);
        if (!alertChannel?.send) {
            logger.warn('[Ticket Alert] Alert channel not found', { guildId: guild.id, channelId: config.alert_channel_id });
            return false;
        }
        const alertEmbed = new EmbedBuilder()
            .setColor(themeColor(guild.id, 'success'))
            .setTitle('🎫 New Ticket Opened')
            .setDescription(`**${channelName}** (ticket #${ticketNumber}) has been opened.`)
            .addFields(
                { name: '📨 Opened By', value: `${user}`, inline: true },
                { name: '📋 Panel', value: config.panel_name || 'Default', inline: true },
                { name: '📌 Channel', value: `<#${channelId}>`, inline: true }
            )
            .setFooter({ text: `Ticket #${ticketNumber}` })
            .setTimestamp();

        const joinRow = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setStyle(ButtonStyle.Link)
                    .setLabel('Join Ticket')
                    .setEmoji('➕')
                    .setURL(`https://discord.com/channels/${guild.id}/${channelId}`)
            );

        await alertChannel.send({ embeds: [alertEmbed], components: [joinRow] });
        return true;
    } catch (alertErr) {
        logger.warn('[Ticket Alert] Failed to send alert', { error: alertErr.message, guildId: guild.id });
        return false;
    }
}

export default handleTicketCreate;
