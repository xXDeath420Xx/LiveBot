/**
 * "Who Ping" counts a deliberate ping only (H-872).
 *
 * message.mentions.users also holds the author of a replied-to message when the reply pings, so
 * replying to the bot used to count as pinging it, in any channel of a server with Cat Bot set
 * up (emoji-hunt and others). A deliberate ping is the bot's <@id> tag in the text itself.
 */
export function isDirectPing(content, botId) {
    if (!content || !botId) return false;
    return content.includes(`<@${botId}>`) || content.includes(`<@!${botId}>`);
}
