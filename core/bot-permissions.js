/*
 * The bot's own permissions, in one place: what the link that adds it to a server asks for, what Discord calls each one,
 * and what to tell somebody when one is missing.
 *
 * Discord split three of them (changelog 20 and 24 November 2025, in force since 23 February 2026;
 * https://docs.discord.com/developers/topics/permissions). Pinning needs Pin Messages, no longer Manage Messages. Making an
 * event needs Create Events and making an emoji, sticker or sound needs Create Expressions; Manage Events and Manage
 * Expressions alone are for changing what is there, and for something the bot made itself either one is enough.
 */
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { channelTag } from './hidden-channels.js';

/** What the current features use. Administrator is the other choice on the pages that add the bot. */
const ASKED = [
    'ViewChannel', 'SendMessages', 'SendMessagesInThreads', 'EmbedLinks', 'AttachFiles', 'AddReactions', 'ReadMessageHistory',
    'UseExternalEmojis', 'UseExternalStickers', 'MentionEveryone', 'UseApplicationCommands', 'CreatePublicThreads', 'CreatePrivateThreads',
    'ManageMessages', 'PinMessages', 'ManageThreads', 'ManageChannels', 'ManageRoles', 'ManageGuild', 'ManageWebhooks', 'ViewAuditLog',
    'KickMembers', 'BanMembers', 'ModerateMembers', 'ManageNicknames', 'CreateInstantInvite',
    'ManageEvents', 'CreateEvents', 'ManageGuildExpressions', 'CreateGuildExpressions',
    'Connect', 'Speak', 'MuteMembers', 'DeafenMembers', 'MoveMembers', 'SetVoiceChannelStatus',
];
export const INVITE_PERMISSIONS = PermissionsBitField.resolve(ASKED).toString();

/**
 * Discord's page that adds a bot to a server.
 * @param {string} clientId
 * @param {{ admin?: boolean, guildId?: string|null }} [opts]  admin: ask for Administrator instead. guildId: this server only.
 */
export function botInvite(clientId, { admin = false, guildId = null } = {}) {
    return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=${admin ? PermissionFlagsBits.Administrator : INVITE_PERMISSIONS}&scope=bot+applications.commands`
        + (guildId ? `&guild_id=${encodeURIComponent(guildId)}&disable_guild_select=true` : '');
}

/** Names in Discord's role settings that are not simply the flag's words. */
const NAMES = Object.freeze({
    ManageGuild: 'Manage Server', ModerateMembers: 'Timeout Members', CreateInstantInvite: 'Create Invite', SendTTSMessages: 'Send Text-to-Speech Messages',
    CreateGuildExpressions: 'Create Expressions', ManageGuildExpressions: 'Manage Expressions', SendMessagesInThreads: 'Send Messages in Threads',
});
/** "PinMessages" -> "Pin Messages", "ManageGuild" -> "Manage Server". */
export function permissionName(flag) {
    return NAMES[flag] || String(flag).replace(/([a-z])([A-Z])/g, '$1 $2');
}

/** The permissions in `wanted` the bot lacks, in `channel` when there is one, else server-wide. */
export function missingPermissions(me, channel, wanted) {
    if (!me) return [];
    let perms = null;
    try { perms = channel?.permissionsFor ? channel.permissionsFor(me) : me.permissions; } catch { perms = me.permissions; }
    if (!perms?.has) return [];
    return wanted.filter((name) => PermissionFlagsBits[name] != null && !perms.has(PermissionFlagsBits[name]));
}

/**
 * The sentence for a page whose feature needs permissions the bot does not have; null when it has them.
 * @param {string} doing    what it cannot do: "make events", "pin the questions"
 * @param {string[]} wanted
 */
export function whatIsMissing(guild, doing, wanted, channel = null) {
    const names = missingPermissions(guild?.members?.me, channel, wanted).map(permissionName);
    if (!names.length) return null;
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
    return channel
        ? `The bot cannot ${doing} in ${channelTag(channel)}: it needs ${list} there. Allow that for the bot in the channel's permissions, or for its role in Server Settings, Roles.`
        : `The bot cannot ${doing}: its role needs ${list}. Switch that on in Server Settings, Roles.`;
}

/** What making an event needs, by Discord's entity type (1 stage, 2 voice, 3 elsewhere); the first two count in the event's channel. */
export const EVENT_NEEDS = Object.freeze({
    1: ['CreateEvents', 'ManageChannels', 'MuteMembers', 'MoveMembers'],
    2: ['CreateEvents', 'ViewChannel', 'Connect'],
    3: ['CreateEvents'],
});

/**
 * May the bot change or delete this event, emoji, sticker or sound?
 * @param {'Events'|'GuildExpressions'} kind
 * @param {string|null|undefined} madeBy  the user id of who made it, when known
 */
export function mayChange(me, kind, madeBy) {
    return !missingPermissions(me, null, [`Manage${kind}`]).length
        || (!!madeBy && String(madeBy) === String(me?.id) && !missingPermissions(me, null, [`Create${kind}`]).length);
}
