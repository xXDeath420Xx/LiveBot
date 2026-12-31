/*
 * What the bot says about Destiny 2: the answers of /destiny, the post about a clan and the weekly one. Only words are made here.
 */
import { EmbedBuilder } from 'discord.js';
import { themeColor } from '../guild-theme.js';
import { CREDIT } from './bungie.js';
import { MODES } from './career.js';
import { BOARDS } from './links.js';
import { clean } from './text.js';

const DAY = 86_400_000;
const LONG_AGO = 30 * DAY;
const nr = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const some = (n, one, many = `${one}s`) => `${nr(n)} ${Math.round(n) === 1 ? one : many}`;
const ago = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;
const day = (ms) => `<t:${Math.floor(ms / 1000)}:D>`;
const hours = (minutes) => (minutes >= 60 ? some(minutes / 60, 'hour') : some(minutes, 'minute'));
/** 4521000 ms as 1:15:21. */
function clock(ms) {
    const s = Math.round(ms / 1000), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
}
const percent = (part, all) => (all ? `${Math.round((part / all) * 100)}%` : '0%');

/** The entries that fit in `room`, then how many more. */
function fit(list, room, between = ', ') {
    const out = [];
    let used = 0;
    for (const s of list) {
        if (used + s.length + between.length > room - 20) break;
        out.push(s);
        used += s.length + between.length;
    }
    return out.join(between) + (out.length < list.length ? `${between === ', ' ? ' ' : between}and ${nr(list.length - out.length)} more` : '');
}

/** An answer: a title, lines, and where it comes from. `by`: { id, confirmed } of the member whose account it is, by their word or by signing in. */
function answer(guildId, title, lines, { by = null, fields = [] } = {}) {
    const text = [by ? (by.confirmed ? `The account of <@${by.id}>, confirmed by signing in with Bungie.` : `<@${by.id}> says that this is their account.`) : null, ...lines].filter((l) => l !== null).join('\n').slice(0, 4000);
    const embed = new EmbedBuilder().setColor(themeColor(guildId, 'primary')).setTitle(clean(title).slice(0, 256)).setFooter({ text: CREDIT });
    if (text) embed.setDescription(text);
    if (fields.length) embed.addFields(fields);
    return { embeds: [embed], allowedMentions: { parse: [] } };
}

/** The power of a character belongs to the day it was last played: the scale of the game has changed several times since. */
export function characterLine(c, now = Date.now()) {
    const power = c.power ? `power ${nr(c.power)}${c.played && now - c.played > LONG_AGO ? ' back then' : ''}` : null;
    const about = [c.played ? `last played ${ago(c.played)}` : null, power, c.minutes ? hours(c.minutes) : null].filter(Boolean).join(', ');
    return `**${c.cls}**${c.race ? ` (${c.race})` : ''}${c.title ? `, ${clean(c.title)}` : ''}${about ? `: ${about}` : ''}`;
}

export function profileMessage(guildId, who, p, { by, clan = null, now = Date.now() } = {}) {
    const lines = [
        p.played ? `Last played ${day(p.played)}.` : null,
        p.platform ? `Account: ${p.platform}.` : null,
        p.minutes ? `Time played: ${hours(p.minutes)}, with the characters they have now.` : null,
        p.guardianRank ? `Highest Guardian Rank: ${p.guardianRank}.` : null,
        p.triumphs ? `Triumph score: ${nr(p.triumphs)}.` : null,
        clan ? `Clan: ${clean(clan.name)}${clan.tag ? ` [${clean(clan.tag)}]` : ''}.` : null,
    ];
    const characters = p.characters.length ? p.characters.map((c) => characterLine(c, now)).join('\n')
        : p.charactersPrivate ? 'This player keeps their characters private on Bungie.net.' : 'Bungie shows no characters for this account.';
    const seal = (s) => clean(s.title) + (s.gilded ? ` (gilded ${s.gilded === 1 ? 'once' : `${s.gilded} times`})` : '');
    const seals = p.seals?.length ? fit(p.seals.map(seal), 1000)
        : p.sealsUnnamed ? 'The names of the titles are still being loaded. Try again in a few minutes.' : p.seals ? 'None yet.' : p.sealsPrivate ? 'This player keeps their triumphs private on Bungie.net.' : 'Bungie did not send them.';
    return answer(guildId, p.name || who.name, lines, { by, fields: [{ name: 'Characters', value: characters }, { name: p.seals?.length ? `Titles: ${p.seals.length}` : 'Titles', value: seals }] });
}

export function numbersMessage(guildId, who, mode, n, { by } = {}) {
    const m = MODES[mode];
    const title = `${who.name}: ${m.label}`;
    if (!n) return answer(guildId, title, ['Bungie counted nothing there for this account.'], { by });
    const lines = [
        m.versus ? `Matches: ${nr(n.played)}${n.won === null ? '' : `, won ${nr(n.won)} (${percent(n.won, n.played)})`}`
            : `Activities: ${nr(n.played)} started${n.cleared === null ? '' : `, ${nr(n.cleared)} finished`}`,
        n.kd === null ? null : `Kills per death: **${n.kd.toFixed(2)}** (${nr(n.kills)} kills, ${nr(n.deaths)} deaths)`,
        n.assists === null ? null : `Assists: ${nr(n.assists)}`,
        n.precision && n.kills ? `Precision kills: ${nr(n.precision)} (${percent(n.precision, n.kills)} of all)` : null,
        n.bestGame ? `Most kills in one ${m.versus ? 'match' : 'activity'}: ${nr(n.bestGame)}` : null,
        n.streak ? `Longest streak of kills: ${nr(n.streak)}` : null,
        n.seconds ? `Time: ${hours(n.seconds / 60)}` : null,
        '', '-# Everything Bungie ever counted, over all characters.',
    ];
    return answer(guildId, title, lines, { by });
}

export function clearsMessage(guildId, who, kind, clears, history, { by } = {}) {
    const [one, many] = kind === 'raids' ? ['raid', 'raids'] : ['dungeon', 'dungeons'];
    const total = clears.reduce((n, a) => n + a.clears, 0);
    const row = (a) => `**${clean(a.name)}**: ${nr(a.clears)}${a.fastest ? `, fastest ${clock(a.fastest)}` : ''}`;
    const lines = total ? [`**${some(total, 'clear')}** in ${some(clears.length, one, many)}.`, '', fit(clears.map(row), 2800, '\n')] : [`No ${one} finished yet, as far as Bungie counted.`];
    const visit = (a) => `${ago(a.at)}: ${clean(a.name)}, ${a.completed ? 'finished' : 'not finished'}${a.seconds ? ` after ${clock(a.seconds * 1000)}` : ''}`;
    return answer(guildId, `${who.name}: ${many}`, lines, { by, fields: history.length ? [{ name: `Last ${many}`, value: fit(history.map(visit), 1000, '\n') }] : [] });
}

export function weaponsMessage(guildId, who, weapons, { by } = {}) {
    const row = (w, i) => `${i + 1}. **${clean(w.name)}**${w.kind ? ` (${clean(w.kind)})` : ''}: ${some(w.kills, 'kill')}${w.precision ? `, ${percent(w.precision, w.kills)} precision` : ''}`;
    const lines = weapons.length ? [...weapons.slice(0, 15).map(row), '', '-# The weapons Bungie counts one by one, exotic ones among them; PvE and Crucible together.']
        : ['Bungie has no numbers for single weapons of this account.'];
    return answer(guildId, `${who.name}: weapons used most`, lines, { by });
}

export function loadoutMessage(guildId, who, character, equipment, { by, now = Date.now() } = {}) {
    if (equipment.private) return answer(guildId, `${who.name}: ${character.cls}`, ['This player keeps their equipment private on Bungie.net.'], { by });
    const row = (i) => {
        const kind = [i.exotic ? 'exotic' : null, i.place === 'Subclass' ? null : i.kind].filter(Boolean).map(clean).join(' ');
        return `${i.place}: **${clean(i.name)}**${kind ? ` (${kind})` : ''}${i.power ? `, ${nr(i.power)}` : ''}`;
    };
    const items = equipment.characters[character.id] || [];
    return answer(guildId, `${who.name}: ${character.cls}`, [characterLine(character, now), '', ...(items.length ? items.map(row) : ['Bungie did not send what this character wears.'])], { by });
}

const STAFF = ['founder', 'acting_founder', 'admin'];
/** A clan with its members. `others`: the names of the server's other clans. */
export function clanMessage(guildId, clan, members, { others = [] } = {}) {
    const online = members.filter((m) => m.online).sort((a, b) => a.name.localeCompare(b.name));
    const offline = members.filter((m) => !m.online).sort((a, b) => (b.since ?? 0) - (a.since ?? 0));
    const staff = members.filter((m) => STAFF.includes(m.rank)).sort((a, b) => STAFF.indexOf(a.rank) - STAFF.indexOf(b.rank));
    const list = (people, say = (m) => clean(m.name)) => fit(people.map(say), 1000);
    return answer(guildId, `${clan.name}${clan.tag ? ` [${clan.tag}]` : ''}`, [
        clan.motto ? clean(clan.motto).slice(0, 300) : null,
        `${some(members.length, 'member')}.`,
        others.length ? `Other clans of this server: ${others.map(clean).join(', ')}.` : null,
    ], { fields: [
        { name: `Online now: ${online.length}`, value: online.length ? list(online) : 'Nobody, as far as Bungie shows it.' },
        ...(offline.length ? [{ name: `Offline: ${offline.length}`, value: list(offline) }] : []),
        ...(staff.length ? [{ name: 'Runs the clan', value: list(staff, (m) => `${clean(m.name)} (${m.rank.replace('_', ' ')})`) }] : []),
    ] });
}

export function boardMessage(guildId, board, rows) {
    const b = BOARDS[board];
    const lines = rows.length ? rows.map((r, i) => `${i + 1}. <@${r.user_id}> (${clean(r.bungie_name)}${Number(r.confirmed) ? ', confirmed' : ''}): ${b.text(r.value)}`) : ['Nobody is on this list yet. Members come onto it with `/destiny link`.'];
    const small = [b.note, 'Members who linked a Bungie name in this server. Confirmed: they signed in with Bungie; for the others nobody checked it. Read twice a day.'].filter(Boolean).join(' ');
    return answer(guildId, `Destiny 2: ${b.label}`, [...lines, '', `-# ${small}`]);
}

/** Who joined a clan and who left it. */
export function clanChangeMessage(guildId, { clan, joined, left }) {
    const field = (people, one, many) => (people.length ? [{ name: people.length === 1 ? one : `${nr(people.length)} ${many}`, value: fit(people.map((m) => clean(m.name)), 1000, '\n') }] : []);
    return answer(guildId, `${clan.name}${clan.tag ? ` [${clan.tag}]` : ''}`, [], { fields: [...field(joined, 'Joined the clan', 'joined the clan'), ...field(left, 'Left the clan', 'left the clan')] });
}

export function weeklyMessage(guildId, { week, on }) {
    const row = (m) => {
        const what = m.activities.length ? fit(m.activities.map(clean), 200) : m.about ? clean(m.about).slice(0, 150) : null;
        const until = m.until && Math.abs(m.until - week.to) > 3_600_000 ? ` (until ${day(m.until)})` : '';
        return `**${clean(m.name)}**${until}${what ? `: ${what}` : ''}`;
    };
    // Between the reset and the moment Bungie names the new week.
    if (!week) return answer(guildId, 'Destiny 2 this week', ['The weekly reset has just been, and Bungie has not named the new week yet. Try again in an hour.']);
    return answer(guildId, 'Destiny 2 this week', [`The next weekly reset is ${ago(week.to)}.`, '', on.length ? fit(on.map(row), 3600, '\n') : 'Bungie names nothing for this week.']);
}

/** What Xûr has: { until, wares: [{ name, kind, exotic, cost: [{ name, quantity }] }] }. */
export function xurMessage(guildId, { until, wares }, { arrived = false } = {}) {
    const row = (w) => `**${clean(w.name)}**${w.kind ? ` (${[w.exotic ? 'exotic' : null, w.kind].filter(Boolean).map(clean).join(' ')})` : ''}${w.cost.length ? `: ${w.cost.map((c) => `${nr(c.quantity)} ${clean(c.name)}`).join(', ')}` : ''}`;
    return answer(guildId, arrived ? 'Xûr has arrived' : 'What Xûr has', [
        until ? `What he has changes ${ago(until)}.` : null, '',
        wares.length ? fit(wares.map(row), 3600, '\n') : 'Bungie names nothing he sells.',
    ]);
}
