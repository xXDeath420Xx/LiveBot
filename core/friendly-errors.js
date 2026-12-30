/**
 * Plain-language answers for the errors Discord gives a command.
 *
 * A command that hits `50013 Missing Permissions` used to answer "There was an error executing this command!",
 * which tells the member nothing and the admin nothing. Discord's error carries the request that failed
 * (method + route), so we can say WHAT the bot was trying to do, check the bot's real permissions in the
 * channel involved, and name the missing ones and where to fix them.
 *
 * explainError(err, ctx) → a message, or null when the error is not one we can explain (the caller then
 * shows its generic text). It never throws.
 */
import { missingPermissions, permissionName } from './bot-permissions.js';

/**
 * What a failed request needed, from its method and route. `role: true` marks writes that also depend on
 * the bot's highest role being above the target (role changes, nicknames, kicks, bans, timeouts).
 */
export function needsFor(method, url) {
    const m = String(method || '').toUpperCase();
    const u = String(url || '').replace(/^https?:\/\/[^/]+/, '').replace(/^\/api\/v\d+/, '');
    const rules = [
        [/\/channels\/\d+\/messages\/bulk-delete/, ['ViewChannel', 'ManageMessages'], 'delete messages'],
        [/\/channels\/\d+\/messages\/\d+\/reactions/, ['ViewChannel', 'ReadMessageHistory', 'AddReactions'], 'add reactions'],
        [/\/channels\/\d+\/(pins|messages\/pins)/, ['ViewChannel', 'PinMessages'], 'pin messages'],
        [/\/channels\/\d+\/messages\/\d+\/threads|\/channels\/\d+\/threads/, ['ViewChannel', 'CreatePublicThreads', 'SendMessagesInThreads'], 'start a thread'],
        [/\/channels\/\d+\/webhooks/, ['ViewChannel', 'ManageWebhooks'], 'set up a webhook'],
        [/\/channels\/\d+\/invites/, ['ViewChannel', 'CreateInstantInvite'], 'create an invite'],
        [/\/channels\/\d+\/permissions/, ['ViewChannel', 'ManageRoles'], 'change channel permissions'],
        [/\/guilds\/\d+\/members\/\d+\/roles\/\d+/, ['ManageRoles'], 'change a member\'s roles', true],
        [/\/guilds\/\d+\/bans/, ['BanMembers'], 'ban or unban', true],
        [/\/guilds\/\d+\/roles/, ['ManageRoles'], 'change a role', true],
        [/\/guilds\/\d+\/channels/, ['ManageChannels'], 'create or move a channel'],
        [/\/guilds\/\d+\/emojis/, [m === 'POST' ? 'CreateGuildExpressions' : 'ManageGuildExpressions'], m === 'POST' ? 'add an emoji' : 'change an emoji'],
        [/\/guilds\/\d+\/stickers/, [m === 'POST' ? 'CreateGuildExpressions' : 'ManageGuildExpressions'], m === 'POST' ? 'add a sticker' : 'change a sticker'],
        [/\/guilds\/\d+\/soundboard-sounds/, [m === 'POST' ? 'CreateGuildExpressions' : 'ManageGuildExpressions'], m === 'POST' ? 'add a sound' : 'change a sound'],
        [/\/guilds\/\d+\/scheduled-events/, [m === 'POST' ? 'CreateEvents' : 'ManageEvents'], m === 'POST' ? 'make an event' : 'change an event'],
        [/\/guilds\/\d+\/auto-moderation/, ['ManageGuild'], 'change AutoMod rules'],
    ];
    for (const [re, perms, action, role] of rules) if (re.test(u)) return { perms, action, role: !!role, channelId: channelOf(u) };
    if (/\/guilds\/\d+\/members\/\d+$/.test(u)) {
        if (m === 'DELETE') return { perms: ['KickMembers'], action: 'kick a member', role: true, channelId: null };
        return { perms: ['ModerateMembers', 'ManageNicknames'], action: 'change a member (nickname or timeout)', role: true, channelId: null, anyOf: true };
    }
    if (/\/channels\/\d+\/messages\/\d+$/.test(u) && m === 'DELETE') return { perms: ['ViewChannel', 'ManageMessages'], action: 'delete a message', role: false, channelId: channelOf(u) };
    if (/\/channels\/\d+\/messages/.test(u)) return { perms: ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AttachFiles', 'ReadMessageHistory'], action: 'post there', role: false, channelId: channelOf(u) };
    if (/\/channels\/\d+$/.test(u)) return { perms: ['ViewChannel', 'ManageChannels'], action: 'change that channel', role: false, channelId: channelOf(u) };
    return null;
}

function channelOf(u) {
    const m = /\/channels\/(\d+)/.exec(u);
    return m ? m[1] : null;
}

function mention(channel) {
    return channel?.id ? `<#${channel.id}>` : 'this channel';
}

function botRoleName(me) {
    return me?.roles?.botRole?.name || me?.roles?.highest?.name || 'the bot\'s role';
}

/**
 * @param {any} err  the thrown error (discord.js DiscordAPIError has .code, .status, .method, .url)
 * @param {{ guild?: any, channel?: any }} ctx
 * @returns {string|null}
 */
export function explainError(err, ctx = {}) {
    try {
        if (!err) return null;
        const code = Number(err.code);
        const guild = ctx.guild ?? null;
        const me = guild?.members?.me ?? null;
        const where = 'Server Settings → Roles';

        if (code === 50013 || code === 50001) {
            const need = needsFor(err.method, err.url);
            const channel = need?.channelId
                ? (guild?.channels?.cache?.get?.(need.channelId) ?? (ctx.channel?.id === need.channelId ? ctx.channel : null))
                : ctx.channel;
            const action = need?.action ? `I couldn't ${need.action}` : 'I couldn\'t do that';
            if (code === 50001 && need?.channelId) {
                return `${action}: I can't see ${mention(channel)}. Give **${botRoleName(me)}** the **View Channel** permission there (channel settings → Permissions).`;
            }
            if (need) {
                let missing = missingPermissions(me, need.channelId || need.perms.includes('ViewChannel') ? channel : null, need.perms);
                if (need.anyOf && missing.length < need.perms.length) missing = [];
                if (missing.length) {
                    const list = missing.map(n => `**${permissionName(n)}**`).join(', ');
                    const scope = need.channelId || need.perms.includes('ViewChannel')
                        ? ` in ${mention(channel)}. Fix it in that channel's settings → Permissions, or in ${where}`
                        : `. Fix it in ${where}`;
                    return `${action}: **${botRoleName(me)}** is missing ${list}${scope}.`;
                }
                if (need.role) {
                    return `${action}: Discord only lets me change members and roles that sit **below** my highest role. `
                        + `In ${where}, drag **${botRoleName(me)}** above the role (or the member's top role) and try again. `
                        + 'The server owner and roles from other bots or integrations can never be changed.';
                }
            }
            return `${action}: Discord says I'm missing a permission. Check **${botRoleName(me)}** in ${where} and the channel's own permissions.`;
        }
        if (code === 10003) return 'That channel no longer exists. If a setting points at it, pick a new channel on the dashboard.';
        if (code === 10011) return 'That role no longer exists. If a setting points at it, pick a new role on the dashboard.';
        if (code === 10007 || code === 10013) return 'That member isn\'t in the server any more.';
        if (code === 10008) return 'That message was deleted before I could use it.';
        if (code === 50007) return 'I can\'t DM that member: their DMs are closed to this server.';
        if (code === 30007) return 'That channel already has the most webhooks Discord allows (15). Remove one in channel settings → Integrations → Webhooks.';
        if (code === 30005) return 'This server has the most roles Discord allows (250). Remove one and try again.';
        if (code === 30013) return 'This server has the most channels Discord allows (500). Remove one and try again.';
        if (code === 50035) return 'Discord rejected what I tried to send (a name or text was too long, or a value was invalid). Try a shorter or simpler value.';
        if (err.status === 429 || code === 429) return 'Discord is rate-limiting me right now. Try again in a minute.';
        if (err.name === 'AbortError' || /aborted|ETIMEDOUT|ECONNRESET|socket hang up/i.test(String(err.message))) {
            return 'Discord took too long to answer. Nothing may have changed; try again in a moment.';
        }
        return null;
    } catch {
        return null;
    }
}

/** The text a command failure shows: the explanation when there is one, else the generic line. */
export function failureText(err, ctx = {}) {
    return explainError(err, ctx) ?? 'Something went wrong running that command. It has been logged, so you can try again or tell a server admin.';
}
