/*
 * Fishing page: contests, as /fish tournament start and stop (core/fishing-manager.js, core/fishing-contests.js). Works at the bot, which
 * posts the start; the job that runs every minute pays and posts the results. A server has one contest at a time.
 */
import { listTournaments, getActiveTournament, startTournament, changeTournament, stopTournament, removeTournament } from '../fishing-manager.js';
import { contestSettings, contestPost } from '../fishing-contests.js';
import { channelName, count, n, no, yes } from './words.js';

const NAMES = { biggest: 'Biggest catch', most: 'Most fish' };

export default {
    inBot: true,
    async rows({ guildId }) {
        return (await listTournaments(guildId)).map((t) => {
            const running = t.status === 'active';
            const ending = running && Number(t.ends_ms) <= Date.now();
            return {
                id: t.id, name: NAMES[t.type] || t.type, state: ending ? ['Ending', 'info'] : running ? ['Running', 'ok'] : ['Over', ''],
                facts: [`Prize ${n(t.prize)} fishcoins`, Number(t.entry_fee) > 0 ? `${n(t.entry_fee)} to join` : 'Free to join', count(t.players, 'player', 'players'),
                    [running ? 'Ends ' : 'Ended ', { at: Number(t.ends_ms) }], t.winner_id ? ['Won by ', { user: t.winner_id }] : null, ['Posted in ', { channel: t.channel_id }]],
                can: ending ? [] : running ? ['stop', 'edit'] : ['remove'],
                values: { prize: Number(t.prize), ends_at: Number(t.ends_ms) },
            };
        });
    },
    async addOff({ guildId }) {
        return await getActiveTournament(guildId) ? 'One contest at a time: stop this one before you start the next.' : null;
    },
    async add({ guild, user }, v) {
        const channel = guild.channels.cache.get(v.channel_id);
        const r = await startTournament(guild.id, v.channel_id, user.id, { type: v.type, minutes: v.minutes, prize: v.prize ?? 0, entryFee: v.entry_fee ?? 0 });
        if (!r.ok) return no(r.reason);
        const { pingRole } = await contestSettings(guild);
        const said = await channel.send(contestPost(r, pingRole)).then(() => true, () => false);
        const where = channelName(guild, v.channel_id);
        return yes(said ? `The contest runs and is announced in ${where}. The results come there too.` : `The contest runs, but the bot could not post in ${where}.`, `Started a fishing contest in ${where}`);
    },
    async edit({ guildId }, id, v) {
        const r = await changeTournament(guildId, id, { prize: v.prize ?? 0, endsAt: v.ends_at });
        return r.ok ? yes('Saved.', `Changed the fishing contest: prize ${n(v.prize)} fishcoins`) : no(r.reason);
    },
    async remove({ guildId }, id) {
        return await removeTournament(guildId, id) ? yes('Removed.', 'Removed a fishing contest from the list') : no('That contest cannot be removed right now. Reload the page.');
    },
    actions: {
        async stop({ guildId }, id) {
            const r = await stopTournament(guildId, id);
            return r.ok ? yes('The contest ends now. The results are posted within a minute.', 'Stopped the fishing contest') : no(r.reason);
        },
    },
};
