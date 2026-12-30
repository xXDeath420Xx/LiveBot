/*
 * Commands that were retired and removed from the command definitions (register H-650; the owner approved
 * removing them on 2026-11-19): the Reddit feed subcommands of /socials feed and /community automeme
 * (Reddit closed its API to new apps, H-201), and the six /arcade cfx subcommands (CertiFried Tycoon,
 * which Greenhouse Tycoon replaced on 2026-11-19). Removed since: poker memes (a daily picture for one server that is gone),
 * facts about a chosen year (their website closed), /socials rumble (core/paused-platforms.js) and the sprite tracker's /sprites.
 *
 * Groups that moved to another command say where they are now.
 *
 * Typed as a text command (`/arcade cfx stats`, `!automeme setup`, `/feed reddit-add`) they answer with the
 * reason instead of a list of other subcommands (core/universal-commands.js). A slash command Discord still
 * shows until the next command deploy answers the same way (the parent command's fallback).
 */
import { MessageFlags } from 'discord.js';
import { oldGameMovedMessage } from '../services/cfx/integrations/cutover.js';
import { pausedPlatformText } from './paused-platforms.js';

const REDDIT_FEEDS = 'Reddit feeds are not available: Reddit closed its API to new apps.';
const AUTOMEME = 'Auto-memes are not available: they came from Reddit, which closed its API to new apps.';
const YEAR_FACTS = 'Facts about a chosen year are not available: the website they came from is gone. `/knowledge knowledge onthisday` tells what happened on a day.';

// A group that is a command of its own now (core/command-mounts.js). Typed by its bare name it runs as before.
const moved = (from, to) => ({ paths: [from], message: () => `\`/${from}\` is \`/${to}\` now. Nothing else about it changed.` });

// Each path also matches what the chat bridge accepts in its place: a bare group name (`feed …`, `cfx …`).
export const RETIRED = Object.freeze([
    { paths: ['socials feed reddit-add', 'feed reddit-add'], message: () => REDDIT_FEEDS },
    { paths: ['socials feed reddit-remove', 'feed reddit-remove'], message: () => REDDIT_FEEDS },
    { paths: ['socials feed reddit-list', 'feed reddit-list'], message: () => REDDIT_FEEDS },
    { paths: ['community automeme', 'automeme'], message: () => AUTOMEME },
    { paths: ['socials rumble', 'rumble'], message: () => pausedPlatformText('rumble') },
    { paths: ['arcade cfx', 'cfx'], message: () => oldGameMovedMessage() },
    { paths: ['community pokermeme', 'pokermeme'], message: () => 'Poker memes are not available any more. `/fun creatememe` makes a meme picture with your own text.' },
    { paths: ['tools sprites', 'sprites'], message: () => 'The sprite tracker was closed on 30 December 2026.' },
    { paths: ['knowledge facts year', 'facts year'], message: () => YEAR_FACTS },
    moved('admin channel-access', 'utilities channel-access'),
    moved('admin forum', 'utilities forum'),
    moved('protection selfbot', 'utilities selfbot'),
]);

/**
 * The reason a retired command is gone, or null. `words` is the typed command as words or one string,
 * with or without its prefix (`/arcade cfx stats`, ['arcade', 'cfx', 'stats']).
 */
export function retiredMessage(words) {
    const list = (Array.isArray(words) ? words : String(words ?? '').split(/\s+/))
        .map(w => String(w).trim().toLowerCase()).filter(Boolean);
    if (list.length) list[0] = list[0].replace(/^[!?$./]+/, '');
    const typed = list.join(' ');
    if (!typed) return null;
    for (const r of RETIRED) {
        if (r.paths.some(p => typed === p || typed.startsWith(`${p} `))) return r.message();
    }
    return null;
}

/** Answer an interaction for a retired path (used by the parent commands until the next deploy). */
export async function replyRetired(interaction, path) {
    const content = retiredMessage(path) || 'That command is no longer available.';
    if (interaction.deferred || interaction.replied) return interaction.editReply({ content, embeds: [], components: [] });
    return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}
