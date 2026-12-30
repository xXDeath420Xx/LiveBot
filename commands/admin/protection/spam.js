import { EmbedBuilder, ChannelType } from 'discord.js';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { themeColor } from '../../../core/guild-theme.js';
import { saveSpamSettings, spamNumber, SPAM_NUMBERS } from '../../../core/adaptive-spam-settings.js';
import {
    addPattern, removePattern, setPatternEnabled, listPatterns, markPatternFalsePositive,
} from '../../../core/advanced-automod-manager.js';

export async function execute(interaction) {
    const subcommand = interaction.options.getSubcommand();
    const guildId = interaction.guild.id;

    switch (subcommand) {
        case 'enable':
            return handleEnable(interaction, guildId);
        case 'disable':
            return handleDisable(interaction, guildId);
        case 'config':
            return handleConfig(interaction, guildId);
        case 'status':
            return handleStatus(interaction, guildId);
        case 'user':
            return handleUserProfile(interaction, guildId);
        case 'patterns':
            return handlePatterns(interaction, guildId);
        case 'reset':
            return handleReset(interaction, guildId);
        case 'pattern-add':
            return handlePatternAdd(interaction, guildId);
        case 'pattern-remove':
            return handlePatternRemove(interaction, guildId);
        case 'pattern-list':
            return handlePatternList(interaction, guildId);
        case 'pattern-toggle':
            return handlePatternToggle(interaction, guildId);
        case 'pattern-false-positive':
            return handlePatternFalsePositive(interaction, guildId);
    }
}

async function handleEnable(interaction, guildId) {
    await saveSpamSettings(guildId, { enabled: true });

    await interaction.reply({
        content: '**Adaptive spam detection is on.**\n\nIt looks for a member who repeats a message or posts it across channels, and is stricter with new accounts. How much somebody writes is never counted.\n\nChoose the action and the limits with `/protection spam config` or on the dashboard.',
        ephemeral: true
    });

    logger.info('[AdaptiveSpam] Enabled', { guildId });
}

async function handleDisable(interaction, guildId) {
    await saveSpamSettings(guildId, { enabled: false });

    await interaction.reply({
        content: '**Adaptive spam detection is off.**\n\nAutoMod rules and the other protections still apply.',
        ephemeral: true
    });

    logger.info('[AdaptiveSpam] Disabled', { guildId });
}

/** The settings as people read them, in the order of the Raid lockdown page. */
const SHOWN = {
    cross_channel_threshold: ['Cross-channel threshold', (v) => `${v} channels`],
    decisive_channel_count: ['Act at once from', (v) => `${v} channels`],
    cross_channel_timeframe_minutes: ['Cross-channel timeframe', (v) => `${v} min`],
    new_account_multiplier_7d: ['New accounts (7 days)', (v) => `${v}x`],
    new_account_multiplier_24h: ['New accounts (24 hours)', (v) => `${v}x`],
    action: ['Action', (v) => String(v).toUpperCase()],
    alert_channel_id: ['Alert channel', (v) => `<#${v}>`],
};
const shownFields = (row) => Object.entries(SHOWN).filter(([key]) => row[key] !== undefined && row[key] !== null)
    .map(([key, [name, text]]) => ({ name, value: text(row[key]), inline: true }));

async function handleConfig(interaction, guildId) {
    const o = interaction.options;
    const chosen = Object.fromEntries(Object.entries({
        cross_channel_threshold: o.getInteger('cross_channel_threshold'),
        decisive_channel_count: o.getInteger('act_at_channels'),
        cross_channel_timeframe_minutes: o.getInteger('cross_channel_timeframe'),
        new_account_multiplier_7d: o.getNumber('new_account_7d'),
        new_account_multiplier_24h: o.getNumber('new_account_24h'),
        action: o.getString('action'),
        alert_channel_id: o.getChannel('alert_channel')?.id,
    }).filter(([, value]) => value !== null && value !== undefined));
    if (!Object.keys(chosen).length) {
        return await interaction.reply({ content: 'Choose at least one setting to change.', ephemeral: true });
    }
    const saved = await saveSpamSettings(guildId, chosen);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('Adaptive spam settings saved')
        .addFields(shownFields(saved));
    await interaction.reply({ embeds: [embed], ephemeral: true });
    logger.info('[AdaptiveSpam] Config updated', { guildId, changed: Object.keys(saved) });
}

async function handleStatus(interaction, guildId) {
    const [rows] = await pool.execute(`SELECT * FROM adaptive_spam_config WHERE guild_id = ?`, [guildId]);

    if (rows.length === 0 || !rows[0].enabled) {
        return await interaction.reply({
            content: '⚠️ Adaptive Spam Detection is currently **disabled**.\n\nUse `/protection spam enable` to enable.',
            ephemeral: true
        });
    }

    // The numbers the detector uses: a saved one beyond the limits counts as the limit.
    const config = { ...rows[0], action: rows[0].action || 'alert' };
    for (const key of Object.keys(SPAM_NUMBERS)) config[key] = spamNumber(key, config[key]);

    const [profileCount] = await pool.execute(`SELECT COUNT(*) as count FROM spam_profiles WHERE guild_id = ?`, [guildId]);
    const [crossChannelCount] = await pool.execute(`SELECT COUNT(*) as count FROM cross_channel_spam WHERE guild_id = ? AND flagged = TRUE`, [guildId]);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle('📊 Adaptive Spam Detection Status')
        .setDescription('Current adaptive spam configuration:')
        .addFields(
            { name: 'Status', value: 'On', inline: true },
            ...shownFields(config),
            ...(config.alert_channel_id ? [] : [{ name: 'Alert channel', value: 'Mod log or server log', inline: true }]),
            { name: 'Changed copies', value: config.near_duplicate_matching ? 'Counted' : 'Not counted', inline: true },
            { name: 'Tracked Profiles', value: `${profileCount[0].count}`, inline: true },
            { name: 'Cross-Channel Flags', value: `${crossChannelCount[0].count}`, inline: true }
        )
        .setFooter({ text: 'Use /protection spam config to modify settings' })
        .setTimestamp();

    await interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleUserProfile(interaction, guildId) {
    const user = interaction.options.getUser('user');
    const manager = interaction.client.adaptiveSpamManager;

    await interaction.deferReply({ ephemeral: true });

    let profile;
    if (manager) {
        profile = await manager.getUserProfile(guildId, user.id);
    } else {
        const [rows] = await pool.execute(`SELECT * FROM spam_profiles WHERE guild_id = ? AND user_id = ?`, [guildId, user.id]);
        profile = rows[0] || null;
    }

    if (!profile) {
        return await interaction.editReply({ content: `No spam profile found for ${user.tag}. They may not have any recent activity.` });
    }

    const embed = new EmbedBuilder()
        .setColor(profile.spam_score > 30 ? 0xff6600 : 0x00ff00)
        .setTitle(`📊 Spam Profile: ${user.tag}`)
        .setThumbnail(user.displayAvatarURL())
        .addFields(
            { name: 'Spam Score', value: `${profile.spam_score}/100`, inline: true },
            { name: 'Total Violations', value: `${profile.total_violations}`, inline: true }
        );

    if (profile.last_violation_at) {
        embed.addFields({ name: 'Last Violation', value: `<t:${Math.floor(new Date(profile.last_violation_at).getTime() / 1000)}:R>`, inline: true });
    }

    if (profile.crossChannelSpam && profile.crossChannelSpam.length > 0) {
        const crossChannelInfo = profile.crossChannelSpam
            .slice(0, 3)
            .map(cc => `"${cc.message_preview?.substring(0, 30)}..." (${cc.channel_count} channels)`)
            .join('\n');
        embed.addFields({ name: 'Recent Cross-Channel Spam', value: crossChannelInfo, inline: false });
    }

    await interaction.editReply({ embeds: [embed] });
}

/**
 * Effectiveness of this server's custom patterns. Hits are recorded by
 * core/advanced-automod-manager.js whenever a pattern acts; misfires reported with
 * `pattern-false-positive` move a hit to the false-positive column.
 */
async function handlePatterns(interaction, guildId) {
    const rows = (await listPatterns(guildId))
        .filter(p => Number(p.true_positives) + Number(p.false_positives) > 0)
        .sort((a, b) => (Number(b.effectiveness_score) || 0) - (Number(a.effectiveness_score) || 0))
        .slice(0, 10);

    if (rows.length === 0) {
        return await interaction.reply({
            content: 'No pattern statistics yet. Add a pattern with `/protection spam pattern-add`; hits are counted each time one acts.',
            ephemeral: true
        });
    }

    const patternList = rows.map((p, i) => {
        const effectiveness = Math.round(Number(p.effectiveness_score) || 0);
        const emoji = effectiveness >= 70 ? '🟢' : effectiveness >= 40 ? '🟡' : '🔴';
        const lastHit = p.last_hit_at ? ` | last <t:${Math.floor(new Date(p.last_hit_at).getTime() / 1000)}:R>` : '';
        return `${emoji} **${i + 1}.** #${p.id} ${previewPattern(p.pattern)} (${p.pattern_type})\n└ Effectiveness: ${effectiveness}% | TP: ${p.true_positives} | FP: ${p.false_positives}${lastHit}`;
    }).join('\n\n');

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle('📈 Pattern Effectiveness Rankings')
        .setDescription(patternList.substring(0, 4000))
        .setFooter({ text: 'TP = True Positives | FP = False Positives (report with pattern-false-positive)' });

    await interaction.reply({ embeds: [embed], ephemeral: true });
}

/** Inline-code preview that cannot break out of its backticks. */
function previewPattern(pattern, max = 40) {
    const text = String(pattern).replace(/`/g, 'ˋ');
    return `\`${text.length > max ? `${text.substring(0, max)}…` : text}\``;
}

async function handlePatternAdd(interaction, guildId) {
    const type = interaction.options.getString('type', true);
    const pattern = interaction.options.getString('pattern', true);
    const action = interaction.options.getString('action') || 'delete';
    const reason = interaction.options.getString('reason');

    const result = await addPattern(guildId, type, pattern, action, reason, interaction.user.id);
    if (!result.ok) {
        return interaction.reply({ content: `❌ ${result.error}`, ephemeral: true });
    }

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle(`✅ Pattern #${result.id} added`)
        .addFields(
            { name: 'Type', value: type, inline: true },
            { name: 'Action', value: action, inline: true },
            { name: 'Pattern', value: previewPattern(result.value, 200), inline: false },
        )
        .setFooter({ text: 'Applies to new messages within a few seconds. Admins, the owner and automod-exempt roles/channels are never checked.' });
    if (reason) embed.addFields({ name: 'Reason', value: reason.substring(0, 200), inline: false });
    if (action === 'kick' || action === 'ban') {
        embed.setDescription('⚠️ This pattern removes members from the server. Test it with `delete` first if you are unsure.');
    }
    return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handlePatternRemove(interaction, guildId) {
    const id = interaction.options.getInteger('id', true);
    const removed = await removePattern(guildId, id);
    return interaction.reply({
        content: removed ? `🗑️ Pattern #${id} removed (and its statistics).` : `No pattern #${id} in this server. See \`/protection spam pattern-list\`.`,
        ephemeral: true
    });
}

async function handlePatternToggle(interaction, guildId) {
    const id = interaction.options.getInteger('id', true);
    const enabled = interaction.options.getBoolean('enabled', true);
    const changed = await setPatternEnabled(guildId, id, enabled, enabled ? null : `Disabled by ${interaction.user.tag}`);
    return interaction.reply({
        content: changed ? `Pattern #${id} is now **${enabled ? 'enabled' : 'disabled'}**.` : `No pattern #${id} in this server.`,
        ephemeral: true
    });
}

async function handlePatternFalsePositive(interaction, guildId) {
    const id = interaction.options.getInteger('id', true);
    const ok = await markPatternFalsePositive(guildId, id);
    return interaction.reply({
        content: ok
            ? `Recorded a false positive for pattern #${id}. If it keeps misfiring, disable it with \`/protection spam pattern-toggle id:${id} enabled:False\`.`
            : `No pattern #${id} in this server.`,
        ephemeral: true
    });
}

async function handlePatternList(interaction, guildId) {
    const rows = await listPatterns(guildId);
    if (rows.length === 0) {
        return interaction.reply({
            content: 'This server has no custom patterns. Add one with `/protection spam pattern-add`.',
            ephemeral: true
        });
    }

    const lines = rows.map(p => {
        const state = p.enabled ? '🟢' : '⚪';
        const note = !p.enabled && p.disabled_reason ? ` — ${p.disabled_reason}` : '';
        return `${state} **#${p.id}** ${p.pattern_type} → ${p.action}: ${previewPattern(p.pattern)} (${p.true_positives} hit${Number(p.true_positives) === 1 ? '' : 's'})${note}`;
    });

    // Stay inside one embed description (4096) even with 50 long patterns.
    let description = '';
    let shown = 0;
    for (const line of lines) {
        if (description.length + line.length + 1 > 3900) break;
        description += `${line}\n`;
        shown++;
    }
    if (shown < lines.length) description += `…and ${lines.length - shown} more`;

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`🧩 Custom automod patterns (${rows.length})`)
        .setDescription(description)
        .setFooter({ text: '🟢 enabled  ⚪ disabled · pattern-remove / pattern-toggle take the #id' });
    return interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleReset(interaction, guildId) {
    const user = interaction.options.getUser('user');

    await pool.execute(`DELETE FROM spam_profiles WHERE guild_id = ? AND user_id = ?`, [guildId, user.id]);

    const manager = interaction.client.adaptiveSpamManager;
    if (manager) {
        manager.recentMessages.delete(`${guildId}_${user.id}`);
    }

    await interaction.reply({
        content: `✅ Reset spam profile for **${user.tag}**.\n\nTheir baseline will be recalculated from scratch.`,
        ephemeral: true
    });

    logger.info('[AdaptiveSpam] Profile reset', { guildId, userId: user.id, resetBy: interaction.user.id });
}
