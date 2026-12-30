/* Tournaments page: as /tournament create, start and cancel (core/tournament-manager.js). Works at the bot: every step posts, some ping. */
import * as T from '../tournament-manager.js';
import { MAX_ENTRANTS } from '../bracket.js';
import { channelName, count, n, no, yes } from './words.js';

const STATES = { registration: ['Sign-ups open', 'info'], active: ['Running', 'ok'], completed: ['Finished', ''], cancelled: ['Cancelled', ''] };
const GONE = 'That tournament is not there any more. Reload the page.';
/** What the add and the edit form have in common. */
const same = (v) => ({ name: v.name, game: v.game, maxParticipants: v.max_participants, startsAt: v.start_at, seeding: v.seeding, prizeCoins: v.prize_coins, prizePool: v.prize_pool, rules: v.rules });

export default {
    inBot: true,
    async rows({ guildId }) {
        return (await T.listTournaments(guildId, { includeFinished: true, limit: 100 })).map((t) => {
            const open = t.status === 'registration';
            return {
                id: t.id, name: t.game ? `${t.name} (${t.game})` : t.name, state: STATES[t.status] || [t.status, ''],
                facts: [T.FORMAT_LABELS[t.bracket_type] || t.bracket_type, open ? `${n(t.players)} of ${count(t.max_participants, 'player', 'players')}` : count(t.players, 'player', 'players'),
                    open ? (t.start_ms ? ['Starts ', { at: Number(t.start_ms) }] : 'Starts when you press Start') : null,
                    t.winner_id ? ['Won by ', { user: t.winner_id }] : null,
                    Number(t.prize_coins) > 0 ? `Prize ${n(t.prize_coins)} coins` : null,
                    t.channel_id ? ['Posted in ', { channel: t.channel_id }] : null],
                can: open ? ['start', 'stop', 'edit'] : t.status === 'active' ? ['stop', 'edit'] : ['remove'],
                values: {
                    status: t.status, name: t.name, game: t.game, format: t.bracket_type, max_participants: t.max_participants, start_at: t.start_ms ? Number(t.start_ms) : null,
                    seeding: t.seeding, channel_id: t.channel_id, prize_coins: t.prize_coins || null, prize_pool: t.prize_pool, rules: t.rules,
                },
            };
        });
    },
    async add({ guild, user }, v) {
        const most = MAX_ENTRANTS[v.format];
        if (v.max_participants > most) return no(`${T.FORMAT_LABELS[v.format]} takes ${most} players at most.`);
        const r = await T.createTournament({ guild, organizerId: user.id, format: v.format, channel: guild.channels.cache.get(v.channel_id), signupMinutes: 0, ...same(v) });
        if (!r.ok) return r;
        const where = channelName(guild, v.channel_id);
        return yes(r.message ? `Sign-ups are open in ${where}.` : `Sign-ups are open with /tournament join, but the bot could not post in ${where}.`, `Added the tournament "${r.tournament.name}"`);
    },
    async edit({ guild, user }, id, v) {
        const r = await T.updateTournament(guild, id, same(v), user.id);
        return r.ok ? yes('Saved. The post shows it.', `Changed the tournament "${r.tournament.name}"`) : r;
    },
    async remove({ guildId }, id) {
        const t = await T.getTournament(guildId, id);
        return await T.removeTournament(guildId, id) ? yes('Removed.', `Removed the tournament "${t.name}" from the list`) : no('That tournament cannot be removed right now. Reload the page.');
    },
    actions: {
        async start({ guild, user }, id) {
            const r = await T.startTournament(guild, id, user.id, { orCancel: false });
            return r.ok ? yes('Sign-ups are closed and the bracket is posted.', `Started the tournament "${r.tournament.name}"`) : r;
        },
        async stop({ guild, user }, id) {
            const t = await T.getTournament(guild.id, id);
            if (!t) return no(GONE);
            const r = await T.cancelTournament(guild, t, user.id);
            return r.ok ? yes('The tournament is cancelled, and its channel was told.', `Stopped the tournament "${t.name}"`) : r;
        },
    },
};
