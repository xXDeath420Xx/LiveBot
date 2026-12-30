/*
 * CertiFried on a person's own Discord account (User Install), instead of in a server. What they have through it, /my
 * (commands/tools/my.js) and the right-click menus that allow it, works in any server, in private chats and in the bot's own
 * messages, so:
 *   - only the person counts. The bot may not know the server, the channel or the member (interaction.guild is null there);
 *   - every answer is only for the person;
 *   - no server's settings, log or numbers see it, and where somebody used it is not kept (events/interactionCreate.js).
 */
import { ApplicationIntegrationType } from 'discord.js';

/** A command only people with CertiFried on their account have. It is in no server's list, and a custom bot does not carry it. */
export function isPersonalCommand(command) {
    const types = command?.integration_types;
    return Array.isArray(types) && types.length === 1 && types[0] === ApplicationIntegrationType.UserInstall;
}

/** Is somebody using their own CertiFried here, not the server's? In a server the server's own install goes first. */
export function isPersonalUse(interaction) {
    const owners = interaction?.authorizingIntegrationOwners;
    return Boolean(owners?.userId) && !owners.guildId;
}

/**
 * The main bot's global command list as Discord gets it: every command says who can have it. Left out, Discord takes what
 * the application allows, which includes accounts, and people would find server commands where they cannot work.
 */
export const forGlobalList = (commands) => commands.map((c) => (c.integration_types ? c : { ...c, integration_types: [ApplicationIntegrationType.GuildInstall] }));
