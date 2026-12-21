/*
 * Knock to join (core/voice-knock.js): "Knock knock" in a voice channel's chat, from someone outside the call.
 *
 * Its own listener rather than a line in messageCreate.js, for the same reason as voiceReaderMessage.js: that
 * handler returns early for prefix commands, games, counting and more, and a knock consumed by one of those would
 * never reach the people in the call.
 */
import { Events } from 'discord.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { isKnockText, handleKnockMessage } from '../core/voice-knock.js';

export default {
    name: Events.MessageCreate,
    async execute(message) {
        // Cheap checks first: this runs on every message in every server.
        if (!message.guild || message.author.bot || !message.channel?.isVoiceBased?.() || !isKnockText(message.content)) return;
        if (message.client.isDefaultBot && await shouldIgnoreGuild(message.guild.id)) return;
        await handleKnockMessage(message);
    },
};
