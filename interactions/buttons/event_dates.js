/*
 * The card of a date poll (core/event-date-polls.js). Ids: evdate_<what>:<pollId>
 *   vote (menu), none (button)       which dates somebody can make
 *   choose (button)                  for the host and for people who may manage events: which date it becomes
 *   pick (menu), cancel (button)     in the answer to that, which only they see
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits as P, StringSelectMenuBuilder, escapeMarkdown } from 'discord.js';
import logger from '../../utils/logger.js';
import { cancelPoll, choosePoll, labelOf, listPolls, openPoll, redrawPoll, vote } from '../../core/event-date-polls.js';

const stamp = (at) => `<t:${Math.floor(new Date(at).getTime() / 1000)}:F>`;
const OVER = 'That poll is over, or somebody deleted it.';

const mayChoose = (interaction, poll) => interaction.user.id === poll.host_id || [P.ManageEvents, P.ManageGuild].some((bit) => interaction.memberPermissions?.has(bit));

async function onVote({ guild, user }, id, places) {
    const said = await vote({ guild, userId: user.id, id, places });
    await redrawPoll(guild, id);
    if (said.error) return said.error;
    if (!said.dates.length) return 'Saved: none of the dates work for you. If that changes, mark the dates you can make in the menu.';
    return `Saved. You can make ${said.dates.length === 1 ? 'this date' : 'these dates'}:\n${said.dates.map((at) => `- ${stamp(at)}`).join('\n')}\nUse the menu again to change it: mark every date you can make.`;
}

/** The dates that can still be chosen, with how many can make them. */
async function chooser(guild, poll) {
    const { tally, best } = (await listPolls(guild.id)).find((p) => p.id === poll.id) ?? { tally: [], best: [] };
    const dates = tally.filter((d) => d.at > Date.now());
    const cancel = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`evdate_cancel:${poll.id}`).setLabel('Cancel the poll').setStyle(ButtonStyle.Danger));
    if (!dates.length) return { content: 'Every date of this poll is in the past, so none can be chosen.', components: [cancel] };
    const menu = new StringSelectMenuBuilder().setCustomId(`evdate_pick:${poll.id}`).setPlaceholder('Which date')
        .addOptions(dates.map((d) => ({ label: labelOf(d.at, d.i, poll.timezone), value: String(d.i), description: `${d.who.length} can${best.includes(d.i) ? ', the most' : ''} (time in ${poll.timezone})` })));
    return {
        content: 'Choose the date. The event is posted at once, and everybody who can make it is in and is told. You can add seats, a reminder and repeats afterwards.',
        components: [new ActionRowBuilder().addComponents(menu), cancel],
    };
}

/** Every evdate_ button and menu. */
export async function handleEventDates(interaction) {
    const [what, number] = interaction.customId.slice('evdate_'.length).split(':');
    const id = Number(number), { guild, user } = interaction;
    try {
        if (what === 'pick' || what === 'cancel') await interaction.deferUpdate();   // these are in an answer that is there already
        else await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const say = (message) => interaction.editReply(typeof message === 'string' ? { content: message, components: [] } : message);
        if (what === 'vote' || what === 'none') return await say(await onVote(interaction, id, what === 'vote' ? interaction.values : []));

        const poll = await openPoll(guild.id, id);
        if (!poll) return await say(OVER);
        if (!mayChoose(interaction, poll)) return await say('Only the host and people with the **Manage Events** permission can choose the date.');
        if (what === 'choose') return await say(await chooser(guild, poll));
        if (what === 'cancel') return await say((await cancelPoll({ guild, id })).error ?? `The poll for **${escapeMarkdown(poll.title)}** is cancelled.`);
        const done = await choosePoll({ guild, userId: user.id, id, place: Number(interaction.values[0]) });
        if (done.error) return await say(done.error);
        const { row, problem } = done;
        return await say([`**${escapeMarkdown(row.title)}** is on ${stamp(row.starts_at)}: https://discord.com/channels/${guild.id}/${row.channel_id}/${row.message_id}`, problem].filter(Boolean).join('\n'));
    } catch (err) {
        logger.error(`[EventDates] ${what} failed`, { guildId: interaction.guildId, error: err.message, stack: err.stack });
        const content = 'Something went wrong. Try again in a moment.';
        return (interaction.deferred || interaction.replied ? interaction.editReply({ content }) : interaction.reply({ content, flags: MessageFlags.Ephemeral })).catch(() => {});
    }
}
