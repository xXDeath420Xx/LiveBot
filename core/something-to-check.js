import { extractHostnames } from './automod-patterns.js';

/*
 * Does a message carry something the moderation checks have to see before anything acts on it: a picture or another file,
 * an embed, a forwarded message, a link? events/messageCreate.js asks before a typed command and before a move in a game.
 * Both end the handling of a message, so whatever was posted next to them was never looked at.
 */
export function hasSomethingToCheck(message) {
    const text = message.content || '';
    return !!message.attachments?.size || !!message.embeds?.length || !!message.messageSnapshots?.size
        || text.includes('://') || extractHostnames(text).length > 0;
}

/** Is it still up after the checks? Asked of Discord, because some of them delete a message without saying so. */
export async function isStillThere(message) {
    try {
        await message.channel.messages.fetch({ message: message.id, force: true });
        return true;
    } catch (err) {
        return err?.code !== 10008; // Unknown Message. Any other answer (no right to read the history) does not mean removed.
    }
}
