/*
 * Scheduled messages: the message in the editor as the schedule will post it, saved or not, and the next time of the schedule as it stands there.
 */
import pool from '../../utils/db.js';
import { getGuildTimezone } from '../../utils/guild-timezone.js';
import { buildEmbedData, buildPayload, buildPollData, payloadIsEmpty, validatePostInput } from '../scheduled-announcements-manager.js';
import { serverTime } from './when.js';

const KEYS = ['name', 'channel_id', 'message_content', 'embed', 'poll', 'ping_role_id', 'enabled', 'schedule', 'end_date', 'max_runs'];
/** "Pick at least one day." after "Nothing comes yet: " */
const within = (sentence) => sentence.charAt(0).toLowerCase() + sentence.slice(1).replace(/\.$/, '');

export default {
    async settings({ guild, form, id }) {
        const [[saved]] = id ? await pool.execute('SELECT * FROM scheduled_announcements WHERE id = ? AND guild_id = ?', [id, guild.id]) : [[]];
        if (id && !saved) return null;
        return {
            saved, input: form.has('schedule') ? Object.fromEntries(KEYS.map((key) => [key, form.raw(key)])) : null,   // null: what is saved
            channelId: form.id('channel_id', saved?.channel_id), message_content: form.text('message_content', saved?.message_content), ping_role_id: form.id('ping_role_id', saved?.ping_role_id, ['everyone']),
        };
    },
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        if (!s.channelId) return { missing: [] };   // which is said for every feature
        const { saved } = s;
        const checked = s.input ? validatePostInput(s.input, guild, await getGuildTimezone(guild.id), now) : null;
        if (checked && !checked.ok) return { missing: [within(checked.error)] };
        if (!Number(checked ? checked.row.enabled : saved?.enabled)) return { missing: ['switch it on'] };
        // Saving starts an interval anew. As long as nobody does, the time it has counts.
        const same = !checked || (Number(saved?.enabled) && checked.row.schedule_type === saved.schedule_type && checked.row.schedule_value === saved.schedule_value);
        return serverTime(guild.id, same && saved?.next_run ? saved.next_run : checked.nextRun, now);
    },
    async build(s) {
        const [embed, poll] = s.input ? [buildEmbedData(s.input.embed), buildPollData(s.input.poll)] : [{ embed: s.saved?.embed_data }, { poll: s.saved?.poll_data }];
        if (embed.error ?? poll.error) return { nothing: embed.error ?? poll.error };
        const message = buildPayload({ message_content: s.message_content, ping_role_id: s.ping_role_id, embed_data: embed.embed, poll_data: poll.poll });
        if (payloadIsEmpty(message)) return { nothing: 'Write a message, or add an embed or a poll, to see it here.' };
        return { message, also: message.poll ? 'People can vote in a test poll too. Delete it when you have seen it.' : null };
    },
};
