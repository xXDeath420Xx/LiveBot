/*
 * Things two commands can do (29 December 2026). One of them is the main one: the one people use, or the one that can do more. The other keeps
 * working as before and says where the main one is, in one small line under its answer.
 *
 *   custom commands     /manage commands and the Custom commands page; /cc add and /cc remove are the other way (/cc run, list and show are
 *                       for members and have no double)
 *   scheduled messages  the Scheduled messages page; /alerts scheduled edits the same messages. /manage announce posts at once
 *   polls               /manage poll and the Polls page; /native-poll makes one of Discord's own
 *   a member            /user profile info; /lookup is the same command by a shorter name
 *   server numbers      /server stats and the Server insights page; /stats chart is one of them as a picture
 *   times               /timezone; /tools convert timezone reckons one time, with the same zones
 *   affirmations        /selfcare wellness affirmation; /knowledge inspire affirmation draws from the same list
 *
 * Not doubles, although they sound alike: /todo is a channel's shared list and /selfcare tasks somebody's own; /schedule holds the runs of an
 * event and /engage events is a weekly board members fill; /moderation activity measures who is still around.
 *
 *   leadToMain(interaction)   just before a command runs (events/interactionCreate.js, core/universal-commands.js)
 */
import { MessageFlags } from 'discord.js';
import { describePath } from './universal-commands.js';

/** Path of the other way (a whole group stands for all of its subcommands) -> the main command, and the dashboard page for staff commands. */
export const OTHER_WAYS = Object.freeze({
    'cc add': { main: 'manage commands create', page: ['custom-commands', 'Custom commands'] },
    'cc remove': { main: 'manage commands delete', page: ['custom-commands', 'Custom commands'] },
    'alerts scheduled': { page: ['scheduled-messages', 'Scheduled messages'] },
    'native-poll': { main: 'manage poll create', page: ['polls', 'Polls'] },
    lookup: { main: 'user profile info' },
    'stats chart': { main: 'server stats activity' },
    'tools convert timezone': { main: 'timezone time' },
    'knowledge inspire affirmation': { main: 'selfcare wellness affirmation' },
});

const site = () => (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '');

/** "-# The main command for this is `/manage poll create`. On the dashboard: Polls." or null. */
export function mainWay(path, guildId = null) {
    const words = String(path ?? '').trim().toLowerCase().split(/\s+/);
    const other = OTHER_WAYS[words.join(' ')] ?? OTHER_WAYS[words.slice(0, 2).join(' ')];
    if (!other) return null;
    const { slash, text } = other.main ? describePath(other.main) : {};
    const command = slash ? `\`${slash}\`` : text ? `\`${text}\`, typed as a message` : null;
    const said = [command && `The main command for this is ${command}.`, other.page && guildId && `On the dashboard: [${other.page[1]}](<${site()}/manage/${guildId}?page=${other.page[0]}>).`].filter(Boolean);
    return said.length ? `-# ${said.join(' ')}` : null;
}

/** The answer with that line under it. Unchanged when there is no room, or when the answer is made of components, which take no text. */
export function withLine(options, line) {
    const o = typeof options === 'string' ? { content: options } : options;
    if (!o || typeof o !== 'object' || (Number(o.flags) & MessageFlags.IsComponentsV2)) return options;
    const content = [o.content, line].filter(Boolean).join('\n');
    return content.length > 2000 ? options : { ...o, content };
}

export function leadToMain(interaction) {
    const o = interaction.options;
    const line = mainWay([interaction.commandName, o?.getSubcommandGroup?.(false), o?.getSubcommand?.(false)].filter(Boolean).join(' '), interaction.guildId);
    if (!line) return;
    // Both write the whole answer; a followUp only adds to it.
    for (const method of ['reply', 'editReply']) {
        const send = interaction[method].bind(interaction);
        interaction[method] = (options) => send(withLine(options, line));
    }
}

export default { OTHER_WAYS, mainWay, withLine, leadToMain };
