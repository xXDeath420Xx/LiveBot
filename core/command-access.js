/*
 * May this member use this command here? Everything a server has decided about a command: the Commands page (off, roles,
 * channels, cooldown, its own wording), the switches on the page of its feature (opt-in features stay closed when they cannot
 * be read) and the feature catalog. One answer for both ways into the same thing:
 *   a typed command                                       core/universal-commands.js
 *   a button, form or list that does what a command does  core/voice-room-panel.js
 * A slash command passes the same checks in events/interactionCreate.js, which applies the server's reply settings with them.
 *
 *   commandRefusal(source, { command, group, sub }, { path, look }) → the sentence to answer with, or null
 *     source   the message or the interaction it came from
 *     path     what the command is called in that sentence, for example "voice rename"
 *     look     look only, before a form is opened: a cooldown of the server refuses, but it starts when the form is sent
 *     again    a later step of a command that ran already: its cooldown is running because of that, so it does not count
 *   stepRefusal(interaction, 'admin', 'embed', 'create')  → the same for the form or the buttons a command has answered with. They come
 *     back later, to somebody who may have lost the right by then, and can be sent without the command.
 * The bot's owner keeps a way in everywhere. Tested in tests/voice-room-buttons.test.js.
 */
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import logger from '../utils/logger.js';
import { isSuperAdmin } from '../utils/constants.js';
import { safeJsonArray } from '../utils/safeJson.js';
import { translatorFor, tMaybe } from '../utils/i18n.js';
import { evaluate, getRestriction, needsManageServer } from './command-restrictions.js';
import { checkAccess as checkFeatureAccess } from './feature-config.js';
import { featureForCommand, featureGateFailure } from './feature-config-spec.js';
import { flagGateFor } from './feature-flags.js';

/** What the server's own rule for a command (the Commands page) says to this person here, or null when it lets them through. */
async function refusalByRule(source, restriction, commandKey, look = false) {
    const { member, guildId, channelId } = source;
    const verdict = evaluate(restriction, { member, channelId, userId: (source.user ?? source.author).id, guildId, commandKey, look });
    if (verdict.ok) return null;
    const tr = await translatorFor(source).catch(() => null);
    return verdict.custom
        || (tr ? tMaybe(verdict.reasonKey, verdict.vars, { locale: tr.locale }) : null)
        || "You can't use that command here.";
}

/** Only that rule, for the older typed form of a command (core/prefix-command-manager.js): `!warn` follows the server's rule for /warn. */
export async function serverRuleRefusal(message, commandName) {
    if (isSuperAdmin(message.author.id)) return null;
    const restriction = await getRestriction(message.guildId, commandName);
    return restriction ? refusalByRule(message, restriction, commandName) : null;
}

export async function commandRefusal(source, { command, group = null, sub = null }, { path, look = false, again = false }) {
    const { member, guild, guildId, channelId } = source;
    if (!member) return null;
    const userId = (source.user ?? source.author).id;
    if (isSuperAdmin(userId)) return null; // owner keeps a repair path

    // 1. The command's own default_member_permissions: Discord checks them for slash commands only (discord.js `has()`
    //    already treats Administrator as satisfying everything).
    let json;
    try { json = command.data.toJSON(); } catch { json = null; }
    const dmp = json?.default_member_permissions;
    const name = command.data.name;
    const subKey = group ? `${name}:${group}` : (sub ? `${name}:${sub}` : null);
    const restriction = await getRestriction(guildId, name, subKey);
    //    A server can open a command for more roles in Discord (Integrations), and the bot cannot see that. In a later step of a command
    //    that ran already, a role picked for it on the Commands page stands for it: the guide says to do both.
    const picked = again && safeJsonArray(restriction?.allowed_roles).some((id) => member.roles?.cache?.has(id));
    if (dmp && !picked && !member.permissions.has(new PermissionsBitField(BigInt(dmp)))) return `You don't have permission to use \`${path}\`.`;

    // 2. The server's rule for this command, or for all of its subcommands.
    if (restriction) {
        const refused = await refusalByRule(source, again ? { ...restriction, cooldown_seconds: 0 } : restriction, subKey || name, look);
        if (refused) return refused;
    } else if (needsManageServer(command) && !member.permissions.has(PermissionFlagsBits.ManageGuild)) {
        return 'This command is restricted to moderators.';
    }

    // 3. The settings of its feature, and a feature turned off in the catalog that has no switch of its own
    //    (core/feature-flags.js SWITCHES `flag`).
    let gate = null;
    try {
        gate = featureForCommand(name, subKey);
        if (gate) {
            const access = await checkFeatureAccess(gate.feature, { guild, channelId, member }, gate.enabledKey);
            if (!access.allowed) return access.reason;
        }
        const flaggedOff = await flagGateFor(guildId, name, subKey);
        if (flaggedOff) return `**${flaggedOff.name}** is turned off in this server.`;
    } catch (err) {
        logger.error(`[CommandAccess] Feature-access check failed for ${path}: ${err.message}`);
        const refuse = featureGateFailure(gate);
        if (refuse) return refuse;
    }
    return null;
}

export async function stepRefusal(interaction, name, group = null, sub = null) {
    if (!interaction.guild || !interaction.member) return 'This only works in a server.';
    return commandRefusal(interaction, { command: interaction.client.commands.get(name), group, sub }, { path: [name, group, sub].filter(Boolean).join(' '), again: true });
}

export default { commandRefusal, serverRuleRefusal, stepRefusal };
