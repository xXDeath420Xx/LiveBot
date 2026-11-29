// Pure helpers for links inside log embeds (DB-free, unit-tested in tests/log-links.test.js).

const SNOWFLAKE = /^\d{15,25}$/;

/** https://discord.com/channels/<guild>/<channel>/<message>, or null when an id is missing or malformed. */
export function messageJumpUrl(guildId, channelId, messageId) {
    if (![guildId, channelId, messageId].every(v => SNOWFLAKE.test(String(v ?? '')))) return null;
    return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

/** Appends " · [Jump to message](url)" to an embed description; the description is returned unchanged without a valid url. */
export function withJumpLink(description, url) {
    return url ? `${description} · [Jump to message](${url})` : description;
}
