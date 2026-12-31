import { escapeMarkdown } from 'discord.js';

/**
 * Names and mottos are written by strangers, and any clan of the game can be asked for: they format nothing, link nowhere and call nobody.
 * An address stays readable and is no longer one: an invisible space after "//" and before the ending of a name with a path.
 */
export const clean = (s) => escapeMarkdown(String(s).replace(/:\/\//g, ':/\u200b/').replace(/\.(?=[a-z]{2,}\/)/gi, '.\u200b'), { maskedLink: true, heading: true, bulletedList: true, numberedList: true });
