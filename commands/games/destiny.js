/*
 * /destiny: careers, clans and leaderboards of Destiny 2 (core/destiny/). Off until a server switches it on (page "Destiny 2").
 * Events with sign-ups are /schedule signup, looking for players is /arcade lfg, and Bungie's news come with /alerts gamenews.
 * Of the vendors only Xûr is here: what the others sell depends on the character and would need the player to sign in every time.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, SlashCommandBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { BungieError, isSetUp, NOT_READY, notReady } from '../../core/destiny/bungie.js';
import { clearsOf, equipmentOf, findPlayer, historyOf, MODES, numbersOf, profileOf, weaponsOf } from '../../core/destiny/career.js';
import { clanOf, clansOf, findClan, membersOf } from '../../core/destiny/clans.js';
import { BOARDS, leaderboard, linkMember, linkOf, readAccount, unlinkMember } from '../../core/destiny/links.js';
import {
    boardMessage, clanMessage, clearsMessage, loadoutMessage, numbersMessage, profileMessage, weaponsMessage, weeklyMessage, xurMessage,
} from '../../core/destiny/messages.js';
import { accountOfMember, canSignIn, forgetAccount, PAGE, siteUrl } from '../../core/destiny/signin.js';
import { clean } from '../../core/destiny/text.js';
import { thisWeek } from '../../core/destiny/weekly.js';
import { xurNow } from '../../core/destiny/xur.js';
import { getConfig, isEnabledValue } from '../../core/feature-config.js';

const PRIVATE = { flags: MessageFlags.Ephemeral };
const choices = (list) => Object.entries(list).map(([value, { label }]) => ({ name: label, value }));

/** Whose career: a Bungie name, or a member who linked one. Neither: your own. */
const whose = (sub) => sub
    .addStringOption((o) => o.setName('player').setDescription('A Bungie name with its number, such as Name#1234').setMaxLength(60))
    .addUserOption((o) => o.setName('member').setDescription('A member who linked their Bungie name here'));

export default {
    category: 'games',
    data: new SlashCommandBuilder()
        .setName('destiny')
        .setDescription('Destiny 2: careers, raids, weapons, clans and leaderboards')
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('link').setDescription('Show which Bungie account is yours in this server')
            .addStringOption((o) => o.setName('player').setDescription('Your Bungie name, if you do not want to sign in with Bungie').setMaxLength(60)))
        .addSubcommand((s) => s.setName('unlink').setDescription('Remove your Bungie name from this server')
            .addBooleanOption((o) => o.setName('everywhere').setDescription('From every server, and the account you signed in to')))
        .addSubcommand((s) => whose(s.setName('profile').setDescription('Characters, power, time played and titles')))
        .addSubcommand((s) => whose(s.setName('stats').setDescription('Kills, wins and time in one part of the game')
            .addStringOption((o) => o.setName('mode').setDescription('Which part of the game').setRequired(true).addChoices(...choices(MODES)))))
        .addSubcommand((s) => whose(s.setName('clears').setDescription('Raids or dungeons finished, and the last ones')
            .addStringOption((o) => o.setName('kind').setDescription('Raids or dungeons').setRequired(true)
                .addChoices({ name: 'Raids', value: 'raids' }, { name: 'Dungeons', value: 'dungeons' }))))
        .addSubcommand((s) => whose(s.setName('weapons').setDescription('The weapons used most')))
        .addSubcommand((s) => whose(s.setName('loadout').setDescription('What a character wears'))
            .addStringOption((o) => o.setName('character').setDescription('Which one; without it, the one played last')
                .addChoices(...['Titan', 'Hunter', 'Warlock'].map((c) => ({ name: c, value: c })))))
        .addSubcommand((s) => s.setName('clan').setDescription('Members of a clan, and who is online')
            .addStringOption((o) => o.setName('clan').setDescription('Name or number; without it, the clan of this server').setMaxLength(100)))
        .addSubcommand((s) => s.setName('leaderboard').setDescription('Members of this server compared')
            .addStringOption((o) => o.setName('board').setDescription('What to compare').setRequired(true).addChoices(...choices(BOARDS))))
        .addSubcommand((s) => s.setName('weekly').setDescription('What is on in Destiny 2 until the next weekly reset'))
        .addSubcommand((s) => s.setName('xur').setDescription('What Xûr has at the moment')),

    async execute(interaction) {
        const { guildId, user } = interaction;
        const sub = interaction.options.getSubcommand();
        if (!guildId) return interaction.reply({ content: 'This only works in a server.', ...PRIVATE });
        if (sub === 'unlink') try {
            if (interaction.options.getBoolean('everywhere')) {
                await forgetAccount(user.id);
                return interaction.reply({ content: 'Removed. No server knows your Bungie account any more, and your numbers are deleted. A role your clan gave you is taken back within half an hour.', ...PRIVATE });
            }
            const gone = await unlinkMember(guildId, user.id);
            return interaction.reply({ content: gone ? 'Removed. This server no longer knows your Bungie name, and your numbers here are deleted.' : 'You have no Bungie name linked in this server.', ...PRIVATE });
        } catch (err) {
            if (!notReady(err)) throw err;
            return interaction.reply({ content: NOT_READY, ...PRIVATE });
        }
        if (!isSetUp()) return interaction.reply({ content: new BungieError('not_set_up').message, ...PRIVATE });
        await interaction.deferReply(sub === 'link' ? PRIVATE : {});
        try {
            const made = await ANSWERS[sub](interaction);
            return await interaction.editReply(typeof made === 'string' ? { content: made, allowedMentions: { parse: [] } } : made);
        } catch (err) {
            if (!(err instanceof BungieError) && !notReady(err)) logger.error(`[/destiny ${sub}]`, { error: err.message, stack: err.stack });
            return interaction.editReply({ content: notReady(err) ? NOT_READY : err instanceof BungieError ? err.message : 'That did not work. Try again in a minute.', allowedMentions: { parse: [] } }).catch(() => {});
        }
    },
};

/** { who, by }: `by` is the member who says the account is theirs. */
async function asked(interaction) {
    const name = interaction.options.getString('player');
    if (name) return { who: await findPlayer(name), by: null };
    const member = interaction.options.getUser('member') || interaction.user;
    const link = await linkOf(interaction.guildId, member.id);
    if (link?.confirmed && link.problem === 'moved') throw new BungieError('moved', { message: member.id === interaction.user.id ? `${new BungieError('moved').message} ${siteUrl()}${PAGE}` : `Bungie no longer knows the account <@${member.id}> signed in to. They can sign in again.` });
    if (link) return { who: link.who, by: { id: member.id, confirmed: link.confirmed } };
    throw new BungieError('no_link', { message: member.id === interaction.user.id
        ? 'Give a Bungie name with `player:Name#1234`, or say once which one is yours with `/destiny link`.'
        : `<@${member.id}> has not linked a Bungie name in this server.` });
}

const ANSWERS = {
    async link(interaction) {
        const { guildId, user } = interaction;
        const text = interaction.options.getString('player');
        const button = canSignIn() ? [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Sign in with Bungie').setURL(`${siteUrl()}${PAGE}?guild=${guildId}`))] : [];
        if (!text && !await accountOfMember(user.id)) {
            return { components: button, content: button.length
                ? 'Sign in with Bungie once, and every server can be sure that the account is yours. The bot only learns which account it is and keeps no access to it. If you do not want to, type your name: `/destiny link player:Name#1234`.'
                : 'Type your Bungie name with its number: `/destiny link player:Name#1234`.' };
        }
        const { who, confirmed } = await linkMember(guildId, user.id, text);
        // The numbers for the leaderboards take several calls: the answer does not wait for them.
        linkOf(guildId, user.id).then((row) => row && readAccount(row))
            .catch((err) => logger.debug?.(`[Destiny] the first numbers wait for the next run: ${err.message}`));
        const { leaderboards_enabled: boards } = await getConfig('destiny', guildId);
        return { components: confirmed ? [] : button, allowedMentions: { parse: [] }, content: [
            `This server now knows you as **${clean(who.name)}**${confirmed ? ', confirmed by signing in with Bungie.' : '. Nobody checked it, so an answer about you says that you say so.'}`,
            !confirmed && button.length ? 'Sign in with Bungie to confirm it. Only a confirmed account can get a role for being in a clan.' : null,
            isEnabledValue(boards) ? 'You are on the leaderboards of this server, unless you opted out with `/privacy opt-out`.' : null,
            '`/destiny unlink` removes it again.',
        ].filter(Boolean).join('\n') };
    },
    async profile(interaction) {
        const { who, by } = await asked(interaction);
        const p = await profileOf(who);
        return profileMessage(interaction.guildId, who, p, { by, clan: await clanOf(who).catch(() => null) });
    },
    async stats(interaction) {
        const { who, by } = await asked(interaction);
        const mode = interaction.options.getString('mode', true);
        if (!Object.hasOwn(MODES, mode)) return 'There is no such part of the game.';   // typed as a message
        return numbersMessage(interaction.guildId, who, mode, await numbersOf(who, mode), { by });
    },
    async clears(interaction) {
        const { who, by } = await asked(interaction);
        const kind = interaction.options.getString('kind', true) === 'dungeons' ? 'dungeons' : 'raids';
        const clears = await clearsOf(who);
        return clearsMessage(interaction.guildId, who, kind, clears[kind], await historyOf(who, kind).catch(() => []), { by });
    },
    async weapons(interaction) {
        const { who, by } = await asked(interaction);
        return weaponsMessage(interaction.guildId, who, await weaponsOf(who), { by });
    },
    async loadout(interaction) {
        const { who, by } = await asked(interaction);
        const want = interaction.options.getString('character');
        const p = await profileOf(who, { titles: false });
        const character = p.characters.find((c) => !want || c.cls === want);
        if (!character) {
            if (p.charactersPrivate) return 'This player keeps their characters private on Bungie.net.';
            return want && p.characters.length ? 'This account has no such character.' : 'Bungie shows no characters for this account.';
        }
        return loadoutMessage(interaction.guildId, who, character, await equipmentOf(who), { by });
    },
    async clan(interaction) {
        const text = interaction.options.getString('clan');
        const [own, ...others] = text ? [] : await clansOf(interaction.guildId);
        if (!text && !own) return 'This server has no clan set. Give the name of one with `clan:`, or ask the staff to add it on the dashboard.';
        const clan = await findClan(text || own.clan_id);
        return clanMessage(interaction.guildId, clan, (await membersOf(clan.id)).members, { others: others.map((c) => c.name) });
    },
    async leaderboard(interaction) {
        const { leaderboards_enabled: on } = await getConfig('destiny', interaction.guildId);
        if (!isEnabledValue(on)) return 'The Destiny leaderboards are turned off in this server.';
        const board = interaction.options.getString('board', true);
        if (!Object.hasOwn(BOARDS, board)) return 'There is no such leaderboard.';
        return boardMessage(interaction.guildId, board, await leaderboard(interaction.guildId, board));
    },
    async weekly(interaction) {
        return weeklyMessage(interaction.guildId, await thisWeek());
    },
    async xur(interaction) {
        const xur = await xurNow();
        if (!xur.here) return 'Xûr is not here right now. Bungie does not say when he comes back.';
        return xurMessage(interaction.guildId, xur);
    },
};
