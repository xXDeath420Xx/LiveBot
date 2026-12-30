/* What the lists on the pages have in common in words and numbers. */
export const NO_BOT = 'The bot cannot be reached right now. Try again in a minute.';

export const n = (x) => Number(x || 0).toLocaleString('en-US');
/** "1 player", "12 players" */
export const count = (x, one, many) => `${n(x)} ${Number(x) === 1 ? one : many}`;
/** "#general", or the words for one this process does not know. */
export const channelName = (guild, id) => (guild?.channels?.cache?.get(String(id))?.name ? `#${guild.channels.cache.get(String(id)).name}` : 'a channel');

/** A sentence written for Discord, as a page shows it: without the marks for bold and code, with names for mentions. */
export function plain(text, guild = null) {
    return String(text ?? '')
        .replace(/<#(\d+)>/g, (_, id) => channelName(guild, id))
        .replace(/<@&(\d+)>/g, (_, id) => `@${guild?.roles?.cache?.get(id)?.name || 'a role'}`)
        .replace(/<@!?(\d+)>/g, (_, id) => guild?.members?.cache?.get(id)?.displayName || 'a member')
        .replace(/\*\*|`/g, '').replace(/^[❌✅⚠️\s]+/u, '');
}

export const no = (error, more = {}) => ({ ok: false, error, ...more });
/** `say`: for the person at the page. `log`: the line under "Recent changes". */
export const yes = (say, log) => ({ ok: true, say, log });
