/* Question of the Day page: the channels, what they ask and when, as /qotd sets them (core/qotd-channels.js). */
import { channelRow, channelsOf, createChannel, listOf, newChannelDefaults, qotdEnabledFor, removeChannel, updateChannel } from '../qotd-channels.js';
import { decksFor } from '../qotd-decks.js';
import { lacksThere, postNow, questionsLeft, refuseAsking } from '../qotd-poster.js';
import { scheduleText, zoneName } from '../qotd-schedule.js';
import { libraryThemes } from '../qotd-selector.js';
import { NO_BOT, channelName, count, n, no, yes } from './words.js';

const GONE = 'That channel is not on the list any more. Reload the page.';
const capital = (word) => word[0].toUpperCase() + word.slice(1).replace(/-/g, ' ');

/** Where the questions come from, and how many are left before one comes again. */
async function sourceFact(row, decks) {
    const left = await questionsLeft(row);
    const what = row.post_format === 'poll' ? ['poll', 'polls'] : ['question', 'questions'];
    const library = left.library && `the library, ${left.library.left ? `${count(left.library.left, ...what)} before one can come again` : 'where every one was asked by now, so the oldest comes again'}`;
    if (!left.deck) return `From ${library}`;
    const deck = decks.find((d) => d.deck_id === row.active_deck_id);
    if (!deck) return library ? `Its deck is gone. From ${library}` : 'Its deck is gone. Choose another one';
    const cards = `the deck "${deck.deck_name}", ${n(left.deck.left)} of ${n(left.deck.of)} left`;
    return library ? `First from ${cards}, then from ${library}` : `From ${cards}${left.deck.of ? ', then it starts over' : ''}`;
}

export default {
    async rows({ guildId, guild }) {
        const [channels, decks, on] = await Promise.all([channelsOf(guildId), decksFor(guildId), qotdEnabledFor(guildId)]);
        return Promise.all(channels.map(async (row) => {
            const channel = guild?.channels.cache.get(String(row.channel_id));
            const gone = !!guild && !channel;
            const lacks = channel ? lacksThere(guild, row, channel) : { post: null, rest: [] };
            // Why it does not post is said in its "What gets posted" line (core/post-previews/qotd.js).
            const state = gone ? ['Deleted channel', 'bad'] : !Number(row.enabled) ? ['Paused', ''] : !on || lacks.post ? ['Not posting', 'warn'] : ['On', 'ok'];
            return {
                id: String(row.channel_id), name: { channel: String(row.channel_id) }, state,
                facts: gone ? ['This channel was deleted in Discord. Remove it here.'] : [
                    `${scheduleText(row)}${row.schedule_type === 'custom' ? '' : `, ${zoneName(row.timezone)}`}`,
                    await sourceFact(row, decks),
                    row.last_posted_at ? ['Last asked ', { at: new Date(row.last_posted_at).getTime() }] : null,
                    ...lacks.rest,
                ],
                can: gone ? ['remove'] : ['post', 'edit', 'remove'],
                preview: !gone,
                values: {
                    ...row, active_deck_id: row.active_deck_id ? String(row.active_deck_id) : null, schedule_time: String(row.schedule_time || '').slice(0, 5),
                    ping_role_ids: listOf(row.ping_role_ids), theme_blocklist: listOf(row.theme_blocklist),
                },
            };
        }));
    },
    async options({ guildId }) {
        const [decks, themes] = await Promise.all([decksFor(guildId), libraryThemes()]);
        return {
            active_deck_id: [{ value: '', label: decks.length ? 'Choose a deck' : 'There is no deck yet, make one below' },
                ...decks.map((d) => ({ value: String(d.deck_id), label: `${d.deck_name} (${count(d.card_count, 'question', 'questions')}${d.community ? ', shared' : ''})` }))],
            theme_blocklist: themes.map((t) => ({ value: t.theme, label: `${capital(t.theme)} (${t.n})` })),
        };
    },
    /** What the form of a new channel starts with. */
    async start({ guildId }) {
        const d = await newChannelDefaults(guildId);
        return { schedule_type: d.schedule_type, schedule_days: listOf(d.schedule_days), schedule_time: d.schedule_time.slice(0, 5), timezone: d.timezone };
    },
    async add({ guildId, guild, user }, { channel_id: id, ...values }) {
        if (await channelRow(guildId, id)) return no(`${channelName(guild, id)} is on the list already. Use Edit there.`);
        const why = await refuseAsking(guild, user.id, { roles: (await newChannelDefaults(guildId)).ping_role_ids });
        if (why) return no(`${why} A new channel starts with that role: it is under "For new channels".`);
        const r = await createChannel(guildId, id, values);
        return r.ok ? yes(`${channelName(guild, id)} is on the list.`, `Added the question of the day in ${channelName(guild, id)}`) : r;
    },
    async edit({ guildId, guild }, id, values) {
        const r = await updateChannel(guildId, id, values);
        return r.ok ? yes('Saved.', `Changed the question of the day in ${channelName(guild, id)}`) : r;
    },
    async remove({ guildId, guild }, id) {
        return await removeChannel(guildId, id) ? yes('Removed. What was asked there still counts, so it does not come again soon.', `Removed the question of the day from ${channelName(guild, id)}`) : no(GONE);
    },
    actions: {
        async post({ guildId, guild, user }, id) {
            const row = await channelRow(guildId, id);
            if (!row) return no(GONE);
            if (!guild) return no(NO_BOT);
            const r = await postNow(guild, row, user.id);
            return r.ok ? yes(r.say, `Posted a question of the day in ${channelName(guild, id)}`) : r;
        },
    },
};
