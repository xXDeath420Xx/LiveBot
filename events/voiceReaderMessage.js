/*
 * Chat-to-voice reader (core/voice-reader-manager.js).
 *
 * Its own listener rather than a line in messageCreate.js: that handler returns early for prefix
 * commands, games, counting and more, and a message consumed by any of those would silently never
 * be read aloud. The reader waits a moment before speaking so automod still gets first say.
 */
import { Events } from 'discord.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { handleReaderMessage } from '../core/voice-reader-manager.js';
import { containsSecret } from '../core/secret-scan-logic.js';
import { isKnockFromOutside } from '../core/voice-knock.js';

export default {
    name: Events.MessageCreate,
    async execute(message) {
        if (!message.guild || message.author.bot) return;
        // A pasted token or API key is never read aloud or sent to text-to-speech (core/secret-scanner.js removes it).
        if (containsSecret(message.content)) return;
        if (message.client.isDefaultBot && await shouldIgnoreGuild(message.guild.id)) return;
        // Knock to join says the knock itself ("Name is knocking."), so the reader does not read it out as well.
        if (await isKnockFromOutside(message)) return;
        await handleReaderMessage(message);
    },
};
