/*
 * /moderation — the Manage Server moderation filters and reviews: name filter, commission filter, activity
 * audits, the mod highlight feed and image vision. core/command-mounts.js folds those five commands in at
 * deploy time and routes each interaction back to the command's own file before dispatch.
 *
 * Its own subcommand is `settings`: how offences add up, which is the escalation rules (Moderation page) and
 * AutoMod heat (its own page), and the switch of each. It saves through the same functions as the pages.
 */
import { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { liveConfigAccess } from '../../core/protection-exempt.js';
import { getSpec } from '../../core/feature-config-spec.js';
import { isEnabledValue, readConfig, setConfig } from '../../core/feature-config.js';
import { describeHeatSteps } from '../../core/automod-heat.js';
import { describeRule } from '../../core/escalation-manager.js';
import { getModerationSettings, setEscalationCountsSpam } from '../../core/moderation-manager.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const page = (guildId, name) => `${(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '')}/manage/${guildId}?page=${name}`;

export default {
    category: 'admin',
    data: new SlashCommandBuilder()
        .setName('moderation')
        .setDescription('Moderation filters and reviews: names, commissions, activity, highlights and images')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
        .addSubcommand(s => s.setName('settings').setDescription('How offences add up: escalation rules and AutoMod heat')
            .addBooleanOption(o => o.setName('heat_carries_on').setDescription('After a step the heat stays: whoever goes on reaches the next one'))
            .addBooleanOption(o => o.setName('spam_counts').setDescription('What spam protection records counts towards the escalation rules'))),

    async execute(interaction) {
        // Everything else is one of the mounted commands, and only gets here when its mount is missing.
        if (interaction.options.getSubcommandGroup(false) || interaction.options.getSubcommand(false) !== 'settings') {
            return interaction.reply({ content: 'That moderation tool is not available right now.', ...EPHEMERAL });
        }
        const { guild, user } = interaction;
        try {
            if (!(await liveConfigAccess(guild, user.id)).ok) {
                return await interaction.reply({ content: 'You need Manage Server, Administrator or a bot-manager role in this server.', ...EPHEMERAL });
            }
            const carriesOn = interaction.options.getBoolean('heat_carries_on'), spamCounts = interaction.options.getBoolean('spam_counts');
            if (carriesOn !== null) await setHeatCarriesOn(guild.id, carriesOn, user.id);
            if (spamCounts !== null) await setEscalationCountsSpam(guild.id, spamCounts);
            return await interaction.reply({
                content: carriesOn !== null || spamCounts !== null ? 'Saved.' : undefined, embeds: [await overview(guild.id)], ...EPHEMERAL,
            });
        } catch (error) {
            logger.error(`[Moderation settings] ${guild.id}: ${error.message}`);
            return interaction.reply({ content: 'That did not work. Try again in a minute.', ...EPHEMERAL });
        }
    },
};

/** As the AutoMod heat page saves it. All its fields go along: the server may have no row yet, and the others have no default there. */
async function setHeatCarriesOn(guildId, on, userId) {
    const { value, failed } = await readConfig('automod-heat', guildId, { fresh: true });
    if (failed) throw new Error('the heat settings could not be read');
    await setConfig('automod-heat', guildId, { ...Object.fromEntries(getSpec('automod-heat').fields.map((f) => [f.key, value[f.key]])), carry_on: on ? 1 : 0 }, userId);
}

async function overview(guildId) {
    const [[rules], { escalationCountsSpam }, { value: heat }] = await Promise.all([
        pool.execute('SELECT * FROM escalation_rules WHERE guild_id = ? ORDER BY infraction_count ASC', [guildId]),
        getModerationSettings(guildId), readConfig('automod-heat', guildId, { fresh: true }),
    ]);
    const shown = rules.slice(0, 10).map(describeRule);
    if (rules.length > shown.length) shown.push(`... and ${rules.length - shown.length} more`);
    const heatOn = isEnabledValue(heat.is_enabled);
    return new EmbedBuilder().setColor(themeColor(guildId)).setTitle('Moderation settings').addFields(
        { name: 'Escalation rules', value: shown.join('\n') || 'None. A rule acts on members who keep breaking the rules.' },
        { name: 'Spam protection counts too', value: escalationCountsSpam
            ? 'On. What it records counts like a warning, so somebody who keeps spamming meets these rules too.' : 'Off. What it records does not count towards these rules.' },
        { name: 'AutoMod heat', value: heatOn ? `On. ${describeHeatSteps(heat.action_thresholds)}. A violation counts for ${heat.decay_minutes} minutes.` : 'Off.' },
        { name: 'Heat carries on after a step', value: `${isEnabledValue(heat.carry_on)
            ? 'On. Somebody who goes on gets the next step.' : 'Off. After a step the heat starts again at zero, so somebody who goes on gets the lowest step again.'}${heatOn ? '' : ' It has no effect while AutoMod heat is off.'}` },
        { name: 'On the dashboard', value: `[Moderation](${page(guildId, 'moderation')}#mod-escalation-title), [AutoMod heat](${page(guildId, 'automod-heat')})` },
    );
}
