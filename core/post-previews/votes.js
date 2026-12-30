/*
 * Polls and giveaways: what is posted when one starts, and what is posted by itself when it ends.
 */
import pool from '../../utils/db.js';
import { endedPost, giveawayPost, winnersText } from '../giveaway-manager.js';
import PollsManager, { TIME_UP } from '../polls-manager.js';
import { serverTime } from './when.js';

const polls = () => Object.create(PollsManager.prototype);   // only its messages are used, so none of what the constructor starts
const MADE_UP = JSON.stringify({ 1: [0], 2: [0], 3: [1] });   // who voted for which option

/** The poll that is being made, with the result it ends with. */
export const poll = {
    word: 'The result',
    async settings({ form }) {
        const given = form.text('options', '', 4000)?.split(/[,;]/).map((o) => o.trim()).filter(Boolean) ?? [];
        const typed = form.text('duration', null, 50);
        const length = /^(\d+)(s|m|h|d)$/.exec(typed ?? '');   // as the page is read when it is sent
        return {
            question: form.text('question', null, 250), given, options: given.slice(0, 10).map((o) => o.slice(0, 80)), channelId: form.id('channel_id'), typed, seconds: length ? Number(length[1]) * { s: 1, m: 60, h: 3600, d: 86_400 }[length[2]] : null,
            allowMultiple: form.on('allow_multiple'), anonymous: form.on('anonymous'), hideResults: form.on('hide_results'), allowWriteIn: form.on('allow_write_in'),
        };
    },
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        const missing = [...(s.question ? [] : ['write a question']), ...(s.given.length < 2 ? ['give at least two options'] : s.given.length > 10 ? ['give at most ten options'] : []), ...(s.given.some((o) => o.length > 80) ? ['keep every option to 80 characters'] : []), ...(s.typed && !s.seconds ? ['write the duration like 30m, 2h or 1d'] : [])];
        if (missing.length) return { missing };
        return s.seconds ? `${await serverTime(guild.id, now.getTime() + s.seconds * 1000)}, if you start it now` : 'when you end the poll, it has no time limit';
    },
    async build(s, { guild, user, now }) {
        const question = s.question ?? 'Your question', options = s.options.length > 1 ? s.options : ['Option 1', 'Option 2'];
        return {
            message: await polls().pollPost(guild.id, user.username ?? 'you', { ...s, question, options, endsAt: s.seconds ? new Date(now.getTime() + s.seconds * 1000) : null }),
            more: [polls().resultPost({ guild_id: guild.id, question, options: JSON.stringify(options), votes: MADE_UP }, TIME_UP)],
            also: 'The poll, and the result that is posted when it ends. The votes in it are made up.',
        };
    },
};

/** An open poll (`id`): what would be posted if it ended now. */
export const pollEnd = {
    word: 'The result',
    async settings({ guild, id }) {
        const [[row]] = await pool.execute('SELECT * FROM polls WHERE id = ? AND guild_id = ?', [id, guild.id]);
        return row ?? null;
    },
    channel: (s) => s.channel_id,
    next: async (s, { guild }) => (!Number(s.is_active) ? { missing: ['this poll has ended'], alone: true } : s.ends_at ? serverTime(guild.id, s.ends_at) : 'when you end the poll, it has no time limit'),
    // A poll that hides its results until it ends keeps them here too: a test would tell the channel.
    build: async (s) => (Number(s.hide_results) && Number(s.is_active)
        ? { message: polls().resultPost({ ...s, votes: MADE_UP }, TIME_UP), example: 'the votes are made up, because this poll hides its results until it ends' }
        : { message: polls().resultPost(s, TIME_UP), from: 'the votes so far' }),
};

const LONGEST = 15_552_000;   // 6 months, as the page allows
const UNITS = { dur_months: 2_592_000, dur_weeks: 604_800, dur_days: 86_400, dur_hours: 3600, dur_minutes: 60, dur_seconds: 1 };

/** The giveaway that is being made, with what is posted when it ends. */
export const giveaway = {
    word: 'The winners',
    needs: ['AddReactions'],
    async settings({ form }) {
        return {
            prize: form.text('prize', null, 256), winnerCount: form.number('winner_count', 1, 1, 100), description: form.text('description', null, 1000), channelId: form.id('channel_id'),
            seconds: Object.entries(UNITS).reduce((sum, [key, unit]) => sum + form.number(key, 0, 0, 1e8) * unit, 0),
        };
    },
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        const missing = [...(s.prize ? [] : ['name the prize']), ...(s.seconds >= 10 ? [] : ['set how long it runs']), ...(s.seconds > LONGEST ? ['let it run for at most 6 months'] : [])];
        return missing.length ? { missing } : `${await serverTime(guild.id, now.getTime() + s.seconds * 1000)}, if you start it now`;
    },
    async build(s, { guild, user, now }) {
        const prize = s.prize ?? 'Your prize';
        const host = await guild.members.fetch(user.id).catch(() => null) ?? guild.members.me;   // somebody who manages the server without being in it
        const post = giveawayPost(guild.id, { prize, winnerCount: s.winnerCount, endsAt: new Date(now.getTime() + Math.min(LONGEST, Math.max(10, s.seconds)) * 1000), host, description: s.description });
        const winners = `<@${user.id}>`;
        return {
            message: post, reactions: ['🎉'],
            more: [{ content: winnersText(prize, winners) }, endedPost(post.embeds[0].toJSON(), winners)],
            also: 'The giveaway, the message to the winners when it ends (here you won), and what the giveaway is changed into.',
        };
    },
};
