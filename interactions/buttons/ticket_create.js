import {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    PermissionsBitField,
    OverwriteType,
    ChannelType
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
import { giveBack, messagesOf } from '../../core/long-text.js';
import { closedNotice } from '../../core/ticket-hours.js';
import { postLimit, postUploads } from '../../core/form-files.js';
import { logFeatureEvent, userLabel } from '../../core/feature-log.js';
import { pingsIn } from '../../core/ping-rules.js';
import { onlyOnce } from '../../core/only-once.js';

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

        // Outside the panel's opening hours (after the check above: whoever has an open ticket can write there).
        const closed = panel && Number(panel.is_active) === 1 ? await closedNotice(panel) : null;
        if (closed?.refuse) {
            await interaction.reply({ content: closed.text, ephemeral: true, allowedMentions: { parse: [] } });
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
                    await interaction.reply({ ...renderStep({ ...loaded, session, guild: interaction.guild }), ephemeral: true });
                    return;
                }
                const questions = loaded?.questions ?? [];
                if (questions.length > 0) {
                    await interaction.showModal(
                        buildFormModal(questions, `ticket_form_submit_${panelFormId}_${panelId}`, 'Application'));
                    return;
                }
            }
        } else if (customId.startsWith('ticket_create_form_')) {
            const formId = customId.split('_')[3];

            const questions = (await loadForm(guildId, formId))?.questions.slice(0, MODAL_FIELD_LIMIT) ?? [];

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

/** The category a new ticket goes into, or null when it cannot go there: deleted, or full (Discord allows 50 channels in one). */
export function openCategory(guild, categoryId) {
    const category = categoryId ? guild.channels.cache.get(String(categoryId)) : null;
    return category?.type === ChannelType.GuildCategory && category.children.cache.size < 50 ? category.id : null;
}

/**
 * Create a ticket channel
 * @param {Interaction} interaction
 * @param {string|null} formResponses - JSON string of form responses
 * @param {number|null} formId - Form ID if using a form
 * @param {number|null} panelId - Panel ID for panel-specific settings
 * @param {Array<{ question: string, files: object[] }>} uploads - files sent with the form (core/form-files.js), posted in the ticket
 */
export async function createTicket(interaction, formResponses = null, formId = null, panelId = null, uploads = []) {
    // A channel takes a moment to make: a second press in that time would still find no open ticket.
    return onlyOnce(`ticket:${interaction.guild.id}:${interaction.user.id}`, () => openTicket(interaction, formResponses, formId, panelId, uploads),
        () => sayNo(interaction, formResponses, 'Your ticket is being opened already.'));
}

/** Why no ticket opened. The form is gone by now, so the answers go back to whoever wrote them. */
function sayNo(interaction, formResponses, sentence) {
    const payload = giveBack(sentence, formResponses ? JSON.parse(formResponses) : null);
    return interaction.deferred || interaction.replied ? interaction.editReply(payload) : interaction.reply({ ...payload, ephemeral: true });
}

async function openTicket(interaction, formResponses, formId, panelId, uploads) {
    const refuse = (sentence) => sayNo(interaction, formResponses, sentence);
    let channel = null;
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
                await refuse('The ticket system has not been configured on this server yet.');
                return;
            }

            config = configs[0];
            config.category_id = config.ticket_category_id;
        }

        // Checked at the button too, but a form sits open in between, and another press may have opened one just now.
        const blocked = await openTicketLimitMessage(interaction.guild, userId, config.panel_id ? config : null);
        if (blocked) {
            await refuse(blocked);
            return;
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

        channel = await interaction.guild.channels.create({
            name: channelName,
            type: 0, // Text channel
            parent: openCategory(interaction.guild, config.category_id),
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

        // Create welcome embed. Outside opening hours it says when the team is back; a form that was opened before the
        // panel closed still gets its ticket.
        const closed = config.panel_id ? await closedNotice({ ...config, closed_action: 'open' }) : null;
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`Ticket #${ticketNumber}`)
            .setDescription(`Welcome ${interaction.user}! ${closed ? closed.text : 'A support staff member will be with you shortly.'}\n\nPlease describe your issue in detail.`)
            .setTimestamp();

        // Form answers, every one in full: one field per question, going on in more embeds and more messages when they do not fit
        // (core/long-text.js).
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

        if (flagOn(config.ask_close_button)) {
            row.addComponents(new ButtonBuilder().setCustomId(ticketButtonId('ask', ticketId)).setLabel('Ask to close').setStyle(ButtonStyle.Secondary));
        }

        // Build content with optional support role / extra-viewer ping
        let messageContent = `${interaction.user}`;
        if (staffRoleIds.length) {
            messageContent += ` - ${staffRoleIds.map((id) => `<@&${id}>`).join(' ')}`;
        } else if (config.extra_viewer_id) {
            messageContent += ` - <@${config.extra_viewer_id}>`;
        }

        const [firstEmbeds, ...more] = messagesOf(embeds);
        await channel.send({
            content: messageContent,
            embeds: firstEmbeds,
            components: [row],
            allowedMentions: pingsIn(messageContent)
        });
        for (const part of more) await channel.send({ embeds: part, allowedMentions: { parse: [] } });

        // Reply to user
        const replyMessage = interaction.replied || interaction.deferred
            ? await interaction.editReply({ content: `Your ticket has been created: ${channel}` })
            : await interaction.reply({ content: `Your ticket has been created: ${channel}`, ephemeral: true });

        logger.info(`Ticket #${ticketNumber} (id ${ticketId}) created by ${interaction.user.tag}`, { guildId, category: 'tickets' });

        if (uploads.length) {
            const { failed } = await postUploads(channel, uploads, { limit: postLimit(interaction.guild) });
            if (failed.length) {
                await channel.send({ content: `Could not be copied into the ticket: ${failed.join(', ')}`.slice(0, 1800) + `\n${interaction.user}, please send it here again.`, allowedMentions: { parse: [], users: [userId] } }).catch(() => {});
            }
        }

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
        await refuse(channel && formResponses ? `Your ticket ${channel} is open, but the bot could not post all of your answers in it. Please send them there yourself.`
            : 'An error occurred while creating your ticket.').catch(() => {});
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
