/*
 * Modmail: the two direct messages a member gets by itself, when their conversation opens and when it is closed.
 */
import { PermissionFlagsBits } from 'discord.js';
import pool from '../../utils/db.js';
import { closedNotice, openedNotice } from '../modmail-manager.js';

export default {
    word: 'Next message',
    async settings({ guild, form }) {
        const [[saved]] = await pool.execute('SELECT enabled, greeting_message, close_message FROM modmail_config WHERE guild_id = ?', [guild.id]);
        return { on: form.on('enabled', saved?.enabled), cfg: { greeting_message: form.text('greeting_message', saved?.greeting_message, 2000), close_message: form.text('close_message', saved?.close_message, 2000) } };
    },
    async next(s, { guild }) {
        const missing = [...(s.on ? [] : ['switch modmail on']), ...(guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels) ? [] : ['the bot needs Manage Channels, because every conversation gets a channel'])];
        return missing.length ? { missing } : 'when a member writes to the bot and chooses this server';
    },
    build: async (s, { guild }) => ({
        messages: [{ embeds: [openedNotice(guild, s.cfg, 1)] }, { embeds: [closedNotice(guild.id, guild, s.cfg, 'Solved, the role is back')] }],
        example: 'the reason in the second message is made up',
        also: 'The first comes when a conversation opens, the second when staff close it.',
    }),
};
