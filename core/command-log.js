/*
 * "Command Used": one card in the log channel (the Logging page's "Command usage") and one row in the Action log for every
 * command somebody uses in a server, however they reached it (2026-12-29):
 *
 *   logSlashUse   a slash command, from events/interactionCreate.js
 *   logTypedUse   one typed as a message (!play, /pokemon catch) and what /run starts, from the chat bridge
 *                 (core/universal-commands.js) and the hand-written ones (core/prefix-command-manager.js)
 *
 * All three read the same: the whole command as one types it, and its options in words (core/command-words.js, which also
 * says what is never shown). Neither call holds up or breaks a command: the card and the row are made once it has started.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog } from './log-manager.js';
import { themeColor } from './guild-theme.js';
import { describePath, optionDefs, ensureIndex } from './universal-commands.js';
import { channelTag } from './hidden-channels.js';
import { interactionPath } from './command-usage.js';
import { optionText, keepsOptionsPrivate, isUnnamed, NOT_SHOWN } from './command-words.js';

const USER = 6, CHANNEL = 7, ROLE = 8, MENTIONABLE = 9;

/** The whole command as one types it: "/fun imagine" for what is "imagine" inside the bot, "/pokemon catch" for a typed one. */
export function commandName(path) {
    const { slash, text } = describePath(path);
    return slash || text || `/${path}`;
}

/**
 * The options that were given, in words.
 * @param {string} path
 * @param {object[]} defs    the command's own option definitions
 * @param {object[]} given   [{ name, type, value, user?, member?, channel?, role? }]
 * @returns {Array<{ name: string, says?: string, hidden?: true, mention?: string }>}
 */
export function optionsInWords(path, defs, given) {
    const valueOf = (name) => given.find((o) => o.name === name)?.value ?? null;
    if (keepsOptionsPrivate(path, Object.fromEntries(given.map((o) => [o.name, String(o.value ?? '')])))) return [];
    return given.map((o) => {
        const def = { ...o, ...defs.find((d) => d.name === o.name) };
        const person = o.member?.displayName || o.user?.globalName || o.user?.username;
        const [thing, mention] = o.channel ? [channelTag(o.channel), `<#${o.channel.id}>`]
            : o.role ? [o.role.name?.startsWith('@') ? o.role.name : `@${o.role.name}`, `<@&${o.role.id}>`]
                : o.user ? [person, `<@${o.user.id}>`] : [null, null];
        const says = optionText(def, thing ?? ([USER, CHANNEL, ROLE, MENTIONABLE].includes(def.type) ? '' : valueOf(o.name)));
        return says === null ? { name: o.name, hidden: true } : { name: o.name, says, ...(mention ? { mention } : {}) };
    });
}

function record({ client, guild, channel, channelId, member, user, path, given }) {
    try {
        if (isUnnamed(path, (name) => given.find((o) => o.name === name)?.value)) return;
        ensureIndex(client);
        const name = commandName(path);
        const options = optionsInWords(path, optionDefs(path), given);
        const embed = new EmbedBuilder()
            .setColor(themeColor(guild.id, 'primary'))
            .setTitle('⚡ Command Used')
            .setDescription(`${user} used a command`)
            .addFields(
                { name: 'Command', value: `\`${name}\``, inline: true },
                { name: 'User', value: `${user.tag} (${user.id})`, inline: true },
                { name: 'Channel', value: `${channel ?? `<#${channelId}>`}`, inline: true }
            )
            .setThumbnail(user.displayAvatarURL({ dynamic: true }))
            .setTimestamp();
        if (options.length) {
            const lines = options.map((o) => `${o.name}: ${o.mention || o.says || NOT_SHOWN}`).join('\n');
            embed.addFields({ name: 'Options', value: lines.slice(0, 1024), inline: false });
        }
        const quiet = (what) => (err) => logger.debug(`[Command] usage ${what} failed: ${err.message}`);
        Promise.resolve(sendLogEmbed(guild, 'commandUsage', embed, 'commandUsage', { channel, member, user })).catch(quiet('log embed'));
        Promise.resolve(saveAuditLog(guild.id, 'COMMAND_USAGE', user.id, null, null, channelId, name.slice(0, 100), null, null, null,
            { options: options.map(({ mention: _only, ...o }) => o) })).catch(quiet('audit row'));
    } catch (err) {
        logger.debug(`[Command] usage not logged: ${err.message}`);
    }
}

/** The options a member filled in, without the groups and subcommands around them. */
const filledIn = (data) => (data || []).flatMap((o) => (o.type === 1 || o.type === 2 ? filledIn(o.options) : [o]));

export function logSlashUse(interaction) {
    const path = interactionPath(interaction);
    // What /run starts comes through the bridge and is logged by its own name.
    if (!interaction.guild || path === 'run') return;
    const { client, guild, channel, channelId, member, user } = interaction;
    const given = filledIn(interaction.options?.data);
    setImmediate(() => record({ client, guild, channel, channelId, member, user, path, given }));
}

/**
 * @param {object} message   the chat message, or the stand-in /run builds
 * @param {string} path      the command's own path: "pokemon catch"
 * @param {object[]} defs    the options it takes
 * @param {object} args      what was typed for them, by name
 * @param {object} resolver  finds the member, channel or role that was meant (MessageContextAdapter's options)
 */
export function logTypedUse(message, path, defs, args, resolver) {
    if (!message.guild) return;
    try {
        const given = (defs || []).filter((d) => args?.[d.name] != null && args[d.name] !== '').map((d) => {
            const found = d.type === USER || d.type === MENTIONABLE ? { user: resolver.getUser(d.name), member: resolver.getMember(d.name) } : d.type === CHANNEL ? { channel: resolver.getChannel(d.name) } : {};
            const role = d.type === ROLE || (d.type === MENTIONABLE && !found.user) ? resolver.getRole(d.name) : null;
            return { name: d.name, type: d.type, value: typeof args[d.name] === 'object' ? '' : args[d.name], ...found, ...(role ? { role } : {}) };
        });
        const { client, guild, channel, channelId, member, author: user } = message;
        setImmediate(() => record({ client, guild, channel, channelId, member, user, path, given }));
    } catch (err) {
        logger.debug(`[Command] typed use not logged: ${err.message}`);
    }
}
