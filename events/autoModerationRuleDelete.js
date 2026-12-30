import { Events, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog } from '../core/log-manager.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { themeColor } from '../core/guild-theme.js';
import { asks, whoDid, whoFields } from '../core/log-who.js';

export default {
    name: Events.AutoModerationRuleDelete,
    async execute(rule) {
        try {
            const guild = rule.guild;
            if (!guild) return;

            if (rule.client.isDefaultBot && await shouldIgnoreGuild(guild.id)) return;

            logger.info(`[AutoMod] Rule deleted: ${rule.name}`, {
                guildId: guild.id,
                ruleId: rule.id,
                category: 'automodRule'
            });

            const by = await whoDid(guild, asks.thing(guild, 'automod', 'Delete', rule.id));
            const embed = new EmbedBuilder()
                .setColor(themeColor(guild?.id, 'danger'))
                .setTitle('🛡️ AutoMod Rule Deleted')
                .setDescription(`AutoMod rule has been deleted`)
                .addFields(
                    { name: 'Rule Name', value: rule.name, inline: true },
                    { name: 'Rule ID', value: rule.id, inline: true },
                    ...whoFields(by, { label: 'Deleted by' })
                )
                .setTimestamp(by.at);

            await sendLogEmbed(guild, 'automodRuleDelete', embed);

            await saveAuditLog(
                guild.id,
                'AUTOMOD_RULE_DELETE',
                null,
                rule.id,
                null,
                null,
                'AutoMod rule deleted',
                null,
                rule.name,
                null,
                {},
                by
            );
        } catch (error) {
            logger.error('[AutoMod] Error logging rule delete:', { error: error.message });
        }
    }
};
