/*
 * A vote to skip the song that plays: one per server, the same one for /music voteskip, the button under its message and
 * the web player. It lives where the music does, in the process of the server's bot. Whether somebody may vote is
 * musicRefusal(…, 'vote'). Tested in tests/music-vote.test.js.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { getVoteSkipPercentage } from '../utils/music_helpers.js';
import { themeColor } from './guild-theme.js';
import { musicRefusal, skipNow } from './music-controls.js';
import { musicChanged } from './music-live.js';
import { listeners } from './music-leave-policy.js';

export const VOTE_MS = 30_000;
const votes = new Map();   // guild id -> vote

/** The vote that runs in this server, or null. A vote about a song that is over does not count any more. */
export function currentVote(guildId) {
    const v = votes.get(guildId);
    return v && v.queue.currentTrack?.id === v.track.id ? v : null;
}

/** Discord's picture of a vote. */
function drawn(v) {
    const tally = `${v.voters.size}/${v.needed}`;
    const [slot, text] = {
        open: ['warning', `<@${v.startedBy}> wants to skip **${v.track.title}**.\n\nVotes: **${tally}** (${v.percentage}% of the listeners)`],
        passed: ['success', `Skipped **${v.track.title}** (${tally} votes).`],
        time: ['danger', `Not enough votes (${tally}). **${v.track.title}** keeps playing.`],
        over: ['danger', `**${v.track.title}** ended before the vote did.`],
    }[v.result ?? 'open'];
    const embed = new EmbedBuilder().setColor(themeColor(v.guildId, slot)).setTitle('Vote to skip').setDescription(text);
    if (/^https?:\/\//.test(v.track.thumbnail || '')) embed.setThumbnail(v.track.thumbnail);
    if (!v.result) embed.setFooter({ text: 'The vote ends after 30 seconds' });
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('voteskip_yes').setLabel(`Skip (${tally})`).setStyle(ButtonStyle.Success).setDisabled(!!v.result),
        new ButtonBuilder().setCustomId('voteskip_no').setLabel('Keep playing').setStyle(ButtonStyle.Secondary).setDisabled(!!v.result),
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
}

function changed(v) {
    v.message?.edit(drawn(v)).catch(() => {});
    musicChanged(v.guildId);
}

function end(v, how) {
    if (v.result) return;
    clearTimeout(v.timer);
    if (votes.get(v.guildId) === v) votes.delete(v.guildId);
    // Only the song that was voted on: if it ended meanwhile, skipping would throw out the next one.
    v.result = how === 'passed' && v.queue.currentTrack?.id !== v.track.id ? 'over' : how;
    if (v.result === 'passed') skipNow(v.queue);
    v.collector?.stop();
    changed(v);
}

/** The buttons under the vote's message. */
function listen(v) {
    v.collector = v.message.createMessageComponentCollector?.({ time: VOTE_MS });
    v.collector?.on('collect', async (i) => {
        try {
            const answer = (content) => i.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
            const no = await musicRefusal(i, 'vote');
            if (no) return await answer(no);
            if (i.customId === 'voteskip_no') {
                const took = v.voters.size > 1 && v.voters.delete(i.user.id);
                if (took) changed(v);
                return await answer(took ? 'Your vote to skip no longer counts.' : 'Fine. The song plays on unless enough others vote to skip it.');
            }
            await i.deferUpdate();
            await voteToSkip({ queue: v.queue, member: i.member });
        } catch (err) { logger.warn(`[VoteSkip] A vote was not counted: ${err.message}`); }
    });
}

/**
 * Start a vote, or vote in the one that runs. The caller has checked that something plays, that votes are switched on and
 * that this member may. `post(message)` puts a new vote where the listeners can see it and returns the posted message.
 * @returns {Promise<{ started: boolean, already: boolean, passed: boolean, votes: number, needed: number, title: string }>}
 */
export async function voteToSkip({ queue, member, post = null }) {
    const guildId = queue.guild.id;
    const percentage = await getVoteSkipPercentage(guildId);
    let v = currentVote(guildId);
    const started = !v;
    if (started) {
        if (votes.has(guildId)) end(votes.get(guildId), 'over');
        v = { guildId, queue, track: queue.currentTrack, startedBy: member.id, percentage, voters: new Set(), needed: Math.max(1, Math.ceil(listeners(queue) * percentage / 100)), endsAt: Date.now() + VOTE_MS, result: null, message: null };
        v.timer = setTimeout(() => end(v, 'time'), VOTE_MS);
        v.timer.unref?.();
        votes.set(guildId, v);
    }
    const already = v.voters.has(member.id);
    v.voters.add(member.id);
    const counted = { started, already, passed: v.voters.size >= v.needed, votes: v.voters.size, needed: v.needed, title: v.track.title };
    if (counted.passed) end(v, 'passed');
    if (started && post) {
        v.message = await post(drawn(v)).catch((err) => { logger.debug(`[VoteSkip] No message in ${guildId}: ${err.message}`); return null; }) ?? null;
        if (v.message && !v.result) listen(v);
        // somebody voted, or time ran out, while it was being posted
        if (v.message && (v.voters.size !== counted.votes || !!v.result !== counted.passed)) v.message.edit(drawn(v)).catch(() => {});
        musicChanged(guildId);
    } else if (!counted.passed) changed(v);
    return counted;
}
