import {
    ActionRowBuilder,
    EmbedBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionFlagsBits,
    escapeMarkdown
} from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { getBugReportSettings, triagePing, BUG_REPORTS_OFF } from '../../core/bug-report-settings.js';
import { SCAM_TYPES, decideReport, onWatchlist, openReports, undecidedAbout, watchlist } from '../../core/scam-reports.js';
import { actorIn, refuseAbout, refuseAction } from '../../core/staff-rights.js';
import { modalForm } from '../../core/modal-form.js';

// Reports about scammers and sellers and the server's watchlist: core/scam-reports.js, the same as on the Trading page of the dashboard.
const WHERE_TO_DECIDE = 'Decide it with /engage report review, or on the Trading page of the dashboard';

// ── Internal helpers ──

/**
 * Where staff alerts for scam reports and trade disputes go (also used by engage-trade-handler.js).
 * First the staff reports channel — the same place the "Report Message" context menu
 * (commands/context/report-message.js) sends to — then the channel the logging settings route
 * moderation events to (log_event_config 'moderation', which these alerts originally meant to read),
 * then the moderation log channel. Uses only channels a server has already set up for staff.
 */
export async function resolveStaffAlertChannel(guild) {
    const sources = [
        ['staff reports channel', 'SELECT reports_channel_id AS id FROM staff_contact_config WHERE guild_id = ?'],
        ['moderation log category', "SELECT log_channel_id AS id FROM log_event_config WHERE guild_id = ? AND event_type = 'moderation' AND enabled = 1"],
        ['moderation log', 'SELECT mod_log_channel_id AS id FROM moderation_config WHERE guild_id = ?']
    ];

    for (const [source, sql] of sources) {
        try {
            const [rows] = await pool.execute(sql, [guild.id]);
            const id = rows[0]?.id;
            if (!id) continue;
            const channel = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);
            if (channel?.isTextBased()) return channel;
            logger.warn('[Report] Configured staff channel is missing or not text-based', { guildId: guild.id, source, channelId: id });
        } catch (error) {
            logger.error('[Report] Staff channel lookup failed', { guildId: guild.id, source, error: error.message });
        }
    }

    logger.info('[Report] No staff channel configured — alert not posted (still visible in /engage report review)', { guildId: guild.id });
    return null;
}

/**
 * Tell the staff about a new report. In a channel every member can read (a public moderation log) it only says that there is one: an
 * accusation nobody has looked at yet, and who made it, are for the staff.
 */
async function alertStaff(guild, { title, text, fields, thumbnail = null }) {
    try {
        const channel = await resolveStaffAlertChannel(guild);
        if (!channel) return;
        const open = channel.permissionsFor?.(guild.roles?.everyone)?.has(PermissionFlagsBits.ViewChannel) === true;
        const embed = new EmbedBuilder()
            .setColor(themeColor(guild?.id, 'danger'))
            .setTitle(title)
            .setDescription(open ? 'Every member can read this channel, so what it says and who sent it are only shown to the staff.' : text)
            .setFooter({ text: WHERE_TO_DECIDE })
            .setTimestamp();
        if (!open) {
            embed.addFields(fields.filter(([, value]) => value).map(([name, value, inline = false]) => ({ name, value: String(value).substring(0, 1024), inline })));
            if (thumbnail) embed.setThumbnail(thumbnail);
        }
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    } catch (error) {
        logger.error('[Report] Failed to alert staff:', { error: error.message });
    }
}
const whoSent = (user) => ['Reporter', `${user.tag} (<@${user.id}>)`, true];

/** What the person who decided is told: the colour, the title and the text. */
const DECIDED = {
    confirmed: (name, report) => ['success', 'Report Confirmed', `Report #${report.id} is confirmed, and **${name}** is on the watchlist of this server.${report.report_type === 'user'
        ? '\n\nOther servers do not see this. To put them before their moderators too, use `/globalban report`, or the Global ban page of the dashboard.' : ''}`],
    investigating: (name, report) => ['primary', 'Report Under Investigation', `Report #${report.id} about **${name}** is marked as under investigation. It stays open until somebody confirms or dismisses it.`],
    dismissed: (name, report) => ['neutral', 'Report Dismissed', `Report #${report.id} about **${name}** has been dismissed.`],
};

async function decide(interaction, report, decision) {
    const r = await decideReport({ guild: interaction.guild, actor: await actorIn(interaction.guild, interaction.user.id, { member: interaction.member }), id: report.id, decision });
    if (!r.ok) return interaction.update({ content: r.text, embeds: [], components: [] });
    const [colour, title, text] = DECIDED[decision](escapeMarkdown(r.name), r.report);
    return interaction.update({
        embeds: [new EmbedBuilder().setColor(colour === 'neutral' ? '#95A5A6' : themeColor(interaction.guildId, colour)).setTitle(title).setDescription(text).setTimestamp()],
        components: [],
    });
}

async function showReportForReview(interaction, report, totalOpen) {
    const investigating = report.status === 'investigating';
    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'warning'))
        .setTitle(`Report #${report.id} - ${investigating ? 'Under Investigation' : 'Pending Review'}`)
        .setDescription(`**${totalOpen} open report(s) total**${investigating && report.resolved_by ? `\nBeing handled by <@${report.resolved_by}>` : ''}`)
        .addFields(
            { name: 'Reporter', value: `<@${report.reporter_id}>`, inline: true },
            { name: 'Type', value: report.report_type === 'user' ? 'User Report' : 'Vendor Report', inline: true },
            { name: 'Scam Type', value: SCAM_TYPES[report.scam_type] || report.scam_type || 'Not specified', inline: true }
        )
        .setTimestamp(new Date(report.created_at));

    if (report.report_type === 'user') {
        embed.addFields(
            { name: 'Reported User', value: `${report.reported_username || 'Unknown'} (<@${report.reported_user_id}>)`, inline: false }
        );
    } else {
        embed.addFields(
            { name: 'Vendor Name', value: report.entity_name || 'Unknown', inline: true },
            { name: 'Website', value: report.website || 'Not provided', inline: true }
        );
    }

    embed.addFields(
        { name: 'Description', value: report.description.substring(0, 1024), inline: false }
    );

    if (report.evidence_urls) {
        embed.addFields({ name: 'Evidence', value: report.evidence_urls.substring(0, 1024), inline: false });
    }

    if (report.loss_amount) {
        embed.addFields({ name: 'Reported Loss', value: report.loss_amount, inline: true });
    }

    const row = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setCustomId(`report_confirm_${report.id}`)
                .setLabel('Confirm & Add to Watchlist')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId(`report_investigate_${report.id}`)
                .setLabel('Mark as Investigating')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId(`report_dismiss_${report.id}`)
                .setLabel('Dismiss Report')
                .setStyle(ButtonStyle.Secondary)
        );

    const response = await interaction.editReply({
        embeds: [embed],
        components: [row]
    });

    const collector = response.createMessageComponentCollector({ time: 300000 });

    collector.on('collect', async (i) => {
        if (i.user.id !== interaction.user.id) {
            return i.reply({ content: 'Only the staff member who initiated the review can use these buttons.', ephemeral: true });
        }

        try {
            const decision = { confirm: 'confirmed', investigate: 'investigating', dismiss: 'dismissed' }[i.customId.split('_')[1]];
            await decide(i, report, decision);
            collector.stop();
        } catch (error) {
            logger.error('[Report] Review action failed', { reportId: report.id, action: i.customId, error: error.message });
            const reply = { content: 'Something went wrong updating this report. Please try again.', ephemeral: true };
            await (i.replied || i.deferred ? i.followUp(reply) : i.reply(reply)).catch(() => {});
        }
    });

    collector.on('end', async () => {
        try {
            const disabledRow = new ActionRowBuilder()
                .addComponents(
                    row.components.map(c => ButtonBuilder.from(c).setDisabled(true))
                );
            await interaction.editReply({ components: [disabledRow] }).catch(() => {});
        } catch (e) {
            // Silently ignore
        }
    });
}

// ── Exported handlers ──

export async function handleScammerReport(interaction) {
    const reportedUser = interaction.options.getUser('user');
    const scamType = interaction.options.getString('type');

    if (reportedUser.id === interaction.user.id) {
        return interaction.reply({ content: 'You cannot report yourself.', ephemeral: true });
    }

    if (reportedUser.bot) {
        return interaction.reply({ content: 'You cannot report bots.', ephemeral: true });
    }

    const modal = modalForm(`scam_report_modal_${reportedUser.id}`, 'Scam Report Details', [
        { id: 'description', label: 'Describe what happened', type: 'paragraph',
            placeholder: 'Provide details about the scam or suspicious behavior...', max: 2000 },
        { id: 'evidence', label: 'Evidence Links (Optional)', help: 'One link per line: screenshots, messages or whatever else shows it.',
            type: 'paragraph', required: false, max: 1000 },
        { id: 'loss_amount', label: 'Amount Lost (if applicable)', required: false, placeholder: 'For example: $50', max: 100 },
    ]);

    await interaction.showModal(modal);

    const filter = (i) => i.customId === `scam_report_modal_${reportedUser.id}` && i.user.id === interaction.user.id;

    try {
        const modalSubmit = await interaction.awaitModalSubmit({ filter, time: 300000 });
        await modalSubmit.deferReply({ ephemeral: true });

        const description = modalSubmit.fields.getTextInputValue('description');
        const evidence = modalSubmit.fields.getTextInputValue('evidence') || null;
        const lossAmount = modalSubmit.fields.getTextInputValue('loss_amount') || null;

        const [result] = await pool.execute(
            `INSERT INTO scam_reports
            (guild_id, reporter_id, reported_user_id, reported_username, report_type, scam_type, description, evidence_urls, loss_amount, status)
            VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, 'pending')`,
            [
                interaction.guild.id,
                interaction.user.id,
                reportedUser.id,
                reportedUser.tag,
                scamType,
                description,
                evidence,
                lossAmount
            ]
        );

        const reportId = result.insertId;

        // It stays in this server. Passing somebody on to the shared ban list, where every server sees the report, is for the staff to
        // decide (/globalban report, the Global ban page): a member's word reached the moderators of all servers this way.
        const confirmEmbed = new EmbedBuilder()
            .setColor('#FF6B6B')
            .setTitle(`Report #${reportId} Submitted`)
            .setDescription('Thank you for helping keep our community safe!')
            .addFields(
                { name: 'Reported User', value: `${reportedUser.tag} (${reportedUser.id})`, inline: true },
                { name: 'Type', value: SCAM_TYPES[scamType], inline: true },
                { name: 'Status', value: 'Pending Review', inline: true }
            )
            .setFooter({ text: 'Staff will review this report shortly' })
            .setTimestamp();

        await modalSubmit.editReply({ embeds: [confirmEmbed] });

        await alertStaff(interaction.guild, {
            title: `New Scam Report #${reportId}`, text: 'A new scam report has been submitted and requires review.', thumbnail: reportedUser.displayAvatarURL(),
            fields: [whoSent(interaction.user), ['Reported User', `${reportedUser.tag} (<@${reportedUser.id}>)`, true], ['Scam Type', SCAM_TYPES[scamType], true],
                ['Description', description], ['Evidence', evidence], ['Reported Loss', lossAmount, true]],
        });

        const [previousReports] = await pool.execute(
            'SELECT COUNT(*) as count FROM scam_reports WHERE reported_user_id = ? AND guild_id = ? AND status != "dismissed"',
            [reportedUser.id, interaction.guild.id]
        );

        if (previousReports[0].count > 1) {
            await modalSubmit.followUp({
                content: `There ${previousReports[0].count === 2 ? 'is 1 earlier report' : `are ${previousReports[0].count - 1} earlier reports`} about this user in this server. Staff have been notified.`,
                ephemeral: true
            });
        }

        logger.info('[Report] Scam report submitted', {
            reportId,
            reporterId: interaction.user.id,
            reportedUserId: reportedUser.id,
            scamType,
            guildId: interaction.guild.id
        });

    } catch (modalError) {
        if (modalError.code === 'InteractionCollectorError') {
            logger.warn('[Report] Modal submission timeout', { userId: interaction.user.id });
        } else {
            throw modalError;
        }
    }
}

export async function handleVendorReport(interaction) {
    const vendorName = interaction.options.getString('name');
    const website = interaction.options.getString('website') || null;

    // scam_reports.entity_name / website are varchar(255).
    if (vendorName.length > 255 || (website && website.length > 255)) {
        return interaction.reply({ content: 'Vendor name and website must be 255 characters or fewer.', ephemeral: true });
    }

    const modal = modalForm(`vendor_report_modal_${Date.now()}`, 'Vendor Report Details', [
        { id: 'description', label: 'Describe the issue with this vendor', type: 'paragraph',
            placeholder: 'What happened? Never sent, fake goods, not what was promised?', max: 2000 },
        { id: 'evidence', label: 'Evidence Links (Optional)', help: 'One link per line: screenshots, reviews or forum posts.', type: 'paragraph',
            required: false, max: 1000 },
    ]);

    await interaction.showModal(modal);

    const filter = (i) => i.customId.startsWith('vendor_report_modal_') && i.user.id === interaction.user.id;

    try {
        const modalSubmit = await interaction.awaitModalSubmit({ filter, time: 300000 });
        await modalSubmit.deferReply({ ephemeral: true });

        const description = modalSubmit.fields.getTextInputValue('description');
        const evidence = modalSubmit.fields.getTextInputValue('evidence') || null;

        const [result] = await pool.execute(
            `INSERT INTO scam_reports
            (guild_id, reporter_id, entity_name, website, report_type, scam_type, description, evidence_urls, status)
            VALUES (?, ?, ?, ?, 'seedbank', 'bad_vendor', ?, ?, 'pending')`,
            [
                interaction.guild.id,
                interaction.user.id,
                vendorName,
                website,
                description,
                evidence
            ]
        );

        const reportId = result.insertId;

        const confirmEmbed = new EmbedBuilder()
            .setColor('#FF6B6B')
            .setTitle(`Vendor Report #${reportId} Submitted`)
            .setDescription('Thank you for warning others about this vendor!')
            .addFields(
                { name: 'Vendor Name', value: vendorName, inline: true },
                { name: 'Website', value: website || 'Not provided', inline: true },
                { name: 'Status', value: 'Pending Review', inline: true }
            )
            .setFooter({ text: 'Staff will review and may add to watchlist' })
            .setTimestamp();

        await modalSubmit.editReply({ embeds: [confirmEmbed] });

        await alertStaff(interaction.guild, {
            title: `New Vendor Report #${reportId}`, text: 'A shop or seller has been reported.',
            fields: [whoSent(interaction.user), ['Vendor Name', vendorName, true], ['Website', website || 'Not provided', true], ['Description', description], ['Evidence', evidence]],
        });

        logger.info('[Report] Vendor report submitted', {
            reportId,
            reporterId: interaction.user.id,
            vendorName,
            guildId: interaction.guild.id
        });

    } catch (modalError) {
        if (modalError.code === 'InteractionCollectorError') {
            logger.warn('[Report] Vendor modal timeout', { userId: interaction.user.id });
        } else {
            throw modalError;
        }
    }
}

/** Why somebody may not see or decide reports, or null: Timeout Members, asked from Discord. */
const staffOnly = async (interaction) => {
    const actor = await actorIn(interaction.guild, interaction.user.id, { member: interaction.member });
    return { actor, why: refuseAction(actor, 'scam') };
};

export async function handleListReports(interaction) {
    const { why } = await staffOnly(interaction);
    if (why) return interaction.reply({ content: why, ephemeral: true });

    await interaction.deferReply({ ephemeral: true });

    const entries = await watchlist(interaction.guild.id);
    if (entries.length === 0) return interaction.editReply({ content: 'No entries in the scammer watchlist yet.' });

    const line = (entry) => {
        const name = escapeMarkdown(entry.entity_type === 'user' ? entry.username || 'Unknown user' : entry.entity_name || 'Unknown vendor');
        const where = entry.entity_type === 'user' ? ` (${entry.user_id || 'Unknown ID'})` : entry.website ? ` - ${entry.website}` : '';
        return `**${name}**${where}${entry.report_count > 1 ? ` · ${entry.report_count} confirmed reports` : ''}\n${entry.reason || 'No reason recorded'}`;
    };
    /** As many as fit into one field; how many are left out is said. */
    const field = (name, list) => {
        const shown = [];
        for (const text of list.map(line)) {
            if ([...shown, text].join('\n\n').length > 960) break;
            shown.push(text);
        }
        if (!shown.length) shown.push(`${line(list[0]).slice(0, 950)}…`);
        const more = list.length - shown.length;
        return { name, value: shown.join('\n\n') + (more ? `\n\nand ${more} more on the Trading page` : ''), inline: false };
    };

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'danger'))
        .setTitle('Scammer Watchlist')
        .setDescription('Known scammers and bad sellers in this server. Entries are taken off on the Trading page of the dashboard.')
        .setTimestamp();
    const people = entries.filter((e) => e.entity_type === 'user'), sellers = entries.filter((e) => e.entity_type !== 'user');
    if (people.length) embed.addFields(field('People', people));
    if (sellers.length) embed.addFields(field('Shops and sellers', sellers));

    await interaction.editReply({ embeds: [embed] });
}

/** For every member: is somebody, or a shop, on the watchlist of this server? What other servers noted is not shown. */
export async function handleCheck(interaction) {
    const user = interaction.options.getUser('user');
    const seller = interaction.options.getString('vendor');

    if (!user && !seller) {
        return interaction.reply({
            content: 'Please provide either a user or vendor name to check.',
            ephemeral: true
        });
    }

    await interaction.deferReply({ ephemeral: true });

    const answer = async (who, name, thumbnail) => {
        const entry = await onWatchlist(interaction.guild.id, who);
        const undecided = entry ? 0 : await undecidedAbout(interaction.guild.id, who);
        const embed = new EmbedBuilder().setTimestamp();
        if (thumbnail) embed.setThumbnail(thumbnail);
        if (entry) {
            embed.setColor(themeColor(interaction.guildId, 'danger'))
                .setTitle(who.userId ? 'KNOWN SCAMMER' : 'KNOWN BAD VENDOR')
                .setDescription(`${escapeMarkdown(who.userId ? name : entry.entity_name || name)} is on the watchlist of this server.`)
                .addFields(
                    { name: 'Reason', value: (entry.reason || 'No reason recorded').substring(0, 1024), inline: false },
                    ...(who.userId ? [] : [{ name: 'Website', value: entry.website || 'Unknown', inline: true }]),
                    { name: 'Added', value: `<t:${Math.floor(new Date(entry.created_at).getTime() / 1000)}:R>`, inline: true }
                );
        } else if (undecided) {
            embed.setColor(themeColor(interaction.guildId, 'warning'))
                .setTitle('Not decided yet')
                .setDescription(`The staff of this server have ${undecided === 1 ? 'a report' : `${undecided} reports`} about ${escapeMarkdown(name)} that ${undecided === 1 ? 'is' : 'are'} not decided yet.`);
        } else {
            embed.setColor(themeColor(interaction.guildId, 'success'))
                .setTitle('Not on the watchlist')
                .setDescription(`This server has no entry and no open report about ${escapeMarkdown(name)}.`)
                .setFooter({ text: 'That is no guarantee. Be careful with money and account data all the same.' });
        }
        return embed;
    };

    const embeds = [];
    if (user) embeds.push(await answer({ userId: user.id }, user.tag, user.displayAvatarURL()));
    if (seller) embeds.push(await answer({ seller }, seller, null));
    await interaction.editReply({ embeds });
}

export async function handleReview(interaction) {
    const { actor, why } = await staffOnly(interaction);
    if (why) return interaction.reply({ content: why, ephemeral: true });

    await interaction.deferReply({ ephemeral: true });

    // Open = pending or investigating. "Mark as Investigating" keeps a report in this queue (after all pending ones) until someone
    // confirms or dismisses it. Reports about people this person may not decide about are for somebody above them.
    const { total, rows } = await openReports(interaction.guild.id, { notAbout: interaction.user.id, limit: 25 });
    if (!total) return interaction.editReply({ content: 'There are no open reports.' });
    for (const report of rows) {
        if (report.reported_user_id && await refuseAbout(actor, 'scam', report.reported_user_id)) continue;
        return showReportForReview(interaction, report, total);
    }
    await interaction.editReply({ content: `The ${total === 1 ? 'open report is' : 'open reports are'} about people who rank as high as you or higher, so somebody above you has to decide.` });
}

export async function handleBugReport(interaction) {
    // Bug reports page: "Accept bug reports" off = refuse before the form opens.
    const bugSettings = interaction.guild ? await getBugReportSettings(interaction.guild.id) : null;
    if (bugSettings && !bugSettings.accepting) {
        return interaction.reply({ content: BUG_REPORTS_OFF, ephemeral: true });
    }

    const modal = modalForm('bug_report_modal', 'Bug Report', [
        { id: 'bug_title', label: 'Bug Title', placeholder: 'Brief summary of the bug', max: 100 },
        { id: 'bug_description', label: 'What happened?', type: 'paragraph', placeholder: 'Describe what you were trying to do and what went wrong',
            max: 1000 },
        { id: 'steps_to_reproduce', label: 'Steps to Reproduce (Optional)', type: 'paragraph', required: false,
            placeholder: '1. Do this\n2. Then do that\n3. Bug occurs', max: 1000 },
    ]);

    await interaction.showModal(modal);

    const filter = (i) => i.customId === 'bug_report_modal' && i.user.id === interaction.user.id;

    try {
        const modalSubmit = await interaction.awaitModalSubmit({ filter, time: 300000 });
        await modalSubmit.deferReply({ ephemeral: true });

        const title = modalSubmit.fields.getTextInputValue('bug_title');
        const description = modalSubmit.fields.getTextInputValue('bug_description');
        const steps = modalSubmit.fields.getTextInputValue('steps_to_reproduce') || null;

        const [result] = await pool.execute(
            `INSERT INTO bug_reports (user_id, guild_id, username, title, trying_to_do, what_happened, steps_to_reproduce, status, priority)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'open', 'medium')`,
            [
                interaction.user.id,
                interaction.guild?.id || 'DM',
                interaction.user.tag,
                title,
                description,
                description,
                steps
            ]
        );

        const bugId = result.insertId;

        // Post to bug reports forum if configured
        if (interaction.guild) {
            try {
                // Bug reports page "Post new reports to" (else the suggestion page's bug channel).
                const bugChannelId = bugSettings?.channelId;
                const ping = triagePing(interaction.guild, bugSettings?.triageRoleId);
                if (bugChannelId) {
                    const bugChannel = await interaction.guild.channels.fetch(bugChannelId).catch(() => null);
                    if (bugChannel) {
                        const bugEmbed = new EmbedBuilder()
                            .setColor(themeColor(interaction.guildId, 'danger'))
                            .setTitle(`Bug #${bugId}: ${title}`)
                            .setDescription(description)
                            .addFields(
                                { name: 'Reported By', value: `${interaction.user}`, inline: true },
                                { name: 'Status', value: 'Open', inline: true },
                                { name: 'Priority', value: 'Medium', inline: true }
                            )
                            .setFooter({ text: `Bug Report ID: ${bugId}` })
                            .setTimestamp();

                        if (steps) {
                            bugEmbed.addFields({ name: 'Steps to Reproduce', value: steps, inline: false });
                        }

                        if (bugChannel.type === ChannelType.GuildForum) {
                            const openTag = bugChannel.availableTags?.find(t => t.name === 'Open');
                            const mediumTag = bugChannel.availableTags?.find(t => t.name === 'Medium Priority');
                            const tags = [openTag?.id, mediumTag?.id].filter(Boolean);
                            const thread = await bugChannel.threads.create({
                                name: `Bug #${bugId}: ${title.substring(0, 90)}`,
                                message: { embeds: [bugEmbed], ...ping },
                                appliedTags: tags
                            });
                            await pool.execute(
                                'UPDATE bug_reports SET screenshot_urls = ? WHERE id = ?',
                                [JSON.stringify({ thread_id: thread.id, channel_id: bugChannelId }), bugId]
                            );
                        } else {
                            await bugChannel.send({ embeds: [bugEmbed], ...ping });
                        }
                    }
                }
            } catch (forumErr) {
                logger.error('[Report] Failed to post bug to forum:', { error: forumErr.message });
            }
        }

        const confirmEmbed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle(`Bug Report #${bugId} Submitted`)
            .setDescription('Thank you for reporting this bug!')
            .addFields(
                { name: 'Title', value: title, inline: false },
                { name: 'Status', value: 'Open', inline: true }
            )
            .setTimestamp();

        await modalSubmit.editReply({ embeds: [confirmEmbed] });

        logger.info('[Report] Bug report submitted', {
            bugId,
            userId: interaction.user.id
        });

    } catch (modalError) {
        if (modalError.code !== 'InteractionCollectorError') {
            throw modalError;
        }
    }
}
