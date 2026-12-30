/*
 * The message with buttons in the chat of a new voice room, so its owner learns that it can be renamed, limited or locked:
 * the /voice commands for that are typed, and nobody finds them. Switch: "Buttons in the chat of a new room" on the Utilities
 * page (feature 'utilities', room_buttons), on unless a server turns it off.
 *
 *   postRoomPanel(channel)                      when a room was made (events/voiceStateUpdate.js). Never throws.
 *   refreshRoomPanel(channel, { message })      after a lock or a new owner
 *   handleRoomButton / handleRoomForm / handleRoomPick      vroom:<what>, vroomf:<what>, vroomi:trust (interactions/handlerRegistry.js)
 * Everything that changes something is in core/voice-room-actions.js. What a server has set for a /voice command (off, roles,
 * channels, a cooldown) counts for its button too, in the same words (core/command-access.js). Nobody is pinged. The answers
 * are for the person who pressed only. The buttons carry no ids, so they work after a restart too.
 * Tested in tests/voice-room-buttons.test.js.
 */
import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits, UserSelectMenuBuilder,
} from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { commandRefusal } from './command-access.js';
import { getConfig, isEnabledValue } from './feature-config.js';
import { themeColor } from './guild-theme.js';
import { isLocked, loadRoom, MAX_TOPIC, refusalFor, roomAction } from './voice-room-actions.js';
import { missingFor } from './voice-status.js';
import { modalForm } from './modal-form.js';

const EPHEMERAL = 64;
const NO_PINGS = { parse: [] };
const button = (what, label) => new ButtonBuilder().setCustomId(`vroom:${what}`).setLabel(label).setStyle(ButtonStyle.Secondary);

export function panelMessage(channel, room) {
    const locked = isLocked(channel);
    const topic = !missingFor(channel).length;   // without the permission there is nothing to press
    const lines = [
        `This room belongs to <@${room.owner_id}>, who can change it with these buttons. It goes away when the last person leaves.`,
        '',
        '**Rename**: Discord allows two new names in ten minutes.',
        '**Limit**: how many people fit in.',
        locked ? '**Unlock**: anybody who can see the room can join again.' : '**Lock**: nobody else can join. People who are in it stay.',
        '**Invite**: choose people who may join, also while the room is locked.',
        ...(topic ? ['**Topic**: the line under the room in the channel list.'] : []),
        '**Claim**: when the owner has left, anybody in the room can take it over.',
    ];
    return {
        embeds: [new EmbedBuilder().setColor(themeColor(channel.guild.id)).setTitle(locked ? 'Voice room (locked)' : 'Voice room').setDescription(lines.join('\n'))],
        components: [
            new ActionRowBuilder().addComponents(button('rename', 'Rename'), button('limit', 'Limit'), locked ? button('unlock', 'Unlock') : button('lock', 'Lock'),
                button('invite', 'Invite'), ...(topic ? [button('topic', 'Topic')] : [])),
            new ActionRowBuilder().addComponents(button('claim', 'Claim')),
        ],
        allowedMentions: NO_PINGS,
    };
}

export async function postRoomPanel(channel) {
    try {
        if (!isEnabledValue((await getConfig('utilities', channel.guild.id)).room_buttons)) return false;
        const may = channel.permissionsFor(channel.guild.members.me);
        if (!may?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) return false;
        const room = await loadRoom(channel.id);
        if (!room) return false;
        const message = await channel.send(panelMessage(channel, room));
        await pool.execute('UPDATE temp_voice_channels SET panel_message_id = ? WHERE channel_id = ?', [message.id, channel.id])
            .catch((err) => { if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err; });   // before migration 690: only the buttons themselves bring it up to date
        return true;
    } catch (err) {
        logger.warn(`[TempChannels] The buttons for room ${channel.id} could not be posted: ${err.message}`);
        return false;
    }
}

export async function refreshRoomPanel(channel, { message = null } = {}) {
    try {
        const room = await loadRoom(channel.id);
        if (!room || !(message || room.panel_message_id)) return;
        const { allowedMentions, ...content } = panelMessage(channel, room);
        await (message ? message.edit({ ...content, allowedMentions }) : channel.messages.edit(room.panel_message_id, { ...content, allowedMentions }));
    } catch (err) {
        if (err?.code !== 10008) logger.debug(`[TempChannels] The buttons for room ${channel.id} were not brought up to date: ${err.message}`);   // 10008: somebody deleted them
    }
}

const FORMS = {
    rename: (channel) => ({ title: 'Rename the room', label: 'New name', help: 'Discord allows two new names in ten minutes.', max: 100, value: channel.name }),
    limit: (channel) => ({ title: 'Limit the room', label: 'How many people fit in', help: '0 means no limit.', max: 2, value: String(channel.userLimit || 0) }),
    topic: () => ({ title: 'Topic of the room', label: 'Topic', help: 'Leave it empty to clear it.', max: MAX_TOPIC, optional: true }),
};

const tell = (interaction, content) => interaction.reply({ content, flags: EPHEMERAL, allowedMentions: NO_PINGS });

/** Each button stands for the /voice command of the same name; Invite for /voice trust. `look`: see core/command-access.js. */
function refusedHere(interaction, what, look = false) {
    const sub = what === 'invite' ? 'trust' : what;
    return commandRefusal(interaction, { command: interaction.client.commands.get('voice'), sub }, { path: `voice ${sub}`, look });
}

/** Do it and tell the person who pressed. A mistake of Discord becomes one sentence, as for the commands. */
async function act(interaction, name, extra = {}) {
    await interaction.deferReply({ flags: EPHEMERAL });
    let text;
    try { text = await refusedHere(interaction, name) ?? (await roomAction(name, { channel: interaction.channel, member: interaction.member, ...extra })).text; }
    catch (err) {
        logger.error(`[TempChannels] ${name} failed for room ${interaction.channelId}: ${err.message}`, { stack: err.stack });
        text = err?.code === 50013 || err?.code === 50001 ? 'Discord does not let the bot do that here. An admin has to give it **Manage Channels** and **Manage Roles** in this category.' : `Something went wrong: ${err.message}`;
    }
    return interaction.editReply({ content: text, components: [], allowedMentions: NO_PINGS });
}

export async function handleRoomButton(interaction) {
    const what = interaction.customId.split(':')[1];
    if (!FORMS[what] && what !== 'invite') return act(interaction, what, { message: interaction.message });
    // Before a form or a list: nobody fills one in for nothing.
    const text = await refusedHere(interaction, what, true) ?? (await refusalFor(what, { channel: interaction.channel, member: interaction.member })).text;
    if (text) return tell(interaction, text);
    if (what === 'invite') {
        const pick = new UserSelectMenuBuilder().setCustomId('vroomi:trust').setPlaceholder('Choose who may join').setMinValues(1).setMaxValues(25);
        return interaction.reply({ content: 'Who may join this room, also while it is locked?', components: [new ActionRowBuilder().addComponents(pick)], flags: EPHEMERAL });
    }
    const form = FORMS[what](interaction.channel);
    return interaction.showModal(modalForm(`vroomf:${what}`, form.title, [
        { id: 'value', label: form.label, help: form.help, required: !form.optional, value: form.value, max: form.max },
    ]));
}

export const handleRoomForm = (interaction) => act(interaction, interaction.customId.split(':')[1], { value: interaction.fields.getTextInputValue('value') });

export async function handleRoomPick(interaction) {
    await interaction.deferUpdate();
    const targets = [...interaction.users.values()].map(({ id }) => ({ id }));
    let result;
    try {
        const no = await refusedHere(interaction, 'invite');
        result = no ? { text: no } : await roomAction('trust', { channel: interaction.channel, member: interaction.member, targets });
    }
    catch (err) {
        logger.error(`[TempChannels] invite failed for room ${interaction.channelId}: ${err.message}`, { stack: err.stack });
        result = { text: 'Discord did not let the bot do that. An admin has to give it **Manage Roles** in this category.' };
    }
    const link = result.done ? `\nThe bot has not told them. Send them this link: https://discord.com/channels/${interaction.guildId}/${interaction.channelId}` : '';
    return interaction.editReply({ content: result.text + link, components: [], allowedMentions: NO_PINGS });
}

export default { panelMessage, postRoomPanel, refreshRoomPanel, handleRoomButton, handleRoomForm, handleRoomPick };
