/*
 * Emoji Hunts page: the hunt of now or the last one, as /arcade emojihunt start, stop and clear (core/emoji-hunt-manager.js). Works at the
 * bot: it reacts to messages and keeps the hiding places in its memory. A server has one hunt at a time.
 */
import { getHunt, startHunt, endHunt, clearHuntReactions } from '../emoji-hunt-manager.js';
import { count, n, no, plain, yes } from './words.js';

const shown = (emoji) => String(emoji).replace(/^<a?(:\w+:)\d+>$/, '$1');
const idsOf = (json) => { try { const list = JSON.parse(json || '[]'); return Array.isArray(list) ? list.map(String) : []; } catch { return []; } };
const list = (ids) => ids.flatMap((id, i) => (i ? [', ', { channel: id }] : [{ channel: id }]));

export default {
    inBot: true,
    async rows({ guildId }) {
        const h = await getHunt(guildId);
        if (!h) return [];
        const running = h.status === 'active';
        const channels = idsOf(h.hunt_channels);
        return [{
            id: h.id, name: `Hunt ${h.hunt_count || 1}`, state: running ? ['Running', 'ok'] : ['Over', ''],
            facts: [`${n(h.emojis_found)} of ${n(h.total_emojis)} ${shown(h.target_emoji)} found`, ['Hidden in ', ...list(channels.length ? channels : [h.channel_id])],
                running ? ['Ends ', { at: Number(h.ends_ms) }] : ['Ended ', { at: Number(h.ended_ms || h.ends_ms) }]],
            can: running ? ['stop'] : ['clear'], values: {},
        }];
    },
    async addOff({ guildId }) {
        return (await getHunt(guildId))?.status === 'active' ? 'One hunt at a time: stop this one before you start the next.' : null;
    },
    async add({ guild, client, user }, v) {
        const r = await startHunt({
            guild, client, hostId: user.id, emoji: v.emoji, count: v.count, durationMinutes: v.minutes, channelIds: v.channels, announceChannelId: v.announce_channel_id,
        });
        if (!r.ok) return no(plain(r.error, guild));
        return yes(`The hunt runs. The first of ${count(r.hunt.total_emojis, 'emoji', 'emoji')} appears within a minute.`, `Started emoji hunt ${r.hunt.hunt_count}`);
    },
    actions: {
        async stop({ guild, client, user }) {
            const h = await endHunt(guild, client, 'completed', `Ended early by <@${user.id}>.`);
            return h ? yes('The hunt is over, and the results are posted.', `Stopped emoji hunt ${h.hunt_count}`) : no('There is no hunt running.');
        },
        async clear({ guild, client }) {
            const h = await getHunt(guild.id);
            if (!h || h.status === 'active') return no('A hunt is running. Its reactions are cleared when it ends.');
            const r = await clearHuntReactions(guild, client, h);
            const did = `Cleared the emoji from ${count(r.spots, 'hiding spot', 'hiding spots')} and ${count(r.guesses, 'guess', 'guesses')}.`;
            return yes(r.noPermission ? `${did} For the rest the bot needs Manage Messages in those channels.` : r.failed ? `${did} ${n(r.failed)} could not be removed: the message or the channel may be gone.` : did,
                `Removed the reactions of emoji hunt ${h.hunt_count}`);
        },
    },
};
