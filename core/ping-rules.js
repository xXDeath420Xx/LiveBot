/*
 * Who a message of the bot may ping (29 December 2026).
 *
 * PEOPLE_ONLY is the default of every bot client (core/bot-manager.js createClient, core/bot-bridge/raw.js createRestClient):
 * a message that does not say whom it may ping reaches the people named in it and nobody else. Text that comes from somebody
 * else (a tag, a nickname, a search, a stream title) can therefore never ping everyone, here or a role, and neither can a
 * reply written later by somebody who did not think of it.
 *
 * A post that is meant to ping a role or everyone says so:
 *   allowedMentions: pingsIn(text)             the pings written in `text`: a ping the server chose in its settings
 *   allowedMentions: await pingsOf(text, who)  the same for a text whose author we know: only what that person may ping
 * Give them the text as it was written, never the text after names and titles were filled in: those come from other people.
 *
 * A WebhookClient made from a stored address has no such default: its messages always name allowedMentions themselves.
 */
import { PermissionFlagsBits } from 'discord.js';

export const PEOPLE_ONLY = Object.freeze({ parse: ['users'], repliedUser: true });

const EVERYONE = /@(?:everyone|here)\b/;
const ROLE = /<@&(\d{17,20})>/g;
const MAX_ROLES = 100; // Discord's limit

/** allowedMentions that lets the pings written in `text` through, next to the people it names. */
export function pingsIn(text) {
    const s = String(text ?? '');
    const roles = [...new Set([...s.matchAll(ROLE)].map((m) => m[1]))].slice(0, MAX_ROLES);
    return { parse: EVERYONE.test(s) ? ['users', 'everyone'] : ['users'], roles, repliedUser: true };
}

/**
 * pingsIn() cut down to what the author of the text may ping themselves in this channel: everyone, here and any role with
 * "Mention @everyone, @here and All Roles", otherwise only the roles anybody may mention. An author who left the server may
 * ping people and nothing else.
 */
export async function pingsOf(text, { guild, channel, authorId }) {
    const all = pingsIn(text);
    if (all.parse.length === 1 && !all.roles.length) return all;
    const author = authorId ? await guild.members.fetch(String(authorId)).catch(() => null) : null;
    if (author && channel.permissionsFor(author)?.has(PermissionFlagsBits.MentionEveryone)) return all;
    return { ...all, parse: ['users'], roles: author ? all.roles.filter((id) => guild.roles.cache.get(id)?.mentionable) : [] };
}
