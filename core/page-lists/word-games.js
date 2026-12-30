/*
 * Word Games page: the channels that have a game of their own, as /wordgame <game> setup, disable and finish (core/word-game-channels.js).
 * Works at the bot: the running games are kept in its memory.
 */
import pool from '../../utils/db.js';
import { getSessionByChannel } from '../word-game-manager.js';
import { GAME_LABELS } from '../word-game-results.js';
import { WORD_GAMES, storyEmbeds, announceEnded, openWordChannel, closeWordChannel, restartStory } from '../word-game-channels.js';
import { themeColor } from '../guild-theme.js';
import { channelName, count, n, no, plain, yes } from './words.js';

/** How far a saved game is, in a few words. */
function howFar(type, raw) {
    let s = null;
    try { s = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { /* shown without */ }
    if (!s) return null;
    if (type === 'last_letter') return `${count(s.count, 'word', 'words')} in the chain`;
    if (type === 'one_word_story') return `${count(s.words?.length, 'word', 'words')} so far`;
    if (type === 'coordle') return `${n(s.guesses?.length)} of ${n(s.maxGuesses || 6)} guesses used`;
    return type === 'wordseek' ? `${n(s.found?.length)} of ${count(s.words?.length, 'word', 'words')} found` : null;
}

const tell = async (channel, payload) => { try { await channel.send({ ...payload, allowedMentions: { parse: [] } }); return true; } catch { return false; } };
/** The end of a game, told in its own channel: a story in full, for the others one line. */
async function tellEnd(channel, session) {
    const game = WORD_GAMES[session.gameType];
    if (session.gameType !== 'one_word_story') return tell(channel, { content: game.endLine(session) });
    let said = false;
    for (const embed of storyEmbeds(session, `${game.emoji} Final Story`, themeColor(session.guildId, 'success'))) said = await tell(channel, { embeds: [embed] });
    return said;
}

async function open({ guild, user }, channelId, type) {
    const channel = guild.channels.cache.get(channelId);
    if (!channel) return no('That channel is not in this server any more.');
    const r = await openWordChannel({ guildId: guild.id, channel, type, by: user.id });
    if (r.ok) await tell(channel, { content: `${r.game.emoji} **${r.game.label}** is now live here. ${r.game.startBlurb}` });
    return r.ok ? r : no(plain(r.error, guild));
}

async function close({ guild, client }, channelId) {
    const channel = guild.channels.cache.get(channelId);
    const ended = await closeWordChannel(guild.id, channelId);
    if (!ended) return;
    if (channel) await tellEnd(channel, ended);
    await announceEnded(client, ended, channelId);
}

export default {
    inBot: true,
    async rows({ guildId }) {
        const [rows] = await pool.execute(
            `SELECT c.channel_id, c.game_type, c.created_at,
                    (SELECT s.state_json FROM word_game_sessions s WHERE s.channel_id = c.channel_id AND s.status = 'active' LIMIT 1) AS state_json
               FROM word_game_channels c WHERE c.guild_id = ? ORDER BY c.created_at DESC LIMIT 100`, [guildId]);
        return rows.map((r) => ({
            id: r.channel_id, name: { channel: r.channel_id }, state: r.state_json ? null : ['Not running', 'warn'],
            facts: [GAME_LABELS[r.game_type] || r.game_type, howFar(r.game_type, r.state_json)],
            can: [...(r.game_type === 'one_word_story' && r.state_json ? ['finish'] : []), 'edit', 'remove'],
            values: { channel_id: r.channel_id, game_type: r.game_type },
        }));
    },
    async add(ctx, v) {
        const r = await open(ctx, v.channel_id, v.game_type);
        return r.ok ? yes(`${r.game.label} is live in ${channelName(ctx.guild, v.channel_id)}.`, `Added ${r.game.label} in ${channelName(ctx.guild, v.channel_id)}`) : r;
    },
    /** Another game in the same channel; the same one again starts it over. */
    async edit(ctx, id, v) {
        await close(ctx, id);
        const r = await open(ctx, id, v.game_type);
        return r.ok ? yes(`${r.game.label} is live there now.`, `Changed the word game in ${channelName(ctx.guild, id)} to ${r.game.label}`) : r;
    },
    async remove(ctx, id) {
        await close(ctx, id);
        return yes('The game is switched off there.', `Removed the word game from ${channelName(ctx.guild, id)}`);
    },
    actions: {
        async finish({ guild, client }, id) {
            const session = getSessionByChannel(id);
            const channel = guild.channels.cache.get(id);
            if (session?.gameType !== 'one_word_story' || session.mode !== 'persistent' || !channel) return no('No story runs in that channel right now.');
            if (!session.state.words?.length) return no('This story is still empty.');
            await restartStory(session);
            await tellEnd(channel, session);
            await tell(channel, { content: `${WORD_GAMES.one_word_story.emoji} A new story starts here. Add the first word.` });
            await announceEnded(client, session, id);
            return yes('The story is posted, and a new one has begun.', `Started a new story in ${channelName(guild, id)}`);
        },
    },
};
