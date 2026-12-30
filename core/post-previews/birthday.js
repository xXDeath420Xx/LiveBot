/*
 * Birthdays, for the member whose birthday is next: the announcement, with the card under it when cards are on, and the post that asks people to
 * sign a card. A test is about whoever asks for it, so that nobody is congratulated by mistake.
 */
import pool from '../../utils/db.js';
import { CARD_LEAD_DAYS, birthdayZone, dateInZone, daysUntilBirthday, isoDate } from '../birthday-helpers.js';
import { birthdayPost, cardPost, signingPost, siteAddress } from '../birthday-manager.js';
import { dayOf } from './when.js';

const DAY_MS = 86_400_000;
const OPEN_CARDS = `SELECT c.user_id, COUNT(s.id) AS signed FROM birthday_cards c LEFT JOIN birthday_card_signatures s ON s.card_id = c.id
   WHERE c.guild_id = ? AND c.is_posted = 0 AND c.created_at >= NOW() - INTERVAL ? DAY GROUP BY c.id, c.user_id`;
const example = () => `${siteAddress()}/cards`;   // where the button leads: there is no card yet

/** The member of a birthday, or whoever is at the page. */
const memberOf = (guild, id) => guild.members.cache.get(id) ?? guild.members.fetch(id).catch(() => null);
async function asker(guild, user) {
    const name = user.global_name || user.username || 'you';
    return await memberOf(guild, user.id) ?? { id: user.id, displayName: name, user: { id: user.id, username: name, displayName: name, displayAvatarURL: () => null } };
}

async function settings({ guild, form }) {
    const [[saved]] = await pool.execute('SELECT * FROM birthday_config WHERE guild_id = ?', [guild.id]);
    const [[clock]] = await pool.execute('SELECT timezone FROM guild_settings WHERE guild_id = ?', [guild.id]);
    const [rows] = await pool.execute("SELECT user_id, month, day, year, DATE_FORMAT(last_announced, '%Y-%m-%d') AS last_announced FROM user_birthdays WHERE guild_id = ?", [guild.id]);
    const [cards] = await pool.execute(OPEN_CARDS, [guild.id, CARD_LEAD_DAYS + 2]);
    const here = dateInZone(birthdayZone(clock?.timezone));
    const today = Date.UTC(here.year, here.month - 1, here.day);
    const local = (days) => { const d = new Date(today + days * DAY_MS); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }; };
    const coming = rows.map((r) => {
        const days = daysUntilBirthday(Number(r.month), Number(r.day), here);
        return { ...r, days: days || String(r.last_announced ?? '') < isoDate(here) ? days : 1 + daysUntilBirthday(Number(r.month), Number(r.day), local(1)) };   // today's is out
    }).sort((a, b) => a.days - b.days);
    const signed = new Map(cards.map((c) => [String(c.user_id), Number(c.signed)]));
    const time = clock?.timezone ? 'your server\'s time' : 'New York time, because your server has no time zone yet';
    return {
        config: { message_template: form.text('message_template', saved?.message_template, 2000) },
        on: form.on('enabled', saved?.enabled), cards: form.on('cards_enabled', saved ? saved.cards_enabled !== 0 : false), coming, signed, local,
        channelId: form.id('announcement_channel_id', saved?.announcement_channel_id), cardChannelId: form.id('card_channel_id', saved?.card_channel_id),
        at: (days) => (days <= 0 ? 'within 15 minutes' : `on ${dayOf(today + days * DAY_MS)} at 00:00, ${time}`),
    };
}

/** The first of these birthdays whose member is still here: a birthday stays saved when somebody leaves. A hundred are looked up at once. */
async function firstHere(guild, coming) {
    for (let i = 0; i < Math.min(coming.length, 500); i += 100) {
        const part = coming.slice(i, i + 100).map((row) => ({ row, id: String(row.user_id) }));
        const known = (id) => guild.members.cache.get(id);
        let found = null;
        for (const { row, id } of part) {
            // Only when the next one is not known: most of the time nothing has to be asked.
            if (!known(id)) found ??= await guild.members.fetch({ user: part.map((p) => p.id).filter((x) => !known(x)), time: 5000 }).catch(() => null) ?? new Map();
            const member = known(id) ?? found?.get(id);
            if (member) return { ...row, member };
        }
    }
    return null;
}
const others = (coming, row) => { const n = coming.filter((r) => r.days === row.days).length - 1; return n > 0 ? ` and ${n} more` : ''; };
const NOBODY = 'a member saves a birthday, or you add one above';

/** On the day. */
export default {
    settings,
    channel: (s) => s.channelId,
    async next(s, { guild }) {
        const row = await firstHere(guild, s.coming);
        const missing = [...(s.on ? [] : ['switch birthday announcements on']), ...(row ? [] : [NOBODY])];
        return missing.length ? { missing } : `${s.at(row.days)}, for ${row.member.displayName}${others(s.coming, row)}`;
    },
    async build(s, { guild, user, test }) {
        const row = test ? null : await firstHere(guild, s.coming);
        const member = row?.member ?? await asker(guild, user);
        const age = row ? (row.year ? s.local(row.days).year - row.year : null) : /\{age\}/.test(s.config.message_template ?? '') ? 21 : null;
        return {
            message: birthdayPost(s.config, member, guild, age),
            more: s.cards ? [cardPost(guild.id, s.signed.get(member.id) ?? 5, example())] : [],
            ...(row ? { from: `the next birthday, ${dayOf(Date.UTC(s.local(row.days).year, row.month - 1, row.day))}` } : { example: `nobody has saved a birthday yet, so it is yours${age ? ', and the age is made up' : ''}` }),
            also: [s.cards ? 'The card comes under it when one was opened for the birthday, and the member gets its link as a direct message.' : null, row ? 'A test is about you, not about a member.' : null].filter(Boolean).join(' ') || null,
        };
    },
};

/** The post that asks for signatures, two weeks before. */
export const card = {
    settings,
    channel: (s) => s.cardChannelId ?? s.channelId,
    async next(s, { guild }) {
        const row = await firstHere(guild, s.coming.filter((r) => r.days > CARD_LEAD_DAYS || (r.days > 0 && !s.signed.has(String(r.user_id)))));
        const missing = [...(s.on ? [] : ['switch birthday announcements on']), ...(s.cards ? [] : ['switch birthday cards on']), ...(s.coming.length ? [] : [NOBODY])];
        if (missing.length) return { missing };
        return row ? `${s.at(row.days - CARD_LEAD_DAYS)}, for the card of ${row.member.displayName}${row.days > CARD_LEAD_DAYS ? others(s.coming, row) : ''}` : `${CARD_LEAD_DAYS} days before the next birthday that has no card yet`;
    },
    async build(s, { guild, user, test }) {
        const row = test ? null : await firstHere(guild, s.coming.filter((r) => r.days > 0));
        const member = row?.member ?? await asker(guild, user);
        return {
            message: signingPost(member, guild, Math.min(row?.days ?? CARD_LEAD_DAYS, CARD_LEAD_DAYS), example()),
            ...(row ? { from: `the next birthday, ${dayOf(Date.UTC(s.local(row.days).year, row.month - 1, row.day))}`, also: 'A test is about you, not about a member.' } : { example: 'nobody has saved a birthday yet, so it is yours' }),
        };
    },
};
