/*
 * /setnick: the name the bot says for somebody when it reads aloud, "Otto says" in place of "xX Kha0s Xx says". The same setting as
 * /voice reader my-name; that one is typed only, and until 29 December 2026 nobody had found it. For everybody: it changes nothing
 * in Discord itself. On the website: Your tools (/settings/tools).
 */
import { SlashCommandBuilder } from 'discord.js';
import { handleMyName } from './voice-tools-handler.js';
import { NAME_MAX } from '../../core/spoken-names.js';

export default {
    category: 'voice',
    cooldown: 2,
    data: new SlashCommandBuilder()
        .setName('setnick')
        .setDescription('Choose the name the bot says for you when it reads messages aloud')
        .setDMPermission(false)
        .addStringOption((o) => o.setName('name').setDescription('How it should sound, such as Otto. Write reset to go back to your Discord name').setRequired(true).setMaxLength(NAME_MAX)),
    execute: handleMyName,
};
