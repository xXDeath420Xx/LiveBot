/*
 * The buttons and forms of "Get your stream announced" (core/stream-requests.js):
 *
 *   stream_request_open / _new     the button members press, and "Ask again" under an answer they had not read yet
 *   stream_request_form            their form
 *   stream_request_yes:<id>        staff approve; stream_request_no:<id> asks for a reason first (stream_request_why:<id>)
 *   request_announcement_button_, approve_announcement_, deny_announcement_
 *                                  messages posted before migration 715: they keep working, by the same rules
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import logger from '../../utils/logger.js';
import { onlyOnce } from '../../core/only-once.js';
import {
    NOTE_MAX, REASON_MAX, adoptOldPanel, answer, answerPayload, ask, importOldRequest, markRead, settingsOf, unreadAnswer, whyNotAnswer,
} from '../../core/stream-requests.js';
import { modalForm } from '../../core/modal-form.js';

const only = (text) => ({ content: text, ephemeral: true, allowedMentions: { parse: [] } });
const idIn = (interaction) => Number(interaction.customId.split(':')[1]) || 0;

/** Say something even when the first answer has gone out already. */
async function sorry(interaction, error, where) {
    logger.error(`[StreamRequests] ${where} failed`, { guildId: interaction.guildId, error: error.message });
    const text = 'That did not work. Try again in a minute.';
    await (interaction.deferred || interaction.replied ? interaction.editReply(text) : interaction.reply(only(text))).catch(() => {});
}

export async function handleRequestOpen(interaction) {
    try {
        const { on } = await settingsOf(interaction.guildId);
        if (!on) return await interaction.reply(only('This server does not take requests at the moment.'));
        const unread = interaction.customId === 'stream_request_new' ? null : await unreadAnswer(interaction.guildId, interaction.user.id);
        if (unread) {
            await interaction.reply({
                ...answerPayload(interaction.guild, unread), ephemeral: true,
                components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stream_request_new').setLabel('Ask again').setStyle(ButtonStyle.Secondary))],
            });
            return await markRead(interaction.guildId, interaction.user.id);
        }
        await interaction.showModal(modalForm('stream_request_form', 'Get your stream announced', [
            { id: 'link', label: 'Link to your channel', placeholder: 'https://twitch.tv/yourname', max: 200 },
            { id: 'note', label: 'Anything staff should know? (optional)', type: 'paragraph', required: false, placeholder: 'What you stream, and when', max: NOTE_MAX },
        ]));
    } catch (error) { await sorry(interaction, error, 'opening the form'); }
}

export async function handleRequestForm(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });
        const value = (id) => interaction.fields.getTextInputValue(id);
        const { text } = await ask({ guild: interaction.guild, user: interaction.user, member: interaction.member, link: value('link'), note: value('note') });
        await interaction.editReply({ content: text, allowedMentions: { parse: [] } });
    } catch (error) { await sorry(interaction, error, 'saving a request'); }
}

/** Staff only. Answers the person who pressed when they are not; true when they are. */
async function staff(interaction) {
    const why = await whyNotAnswer(interaction.guild, interaction.user.id, { member: interaction.member });
    if (why) await interaction.reply(only(why));
    return !why;
}

async function decide(interaction, id, approve, reason = null) {
    if (!interaction.deferred) await interaction.deferReply({ ephemeral: true });
    const { text } = await answer({ guild: interaction.guild, id, approve, by: interaction.user.id, reason });
    await interaction.editReply({ content: text, allowedMentions: { parse: [] } });
}

export async function handleRequestYes(interaction) {
    try {
        if (await staff(interaction)) await decide(interaction, idIn(interaction), true);
    } catch (error) { await sorry(interaction, error, 'approving'); }
}

export async function handleRequestNo(interaction) {
    try {
        if (!await staff(interaction)) return;
        await interaction.showModal(modalForm(`stream_request_why:${idIn(interaction)}`, 'Refuse this request', [
            { id: 'reason', label: 'Reason (optional)', help: 'The member reads it. Leave it empty to refuse without one.', type: 'paragraph', required: false, max: REASON_MAX },
        ]));
    } catch (error) { await sorry(interaction, error, 'refusing'); }
}

export async function handleRequestWhy(interaction) {
    try {
        if (await staff(interaction)) await decide(interaction, idIn(interaction), false, interaction.fields.getTextInputValue('reason'));
    } catch (error) { await sorry(interaction, error, 'refusing'); }
}

// ── messages posted before migration 715 ────────────────────────────────────────────────────

export async function handleOldRequestButton(interaction) {
    try {
        await adoptOldPanel({ guildId: interaction.guildId, channelId: interaction.channelId, messageId: interaction.message.id, requestsChannelId: interaction.customId.split('_').pop() });
    } catch (error) { return sorry(interaction, error, 'taking over an earlier button'); }
    return handleRequestOpen(interaction);
}

/** approve_announcement_<user> and deny_announcement_<user>, older ones with _<platform>_<name>; the rest is in the message's fields. */
export async function handleOldAnswer(interaction, options = {}) {
    try {
        if (!await staff(interaction)) return;
        await interaction.deferReply({ ephemeral: true });
        const approve = interaction.customId.startsWith('approve_');
        const [, , userId, site, ...rest] = interaction.customId.split('_');
        const told = (label) => interaction.message.embeds[0]?.fields?.find((f) => f.name.endsWith(label))?.value?.trim() || '';
        // Two people who press such a message in the same moment would each file it
        await onlyOnce(`old-request:${interaction.message.id}`, () => answerOld(interaction, approve, { userId, site, rest, told }, options),
            () => interaction.editReply('Somebody else is answering this request just now.'));
    } catch (error) { await sorry(interaction, error, 'answering an earlier request'); }
}

async function answerOld(interaction, approve, { userId, site, rest, told }, options) {
    const id = await importOldRequest(interaction.guildId, {
        userId, platform: told('Platform') || site, username: told('Username') || rest.join('_'), link: told('Link'), note: told('Additional Info').replace(/^None provided$/, ''),
        channelId: interaction.channelId, messageId: interaction.message.id, approve,
    }, options);
    if (id) return await decide(interaction, id, approve);
    // The buttons stay: it may be the site that does not answer.
    await interaction.editReply('That channel was not found, or its site did not answer just now. Check the link in the request and press Approve again, or add the streamer on the Streamers page of the dashboard.');
}
