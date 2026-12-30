/*
 * Time capsules: a message sealed now and posted in its channel on a later day. Made on the Time capsules page and by typing
 * /notes timecapsule create; jobs/time-capsule-scheduler.js posts what is due, once an hour.
 */
import { PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import { channelTag } from './hidden-channels.js';

export const MOST_CHARS = 4000;   // an embed's description holds 4096
/** The waits the command offers: [months, days] */
const WAITS = Object.freeze({ '1d': [0, 1], '1w': [0, 7], '1mo': [1, 0], '3mo': [3, 0], '6mo': [6, 0], '1y': [12, 0] });

/** When a capsule with this wait opens. A month later is the same day of the month, or its last one: 31 January opens on 28 February. */
export function opensAfter(wait, from = new Date()) {
    const [months, days] = WAITS[wait] ?? WAITS['1d'];
    const at = new Date(from);
    if (months) {
        const day = at.getDate();
        at.setDate(1);
        at.setMonth(at.getMonth() + months);
        at.setDate(Math.min(day, new Date(at.getFullYear(), at.getMonth() + 1, 0).getDate()));
    }
    at.setDate(at.getDate() + days);
    return at;
}

/** Seal one. { opensAt } or { error }: a sentence for whoever asked. */
export async function sealCapsule({ guild, userId, channel, message, opensAt }) {
    const text = String(message ?? '').trim();
    if (!text) return { error: 'Write the message first.' };
    if (text.length > MOST_CHARS) return { error: `The message can have up to ${MOST_CHARS.toLocaleString('en-US')} characters.` };
    if (!channel?.isTextBased?.() || channel.guildId !== guild.id) return { error: 'Choose a channel.' };
    if (!channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, channel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages, P.EmbedLinks])) {
        return { error: `The bot needs View Channel, Send Messages and Embed Links in ${channelTag(channel)} to post it there.` };
    }
    if (!(opensAt instanceof Date) || Number.isNaN(opensAt.getTime()) || opensAt.getTime() <= Date.now()) return { error: 'Choose a time that is still to come.' };
    if (opensAt.getUTCFullYear() > 2037) return { error: 'The latest day a capsule can open is 31 December 2037.' };   // the width of the column
    await pool.execute(
        'INSERT INTO time_capsules (guild_id, creator_id, channel_id, message_content, reveal_date) VALUES (?, ?, ?, ?, ?)',
        [guild.id, String(userId), channel.id, text, opensAt]);
    return { opensAt };
}

export default { MOST_CHARS, opensAfter, sealCapsule };
