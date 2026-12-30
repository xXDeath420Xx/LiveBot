/**
 * RPG Handler Index - Routes subcommand groups to their handlers
 */
export { handleCharacter } from './character.js';
export { handleInventory } from './inventory.js';
export { handleRoll } from './roll.js';
export { handleGuide, handleGuideButton, handleGuideSelectMenu } from './guide.js';
export { handleRest } from './rest.js';
export { handleStatroll } from './statroll.js';
export { handleJournal } from './journal.js';

// Handlers that will be loaded from the legacy file
// These are exported as pass-through functions that call the original handlers
import { EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import logger from '../../../../utils/logger.js';
import { channelIn } from '../../../../utils/guild-channel.js';
import pool from '../../../../utils/db.js';
import { displayNameFor } from '../../../../utils/display-name.js';
import RPGDiceEngine, { SKILLS, ABILITIES } from '../../../../core/rpg-dice-engine.js';
import RPGAiDungeonMaster, { DM_PERSONALITIES, CAMPAIGN_SETTINGS } from '../../../../core/rpg-ai-dm.js';
import RPGCampaignManager from '../../../../core/rpg-campaign-manager.js';
import RPGConditionManager from '../../../../core/rpg-condition-manager.js';
import RPGSpellManager from '../../../../core/rpg-spell-manager.js';
import { recoverOnRest } from '../../../../core/rpg-character-manager.js';
import RPGClassResourceManager from '../../../../core/rpg-class-resource-manager.js';
import RPGPartyManager from '../../../../core/rpg-party-manager.js';
import RPGDungeonManager from '../../../../core/rpg-dungeon-manager.js';
import RPGPvPManager from '../../../../core/rpg-pvp-manager.js';
import { buildPvpBoardEmbed, buildPvpActionRow } from './pvpBoard.js';
import RPGLeaderboardManager from '../../../../core/rpg-leaderboard-manager.js';
import { goalText, progressText, whereToFind } from '../../../../core/rpg-quest-goals.js';
import { registerRPGMessage, setRPGChannel, getRPGChannel } from '../../../../core/rpg-reply-handler.js';
import { createProgressBar } from '../utils.js';
import { buildQuickMenu } from '../../../../interactions/buttons/rpg_quick_actions.js';
import { askFirst } from '../../../../interactions/buttons/are_you_sure.js';
import { themeColor } from '../../../../core/guild-theme.js';
import { awardAchievement } from '../../../../core/achievement-hooks.js';
import { onlyOnce } from '../../../../core/only-once.js';

/**
 * Handle campaign subcommands
 */
export async function handleCampaign(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (subcommand === 'create') {
        if (!character) {
            await interaction.reply({
                content: 'You need a character first. Create one with `/rpg character create` or import from D&D Beyond.',
                ephemeral: true
            });
            return;
        }

        await interaction.deferReply();

        const name = interaction.options.getString('name', true);
        const type = interaction.options.getString('type', true);
        const theme = interaction.options.getString('theme') || 'classic fantasy';
        const difficulty = interaction.options.getString('difficulty') || 'normal';

        const wanted = interaction.options.getString('adventure');
        const adventure = await RPGCampaignManager.findModule(wanted);
        if (!adventure && (wanted || type === 'official')) {
            const list = (await RPGCampaignManager.getModules()).map((m) => `\`${m.module_id}\` ${m.module_name}, levels ${m.min_level} to ${m.max_level}`);
            await interaction.editReply({
                content: `${wanted ? `I don't know the adventure "${wanted}".` : 'Which adventure do you want to play?'} Add one of these to the command, for example \`adventure:${list.length ? list[0].split('`')[1] : 'lmop'}\`:\n${list.join('\n')}`.slice(0, 2000),
                allowedMentions: { parse: [] }
            });
            return;
        }
        const setting = interaction.options.getString('setting') || adventure?.setting || 'Forgotten Realms';

        let campaign;
        try {
            campaign = await RPGCampaignManager.createCampaign(
                interaction.guild.id,
                interaction.user.id,
                { name, type, setting, theme, difficulty, moduleId: adventure?.module_id ?? null }
            );
        } catch (err) {
            await interaction.editReply({ content: `Could not create campaign: ${err.message}` });
            return;
        }

        // Auto-join the creator's character; a failure here (e.g. character already in
        // another campaign) should surface a helpful message, not the generic catch-all.
        // Nobody would be in the new campaign then, so it does not stay.
        try {
            await RPGCampaignManager.joinCampaign(
                campaign.campaign_id,
                interaction.user.id,
                character.character_id
            );
        } catch (err) {
            await RPGCampaignManager.endCampaign(campaign.campaign_id, 'abandoned');
            await interaction.editReply({ content: `Could not create campaign: ${err.message}` });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`Campaign Created: ${campaign.campaign_name}`)
            .setDescription(`Your AI Dungeon Master awaits!`)
            .addFields(
                { name: 'Type', value: type.charAt(0).toUpperCase() + type.slice(1), inline: true },
                { name: 'Setting', value: setting, inline: true },
                { name: 'Difficulty', value: difficulty.charAt(0).toUpperCase() + difficulty.slice(1), inline: true },
                { name: 'Theme', value: theme, inline: true },
                { name: 'Campaign ID', value: `#${campaign.campaign_id}`, inline: true },
                { name: 'Players', value: `1/${campaign.max_players}`, inline: true },
                ...(adventure ? [{ name: 'Adventure', value: adventure.module_name, inline: true }] : [])
            )
            .addFields({
                name: 'Next Steps',
                value: `1. Have friends join: \`/rpg campaign join ${campaign.campaign_id}\`\n2. Start playing: \`/rpg session start\`\n3. Take actions: \`/rpg play action <what you do>\``
            })
            .setFooter({ text: 'Your adventure begins...' });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'list') {
        await interaction.deferReply();

        const campaigns = await RPGCampaignManager.listCampaigns(interaction.guild.id);

        if (campaigns.length === 0) {
            await interaction.editReply({
                content: 'No active campaigns in this server. Create one with `/rpg campaign create`'
            });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('Active Campaigns')
            .setDescription(`${campaigns.length} campaign(s) available`);

        for (const camp of campaigns.slice(0, 25)) {
            const statusEmoji = camp.status === 'active' ? '🟢' : camp.status === 'paused' ? '🟡' : '⚪';
            embed.addFields({
                name: `${statusEmoji} ${camp.campaign_name} (ID: ${camp.campaign_id})`,
                value: `**Type:** ${camp.campaign_type} | **Setting:** ${camp.setting}\n**Players:** ${camp.player_count}/${camp.max_players} | **Sessions:** ${camp.session_count}`,
                inline: false
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'join') {
        if (!character) {
            await interaction.reply({
                content: 'You need a character to join a campaign. Create one with `/rpg character create`',
                ephemeral: true
            });
            return;
        }

        await interaction.deferReply();

        const campaignValue = interaction.options.getString('campaign', true);
        const campaignId = parseInt(campaignValue);

        if (isNaN(campaignId)) {
            await interaction.editReply({ content: 'Invalid campaign selection.' });
            return;
        }

        let result;
        try {
            result = await RPGCampaignManager.joinCampaign(
                campaignId,
                interaction.user.id,
                character.character_id
            );
        } catch (err) {
            await interaction.editReply({ content: `Could not join campaign: ${err.message}` });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle('Joined Campaign!')
            .setDescription(`**${result.character}** has joined **${result.campaign}**!`)
            .setFooter({ text: 'Use /rpg session start when ready to play' });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'leave') {
        await interaction.deferReply();

        const campaign = await RPGCampaignManager.getUserActiveCampaign(
            interaction.user.id,
            interaction.guild.id
        );

        if (!campaign) {
            await interaction.editReply({ content: 'You are not in any campaign.' });
            return;
        }

        const { closed } = await RPGCampaignManager.leaveCampaign(campaign.campaign_id, interaction.user.id);
        await interaction.editReply({ content: `You have left **${campaign.campaign_name}**.${closed ? ' Nobody else was in it, so the campaign has ended.' : ''}` });
    }

    else if (subcommand === 'end') {
        const typed = interaction.options.getString('campaign');
        const campaign = typed
            ? await RPGCampaignManager.getOpenCampaign(Number(/\d+/.exec(typed)?.[0]) || 0, interaction.guild.id)
            : await RPGCampaignManager.getUserActiveCampaign(interaction.user.id, interaction.guild.id);
        if (!campaign) {
            await interaction.reply({
                content: typed ? 'There is no open campaign with that number here. `/rpg campaign list` shows the numbers.' : 'You are not in any campaign. To end another one, add its number from `/rpg campaign list`.',
                ephemeral: true
            });
            return;
        }
        if (!await mayEndCampaign(interaction, campaign.campaign_id)) {
            await interaction.reply({ content: `Only the player who has been in **${campaign.campaign_name}** longest, or somebody with Manage Server, can end it. You can leave it with \`/rpg campaign leave\`.`, ephemeral: true, allowedMentions: { parse: [] } });
            return;
        }
        await askFirst(interaction, 'campaign', `End **${campaign.campaign_name}** for everybody in it? The story stops here and cannot be reopened. Characters keep their level, items and gold.`, { yes: 'End campaign', arg: campaign.campaign_id });
    }

    else if (subcommand === 'info') {
        await interaction.deferReply();

        const campaign = await RPGCampaignManager.getUserActiveCampaign(
            interaction.user.id,
            interaction.guild.id
        );

        if (!campaign) {
            await interaction.editReply({
                content: 'You are not in any campaign. Join one with `/rpg campaign join` or create with `/rpg campaign create`'
            });
            return;
        }

        const fullCampaign = await RPGCampaignManager.getCampaign(campaign.campaign_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(fullCampaign.campaign_name)
            .addFields(
                { name: 'Type', value: fullCampaign.campaign_type, inline: true },
                { name: 'Setting', value: fullCampaign.setting, inline: true },
                { name: 'Difficulty', value: fullCampaign.difficulty, inline: true },
                { name: 'Theme', value: fullCampaign.theme || 'Classic Fantasy', inline: true },
                { name: 'Sessions', value: fullCampaign.session_count.toString(), inline: true },
                { name: 'Status', value: fullCampaign.status, inline: true }
            );
        const adventure = await RPGCampaignManager.findModule(fullCampaign.module_id);
        if (adventure) embed.addFields({ name: 'Adventure', value: adventure.module_name, inline: true });

        if (fullCampaign.players && fullCampaign.players.length > 0) {
            const playerList = fullCampaign.players.map(p =>
                `**${p.character_name}** - Level ${p.level} ${p.class}`
            ).join('\n');
            embed.addFields({ name: 'Party', value: playerList });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'modules') {
        await interaction.deferReply();

        const modules = await RPGCampaignManager.getModules();

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle('Official D&D Campaign Modules')
            .setDescription('Pre-built adventures for your AI DM campaign');

        for (const mod of modules) {
            embed.addFields({
                name: `${mod.module_name} (${mod.module_id})`,
                value: `${mod.description}\n**Levels:** ${mod.min_level}-${mod.max_level} | **Sessions:** ~${mod.estimated_sessions} | **Setting:** ${mod.setting}`,
                inline: false
            });
        }

        embed.setFooter({ text: `Play one: /rpg campaign create <name> official adventure:${modules[0]?.module_id || 'lmop'}` });

        await interaction.editReply({ embeds: [embed] });
    }
}

/** Its longest-standing player (the creator, until they leave) or staff. */
async function mayEndCampaign(interaction, campaignId) {
    return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild))
        || await RPGCampaignManager.getOwner(campaignId) === interaction.user.id;
}

/** The "yes" to /rpg campaign end (interactions/buttons/are_you_sure.js) */
export async function endCampaignForSure(interaction, campaignId) {
    const campaign = await RPGCampaignManager.getOpenCampaign(Number(campaignId) || 0, interaction.guild.id);
    if (!campaign) return 'That campaign has ended already.';
    if (!await mayEndCampaign(interaction, campaign.campaign_id)) return 'You can no longer end this campaign. Nothing was changed.';
    return await RPGCampaignManager.endCampaign(campaign.campaign_id)
        ? `**${campaign.campaign_name}** has ended. Its players can start or join another campaign.`
        : 'That campaign has ended already.';
}

/**
 * Handle session subcommands
 */
export async function handleSession(interaction, subcommand, characterManager) {
    if (subcommand === 'join') {
        await interaction.deferReply();

        const character = await characterManager.getCharacter(
            interaction.user.id,
            interaction.guild.id
        );

        if (!character) {
            await interaction.editReply({
                content: 'You need to create a character first with `/rpg character create`'
            });
            return;
        }

        // Find the active campaign running in this channel, then its active session
        const channelCampaign = await RPGAiDungeonMaster.getActiveCampaignInChannel(
            interaction.channel.id,
            interaction.guild.id
        );
        const session = channelCampaign
            ? await RPGCampaignManager.getActiveSession(channelCampaign.campaign_id)
            : null;

        if (!session) {
            await interaction.editReply({
                content: 'No active session in this channel. Ask the DM to start one with `/rpg session start`'
            });
            return;
        }

        // Join the campaign. A throw here (e.g. already a member) should surface a
        // helpful message rather than the generic top-level error catch.
        try {
            await RPGCampaignManager.joinCampaign(
                session.campaign_id,
                interaction.user.id,
                character.character_id
            );
        } catch (err) {
            await interaction.editReply({ content: `Could not join the session: ${err.message}` });
            return;
        }

        await interaction.editReply({
            content: `**${character.character_name}** has joined the adventure!`
        });
    }

    else if (subcommand === 'start') {
        await interaction.deferReply();

        const campaign = await RPGCampaignManager.getUserActiveCampaign(
            interaction.user.id,
            interaction.guild.id
        );

        if (!campaign) {
            await interaction.editReply({
                content: 'You need to join or create a campaign first. Use `/rpg campaign create` or `/rpg campaign join`'
            });
            return;
        }

        // Creates the dnd_sessions row AND generates the AI DM opening narrative
        const session = await RPGCampaignManager.startSession(
            campaign.campaign_id,
            interaction.channel.id,
            interaction.user.id
        );

        // Replying to the story works in the server's RPG channel. The first story of a server sets it; a channel that is set stays
        // (/rpg settings channel, or the RPG page).
        const playChannel = await getRPGChannel(interaction.guild.id);
        if (!playChannel) await setRPGChannel(interaction.guild.id, interaction.channel.id);
        const repliesHere = !playChannel || playChannel === interaction.channel.id;

        const opening = session.opening || '*The adventure continues...*';
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`Session ${session.session_number}${session.resumed ? ' goes on' : ''}: ${campaign.campaign_name}`)
            .setDescription(opening.length > 4000 ? `${opening.slice(0, 3997)}...` : opening)
            .setFooter({ text: repliesHere ? 'Use /rpg play action to interact | reply or @mention to continue' : 'Use /rpg play action to interact' });
        if (!repliesHere) {
            embed.addFields({ name: 'Where to play', value: `Replying to the story works in <#${playChannel}>. Here, use \`/rpg play action\`.` });
        }

        if (session.location && session.location !== 'Unknown Location') {
            embed.setAuthor({ name: `📍 ${session.location}` });
        }

        // Register this message for reply tracking
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, session.session_id, interaction.user.id);
    }

    else if (subcommand === 'end') {
        await interaction.deferReply();

        const campaign = await RPGCampaignManager.getUserActiveCampaign(
            interaction.user.id,
            interaction.guild.id
        );

        if (!campaign) {
            await interaction.editReply({ content: 'You are not in any campaign.' });
            return;
        }

        const session = await RPGCampaignManager.endSession(campaign.campaign_id);

        if (!session) {
            await interaction.editReply({
                content: 'There is no active session to end. Start one with `/rpg session start`.'
            });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle(`Session ${session.session_number} Ended`)
            .setDescription(session.summary || 'The session has ended.')
            .addFields(
                { name: 'Messages', value: (session.messageCount ?? 0).toString(), inline: true },
                { name: 'XP Earned', value: (session.xpGained ?? 0).toString(), inline: true }
            );

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'recap') {
        await interaction.deferReply();

        const campaign = await RPGCampaignManager.getUserActiveCampaign(
            interaction.user.id,
            interaction.guild.id
        );

        if (!campaign) {
            await interaction.editReply({ content: 'You are not in any campaign.' });
            return;
        }

        // Pull the most recent session's stored scene/summary for this campaign
        const [rows] = await pool.execute(
            `SELECT current_scene, summary, session_number
             FROM dnd_sessions
             WHERE campaign_id = ?
             ORDER BY session_id DESC LIMIT 1`,
            [campaign.campaign_id]
        );

        const recap = rows[0]?.summary || rows[0]?.current_scene || null;

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`The Story So Far: ${campaign.campaign_name}`)
            .setDescription(recap || 'Your adventure is just beginning...');

        await interaction.editReply({ embeds: [embed] });
    }
}

/**
 * Handle settings subcommands
 */
export async function handleSettings(interaction, subcommand) {
    if (subcommand === 'channel') {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            await interaction.reply({ content: 'Only members with the Manage Server permission can choose the RPG channel.', ephemeral: true });
            return;
        }
        const channel = interaction.options.getChannel('channel');
        const typed = interaction.options.getRaw?.('channel');
        if (!channel && typed) {
            await interaction.reply({ content: `I can't find a channel called "${typed.slice(0, 100)}". Nothing was changed.`, ephemeral: true, allowedMentions: { parse: [] } });
            return;
        }

        const saved = await setRPGChannel(interaction.guild.id, channel?.id ?? null);
        await interaction.reply({
            content: !saved ? 'The RPG channel could not be saved. Try again in a moment.'
                : channel ? `The RPG channel is now ${channel}. Replies to the story and messages that mention me are read as in-game actions there. \`/rpg\` commands keep working in every channel.`
                    : 'There is no RPG channel now: replies and mentions are not read as in-game actions anywhere. `/rpg` commands keep working in every channel.',
            ephemeral: true
        });
    }

    else if (subcommand === 'view') {
        const channelId = await getRPGChannel(interaction.guild.id);
        const channelText = channelId
            ? `<#${channelId}>\nReplies to the story and messages that mention me are read as in-game actions there.`
            : 'None. Replies and mentions are not read as in-game actions; `/rpg` commands work in every channel.';

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('RPG Settings')
            .addFields(
                { name: 'RPG channel', value: channelText, inline: false }
            );

        await interaction.reply({ embeds: [embed], ephemeral: true });
    }
}

/**
 * Handle spell subcommands
 */
export async function handleSpell(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    if (subcommand === 'cast') {
        await interaction.deferReply();

        const spellName = interaction.options.getString('name', true);
        const level = interaction.options.getInteger('level');

        let result;
        try {
            result = await RPGSpellManager.castSpell(character.character_id, spellName, level);
        } catch (err) {
            await interaction.editReply({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'danger')).setTitle('Casting Failed').setDescription(err.message)]
            });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`${character.character_name} casts ${result.spell}!`)
            .setDescription(result.description || `A level ${result.level} ${result.school || ''} spell.`);

        if (result.castAt > result.level) {
            embed.addFields({ name: 'Cast At', value: `Level ${result.castAt}`, inline: true });
        }
        if (result.damage) {
            embed.addFields({ name: 'Damage', value: `${result.damage.total} ${result.damage.type || ''}`.trim(), inline: true });
        }
        if (result.healing) {
            embed.addFields({ name: 'Healing', value: `${result.healing.total} HP`, inline: true });
        }
        if (result.attackRoll) {
            embed.addFields({ name: 'Attack Roll', value: `${result.attackRoll.total}${result.attackRoll.critical ? ' (CRIT!)' : ''}`, inline: true });
        }
        if (result.saveType) {
            embed.addFields({ name: 'Save', value: `${result.saveType.toUpperCase()} DC ${result.saveDC}`, inline: true });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'slots') {
        await interaction.deferReply();

        const slots = await RPGSpellManager.getSpellSlots(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`${character.character_name}'s Spell Slots`);

        let slotsText = '';
        for (const slot of slots) {
            if (slot.total > 0) {
                const filled = '●'.repeat(slot.available);
                const empty = '○'.repeat(slot.total - slot.available);
                slotsText += `**Level ${slot.level}:** ${filled}${empty} (${slot.available}/${slot.total})\n`;
            }
        }

        embed.setDescription(slotsText || 'No spell slots available');
        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'known') {
        await interaction.deferReply();

        const spells = await RPGSpellManager.getKnownSpells(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`${character.character_name}'s Known Spells`);

        if (spells.length === 0) {
            embed.setDescription('No spells known yet. Learn one with `/rpg spell learn`.');
        } else {
            const byLevel = {};
            for (const spell of spells) {
                if (!byLevel[spell.spell_level]) byLevel[spell.spell_level] = [];
                byLevel[spell.spell_level].push(spell.spell_name);
            }

            for (const [level, names] of Object.entries(byLevel)) {
                embed.addFields({
                    name: level === '0' ? 'Cantrips' : `Level ${level}`,
                    value: names.join(', '),
                    inline: false
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'learn') {
        await interaction.deferReply();

        const spellName = interaction.options.getString('name', true);
        try {
            const spell = await RPGSpellManager.learnSpell(character.character_id, spellName);
            await interaction.editReply({
                content: `${character.character_name} learned **${spell.spell_name}**!`
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'prepare') {
        await interaction.deferReply();

        const spellName = interaction.options.getString('name', true);
        try {
            await RPGSpellManager.prepareSpell(character.character_id, spellName);
            await interaction.editReply({
                content: `${character.character_name} prepared **${spellName}** for casting.`
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }
}

/**
 * Handle resource subcommands
 */
export async function handleResource(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    if (subcommand === 'view') {
        await interaction.deferReply();

        const resources = await RPGClassResourceManager.getResources(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle(`${character.character_name}'s Class Resources`);

        if (resources.length === 0) {
            embed.setDescription('No class resources available for your class.');
        } else {
            for (const resource of resources) {
                if (resource.isUnlimited) {
                    embed.addFields({ name: resource.name, value: 'Unlimited', inline: false });
                } else {
                    const bar = createProgressBar(resource.current, resource.max);
                    embed.addFields({
                        name: resource.name,
                        value: `${bar} ${resource.current}/${resource.max}`,
                        inline: false
                    });
                }
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'use') {
        await interaction.deferReply();

        const resourceName = interaction.options.getString('name', true);
        const amount = interaction.options.getInteger('amount') || 1;

        try {
            const result = await RPGClassResourceManager.useResource(character.character_id, resourceName, amount);
            const remainingText = result.remaining === 'unlimited'
                ? 'unlimited'
                : `${result.remaining}/${result.max}`;
            const conditionText = result.condition ? ` You are now **${result.condition}**.` : '';
            await interaction.editReply({
                content: `Used ${amount} ${result.resourceName}. Remaining: ${remainingText}.${conditionText}`
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'rest') {
        await interaction.deferReply();

        const restType = interaction.options.getString('type', true) === 'long' ? 'long' : 'short';
        // Class resources + spell slots (long rest / Warlock short rest) + timed conditions
        const recovery = await recoverOnRest(character.character_id, restType, character.class);
        const restored = recovery.resources;

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'success'))
            .setTitle(`${restType === 'long' ? 'Long' : 'Short'} Rest Complete`)
            .setDescription(`${character.character_name} takes a ${restType} rest.`);

        if (recovery.slotsRestored) {
            embed.addFields({ name: 'Spell Slots', value: 'Restored', inline: true });
        }

        if (restored && restored.length > 0) {
            embed.addFields({
                name: 'Resources Restored',
                value: restored.map(r => `**${r.name}** → ${r.restored}`).join('\n'),
                inline: false
            });
        } else {
            embed.addFields({
                name: 'Resources Restored',
                value: 'No class resources to restore.',
                inline: false
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }
}

/**
 * Handle condition subcommands
 */
export async function handleCondition(interaction, subcommand, characterManager) {
    if (subcommand === 'list') {
        await interaction.deferReply();

        const conditions = await RPGConditionManager.getAllConditions();

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle('D&D 5e Conditions')
            .setDescription('Status conditions that can affect creatures');

        for (const condition of conditions) {
            const desc = condition.description || '';
            embed.addFields({
                name: `${condition.icon_emoji || ''} ${condition.condition_name}`.trim(),
                value: desc.length > 100 ? desc.substring(0, 100) + '...' : (desc || 'No description'),
                inline: true
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'info') {
        await interaction.deferReply();

        const conditionName = interaction.options.getString('name', true);
        const condition = await RPGConditionManager.getCondition(conditionName);

        if (!condition) {
            await interaction.editReply({ content: `Unknown condition: ${conditionName}` });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle(`${condition.icon_emoji || ''} ${condition.condition_name}`.trim())
            .setDescription(condition.description || 'No description available.');

        if (condition.effects && Object.keys(condition.effects).length > 0) {
            const effectLines = Object.entries(condition.effects)
                .map(([key, value]) => value === true ? `• ${key.replace(/_/g, ' ')}` : `• ${key.replace(/_/g, ' ')}: ${value}`);
            embed.addFields({
                name: 'Mechanical Effects',
                value: effectLines.join('\n'),
                inline: false
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'active') {
        const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

        if (!character) {
            await interaction.reply({
                content: 'You need a character first. Create one with `/rpg character create`',
                ephemeral: true
            });
            return;
        }

        await interaction.deferReply();

        const conditions = await RPGConditionManager.getCharacterConditions(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'danger'))
            .setTitle(`${character.character_name}'s Active Conditions`);

        if (conditions.length === 0) {
            embed.setDescription('No active conditions. You\'re in good shape!');
        } else {
            for (const cond of conditions) {
                embed.addFields({
                    name: `${cond.emoji || ''} ${cond.name}`.trim(),
                    value: `Duration: ${cond.durationRemaining ? `${cond.durationRemaining} rounds` : 'Until removed'}`,
                    inline: true
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    // === Absorbed from rpg-status.js (formerly /rpgstatus condition) ===

    else if (subcommand === 'deathsave') {
        const character = await characterManager.getActiveCharacter(interaction.user.id, interaction.guild.id);
        if (!character) {
            await interaction.reply({
                content: '❌ You don\'t have an active character. Use `/rpg character create` first!',
                ephemeral: true
            });
            return;
        }

        await interaction.deferReply();

        const result = await characterManager.makeDeathSave(character.character_id);

        if (result.error) {
            await interaction.editReply({ content: `❌ ${result.error}` });
            return;
        }

        const embed = new EmbedBuilder()
            .setTitle('💀 Death Saving Throw')
            .setDescription(`**${character.character_name}** is fighting for their life!`);

        if (result.criticalSuccess) {
            embed.setColor(themeColor(interaction.guildId, 'warning'))
                .addFields({ name: '🎲 Roll', value: `**NAT 20!**`, inline: true })
                .addFields({ name: '✨ Result', value: 'You regain 1 HP and are conscious!', inline: false });
        } else if (result.criticalFailure) {
            embed.setColor(themeColor(interaction.guildId, 'danger'))
                .addFields({ name: '🎲 Roll', value: `**NAT 1!** (2 failures)`, inline: true });
        } else {
            embed.setColor(result.success ? '#4CAF50' : '#F44336')
                .addFields({ name: '🎲 Roll', value: `${result.roll} ${result.success ? '✅' : '❌'}`, inline: true });
        }

        if (!result.criticalSuccess) {
            embed.addFields(
                { name: '✅ Successes', value: `${'●'.repeat(result.successes)}${'○'.repeat(3 - result.successes)}`, inline: true },
                { name: '❌ Failures', value: `${'●'.repeat(result.failures)}${'○'.repeat(3 - result.failures)}`, inline: true }
            );

            if (result.stable) {
                embed.addFields({ name: '🛡️ Status', value: '**STABILIZED!** You are unconscious but no longer dying.', inline: false });
            } else if (result.dead) {
                embed.addFields({ name: '💀 Status', value: '**DEAD.** Your journey has come to an end.', inline: false });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'exhaustion') {
        const character = await characterManager.getActiveCharacter(interaction.user.id, interaction.guild.id);
        if (!character) {
            await interaction.reply({
                content: '❌ You don\'t have an active character. Use `/rpg character create` first!',
                ephemeral: true
            });
            return;
        }

        const action = interaction.options.getString('action') || 'view';

        if (action === 'view') {
            const level = character.exhaustion_level || 0;
            const effects = characterManager.getExhaustionEffects(level);

            const embed = new EmbedBuilder()
                .setTitle('😰 Exhaustion Status')
                .setColor(level === 0 ? '#4CAF50' : level < 3 ? '#FF9800' : '#F44336')
                .setDescription(`**${character.character_name}**`)
                .addFields({
                    name: 'Current Level',
                    value: level === 0 ? '✨ None (Fully Rested)' : `**Level ${level}**/6`,
                    inline: true
                });

            if (level > 0) {
                embed.addFields({
                    name: 'Active Effects',
                    value: effects.join('\n'),
                    inline: false
                });
            }

            embed.setFooter({ text: 'Long rests reduce exhaustion by 1 level' });

            await interaction.reply({ embeds: [embed] });
        }
        else if (action === 'add') {
            await interaction.deferReply();
            const result = await characterManager.addExhaustion(character.character_id, 1);

            const embed = new EmbedBuilder()
                .setTitle('😰 Exhaustion Increased')
                .setColor(result.dead ? '#000000' : '#F44336')
                .setDescription(result.message)
                .addFields({
                    name: 'Level',
                    value: `${result.previousLevel} → **${result.newLevel}**`,
                    inline: true
                });

            await interaction.editReply({ embeds: [embed] });
        }
        else if (action === 'remove') {
            await interaction.deferReply();

            const currentLevel = character.exhaustion_level || 0;
            if (currentLevel === 0) {
                await interaction.editReply({ content: '✨ Character has no exhaustion to remove.' });
                return;
            }

            const result = await characterManager.removeExhaustion(character.character_id, 1);

            const embed = new EmbedBuilder()
                .setTitle('😌 Exhaustion Reduced')
                .setColor(themeColor(interaction.guildId, 'success'))
                .setDescription(result.message)
                .addFields({
                    name: 'Level',
                    value: `${result.previousLevel} → **${result.newLevel}**`,
                    inline: true
                });

            await interaction.editReply({ embeds: [embed] });
        }
    }

    else if (subcommand === 'inspiration') {
        const character = await characterManager.getActiveCharacter(interaction.user.id, interaction.guild.id);
        if (!character) {
            await interaction.reply({
                content: '❌ You don\'t have an active character. Use `/rpg character create` first!',
                ephemeral: true
            });
            return;
        }

        const action = interaction.options.getString('action') || 'view';

        if (action === 'view') {
            const hasInspiration = character.inspiration === 1;

            const embed = new EmbedBuilder()
                .setTitle('✨ Inspiration')
                .setColor(hasInspiration ? '#FFD700' : '#9E9E9E')
                .setDescription(`**${character.character_name}**`)
                .addFields({
                    name: 'Status',
                    value: hasInspiration ? '✨ **You have Inspiration!**\nUse it for advantage on any roll.' : '○ No inspiration',
                    inline: false
                });

            embed.setFooter({ text: 'Inspiration is granted by the DM for great roleplay!' });

            await interaction.reply({ embeds: [embed] });
        }
        else if (action === 'use') {
            const result = await characterManager.useInspiration(character.character_id);

            if (!result.success) {
                await interaction.reply({ content: `❌ ${result.message}`, ephemeral: true });
                return;
            }

            const embed = new EmbedBuilder()
                .setTitle('✨ Inspiration Used!')
                .setColor(themeColor(interaction.guildId, 'warning'))
                .setDescription(`**${character.character_name}** uses their inspiration!`)
                .addFields({
                    name: 'Effect',
                    value: 'Roll your next d20 roll with **advantage** (roll twice, take higher)',
                    inline: false
                });

            await interaction.reply({ embeds: [embed] });
        }
        else if (action === 'grant') {
            await characterManager.grantInspiration(character.character_id);

            const embed = new EmbedBuilder()
                .setTitle('✨ Inspiration Granted!')
                .setColor(themeColor(interaction.guildId, 'warning'))
                .setDescription(`**${character.character_name}** has been granted inspiration!`)
                .addFields({
                    name: 'How to Use',
                    value: 'Use `/rpg condition inspiration` action:use to spend it.',
                    inline: false
                });

            await interaction.reply({ embeds: [embed] });
        }
    }
}

/**
 * Handle stats/leaderboard subcommands
 */
export async function handleStats(interaction, subcommand, characterManager) {
    if (subcommand === 'leaderboard') {
        await interaction.deferReply();

        const type = interaction.options.getString('type') || 'level';
        const leaderboard = await RPGLeaderboardManager.getLeaderboard(interaction.guild.id, type);

        const typeNames = {
            level: 'Highest Level',
            gold: 'Wealthiest',
            monsters_killed: 'Monster Slayers',
            quests_completed: 'Quest Masters',
            dungeons_cleared: 'Dungeon Delvers',
            pvp_wins: 'PvP Champions',
            pvp_elo: 'PvP Rating'
        };

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle(`RPG Leaderboard: ${typeNames[type] || type}`);

        if (leaderboard.length === 0) {
            embed.setDescription('No entries yet. Start playing to appear on the leaderboard!');
        } else {
            let description = '';
            for (let i = 0; i < leaderboard.length && i < 10; i++) {
                const entry = leaderboard[i];
                const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                description += `${medal} **${entry.character_name}** - ${entry.value}\n`;
            }
            embed.setDescription(description);
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'achievements') {
        await interaction.deferReply();

        const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);
        if (!character) {
            await interaction.editReply({ content: 'You need a character first. Create one with `/rpg character create`' });
            return;
        }

        const achievements = await RPGLeaderboardManager.getCharacterAchievements(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`${character.character_name}'s Achievements`);

        if (achievements.length === 0) {
            embed.setDescription('No achievements yet. Keep adventuring!');
        } else {
            for (const ach of achievements) {
                embed.addFields({
                    name: `${ach.icon_emoji || '🏆'} ${ach.name}`,
                    value: ach.description || '​',
                    inline: true
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'progress') {
        await interaction.deferReply();

        const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);
        if (!character) {
            await interaction.editReply({ content: 'You need a character first. Create one with `/rpg character create`' });
            return;
        }

        const progress = await RPGLeaderboardManager.getAchievementProgress(character.character_id);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('Achievement Progress');

        if (progress.length === 0) {
            embed.setDescription('All achievements earned, or none to track yet!');
        } else {
            for (const p of progress.slice(0, 15)) {
                const bar = createProgressBar(p.current, p.required);
                embed.addFields({
                    name: `${p.icon_emoji || ''} ${p.name}`.trim(),
                    value: `${bar} ${p.current}/${p.required} (${p.percentage}%)`,
                    inline: false
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'server') {
        await interaction.deferReply();

        const stats = await RPGLeaderboardManager.getGuildStats(interaction.guild.id);
        const c = stats.characters || {};
        const p = stats.pvp || {};

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('Server RPG Statistics')
            .addFields(
                { name: 'Total Characters', value: (c.total_characters ?? 0).toString(), inline: true },
                { name: 'Average Level', value: c.avg_level ? Number(c.avg_level).toFixed(1) : '0', inline: true },
                { name: 'Highest Level', value: (c.max_level ?? 0).toString(), inline: true },
                { name: 'Monsters Slain', value: (c.total_monsters_killed ?? 0).toString(), inline: true },
                { name: 'Dungeons Cleared', value: (c.total_dungeons ?? 0).toString(), inline: true },
                { name: 'Gold in Circulation', value: (c.total_gold ?? 0).toString(), inline: true },
                { name: 'PvP Players', value: (p.pvp_players ?? 0).toString(), inline: true },
                { name: 'PvP Matches', value: (p.total_matches ?? 0).toString(), inline: true }
            );

        if (stats.classDistribution && stats.classDistribution.length > 0) {
            embed.addFields({
                name: 'Class Distribution',
                value: stats.classDistribution.map(cd => `${cd.class}: ${cd.count}`).join(' | '),
                inline: false
            });
        }

        await interaction.editReply({ embeds: [embed] });
    }
}

/**
 * Handle play subcommands (AI DM interaction)
 */
export async function handlePlay(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character to play. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const campaign = await RPGCampaignManager.getUserActiveCampaign(
        interaction.user.id,
        interaction.guild.id
    );

    if (!campaign) {
        await interaction.reply({
            content: 'You need to be in an active campaign. Join or create one first.',
            ephemeral: true
        });
        return;
    }

    // Resolve the active session for this campaign (shared by play actions)
    const playSubcommands = ['action', 'say', 'examine'];
    let activeSession = null;
    if (playSubcommands.includes(subcommand)) {
        activeSession = await RPGCampaignManager.getActiveSession(campaign.campaign_id);
        if (!activeSession) {
            const notStarted = 'There is no active session. Start one with `/rpg session start` first.';
            if (interaction.deferred || interaction.replied) {
                await interaction.editReply({ content: notStarted });
            } else {
                await interaction.reply({ content: notStarted, ephemeral: true });
            }
            return;
        }
    }

    // Build a play-response embed from a processPlayerAction() result.
    // Null-guard the response so a failed/empty AI DM result still yields a valid embed
    // instead of throwing (which would surface as the generic top-level error).
    const buildPlayEmbed = (response, color) => {
        response = response || {};
        const embed = new EmbedBuilder()
            .setColor(response.combatInitiated || response.inCombat ? '#FF0000' : color)
            .setDescription(
                (response.narration || '*The Dungeon Master considers your move...*').length > 3500
                    ? response.narration.substring(0, 3500) + '...'
                    : (response.narration || '*The Dungeon Master considers your move...*')
            );

        if (response.location && response.location !== 'Unknown Location') {
            embed.setAuthor({ name: `📍 ${response.location}` });
        }
        if (response.statusBar) {
            embed.addFields({ name: `📊 ${character.character_name}`, value: response.statusBar, inline: false });
        }
        const rewards = [];
        if (response.goldGained > 0) rewards.push(`💰 ${response.goldGained} gold`);
        if (response.xpGained > 0) rewards.push(`✨ ${response.xpGained} XP`);
        if (response.loot && response.loot.length > 0) {
            rewards.push(...response.loot.map(l => `🎁 ${l.item}${l.quantity > 1 ? ` x${l.quantity}` : ''}`));
        }
        if (rewards.length > 0) {
            embed.addFields({ name: '🏆 Rewards', value: rewards.join(' | '), inline: false });
        }
        embed.setFooter({ text: `${character.character_name} | reply or @mention to continue` });
        return embed;
    };

    if (subcommand === 'action') {
        await interaction.deferReply();

        const action = interaction.options.getString('action', true);
        const response = await RPGAiDungeonMaster.processPlayerAction(
            activeSession.session_id, character.character_id, action, 'action'
        );

        const embed = buildPlayEmbed(response, '#9B59B6');
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, activeSession.session_id, interaction.user.id);
    }

    else if (subcommand === 'say') {
        await interaction.deferReply();

        const dialogue = interaction.options.getString('dialogue', true);
        const response = await RPGAiDungeonMaster.processPlayerAction(
            activeSession.session_id, character.character_id, dialogue, 'dialogue'
        );

        const embed = buildPlayEmbed(response, '#3498DB');
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, activeSession.session_id, interaction.user.id);
    }

    else if (subcommand === 'examine') {
        await interaction.deferReply();

        const target = interaction.options.getString('target', true);
        const response = await RPGAiDungeonMaster.processPlayerAction(
            activeSession.session_id, character.character_id, `examine ${target}`, 'action'
        );

        const embed = buildPlayEmbed(response, '#E67E22').setTitle(`Examining: ${target}`);
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, activeSession.session_id, interaction.user.id);
    }

    else if (subcommand === 'menu') {
        await interaction.reply({
            content: 'What do you do? For a spell use `/rpg spell cast`, for your items `/rpg inventory view`.',
            components: buildQuickMenu(),
            ephemeral: true
        });
    }

    else if (subcommand === 'combat') {
        await interaction.deferReply();

        const combatAction = interaction.options.getString('action', true);
        const target = interaction.options.getString('target');
        const details = interaction.options.getString('details');

        const session = await RPGCampaignManager.getActiveSession(campaign.campaign_id);
        if (!session) {
            await interaction.editReply({ content: 'There is no active session. Start one with `/rpg session start` first.' });
            return;
        }

        const actionText = `${combatAction}${target ? ` ${target}` : ''}${details ? ` (${details})` : ''}`;
        const response = await RPGAiDungeonMaster.processPlayerAction(
            session.session_id, character.character_id, actionText, 'action'
        );

        const embed = buildPlayEmbed(response, '#E74C3C');
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, session.session_id, interaction.user.id);
    }

    else if (subcommand === 'explore') {
        await interaction.deferReply();

        const exploreAction = interaction.options.getString('action', true);
        const target = interaction.options.getString('target');

        const session = await RPGCampaignManager.getActiveSession(campaign.campaign_id);
        if (!session) {
            await interaction.editReply({ content: 'There is no active session. Start one with `/rpg session start` first.' });
            return;
        }

        const response = await RPGAiDungeonMaster.processPlayerAction(
            session.session_id, character.character_id, `${exploreAction}${target ? ` ${target}` : ''}`, 'action'
        );

        const embed = buildPlayEmbed(response, '#27AE60');
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, session.session_id, interaction.user.id);
    }

    else if (subcommand === 'social') {
        await interaction.deferReply();

        const socialAction = interaction.options.getString('action', true);
        const target = interaction.options.getString('target');
        const message = interaction.options.getString('message');

        const session = await RPGCampaignManager.getActiveSession(campaign.campaign_id);
        if (!session) {
            await interaction.editReply({ content: 'There is no active session. Start one with `/rpg session start` first.' });
            return;
        }

        const actionText = `${socialAction}${target ? ` ${target}` : ''}${message ? `: "${message}"` : ''}`;
        const response = await RPGAiDungeonMaster.processPlayerAction(
            session.session_id, character.character_id, actionText, message ? 'dialogue' : 'action'
        );

        const embed = buildPlayEmbed(response, '#9B59B6');
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, session.session_id, interaction.user.id);
    }

    else if (subcommand === 'rest') {
        await interaction.deferReply();

        const restType = interaction.options.getString('type', true);

        const session = await RPGCampaignManager.getActiveSession(campaign.campaign_id);
        if (!session) {
            await interaction.editReply({ content: 'There is no active session. Start one with `/rpg session start` first.' });
            return;
        }

        const response = await RPGAiDungeonMaster.processPlayerAction(
            session.session_id, character.character_id, `take a ${restType} rest`, 'action'
        );

        const embed = buildPlayEmbed(response, '#27AE60')
            .setTitle(`${restType === 'long' ? 'Long' : 'Short'} Rest`);
        const reply = await interaction.editReply({ embeds: [embed] });
        registerRPGMessage(interaction.channel.id, reply.id, session.session_id, interaction.user.id);
    }

    else if (subcommand === 'roll') {
        const rollType = interaction.options.getString('type', true);
        const advantageType = interaction.options.getString('advantage') || 'normal';

        const [type, ability] = rollType.split(':');

        if (type === 'skill') {
            const result = RPGDiceEngine.skillCheck(character, ability, advantageType);

            const embed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'primary'))
                .setTitle(`${result.skillName} Check`)
                .setDescription(`**${character.character_name}** rolls ${result.skillName}`)
                .addFields(
                    { name: 'Roll', value: result.d20.roll.toString(), inline: true },
                    { name: 'Modifier', value: RPGDiceEngine.formatModifier(result.totalModifier), inline: true },
                    { name: 'Total', value: `**${result.total}**`, inline: true }
                );

            await interaction.reply({ embeds: [embed] });
        } else if (type === 'save') {
            const result = RPGDiceEngine.savingThrow(character, ability, 15, advantageType);

            const embed = new EmbedBuilder()
                .setColor(result.success ? '#00FF00' : '#FF0000')
                .setTitle(`${result.abilityName} Saving Throw`)
                .setDescription(`**${character.character_name}** makes a ${result.abilityName} save`)
                .addFields(
                    { name: 'Roll', value: result.d20.roll.toString(), inline: true },
                    { name: 'Modifier', value: RPGDiceEngine.formatModifier(result.totalModifier), inline: true },
                    { name: 'Total', value: `**${result.total}**`, inline: true }
                );

            await interaction.reply({ embeds: [embed] });
        }
    }
}

/**
 * Handle combat subcommands (enemies, fight, attack, flee, item, status)
 * Turn-based PvE battle system backed by rpg-combat-manager + dnd_battles.
 */
export async function handleCombat(interaction, subcommand, characterManager, combatManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const cid = character.character_id;

    // Append condition/concentration notes from the combat manager to a round log
    // (kept under the 1024-char embed field limit).
    const withNotes = (text, notes) => {
        const full = Array.isArray(notes) && notes.length ? `${text}\n${notes.join('\n')}` : text;
        return full.length > 1024 ? `${full.slice(0, 1021)}...` : full;
    };

    // Render the current battle state as an embed
    const battleEmbed = (battle, extra = {}) => {
        const embed = new EmbedBuilder()
            .setColor(extra.color || '#E74C3C')
            .setTitle(extra.title || `⚔️ Battle: ${character.character_name} vs ${battle.enemy.name}`);
        const lines = [];
        lines.push(`**${character.character_name}** — ❤️ ${battle.character.health} HP`);
        lines.push(`**${battle.enemy.name}** — ❤️ ${battle.enemy.health} HP`);
        embed.setDescription(lines.join('\n'));
        if (extra.log) embed.addFields({ name: 'Round', value: extra.log, inline: false });
        embed.setFooter({ text: `Turn ${battle.turn} | /rpg combat attack · flee · item` });
        return embed;
    };

    if (subcommand === 'enemies') {
        await interaction.deferReply();

        const zone = character.current_zone || 'forest';
        let enemies = await combatManager.getEnemiesByZone(zone);
        if (enemies.length === 0) enemies = await combatManager.getAllEnemies();

        const embed = new EmbedBuilder()
            .setColor('#95A5A6')
            .setTitle('Enemies')
            .setDescription(enemies.length ? `Foes you may challenge (your level: ${character.level})` : 'No enemies defined.');

        for (const e of enemies.slice(0, 20)) {
            embed.addFields({
                name: `${e.enemy_name} (ID: ${e.enemy_id})`,
                value: `Lvl ${e.level} | ❤️ ${e.health} | 🗡️ ${e.damage} | 🛡️ ${e.defense} | Zone: ${e.zone}`,
                inline: true
            });
        }
        embed.setFooter({ text: 'Start a fight with /rpg combat fight enemy_id:<ID>' });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'fight') {
        await interaction.deferReply();

        const enemyId = interaction.options.getInteger('enemy_id', true);
        try {
            const battle = await combatManager.startBattle(cid, enemyId);
            await interaction.editReply({
                embeds: [battleEmbed(battle, { title: `⚔️ ${character.character_name} engages ${battle.enemy.name}!`, color: '#C0392B' })]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'attack') {
        await interaction.deferReply();

        try {
            const result = await combatManager.attack(cid);
            if (result.status === 'victory' || result.status === 'won') {
                const r = result.rewards || {};
                const embed = new EmbedBuilder()
                    .setColor(themeColor(interaction.guildId, 'success'))
                    .setTitle('🏆 Victory!')
                    .setDescription(`${character.character_name} is victorious!`)
                    .addFields(
                        { name: 'XP', value: `✨ ${r.exp || 0}`, inline: true },
                        { name: 'Gold', value: `💰 ${r.gold || 0}`, inline: true }
                    );
                if (r.leveledUp) embed.addFields({ name: 'Level Up!', value: `Now level ${r.newLevel}`, inline: true });
                if (r.quests?.length) embed.addFields({ name: 'Quests', value: r.quests.join('\n').slice(0, 1024), inline: false });
                await interaction.editReply({ embeds: [embed] });
            } else if (result.status === 'defeat' || result.status === 'lost') {
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setColor('#7F8C8D').setTitle('💀 Defeat').setDescription(`${character.character_name} has fallen in battle...`)]
                });
            } else {
                const battle = await combatManager.getActiveBattle(cid);
                await interaction.editReply({
                    embeds: [battleEmbed(battle, {
                        log: withNotes(`You hit for **${result.playerDamage}**. Enemy hit back for **${result.enemyDamage}**.`, result.notes)
                    })]
                });
            }
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'flee') {
        await interaction.deferReply();

        try {
            const result = await combatManager.flee(cid);
            if (result.status === 'fled') {
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'warning')).setTitle('🏃 Escaped!').setDescription(`${character.character_name} fled from battle.`)]
                });
            } else if (result.status === 'defeat' || result.status === 'lost') {
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setColor('#7F8C8D').setTitle('💀 Defeat').setDescription('You failed to flee and were defeated...')]
                });
            } else {
                const battle = await combatManager.getActiveBattle(cid);
                await interaction.editReply({
                    embeds: [battleEmbed(battle, { title: '🏃 Failed to Flee!', log: withNotes(`The enemy struck you for **${result.enemyDamage}** as you tried to run.`, result.notes) })]
                });
            }
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'item') {
        await interaction.deferReply();

        const itemId = interaction.options.getInteger('item_id', true);
        try {
            const result = await combatManager.useItem(cid, itemId);
            if (result.status === 'defeat' || result.status === 'lost') {
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setColor('#7F8C8D').setTitle('💀 Defeat').setDescription('You were defeated...')]
                });
                return;
            }
            const battle = await combatManager.getActiveBattle(cid);
            const effects = [];
            if (result.healAmount) effects.push(`Healed **${result.healAmount}** HP`);
            if (result.manaAmount) effects.push(`Restored **${result.manaAmount}** mana`);
            await interaction.editReply({
                embeds: [battleEmbed(battle, {
                    color: '#27AE60',
                    title: `Used ${result.itemName}`,
                    log: withNotes(`${effects.join(', ') || 'No effect.'} Enemy hit for **${result.enemyDamage}**.`, result.notes)
                })]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'status') {
        await interaction.deferReply();

        const battle = await combatManager.getActiveBattle(cid);
        if (!battle) {
            await interaction.editReply({ content: 'You are not in an active battle. Start one with `/rpg combat fight`.' });
            return;
        }
        await interaction.editReply({ embeds: [battleEmbed(battle, { title: `⚔️ Active Battle` })] });
    }
}

/**
 * Handle shop subcommands (browse, buy, sell)
 */
export async function handleShop(interaction, subcommand, characterManager, shopManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    // Shops are keyed by zone id (dnd_shops.zone), but the AI DM writes free-text place names into
    // current_zone ("Crypt", "Oakhaven"…). Like the combat enemy list, fall back to a zone that has a
    // shop — the town — instead of showing an empty "Sold Out" shop.
    const location = character.current_zone || 'town';
    const resolveShopZone = async () => {
        const shopZones = await shopManager.getShopZones();
        const match = shopZones.find(z => String(z).toLowerCase() === String(location).toLowerCase());
        if (match) return match;
        return shopZones.includes('town') ? 'town' : (shopZones[0] || 'town');
    };

    if (subcommand === 'browse') {
        await interaction.deferReply();

        const zone = await resolveShopZone();
        const items = await shopManager.getShopItems(zone);

        const fallbackNote = zone.toLowerCase() !== String(location).toLowerCase()
            ? `\nThere's no shop at **${location}** — showing the ${zone} shop.`
            : '';
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle(`Shop — ${zone.charAt(0).toUpperCase() + zone.slice(1)}`)
            .setDescription(`Your gold: 💰 ${character.gold}${fallbackNote}`);

        if (items.length === 0) {
            embed.addFields({ name: 'Sold Out', value: 'No items available in this zone right now.' });
        } else {
            const byType = {};
            for (const item of items) {
                (byType[item.item_type] ||= []).push(item);
            }
            for (const [type, typeItems] of Object.entries(byType)) {
                const list = typeItems.slice(0, 15).map(i => {
                    const stockText = i.stock === -1 ? '' : ` (stock: ${i.stock})`;
                    return `**${i.item_name}** (ID: ${i.item_id}) — 💰 ${i.price}${stockText}`;
                }).join('\n');
                embed.addFields({
                    name: type.charAt(0).toUpperCase() + type.slice(1) + 's',
                    value: list,
                    inline: false
                });
            }
            embed.setFooter({ text: 'Buy with /rpg shop buy item_id:<ID>' });
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'buy') {
        await interaction.deferReply();

        const itemId = interaction.options.getInteger('item_id', true);
        const quantity = interaction.options.getInteger('quantity') || 1;

        try {
            const zone = await resolveShopZone();
            const result = await shopManager.buyItem(character.character_id, itemId, quantity, zone);
            const embed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'success'))
                .setTitle('Purchase Complete')
                .setDescription(`Bought **${result.quantity}x ${result.itemName}** for 💰 ${result.totalCost}`)
                .addFields({ name: 'Remaining Gold', value: `💰 ${result.remainingGold}`, inline: true });
            await interaction.editReply({ embeds: [embed] });
        } catch (err) {
            await interaction.editReply({ content: `Purchase failed: ${err.message}` });
        }
    }

    else if (subcommand === 'sell') {
        await interaction.deferReply();

        const itemId = interaction.options.getInteger('item_id', true);
        const quantity = interaction.options.getInteger('quantity') || 1;

        try {
            const result = await shopManager.sellItem(character.character_id, itemId, quantity);
            const embed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'success'))
                .setTitle('Item Sold')
                .setDescription(`Sold **${result.quantity}x ${result.itemName}** for 💰 ${result.totalGold}`)
                .addFields({ name: 'Per Item', value: `💰 ${result.sellPrice}`, inline: true });
            await interaction.editReply({ embeds: [embed] });
        } catch (err) {
            await interaction.editReply({ content: `Sale failed: ${err.message}` });
        }
    }
}

/**
 * Handle party subcommands (create, invite, accept, leave, info, list)
 * Backed by the static RPGPartyManager.
 */
export async function handleParty(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const cid = character.character_id;

    if (subcommand === 'create') {
        await interaction.deferReply();

        const name = interaction.options.getString('name', true);
        try {
            const party = await RPGPartyManager.createParty(interaction.guild.id, interaction.user.id, name, cid);
            await interaction.editReply({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'success')).setTitle('Party Formed!')
                    .setDescription(`**${party.party_name}** (ID: ${party.party_id})`)
                    .setFooter({ text: 'Invite members with /rpg party invite' })]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'invite') {
        await interaction.deferReply();

        const target = interaction.options.getUser('user', true);
        const party = await RPGPartyManager.getCharacterParty(cid);
        if (!party) {
            await interaction.editReply({ content: 'You are not in a party. Create one with `/rpg party create`.' });
            return;
        }
        if (party.leader_user_id !== interaction.user.id) {
            await interaction.editReply({ content: 'Only the party leader can invite.' });
            return;
        }
        try {
            const invite = await RPGPartyManager.sendInvite(party.party_id, target.id, interaction.user.id);
            await interaction.editReply({ content: `Invited ${target} to **${invite.party_name}**! They can accept with \`/rpg party accept\`.` });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'accept') {
        await interaction.deferReply();

        try {
            const result = await RPGPartyManager.acceptInvite(interaction.user.id, cid);
            await interaction.editReply({ content: `You joined **${result.party_name}**!` });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'leave') {
        await interaction.deferReply();

        try {
            await RPGPartyManager.leaveParty(cid);
            await interaction.editReply({ content: 'You left your party.' });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'info') {
        await interaction.deferReply();

        const party = await RPGPartyManager.getCharacterParty(cid);
        if (!party) {
            await interaction.editReply({ content: 'You are not in a party.' });
            return;
        }

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`Party: ${party.party_name}`)
            .addFields(
                { name: 'Status', value: party.status, inline: true },
                { name: 'Members', value: `${party.members.length}/${party.max_members}`, inline: true },
                { name: 'Shared Gold', value: `💰 ${party.shared_gold || 0}`, inline: true }
            );

        embed.addFields({
            name: 'Roster',
            value: party.members.map(m =>
                `${m.role === 'leader' ? '👑' : '•'} **${m.character_name}** — Lvl ${m.level} ${m.class} (❤️ ${m.health}/${m.max_health})`
            ).join('\n'),
            inline: false
        });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'list') {
        await interaction.deferReply();

        const parties = await RPGPartyManager.listParties(interaction.guild.id);
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle('Parties in this Server');

        if (parties.length === 0) {
            embed.setDescription('No active parties. Form one with `/rpg party create`.');
        } else {
            for (const p of parties.slice(0, 20)) {
                embed.addFields({
                    name: `${p.party_name} (ID: ${p.party_id})`,
                    value: `Status: ${p.status} | Members: ${p.member_count}/${p.max_members}`,
                    inline: false
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }
}

/**
 * Handle pvp subcommands (challenge, accept, decline, resolve, stats, leaderboard)
 * Backed by the static RPGPvPManager. Direct-challenge model (both sides required).
 */
export async function handlePvP(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const cid = character.character_id;
    const guildId = interaction.guild.id;

    if (subcommand === 'challenge') {
        await interaction.deferReply();

        const target = interaction.options.getUser('user', true);
        const matchType = interaction.options.getString('type') || 'duel';
        const wager = interaction.options.getInteger('wager') || 0;

        const defender = await characterManager.getCharacter(target.id, guildId);
        if (!defender) {
            await interaction.editReply({ content: `${displayNameFor(target, interaction.guild)} does not have a character in this server.` });
            return;
        }
        if (wager > 0 && character.gold < wager) {
            await interaction.editReply({ content: `You don't have ${wager} gold to wager.` });
            return;
        }
        if (wager > 0 && defender.gold < wager) {
            await interaction.editReply({ content: `**${defender.character_name}** doesn't have ${wager} gold to wager.` });
            return;
        }

        try {
            const match = await RPGPvPManager.createMatch(
                guildId,
                { userId: interaction.user.id, characterId: cid },
                { userId: target.id, characterId: defender.character_id },
                matchType,
                wager
            );
            await interaction.editReply({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'warning')).setTitle('⚔️ Challenge Issued!')
                    .setDescription(`**${character.character_name}** challenges **${defender.character_name}** to a ${matchType}!`)
                    .addFields(
                        { name: 'Match ID', value: `#${match.match_id}`, inline: true },
                        { name: 'Wager', value: `💰 ${match.wager_gold}`, inline: true }
                    )
                    .setFooter({ text: `${displayNameFor(target, interaction.guild)}: accept with /rpg pvp accept match_id:${match.match_id}` })]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'accept') {
        // Ephemeral confirm to the accepter; the live board is posted to the channel.
        await interaction.deferReply({ ephemeral: true });

        const matchId = interaction.options.getInteger('match_id', true);
        try {
            await RPGPvPManager.acceptMatch(matchId, interaction.user.id, guildId);
            // Kick off the live turn-by-turn match.
            const state = await RPGPvPManager.startLiveMatch(matchId, characterManager);

            // Post the combat board to the channel and remember its location so
            // every turn (button or slash) edits the SAME message in place.
            const board = await interaction.channel.send({
                embeds: [buildPvpBoardEmbed(state)],
                components: [buildPvpActionRow(matchId)],
            });
            await pool.execute(
                'UPDATE dnd_pvp_matches SET board_channel_id = ?, board_message_id = ? WHERE match_id = ?',
                [board.channelId, board.id, matchId]
            );

            const turnName = Number(state.whoseTurn) === Number(state.challenger.characterId)
                ? state.challenger.name : state.defender.name;
            await interaction.editReply({ content: `Challenge accepted — the duel is live! It's **${turnName}'s** turn. Use the buttons on the board (or \`/rpg pvp action\`).` });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'status') {
        await interaction.deferReply({ ephemeral: true });

        const active = await RPGPvPManager.getActiveMatch(interaction.user.id, guildId);
        if (!active) {
            await interaction.editReply({ content: 'You have no active live duel.' });
            return;
        }
        try {
            const state = await RPGPvPManager.getLiveState(active.match_id, characterManager);
            await interaction.editReply({
                embeds: [buildPvpBoardEmbed(state)],
                components: [buildPvpActionRow(active.match_id)],
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'action') {
        // Slash fallback for the Attack/Defend buttons.
        await interaction.deferReply({ ephemeral: true });

        const action = interaction.options.getString('action', true); // attack | defend
        const active = await RPGPvPManager.getActiveMatch(interaction.user.id, guildId);
        if (!active) {
            await interaction.editReply({ content: 'You have no active live duel.' });
            return;
        }

        try {
            const res = await RPGPvPManager.applyAction(active.match_id, cid, action, characterManager);
            await syncPvpBoard(interaction, active.match_id, res, characterManager);
            if (res.ended) {
                await interaction.editReply({ content: `The duel is over — **${res.winnerName}** wins!` });
            } else {
                await interaction.editReply({ content: `You ${action === 'attack' ? 'attacked' : 'braced for defense'}. Waiting on your opponent.` });
            }
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'forfeit') {
        await interaction.deferReply({ ephemeral: true });

        const active = await RPGPvPManager.getActiveMatch(interaction.user.id, guildId);
        if (!active) {
            await interaction.editReply({ content: 'You have no active live duel to forfeit.' });
            return;
        }
        try {
            const result = await RPGPvPManager.forfeit(active.match_id, cid);
            await syncPvpBoard(interaction, active.match_id, { ended: true, result }, characterManager);
            await interaction.editReply({ content: 'You forfeited the duel.' });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'decline') {
        await interaction.deferReply();

        const matchId = interaction.options.getInteger('match_id', true);
        try {
            await RPGPvPManager.declineMatch(matchId, interaction.user.id, guildId);
            await interaction.editReply({ content: `Match #${matchId} declined.` });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'resolve') {
        await interaction.deferReply();

        const matchId = interaction.options.getInteger('match_id', true);
        const match = await RPGPvPManager.getMatch(matchId);
        if (!match || match.status !== 'active' || match.guild_id !== guildId) {
            await interaction.editReply({ content: 'No active match with that ID.' });
            return;
        }
        if (![match.challenger_user_id, match.defender_user_id].includes(interaction.user.id)) {
            await interaction.editReply({ content: 'You are not a participant in that match.' });
            return;
        }

        try {
            // "Instantly auto-resolve the REST of the active live match": if the
            // match has live HP state, continue the auto-duel from current HP so
            // damage already dealt this duel still counts. Otherwise fall back to
            // a fresh full-HP auto-resolution. ELO/wager still flow via endMatch.
            const result = await RPGPvPManager.resolveMatch(matchId, characterManager);
            await interaction.editReply({ embeds: [buildDuelLogEmbed(result, match)] });

            // If a live board exists, lock it down to reflect the auto-resolution.
            if (match.board_channel_id && match.board_message_id) {
                try {
                    const finalState = await RPGPvPManager.getLiveState(matchId, characterManager);
                    const ch = await channelIn(interaction.client, match.guild_id, match.board_channel_id);
                    const msg = await ch?.messages.fetch(match.board_message_id);
                    await msg?.edit({
                        embeds: [buildPvpBoardEmbed(finalState, { ended: true, result, headline: `${result.winnerName} wins (auto-resolved)!` })],
                        components: [buildPvpActionRow(matchId, { disabled: true })],
                    });
                } catch { /* board edit is best-effort */ }
            }
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'stats') {
        await interaction.deferReply();

        const stats = await RPGPvPManager.getPlayerStats(cid, guildId);
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(`${character.character_name}'s PvP Stats`)
            .addFields(
                { name: 'Rank', value: stats.rank, inline: true },
                { name: 'ELO', value: `${stats.elo_rating}`, inline: true },
                { name: 'Record', value: `${stats.wins}W / ${stats.losses}L / ${stats.draws || 0}D`, inline: true },
                { name: 'Win Rate', value: `${stats.winRate}%`, inline: true },
                { name: 'Best Streak', value: `${stats.best_streak || 0}`, inline: true }
            );

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'leaderboard') {
        await interaction.deferReply();

        const board = await RPGPvPManager.getLeaderboard(guildId);
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'warning'))
            .setTitle('PvP Leaderboard');

        if (board.length === 0) {
            embed.setDescription('No ranked players yet. Challenge someone with `/rpg pvp challenge`!');
        } else {
            embed.setDescription(board.map((p, i) => {
                const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
                return `${medal} **${p.character_name || 'Unknown'}** — ${p.rank} (${p.elo_rating}) ${p.wins}W/${p.losses}L`;
            }).join('\n'));
        }

        await interaction.editReply({ embeds: [embed] });
    }
}

/**
 * Handle quest subcommands (list, start, active, complete, abandon)
 * Backed by the instance rpg-quest-manager (client.rpgQuestManager).
 */
export async function handleQuest(interaction, subcommand, characterManager, questManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const cid = character.character_id;

    if (subcommand === 'list') {
        await interaction.deferReply();

        const quests = await questManager.getAvailableQuests(character.level);

        const embed = new EmbedBuilder()
            .setColor('#D4AC0D')
            .setTitle('Available Quests')
            .setDescription(quests.length ? `Quests for level ${character.level} and below` : 'No quests available yet.');

        for (const q of quests.slice(0, 20)) {
            embed.addFields({
                name: `${q.quest_name} (ID: ${q.quest_id})`,
                value: `${q.description || ''}\n${goalText(q)}. Lvl ${q.required_level}+ | ✨ ${q.reward_exp} XP | 💰 ${q.reward_gold} | ${q.difficulty || 'normal'}`,
                inline: false
            });
        }
        if (quests.length) embed.setFooter({ text: 'Start with /rpg quest start quest_id:<ID>' });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'start') {
        await interaction.deferReply();

        const questId = interaction.options.getInteger('quest_id', true);
        try {
            const quest = await questManager.startQuest(cid, questId);
            await interaction.editReply({
                embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'success')).setTitle('Quest Accepted')
                    .setDescription(`**${quest.quest_name}**\n${quest.description || ''}`)
                    .addFields({ name: 'What to do', value: `${goalText(quest)}. In dungeons and in your story they count too.\n${await whereToFind(quest)}\nThen \`/rpg quest complete quest_id:${questId}\`.` })
                    .setFooter({ text: 'Track it with /rpg quest active' })]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'active') {
        await interaction.deferReply();

        const quests = await questManager.getActiveQuests(cid);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'primary'))
            .setTitle(`${character.character_name}'s Active Quests`);

        if (quests.length === 0) {
            embed.setDescription('No active quests. Find one with `/rpg quest list`.');
        } else {
            for (const q of quests) {
                const bar = createProgressBar(q.progress || 0, 100);
                embed.addFields({
                    name: `${q.quest_name} (ID: ${q.quest_id})`,
                    value: `${bar} ${progressText(q, q.progress)}${q.progress >= 100 ? `\nDone. Turn it in with \`/rpg quest complete quest_id:${q.quest_id}\`.` : ''}`,
                    inline: false
                });
            }
        }

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'complete') {
        await interaction.deferReply();

        const questId = interaction.options.getInteger('quest_id', true);
        try {
            const result = await questManager.completeQuest(cid, questId);
            awardAchievement(interaction, 'first_quest');
            awardAchievement(interaction, 'quest_master');
            const r = result.rewards;
            const embed = new EmbedBuilder()
                .setColor(themeColor(interaction.guildId, 'warning'))
                .setTitle('Quest Complete!')
                .setDescription(`**${result.quest.quest_name}** completed!`)
                .addFields(
                    { name: 'XP', value: `✨ ${r.exp}`, inline: true },
                    { name: 'Gold', value: `💰 ${r.gold}`, inline: true }
                );
            if (r.item) embed.addFields({ name: 'Item', value: `🎁 ${r.item}`, inline: true });
            if (r.leveledUp) embed.addFields({ name: 'Level Up!', value: `Now level ${r.newLevel}`, inline: true });
            await interaction.editReply({ embeds: [embed] });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'abandon') {
        await interaction.deferReply();

        const questId = interaction.options.getInteger('quest_id', true);
        try {
            await questManager.abandonQuest(cid, questId);
            await interaction.editReply({ content: 'Quest abandoned.' });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }
}

/**
 * Handle dungeon subcommands (list, enter, room, advance, status, leave)
 * Backed by the static RPGDungeonManager. Solo-friendly (character_id run).
 */
export async function handleDungeon(interaction, subcommand, characterManager) {
    const character = await characterManager.getCharacter(interaction.user.id, interaction.guild.id);

    if (!character) {
        await interaction.reply({
            content: 'You need a character first. Create one with `/rpg character create`',
            ephemeral: true
        });
        return;
    }

    const cid = character.character_id;
    const guildId = interaction.guild.id;

    const roomEmbed = (state, title) => {
        const room = state.room;
        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle(title || `${state.roomType.icon} ${room.room_name}`)
            .setDescription(room.description || state.roomType.description)
            .addFields(
                { name: 'Room', value: `${room.room_number}`, inline: true },
                { name: 'Type', value: state.roomType.name, inline: true }
            )
            .setFooter({ text: 'Advance with /rpg dungeon advance' });
        return embed;
    };

    if (subcommand === 'list') {
        await interaction.deferReply();

        const dungeons = await RPGDungeonManager.getAvailableDungeons(guildId, character.level);

        const embed = new EmbedBuilder()
            .setColor(themeColor(interaction.guildId, 'accent'))
            .setTitle('Available Dungeons')
            .setDescription(dungeons.length ? `Dungeons for level ${character.level}` : 'No dungeons available at your level.');

        for (const d of dungeons.slice(0, 20)) {
            embed.addFields({
                name: `${d.dungeon_name} (ID: ${d.dungeon_id})`,
                value: `${d.description || ''}\nLvl ${d.min_level}-${d.max_level} | Rooms: ${d.total_rooms} | ${d.difficulty || 'normal'}`,
                inline: false
            });
        }
        if (dungeons.length) embed.setFooter({ text: 'Enter with /rpg dungeon enter dungeon_id:<ID>' });

        await interaction.editReply({ embeds: [embed] });
    }

    else if (subcommand === 'enter') {
        await interaction.deferReply();

        const dungeonId = interaction.options.getInteger('dungeon_id', true);
        const difficulty = interaction.options.getString('difficulty') || 'normal';
        try {
            const run = await RPGDungeonManager.startRun(null, dungeonId, difficulty, { guildId, characterId: cid });
            const state = await RPGDungeonManager.getCurrentRoom(run.run_id);
            await interaction.editReply({
                embeds: [roomEmbed(state, `🚪 Entered ${run.dungeon_name} (${difficulty})`)]
            });
        } catch (err) {
            await interaction.editReply({ content: err.message });
        }
    }

    else if (subcommand === 'room' || subcommand === 'status') {
        await interaction.deferReply();

        const run = await getActiveRunForCharacter(cid);
        if (!run) {
            await interaction.editReply({ content: 'You are not in an active dungeon run. Start one with `/rpg dungeon enter`.' });
            return;
        }
        const state = await RPGDungeonManager.getCurrentRoom(run.run_id);
        await interaction.editReply({ embeds: [roomEmbed(state)] });
    }

    else if (subcommand === 'advance') {
        await interaction.deferReply();

        await onlyOnce(`rpg-dungeon:${cid}`, async () => {
            const run = await getActiveRunForCharacter(cid);
            if (!run) {
                await interaction.editReply({ content: 'You are not in an active dungeon run. Start one with `/rpg dungeon enter`.' });
                return;
            }

            // Inspect the current room: combat/boss rooms now resolve a REAL fight.
            const current = await RPGDungeonManager.getCurrentRoom(run.run_id);
            const roomType = current.room.room_type;

            if (roomType === 'combat' || roomType === 'boss') {
                const result = await RPGDungeonManager.resolveCombatRoom(run.run_id, character, characterManager);

                if (!result.victory) {
                    // Character was downed — run failed.
                    const embed = buildCombatLogEmbed(result, character, /*defeat*/ true);
                    await interaction.editReply({ embeds: [embed] });
                    return;
                }

                // Victory: the run was advanced/completed inside resolveCombatRoom.
                const adv = result.advance;
                if (adv.completed) {
                    const embed = buildCombatLogEmbed(result, character, false);
                    embed.addFields(
                        { name: '🏆 Dungeon Cleared!', value: `**${adv.dungeon_name}** conquered on ${adv.difficulty}!`, inline: false },
                        { name: 'Total XP', value: `✨ ${adv.total_xp}`, inline: true },
                        { name: 'Total Gold', value: `💰 ${adv.total_gold}`, inline: true },
                        { name: 'Rooms Cleared', value: `${adv.rooms_cleared}`, inline: true }
                    );
                    await interaction.editReply({ embeds: [embed] });
                } else {
                    const embed = buildCombatLogEmbed(result, character, false);
                    embed.addFields({
                        name: '➡️ Next Room',
                        value: `${adv.roomType.icon} ${adv.room.room_name} (Room ${adv.room.room_number})`,
                        inline: false
                    });
                    embed.setFooter({ text: 'Advance with /rpg dungeon advance' });
                    await interaction.editReply({ embeds: [embed] });
                }
                return;
            }

            // Non-combat rooms: flat per-room reward + grant any room loot (e.g. treasure rooms).
            const roomLoot = RPGDungeonManager.generateLoot(current.room, run.difficulty || 'normal');
            const lootGrant = await RPGDungeonManager.lootItems(roomLoot);
            const roomReward = { xp: 25 + character.level * 5, gold: 10 + character.level * 2 + (roomLoot.gold || 0), items: lootGrant.items };
            const next = await RPGDungeonManager.completeRoom(run.run_id, roomReward);

            if (next.completed) {
                await interaction.editReply({
                    embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, 'warning')).setTitle('🏆 Dungeon Cleared!')
                        .setDescription(`**${next.dungeon_name}** conquered on ${next.difficulty}!`)
                        .addFields(
                            { name: 'Total XP', value: `✨ ${next.total_xp}`, inline: true },
                            { name: 'Total Gold', value: `💰 ${next.total_gold}`, inline: true },
                            { name: 'Rooms Cleared', value: `${next.rooms_cleared}`, inline: true },
                            { name: lootFieldName(lootGrant), value: lootFieldValue(lootGrant), inline: false }
                        )]
                });
            } else {
                const embed = roomEmbed(next, `➡️ ${next.roomType.icon} ${next.room.room_name}`);
                if (lootGrant.granted.length || lootGrant.unresolved.length) {
                    embed.addFields({ name: lootFieldName(lootGrant), value: lootFieldValue(lootGrant), inline: false });
                }
                await interaction.editReply({ embeds: [embed] });
            }
        }, () => interaction.editReply({ content: 'You are still busy in this room.' }));
    }

    else if (subcommand === 'leave') {
        await interaction.deferReply();

        const run = await getActiveRunForCharacter(cid);
        if (!run) {
            await interaction.editReply({ content: 'You are not in an active dungeon run.' });
            return;
        }
        await RPGDungeonManager.abandonRun(run.run_id);
        await interaction.editReply({ content: 'You left the dungeon. Progress abandoned.' });
    }
}

/**
 * Build a combat-log embed for a resolved dungeon combat/boss room.
 * Truncates a long round log to stay within Discord limits (field value
 * <= 1024, total <= 6000). The per-enemy log lives in the description.
 *
 * @param {object} result - resolveCombatRoom() result
 * @param {object} character - the character row
 * @param {boolean} defeat - whether the character was downed
 */
/** Format a lootGrant ({granted,unresolved}) into an embed field name. */
function lootFieldName(grant) {
    return (grant?.granted?.length) ? '🎁 Loot (added to bag)' : 'Loot';
}
/** Format a lootGrant into an embed field value (granted items + any unresolved refs). */
function lootFieldValue(grant) {
    const g = grant || { granted: [], unresolved: [] };
    const bits = [];
    if (g.granted?.length) bits.push(g.granted.join(', '));
    if (g.unresolved?.length) bits.push(`${g.unresolved.join(', ')} (not in catalog)`);
    return bits.join(' · ').slice(0, 1024) || '—';
}

function buildCombatLogEmbed(result, character, defeat) {
    const { roomName, enemies, outcome } = result;
    const embed = new EmbedBuilder()
        .setColor(defeat ? '#C0392B' : '#27AE60')
        .setTitle(defeat ? `💀 Defeated in ${roomName}` : `⚔️ Cleared ${roomName}`);

    const enemyNames = enemies.map(e => e.name).join(', ');
    const headerLines = [
        `**${character.character_name}** vs **${enemyNames || 'the room'}**`,
        ''
    ];

    // Render the round-by-round log, truncating from the middle if too long.
    const lines = [];
    for (const segment of outcome.log) {
        lines.push(`__${segment.enemy}__`);
        for (const r of segment.rounds) {
            if (!r.hit) {
                lines.push(`R${r.round}: ${r.attacker} → ${r.defender} **MISS** (roll ${r.roll})`);
            } else {
                lines.push(`R${r.round}: ${r.attacker} → ${r.defender} ${r.crit ? '💥CRIT ' : ''}**${r.damage}** dmg (${r.defenderHp} HP left)`);
            }
        }
        lines.push(segment.defeated
            ? `✅ ${segment.enemy} defeated (you: ${segment.playerHp} HP)`
            : `❌ You fell to ${segment.enemy}`);
        lines.push('');
    }

    // Keep description well under the 4096 cap (and total under 6000).
    const MAX_DESC = 3500;
    let body = lines.join('\n');
    if ((headerLines.join('\n') + body).length > MAX_DESC) {
        // Truncate from the middle, keep the start + the decisive final rounds.
        const keepHead = Math.floor(lines.length * 0.4);
        const keepTail = Math.floor(lines.length * 0.4);
        const truncated = [
            ...lines.slice(0, keepHead),
            `… (${lines.length - keepHead - keepTail} log lines truncated) …`,
            ...lines.slice(lines.length - keepTail)
        ];
        body = truncated.join('\n');
        if ((headerLines.join('\n') + body).length > MAX_DESC) {
            body = body.slice(0, MAX_DESC) + '\n… (truncated)';
        }
    }

    embed.setDescription(headerLines.join('\n') + body);

    embed.addFields(
        { name: 'Result', value: defeat ? '💀 Run failed' : '🏆 Victory', inline: true },
        { name: 'Your HP', value: `❤️ ${Math.max(0, outcome.playerHp)}/${character.max_health}`, inline: true },
        { name: 'Foes Down', value: `${outcome.enemiesDefeated}/${enemies.length}`, inline: true }
    );

    if (!defeat) {
        embed.addFields(
            { name: 'XP Gained', value: `✨ ${result.xpGained}`, inline: true },
            { name: 'Gold Gained', value: `💰 ${result.goldGained}`, inline: true },
            { name: lootFieldName(result.lootGrant), value: lootFieldValue(result.lootGrant), inline: true }
        );
    } else {
        embed.addFields({ name: 'Tip', value: 'Rest and re-enter with `/rpg dungeon enter`.', inline: false });
    }
    if (result.quests?.length) embed.addFields({ name: 'Quests', value: result.quests.join('\n').slice(0, 1024), inline: false });

    return embed;
}

/**
 * Build a round-by-round combat-log embed for a resolved PvP auto-duel.
 * Truncates a long log to stay within Discord limits.
 *
 * @param {object} result - RPGPvPManager.resolveMatch() result
 * @param {object} match - the match row (for names)
 */
/**
 * Edit the persisted live PvP board message in place after a slash-driven
 * action/forfeit so the channel board stays in sync with the buttons.
 *
 * @param {object} interaction
 * @param {number} matchId
 * @param {object} res - applyAction result {ended, state, result?} OR {ended, result}
 * @param {object} characterManager
 */
async function syncPvpBoard(interaction, matchId, res, characterManager) {
    try {
        const state = res.state || await RPGPvPManager.getLiveState(matchId, characterManager);
        if (!state.match.board_channel_id || !state.match.board_message_id) return;

        const channel = await channelIn(interaction.client, state.match.guild_id, state.match.board_channel_id);
        if (!channel) return;
        const message = await channel.messages.fetch(state.match.board_message_id);

        if (res.ended) {
            const winnerName = res.winnerName
                || (res.result?.winner_character_id === state.challenger.characterId ? state.challenger.name : state.defender.name);
            await message.edit({
                embeds: [buildPvpBoardEmbed(state, { ended: true, result: res.result, headline: `${winnerName} wins!` })],
                components: [buildPvpActionRow(matchId, { disabled: true })],
            });
        } else {
            await message.edit({
                embeds: [buildPvpBoardEmbed(state)],
                components: [buildPvpActionRow(matchId)],
            });
        }
    } catch (err) {
        logger.warn('[PvP] syncPvpBoard failed', { err: err.message, matchId });
    }
}

function buildDuelLogEmbed(result, match) {
    const { duel, challenger, defender, winnerName } = result;
    const embed = new EmbedBuilder()
        .setColor('#F1C40F')
        .setTitle('⚔️ Duel Resolved!')
        .setDescription(`**${winnerName}** wins the duel!`);

    const lines = duel.rounds.map(r => {
        if (!r.hit) {
            return `R${r.round}: ${r.attacker} → ${r.defender} **MISS** (roll ${r.roll})`;
        }
        return `R${r.round}: ${r.attacker} → ${r.defender} ${r.crit ? '💥CRIT ' : ''}**${r.damage}** (${r.defenderHp} HP left)`;
    });

    // Combat log lives in a field (cap 1024).
    let log = lines.join('\n');
    if (log.length > 1000) {
        const keepHead = Math.floor(lines.length * 0.4);
        const keepTail = Math.floor(lines.length * 0.4);
        const truncated = [
            ...lines.slice(0, keepHead),
            `… (${lines.length - keepHead - keepTail} rounds truncated) …`,
            ...lines.slice(lines.length - keepTail)
        ];
        log = truncated.join('\n');
        if (log.length > 1000) log = log.slice(0, 1000) + '\n…';
    }

    embed.addFields(
        { name: 'Combat Log', value: log || 'No blows landed.', inline: false },
        { name: match.challenger_name, value: `❤️ ${Math.max(0, duel.aHp)}/${challenger.maxHp} HP`, inline: true },
        { name: match.defender_name, value: `❤️ ${Math.max(0, duel.bHp)}/${defender.maxHp} HP`, inline: true },
        { name: 'Rounds', value: `${duel.totalRounds}`, inline: true },
        {
            name: 'ELO Change',
            value: `Winner ${result.elo_changes.winner >= 0 ? '+' : ''}${result.elo_changes.winner} | Loser ${result.elo_changes.loser}`,
            inline: false
        }
    );
    const bet = RPGPvPManager.wagerText(result);
    if (bet) embed.addFields({ name: 'Bet', value: bet, inline: false });

    return embed;
}

// Helper: find an active solo dungeon run for a character (character-scoped runs)
async function getActiveRunForCharacter(characterId) {
    const [runs] = await pool.execute(
        `SELECT dr.*, d.dungeon_name, d.total_rooms
         FROM dnd_dungeon_runs dr
         JOIN dnd_dungeons d ON dr.dungeon_id = d.dungeon_id
         WHERE dr.character_id = ? AND dr.status = 'active'
         ORDER BY dr.run_id DESC LIMIT 1`,
        [characterId]
    );
    return runs[0] || null;
}

/**
 * Handle autocomplete for campaign join
 */
export async function handleAutocomplete(interaction) {
    const focusedOption = interaction.options.getFocused(true);
    const subcommandGroup = interaction.options.getSubcommandGroup();
    const subcommand = interaction.options.getSubcommand();

    if (subcommandGroup === 'campaign' && subcommand === 'join' && focusedOption.name === 'campaign') {
        try {
            const focusedValue = focusedOption.value.toLowerCase();

            const [campaigns] = await pool.execute(`
                SELECT c.campaign_id, c.campaign_name, c.dm_user_id, c.max_players,
                       COUNT(cp.user_id) as player_count
                FROM dnd_campaigns c
                LEFT JOIN dnd_campaign_players cp ON c.campaign_id = cp.campaign_id
                WHERE c.guild_id = ?
                  AND c.status IN ('active', 'planning')
                  AND c.campaign_name LIKE ?
                GROUP BY c.campaign_id
                HAVING player_count < c.max_players
                ORDER BY c.created_at DESC
                LIMIT 25
            `, [interaction.guild.id, `%${focusedValue}%`]);

            const choices = campaigns.map(c => ({
                name: `${c.campaign_name} (${c.player_count}/${c.max_players} players)`,
                value: c.campaign_id.toString()
            }));

            await interaction.respond(choices);
        } catch (error) {
            logger.error('[RPG Autocomplete] Error:', error);
            await interaction.respond([]);
        }
    }
}
