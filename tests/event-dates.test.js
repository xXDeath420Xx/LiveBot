import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { embedLength } from 'discord.js';
import { openPage, viaApp } from './fixtures/page-dom.js';

/** The name of an event in the calendar. */
const uid = (n) => ['event-' + n, 'certifriedmultitool.com'].join('@');

/*
 * Polls that find a date for an event (core/event-date-polls.js) and the events in calendar apps (core/event-calendar.js). The tables are kept
 * in memory and a server with two channels stands in for Discord (fixtures/event-world.js); tests/event-dates-db.test.js runs the same
 * queries on a real database.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
process.env.DASHBOARD_URL = 'https://site.example';
const { default: pool } = await import('../utils/db.js');
const E = await import('../core/event-cards.js');
const D = await import('../core/event-date-polls.js');
const C = await import('../core/event-calendar.js');
const { ADMIN, ANA, BEN, CH, CLEO, DAN, DAY, G, HELPER, HOUR, MIN, OTHER, ROLE, discordTime, now, world } = await import('./fixtures/event-world.js');
const { getButtonHandler, getSelectMenuHandler } = await import('../interactions/handlerRegistry.js');
const { sweepGuard } = await import('../jobs/retention-sweeper.js');
const { default: api } = await import('../dashboard/routes/api/features/event-cards.js');
const { default: calendarRoute } = await import('../dashboard/routes/public/event-calendar.js');
const { default: schedule } = await import('../commands/community/schedule.js');
const { up, down } = await import('../migrations/792_event_dates.js');
const real = { execute: pool.execute, query: pool.query };
test.afterEach(() => { Object.assign(pool, real); delete globalThis.botManager; });
test.after(() => pool.end().catch(() => {}));

const FRI = Date.UTC(2027, 0, 15, 19), SAT = FRI + DAY, SUN = FRI + 2 * DAY;   // 20:00 in Berlin
const DATES = ['2027-01-17 20:00', '2027-01-15 20:00', '2027-01-16 20:00'];
const input = { title: 'Raid night', dates: DATES, timezone: 'Europe/Berlin', channel_id: CH };

/** The world with a poll in it and short names for what people do. */
function polled() {
    const w = world(), common = { guild: w.guild, db: w.db };
    w.start = (more = {}, userId = ADMIN, at = now) => D.createPoll({ ...common, userId, now: at, input: { ...input, ...more } });
    w.vote = async (userId, places, at = now, id = 1) => { const said = await D.vote({ ...common, userId, id, places, now: at }); await D.redrawPoll(w.guild, id, { db: w.db, now: at }); return said; };
    w.choose = (place, { userId = ADMIN, at = now, id = 1, more = {} } = {}) => D.choosePoll({ ...common, userId, id, place, input: more, now: at });
    w.minute = (at) => D.runDatePolls({ db: w.db, now: at, botManager: { getClientForGuild: () => ({ guilds: { cache: new Map([[G, w.guild]]) } }) } });
    w.card = (n = 0) => { const e = w.posts[n].embeds[0].toJSON(); return { title: e.title, text: e.description, footer: e.footer?.text, ...Object.fromEntries(e.fields.map((f) => [f.name, f.value])) }; };
    w.controls = (n = 0) => w.posts[n].components.flatMap((r) => r.toJSON().components.map((c) => c.custom_id));
    return w;
}

// ── the poll ────────────────────────────────────────────────────────────────────────────────

test('what somebody types: 2 to 25 different dates to come, in their own zone, and a sentence for the rest', () => {
    const { poll } = D.cleanPoll({ ...input, dates: [...DATES, DATES[0], ''] }, { now });
    assert.deepEqual(D.datesOf(poll), [FRI, SAT, SUN], 'in order, each once');
    assert.deepEqual([poll.last_at.getTime(), poll.closes_at.getTime()], [SUN, FRI - HOUR], 'voting closes while every date can still be chosen');
    assert.equal(D.cleanPoll({ ...input, dates: DATES.join(', ') }, { now }).poll.dates, poll.dates, 'and as the command gives them');
    assert.equal(D.cleanPoll({ ...input, closes: '2027-01-10 12:00' }, { now }).poll.closes_at.getTime(), Date.UTC(2027, 0, 10, 11));
    const soon = D.cleanPoll({ ...input, dates: [`<t:${(now + 30 * MIN) / 1000}>`, `<t:${(now + DAY) / 1000}>`] }, { now }).poll.closes_at.getTime();
    assert.equal(soon, now + 15 * MIN, 'half of the time there is, when the first date is very soon');
    const many = (n) => Array.from({ length: n }, (_, i) => `<t:${(FRI + i * HOUR) / 1000}>`);
    assert.equal(D.cleanPoll({ ...input, dates: many(25) }, { now }).error, undefined);
    const refused = { title: [{ title: '' }, /A poll needs a title/], one: [{ dates: [DATES[0], DATES[0]] }, /at least two different dates/], none: [{ dates: '' }, /at least two/], many: [{ dates: many(26) }, /room for 25 dates/],
        flood: [{ dates: many(101) }, /room for 25/], text: [{ dates: ['2027-01-15 20:00', 'friday'] }, /Date 2 cannot be read/], past: [{ dates: ['2026-01-15 20:00', DATES[0]] }, /Date 1 is in the past/],
        closed: [{ closes: '2026-01-01 10:00' }, /closes is in the past/], late: [{ closes: '2027-01-17 20:00' }, /before the last date/], closes: [{ closes: 'soon' }, /Write when voting closes/], channel: [{ channel_id: '' }, /Choose a channel/] };
    for (const [what, [change, sentence]] of Object.entries(refused)) assert.match(D.cleanPoll({ ...input, ...change }, { now }).error, sentence, what);
});

test('the card: every date in the reader\'s own time, with how many can and who, and a menu for all of them', async () => {
    const w = polled();
    const { row } = await w.start({ note: 'Bring potions', ping_role_id: ROLE });
    assert.deepEqual([w.posts[0].in, w.posts[0].content, w.posts[0].allowedMentions], [CH, `<@&${ROLE}>`, { parse: [], roles: [ROLE] }]);
    assert.equal(w.posts[0].flags, undefined, 'not a silent message');
    await w.vote(ANA, ['0', '1']); await w.vote(BEN, ['1']); await w.vote(CLEO, []);
    const { text, ...card } = w.card();
    assert.equal(text, `Bring potions\n\nMark every date you can make in the menu below. You can change it until voting closes.\n\n**1.** ${discordTime(FRI, 'F')}\n**1 can**: Ana\n\n**2.** ${discordTime(SAT, 'F')}\n**2 can**: Ana, Ben\n\n**3.** ${discordTime(SUN, 'F')}\nNobody yet`);
    assert.deepEqual(card, { title: 'Raid night', footer: undefined, Host: 'Ada', 'Voting closes': `${discordTime(FRI - HOUR, 'F')} (${discordTime(FRI - HOUR, 'R')})`, 'None of the dates work (1)': 'Cleo' });
    const [menu, buttons] = w.posts[0].components.map((r) => r.toJSON().components);
    assert.deepEqual([menu[0].custom_id, menu[0].min_values, menu[0].max_values], ['evdate_vote:1', 1, 3]);
    assert.deepEqual(menu[0].options[0], { label: '1. Fri, Jan 15, 2027, 20:00', value: '0', description: 'Time in Europe/Berlin', emoji: undefined });
    assert.deepEqual(buttons.map((b) => [b.custom_id, b.label]), [['evdate_none:1', 'None of them work'], ['evdate_choose:1', 'Choose a date']]);

    // The most there can be: 25 dates, long texts, 500 people with long names
    const names = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [String(310000000000000000n + BigInt(i)), `${'*'.repeat(31)}${i}`]));
    for (const [id, displayName] of Object.entries(names)) w.guild.members.cache.set(id, { id, displayName, user: { id, username: displayName } });
    const full = { ...row, title: 'x'.repeat(200), note: 'x'.repeat(1500), timezone: 'America/Argentina/ComodRivadavia', dates: JSON.stringify(Array.from({ length: 25 }, (_, i) => FRI / 1000 + i * 3600)) };
    const crowd = (await D.pollMessage(full, w.guild, { votes: Object.keys(names).flatMap((id, i) => Array.from({ length: 25 }, (_, place) => ({ id, place, can: i % 5 ? 1 : 0 }))), now }));
    assert.ok(crowd.embeds[0].data.description.length <= 4096 && embedLength(crowd.embeds[0].data) <= 6000);
    assert.ok(crowd.embeds[0].data.fields.every((f) => f.value.length > 0 && f.value.length <= 1024));
    assert.match(crowd.embeds[0].data.description, /\*\*25\.\*\* <t:\d+:F>\n\*\*400 can\*\*/);
    for (const o of crowd.components[0].toJSON().components[0].options) assert.ok(o.label.length <= 100 && o.description.length <= 100);
});

test('votes: changed as often as they like, never lost when many press at once, and none after the end', async () => {
    const w = polled();
    await w.start();
    assert.deepEqual(await w.vote(ANA, ['0', '2']), { dates: [FRI, SUN] });
    assert.deepEqual(await w.vote(ANA, ['1', '1', '9', '-1', 'x']), { dates: [SAT] }, 'only dates there are');
    assert.deepEqual(await w.vote(ANA, []), { dates: [] });
    assert.deepEqual(w.votes.map((v) => [v.discord_user_id, v.place, v.can]), [[ANA, 0, 0], [ANA, 1, 0], [ANA, 2, 0]]);

    const crowd = Array.from({ length: 60 }, (_, i) => String(320000000000000000n + BigInt(i)));
    // Discord takes its time, and a later drawing would be done before an earlier one
    const messages = w.guild.channels.cache.get(CH).messages, edit = messages.edit;
    let turn = 0, atOnce = 0, most = 0;
    messages.edit = async (...a) => { most = Math.max(most, ++atOnce); await new Promise((r) => setTimeout(r, turn++ ? 1 : 25)); await edit(...a); atOnce--; };
    const edits = w.posts[0].edits;
    await Promise.all(crowd.map(async (id, i) => { await new Promise((r) => setTimeout(r, i % 20)); await w.vote(id, ['1']); }));
    assert.equal(new Set(w.votes.map((v) => v.discord_user_id)).size, 61);
    assert.match(w.card().text, /\*\*60 can\*\*/, 'the card ends with all of them on it');
    assert.equal(most, 1, 'one drawing at a time');
    assert.ok(w.posts[0].edits - edits < 10, 'and not one for each vote');
    messages.edit = edit;

    assert.deepEqual(await w.vote(BEN, ['0'], FRI - HOUR), { error: 'Voting is closed.' }, 'on time, whether the minute job was there or not');
    assert.deepEqual(await w.vote(BEN, ['0'], now, 9), { error: 'Voting is closed.' });
    assert.deepEqual(await D.vote({ guild: { ...w.guild, id: '200000000000000002' }, db: w.db, userId: BEN, id: 1, places: ['0'], now }), { error: 'Voting is closed.' }, 'only in its own server');
    assert.equal(w.votes.some((v) => v.discord_user_id === BEN), false);
});

test('choosing a date makes the event, with those who can already in, and the poll says which one it became', async () => {
    const w = polled();
    await w.start({ note: 'Bring potions', ping_role_id: ROLE });
    await w.vote(CLEO, ['1']); await w.vote(ANA, ['0', '1']); await w.vote(BEN, ['1']); await w.vote(DAN, ['0']);
    const done = await w.choose(1, { more: { title: 'Big raid', seats: '2', remind_minutes: '30', repeat: 'weekly:1' } });
    assert.deepEqual([done.error, done.problem], [undefined, null]);
    const [event] = w.nights;
    assert.deepEqual([event.title, event.note, event.starts_at.getTime(), event.host_id, event.seats, event.remind_minutes, event.poll_id], ['Big raid', 'Bring potions', SAT, ADMIN, 2, 30, 1]);
    assert.deepEqual(JSON.parse(event.repeat_rule), { freq: 'weekly', interval: 1, tz: 'Europe/Berlin', anchor: '2027-01-16T20:00' });
    assert.deepEqual([w.look(1)['In (2 of 2)'], w.look(1)['Waiting list (1)']], ['Cleo, Ana', '1. Ben'], 'in the order they said so');
    assert.equal(w.posts[1].content, undefined, 'the role is not pinged a second time');
    assert.deepEqual([w.posts[2].allowedMentions.users, w.posts[3].allowedMentions.users], [[CLEO, ANA], [BEN]]);
    assert.match(w.posts[2].content, /\*\*Big raid\*\* is on <t:\d+:F>\. You said you can make it, so you are in\. If you cannot come after all, press "Can't come"/);
    assert.match(w.posts[3].content, /You are on the waiting list\.$/);
    assert.equal(w.posts[2].reply.messageReference, event.message_id);
    assert.deepEqual([w.controls(), w.card()['The date is chosen'], w.card().footer], [[], `${discordTime(SAT, 'F')}\n[Open the event](https://discord.com/channels/${G}/${CH}/${event.message_id})`, undefined]);
    assert.match((await w.choose(0)).error, /is over/);

    // from here on it is an event like any other
    await w.press(CLEO, 'out');
    assert.deepEqual(w.posts.at(-1).allowedMentions.users, [BEN]);
    await w.run(SAT + HOUR);
    assert.deepEqual([w.nights.length, w.nights[1].starts_at.getTime(), w.nights[1].poll_id], [2, SAT + 7 * DAY, null]);
});

test('two people choose at once, or one twice: one event', async () => {
    const w = polled();
    await w.start(); await w.vote(ANA, ['0']);
    const both = await Promise.all([w.choose(0), w.choose(1), w.choose(0)]);
    assert.deepEqual([both.filter((r) => r.row).length, w.nights.length, w.polls[0].choosing_at], [1, 1, null]);
    assert.ok(both.filter((r) => r.error).every((r) => /right now|is over/.test(r.error)));
    assert.equal(w.posts.length, 3, 'the poll, the event and one message to those who are in');
    // even when the poll did not notice
    Object.assign(w.polls[0], { closed_at: null, choosing_at: null });
    assert.match((await w.choose(1)).error, /chosen already/);
    assert.equal(w.nights.length, 1);
});

test('a date that cannot become an event leaves the poll as it was', async () => {
    const w = polled();
    await w.start(); await w.vote(ANA, ['0']);
    for (const [place, sentence] of [[7, /one of the dates/], [-1, /one of the dates/], [NaN, /one of the dates/]]) assert.match((await w.choose(place)).error, sentence);
    assert.match((await w.choose(0, { at: FRI })).error, /in the past/);
    w.refuse = 50013;
    assert.match((await w.choose(0)).error, /may not post in #events/);
    assert.deepEqual([w.nights, w.answers, w.polls[0].closed_at, w.polls[0].choosing_at], [[], [], null, null]);
    w.refuse = null;
    w.guild.channels.cache.delete(CH);   // its channel is gone: another one can be chosen on the dashboard
    assert.match((await w.choose(0)).error, /text channel of this server/);
    const moved = await w.choose(0, { more: { channel_id: OTHER } });
    assert.deepEqual([moved.error, w.posts.at(-2).in, w.answers.length], [undefined, OTHER, 1]);
});

test('voting closes on time, and the host is told the best dates; nothing is chosen for them', async () => {
    const w = polled();
    await w.start(); await w.vote(ANA, ['0', '1']); await w.vote(BEN, ['1']);
    await w.minute(FRI - HOUR - MIN);
    assert.equal(w.posts.length, 1);
    w.slowDiscord = 503; await w.minute(FRI - HOUR);
    assert.equal(w.polls[0].stopped_at, null, 'Discord did not say whether the card is there: asked again');
    w.slowDiscord = null;
    await w.minute(FRI - HOUR); await w.minute(FRI - HOUR + MIN);
    assert.equal(w.posts.length, 2, 'said once');
    assert.equal(w.posts[1].content, `<@${ADMIN}>\nVoting for **Raid night** is closed. The best date is ${discordTime(SAT, 'F')}: 2 of 2 who voted can make it.\nPress "Choose a date" on the card, or choose on the dashboard. Nothing is planned until then.`);
    assert.deepEqual([w.posts[1].allowedMentions, w.posts[1].reply.messageReference], [{ parse: [], users: [ADMIN], repliedUser: false }, w.posts[0].id]);
    assert.deepEqual([w.controls(), w.card().footer, w.nights], [['evdate_choose:1'], 'Voting is closed. The host chooses the date.', []]);
    assert.equal((await w.choose(2, { at: FRI })).error, undefined, 'any date to come can still be chosen');

    const late = polled();
    await late.start(); await late.minute(FRI - HOUR); await late.minute(SUN);
    assert.deepEqual([!!late.polls[0].closed_at, late.card().footer, late.controls(), late.nights], [true, 'No date was chosen in time.', [], []]);
});

test('level dates, no votes, dates that are over, and a host who has left', () => {
    const { poll } = D.cleanPoll(input, { now }), row = { ...poll, host_id: ADMIN };
    const says = (id, ...places) => [0, 1, 2].map((place) => ({ id, place, can: places.includes(place) ? 1 : 0 }));
    const say = (votes, options) => D.closingPost(row, votes, { now, ...options }).content;
    assert.match(say([...says(ANA, 0), ...says(BEN, 2)]), new RegExp(`2 dates are level, 1 of 2 who voted can make each of them:\n- ${discordTime(FRI, 'F')}\n- ${discordTime(SUN, 'F')}\n`));
    assert.match(say([]), /closed\. Nobody voted\.\n/);
    assert.match(say(says(ANA)), /Nobody can make a date that is still to come/);
    assert.match(say(says(ANA, 0), { now: FRI }), /Nobody can make a date that is still to come/, 'the only one has passed');
    assert.deepEqual(D.bestOf(row, [...says(ANA, 0), ...says(BEN, 0, 1)], FRI).map((d) => d.at), [SAT], 'the best of those to come');
    const alone = D.closingPost(row, [], { now, hostIsHere: false });
    assert.deepEqual([alone.allowedMentions.users, /<@/.test(alone.content), /Somebody who may manage events/.test(alone.content)], [[], false, true]);
});

test('the bot stopped in between: the next minutes finish it, once', async () => {
    const w = polled();
    await w.start(); await w.vote(ANA, ['1']);
    // the event was saved, and then nothing more: not posted, nobody in, the poll still open
    Object.assign(w.polls[0], { choosing_at: new Date(now), chosen: 1 });
    const other = world(); await other.create({ start: `<t:${SAT / 1000}>` });
    w.nights.push({ ...other.nights[0], poll_id: 1, message_id: null, tried_at: new Date(now) });
    await w.minute(now + MIN);
    assert.equal(w.polls[0].closed_at, null, 'whoever chose may still be at it');
    await w.minute(now + 20 * MIN);
    assert.equal(w.polls[0].closed_at, null, 'its card comes first');
    await w.run(now + 20 * MIN); await w.minute(now + 21 * MIN); await w.minute(now + 22 * MIN);
    assert.deepEqual([w.nights.length, w.answers.map((a) => a.discord_user_id), !!w.polls[0].closed_at], [1, [ANA], true]);
    assert.deepEqual([w.posts.length, w.posts[2].allowedMentions.users], [3, [ANA]]);
    assert.equal(w.look(1)['In (1)'], 'Ana', 'and the event card, which was posted without them, shows them');

    // and a poll whose card did not get through before
    const lost = polled(); await lost.start();
    Object.assign(lost.polls[0], { message_id: null }); lost.posts.length = 0;
    await lost.minute(now + MIN); assert.equal(lost.posts.length, 0, 'not every minute');
    await lost.minute(now + 15 * MIN); assert.equal(lost.polls[0].message_id, lost.posts[0].id);
});

test('while somebody chooses a date a vote is refused, never confirmed and lost', async () => {
    const w = polled();
    await w.start(); await w.vote(ANA, ['1']); await w.vote(BEN, ['1']);
    const channel = w.guild.channels.cache.get(CH), send = channel.send, during = [];
    channel.send = async (m) => {   // the event's card is on its way
        channel.send = send;
        for (const [id, places] of [[CLEO, ['1']], [ANA, []], [BEN, ['1']]]) during.push(await D.vote({ guild: w.guild, db: w.db, userId: id, id: 1, places, now }));
        return send(m);
    };
    await w.choose(1);
    const busy = { error: 'A date is being chosen right now. Try again in a moment.' };
    assert.deepEqual(during, [busy, busy, { dates: [SAT] }], 'what changes nothing is what counts');
    assert.equal(w.look(1)['In (2)'], 'Ana, Ben');
    assert.deepEqual(await w.vote(CLEO, ['1']), { error: 'Voting is closed.' });

    const no = polled(); await no.start(); no.refuse = 50013; await no.choose(1); no.refuse = null;
    assert.deepEqual(await no.vote(ANA, ['0']), { dates: [FRI] }, 'nothing came of it: votes go on');
});

test('the place in line for a date is the time of the yes to that date', async () => {
    const w = polled(); await w.start();
    await w.vote(ANA, ['1']); await w.vote(BEN, ['1']); await w.vote(CLEO, ['1']);
    await w.vote(ANA, ['0', '1']);   // one more date
    await w.vote(BEN, []); await w.vote(BEN, ['1']);   // took it back, and came again
    await w.choose(1, { more: { seats: '1' } });
    assert.deepEqual([w.look(1)['In (1 of 1)'], w.look(1)['Waiting list (2)']], ['Ana', '1. Cleo, 2. Ben']);
});

/** The bot stopped after the event of the second date was saved and before its card was posted. */
async function halfway(w, { problem = null } = {}) {
    await w.start(); await w.vote(ANA, ['1']);
    Object.assign(w.polls[0], { choosing_at: new Date(now), chosen: 1 });
    const other = world(); await other.create({ start: `<t:${SAT / 1000}>` });
    w.nights.push({ ...other.nights[0], poll_id: 1, message_id: null, tried_at: new Date(now), problem });
    w.answers.push({ night_id: 1, discord_user_id: ANA, status: 'in', waited: 0, updated_at: 1 });
}

test('an event that never gets through does not hold its poll for ever', async () => {
    const w = polled(); await halfway(w);
    w.refuse = 50013;
    for (let at = now; at <= SAT + HOUR; at += 6 * HOUR) { await w.run(at); await w.minute(at); }
    await w.run(SAT + HOUR + MIN); await w.minute(SAT + HOUR + MIN);
    assert.ok(w.polls[0].closed_at, 'closed when the time of the event is over');
    w.refuse = null; await w.minute(SAT + HOUR + 2 * MIN);
    assert.deepEqual([w.card().footer, w.card()['The date is chosen'], w.posts.length], ['A date was chosen, but the event could not be posted.', undefined, 1]);

    const cancelled = polled(); await halfway(cancelled);
    assert.match((await D.cancelPoll({ guild: cancelled.guild, id: 1, db: cancelled.db, now: now + MIN })).error, /choosing a date for this poll right now/);
    const cancel = (at) => D.cancelPoll({ guild: cancelled.guild, id: 1, db: cancelled.db, now: at });
    cancelled.nights[0].tried_at = new Date(now + 3 * MIN);
    assert.match((await cancel(now + 4 * MIN)).error, /its event is posted/, 'it is being posted at this moment');
    assert.equal(cancelled.polls[0].choosing_at, null);
    cancelled.nights[0].problem = 'The bot may not post in #events.';
    assert.equal((await cancel(now + 4 * MIN)).error, undefined);
    assert.deepEqual([cancelled.nights, cancelled.answers, cancelled.card().title], [[], [], 'Cancelled: Raid night']);

    const again = polled(); await halfway(again, { problem: 'x' });
    assert.equal((await again.choose(2, { at: now + 5 * MIN })).error, undefined, 'or another date is chosen');
    assert.deepEqual(again.nights.map((n) => n.starts_at.getTime()), [SUN]);
});

test('a second choice while the event of the first is being posted signs up nobody for the wrong date', async () => {
    const w = polled(); await halfway(w);
    w.answers = [];                                             // it had stopped before anybody was in
    w.votes.push({ poll_id: 1, discord_user_id: BEN, place: 2, can: 1, said_at: 99 });
    const channel = w.guild.channels.cache.get(CH), send = channel.send; let second;
    channel.send = async (m) => { channel.send = send; second = await w.choose(2, { at: now + 16 * MIN }); return send(m); };
    await w.run(now + 16 * MIN);                                // the minute job posts the event of the first choice
    assert.match(second.error, /chosen already/);
    assert.deepEqual([w.polls[0].chosen, w.polls[0].choosing_at], [1, null], 'the first choice stands');
    w.polls[0].chosen = 2;                                      // and even if it did not: the event says which date it is
    await w.minute(now + 17 * MIN); await w.minute(now + 18 * MIN);
    assert.deepEqual([w.answers.map((a) => a.discord_user_id), w.posts.at(-1).allowedMentions.users], [[ANA], [ANA]]);
});

test('cancelling the poll does not take the event away under a card that is being posted by hand', async () => {
    for (const how of ['repost', 'edit']) {
        const w = polled(); await halfway(w, { problem: 'The bot may not post in #events.' });
        const at = now + 5 * MIN, cancel = () => D.cancelPoll({ guild: w.guild, id: 1, db: w.db, now: at });
        const byHand = () => (how === 'edit' ? w.edit(1, { note: 'x' }, { at }) : E.repostEvent({ guild: w.guild, userId: ADMIN, id: 1, db: w.db, now: at }));
        const channel = w.guild.channels.cache.get(CH), send = channel.send; let cancelled;
        channel.send = async (m) => { channel.send = send; cancelled = await cancel(); return send(m); };
        assert.equal((await byHand()).error, undefined, how);
        assert.match(cancelled.error, /its event is posted/, how);
        assert.deepEqual([w.nights.length, w.nights[0]?.message_id, w.nights[0]?.problem], [1, w.posts[1].id, null], how);

        // the other way round: the row is gone before the card goes out
        const gone = polled(); await halfway(gone, { problem: 'x' });
        const read = gone.db.execute; let once = true;
        gone.db.execute = async (sql, p) => { if (once && /SET tried_at = \?, problem = NULL/.test(sql)) { once = false; gone.nights = []; } return read(sql, p); };
        assert.match((how === 'edit' ? await gone.edit(1, { note: 'x' }, { at }) : await E.repostEvent({ guild: gone.guild, userId: ADMIN, id: 1, db: gone.db, now: at })).error, /is over/, how);
        assert.equal(gone.posts.length, 1, 'no card without an event');
    }
});

test('told once: the bot stopped after closing the poll, or after closing the vote', async () => {
    const w = polled(); await w.start(); await w.vote(ANA, ['1']);
    const messages = w.guild.channels.cache.get(CH).messages, edit = messages.edit;
    await w.choose(1);
    assert.equal(w.posts.length, 3);
    await w.minute(now + MIN); await w.minute(now + 2 * MIN);
    assert.equal(w.posts.length, 3, 'not a second time');
    assert.ok(w.polls[0].settled_at);
    Object.assign(w.polls[0], { voters_told_at: null, settled_at: null }); w.posts.pop();   // as if it had stopped before the message
    await w.press(BEN, 'in');
    await w.minute(now + 3 * MIN); await w.minute(now + 4 * MIN);
    assert.deepEqual([w.posts.length, w.posts[2].allowedMentions.users], [3, [ANA]], 'whoever came by the event\'s own card knows');

    const host = polled(); await host.start();
    host.polls[0].stopped_at = new Date(FRI - HOUR);
    await Promise.all([host.minute(FRI - HOUR + MIN), host.minute(FRI - HOUR + MIN)]); await host.minute(FRI - HOUR + 2 * MIN);
    assert.deepEqual([host.posts.length, host.posts[1].allowedMentions.users, host.controls()], [2, [ADMIN], ['evdate_choose:1']]);

    // the message arrives, the old card cannot be changed: that is what the page says
    const card = polled(); await card.start();
    const own = card.guild.channels.cache.get(CH).messages;
    own.edit = async () => { throw Object.assign(new Error('Discord said no'), { code: 50035 }); };
    await card.minute(FRI - HOUR);
    assert.equal(card.posts.length, 2);
    assert.equal(card.polls[0].problem, 'Voting is closed, but the card still shows the menu. Discord did not accept the card. Check the title and the details.');
    messages.edit = edit;
});

test('a poll that is closed while its card is being drawn does not get its menu back', async () => {
    const w = polled(); await w.start();
    const read = w.db.execute;
    let once = true;
    w.db.execute = async (sql, p) => {   // the dashboard chooses after the bot has read the poll for a vote
        const rows = await read(sql, p);
        if (once && /SELECT discord_user_id AS id, place/.test(sql)) { once = false; Object.assign(w.polls[0], { closed_at: new Date(now), stopped_at: new Date(now), cancelled: 1 }); }
        return rows;
    };
    await D.redrawPoll(w.guild, 1, { db: w.db, now });
    assert.deepEqual(w.controls(), []);
    // and when the old drawing arrives last all the same, the minute job puts it right
    const late = polled(); await late.start(); const old = { ...late.posts[0] };
    await D.cancelPoll({ guild: late.guild, id: 1, db: late.db, now });
    Object.assign(late.posts[0], old); await late.minute(now + MIN);
    assert.deepEqual([late.controls(), late.card().title], [[], 'Cancelled: Raid night']);
    const { edits } = late.posts[0]; await late.minute(now + 2 * MIN);
    assert.equal(late.posts[0].edits, edits, 'once');
});

test('the texts say when voting closes, and call the button by its name', async () => {
    const { default: guide } = await import('../dashboard/content/guides/discord-events.js');
    const text = guide.steps.find((s) => /Find a date/.test(s.title)).text.join(' ');
    const option = schedule.data.toJSON().options.find((o) => o.name === 'signup').options.find((o) => o.name === 'find-date').options.find((o) => o.name === 'closes');
    const page = fs.readFileSync(path.join(import.meta.dirname, '../dashboard/views/partials/manage/_event-dates.ejs'), 'utf8');
    assert.match(text, /select \*\*New poll\*\*/); assert.match(page, />New poll<\/button>/);
    for (const said of [text, option.description, page]) assert.match(said, /halfway/);
});

test('a card that was deleted, one that cannot be posted, cancelling, and somebody who leaves', async () => {
    const w = polled();
    w.refuse = 50013;
    assert.match((await w.start()).error, /may not post in #events/); assert.deepEqual(w.polls, []);
    w.refuse = null;
    await w.start(); await w.vote(ANA, ['0']); await w.vote(BEN, ['0']);
    await D.dropVoter(w.guild, BEN, { db: w.db, now });
    assert.match(w.card().text, /\*\*1 can\*\*: Ana\n/);
    w.posts[0].deleted = true;
    await w.minute(FRI - HOUR);
    assert.deepEqual([w.posts.length, !!w.polls[0].stopped_at], [1, true], 'nobody is told about a card nobody sees');
    assert.match(w.polls[0].problem, /deleted in Discord/);
    assert.equal((await D.repostPoll({ guild: w.guild, userId: ADMIN, id: 1, db: w.db, now })).error, undefined);
    assert.match(w.card(1).text, /\*\*1 can\*\*: Ana\n/, 'with its votes');
    assert.equal((await D.cancelPoll({ guild: w.guild, id: 1, db: w.db, now })).error, undefined);
    assert.deepEqual([w.card(1).title, w.controls(1), w.nights], ['Cancelled: Raid night', [], []]);
    assert.match((await D.cancelPoll({ guild: w.guild, id: 1, db: w.db, now })).error, /is over/);
    assert.match((await w.choose(1)).error, /is over/);

    const gone = polled(); await gone.start();
    gone.guild.channels.cache.delete(CH);
    await gone.minute(FRI - HOUR);
    assert.match(gone.polls[0].problem, /^Voting is closed, and the host was not told in Discord\. Its channel is not on this server any more, .*Choose the date on the dashboard/);

    const other = polled(); await other.start();
    const elsewhere = { ...other.guild, id: '200000000000000002' };
    for (const act of [D.cancelPoll, D.repostPoll, D.choosePoll]) assert.match((await act({ guild: elsewhere, userId: ADMIN, id: 1, place: 0, db: other.db, now })).error, /is over/, 'only in its own server');
    const old = world(); old.before792 = true;
    await D.dropVoter(old.guild, ANA, { db: old.db }); await D.runDatePolls({ db: old.db }); assert.deepEqual(await D.listPolls(G, { db: old.db }), []);
    assert.equal((await old.create()).error, undefined, 'before the migration events work as they did');
    assert.equal((await old.edit(1, { title: 'Other' })).error, undefined);
});

test('rights: the same as for events', async () => {
    const w = polled();
    assert.match((await w.start({ ping_role_id: ROLE }, HELPER)).error, /cannot ping "Raiders" yourself/);
    w.readOnly = [OTHER];
    assert.match((await w.start({ channel_id: OTHER }, HELPER)).error, /cannot write in #general yourself/);
    await w.start({ ping_role_id: ROLE });
    assert.match((await D.repostPoll({ guild: w.guild, userId: HELPER, id: 1, db: w.db, now })).error, /cannot ping/);
    assert.match((await w.choose(0, { userId: HELPER, more: { channel_id: OTHER } })).error, /cannot write in #general/);
    assert.match((await w.choose(0, { userId: HELPER, more: { ping_role_id: ROLE } })).error, /cannot ping/);
    assert.equal((await w.choose(0, { userId: HELPER })).error, undefined, 'without the ping they can');
    assert.equal(w.nights[0].host_id, ADMIN, 'whoever asked for a date stays the host');
});

test('the buttons and menus reach their handler, and only the host or somebody who may manage events chooses', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const w = polled(); await w.start({}, DAN);
    pool.execute = pool.query = w.db.execute;
    const press = async (customId, userId, { values, may = false } = {}) => {
        const said = []; const kind = {};
        const find = values && !customId.startsWith('evdate_none') ? getSelectMenuHandler : getButtonHandler;
        const interaction = { customId, values, guild: w.guild, guildId: G, user: { id: userId }, memberPermissions: { has: () => may },
            deferReply: async (o) => { interaction.deferred = true; kind.flags = o.flags; }, deferUpdate: async () => { interaction.deferred = kind.update = true; }, editReply: async (m) => { said.push(m); } };
        await find(customId)(interaction);
        return { ...said.at(-1), ...kind };
    };
    const voted = await press('evdate_vote:1', ANA, { values: ['0', '1'] });
    assert.deepEqual([voted.flags, voted.content], [64, `Saved. You can make these dates:\n- ${discordTime(FRI, 'F')}\n- ${discordTime(SAT, 'F')}\nUse the menu again to change it: mark every date you can make.`]);
    assert.match((await press('evdate_none:1', BEN)).content, /none of the dates work for you/);
    assert.match(w.card().text, /\*\*1 can\*\*: Ana/); assert.equal(w.card()['None of the dates work (1)'], 'Ben');

    assert.match((await press('evdate_choose:1', ANA)).content, /Only the host/);
    assert.match((await press('evdate_pick:1', ANA, { values: ['0'] })).content, /Only the host/, 'also with a menu that was left open');
    assert.match((await press('evdate_cancel:1', ANA)).content, /Only the host/);
    const menu = (await press('evdate_choose:1', DAN)).components[0].toJSON().components[0];
    assert.deepEqual([menu.custom_id, menu.options.map((o) => o.description)], ['evdate_pick:1', ['1 can, the most (time in Europe/Berlin)', '1 can, the most (time in Europe/Berlin)', '0 can (time in Europe/Berlin)']]);
    assert.equal((await press('evdate_choose:1', BEN, { may: true })).components.length, 2);
    t.mock.timers.setTime(FRI + MIN);
    assert.deepEqual((await press('evdate_choose:1', DAN)).components[0].toJSON().components[0].options.map((o) => o.value), ['1', '2'], 'without the date that has passed');
    const picked = await press('evdate_pick:1', DAN, { values: ['1'] });
    assert.ok(picked.update);
    assert.equal(picked.content, `**Raid night** is on ${discordTime(SAT, 'F')}: https://discord.com/channels/${G}/${CH}/${w.nights[0].message_id}`);
    assert.match((await press('evdate_pick:1', DAN, { values: ['1'] })).content, /is over/);
    assert.equal(w.nights.length, 1);
    pool.execute = async () => { throw new Error('gone'); };
    assert.equal((await press('evdate_choose:1', DAN)).content, 'Something went wrong. Try again in a moment.');
});

// ── calendars ───────────────────────────────────────────────────────────────────────────────

/** What a calendar app reads: lines joined again, [name, value] of each event. */
function read(text) {
    assert.ok(text.endsWith('\r\n') && !/[^\r]\n/.test(text), 'lines end with CRLF');
    for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
    const lines = text.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean);
    const unescape = (v) => v.replace(/\\([\\;,nN])/g, (_, c) => (/n/i.test(c) ? '\n' : c));
    const events = []; let at = null; const head = {};
    for (const line of lines) {
        const [, name, value] = /^([A-Z-]+)(?:;[^:]*)?:(.*)$/.exec(line);
        if (line === 'BEGIN:VEVENT') at = {}; else if (line === 'END:VEVENT') { events.push(at); at = null; } else (at ?? head)[name] = name === 'URL' ? value : unescape(value);
    }
    return { head, events, lines };
}

test('the calendar: every event with a name that stays, a number that goes up when it changes, and cancelled ones said so', async () => {
    const w = world();
    await w.create({ title: 'Raid; with, all \\ of us', note: 'Bring potions\nand <@300000000000000001>, see <#400000000000000001> <t:1800000000:F>', repeat: 'weekly:1' });
    await w.press(ANA, 'in');
    const rows = () => w.nights.map((n) => ({ ...n }));
    let { events: [event], lines } = read(C.calendarText(rows()));
    const start = Date.UTC(2027, 0, 15, 19);
    assert.deepEqual(event, {
        UID: uid(1), DTSTAMP: '20261229T120000Z', CREATED: '20261229T120000Z', 'LAST-MODIFIED': '20261229T120000Z', SEQUENCE: '0', DTSTART: '20270115T190000Z', DTEND: '20270115T200000Z',
        SUMMARY: 'Raid; with, all \\ of us', URL: `https://discord.com/channels/${G}/${CH}/${w.posts[0].id}`, STATUS: 'CONFIRMED',
        DESCRIPTION: 'Bring potions\nand @member, see #channel 2027-01-15 08:00 UTC\n\nRepeats: Every week on Friday at 20:00 (Europe/Berlin). The next date is added when its card is posted.',
    });
    assert.ok(lines.includes('SUMMARY:Raid\\; with\\, all \\\\ of us'));
    assert.deepEqual([lines[0], lines[1], lines.at(-1), lines.filter((l) => /^PRODID:/.test(l)).length], ['BEGIN:VCALENDAR', 'VERSION:2.0', 'END:VCALENDAR', 1]);

    await w.edit(1, { start: '2027-01-15 21:00', timezone: 'Europe/Berlin' }, { at: now + HOUR });
    [event] = read(C.calendarText(rows())).events;
    assert.deepEqual([event.UID, event.SEQUENCE, event['LAST-MODIFIED'], event.CREATED, event.DTSTART], [uid(1), '1', '20261229T130000Z', '20261229T120000Z', '20270115T200000Z']);
    await E.cancelEvent({ guild: w.guild, id: 1, db: w.db, now: now + 2 * HOUR });
    const both = read(C.calendarText(rows())).events;
    assert.deepEqual(both.map((e) => [e.UID, e.STATUS, e.SEQUENCE, e.DTSTART]), [[uid(1), 'CANCELLED', '2', '20270115T200000Z'], [uid(2), 'CONFIRMED', '0', '20270122T200000Z']]);
    assert.match(both[0].SUMMARY, /^Cancelled: Raid/);
    assert.equal(start + HOUR, w.nights[0].starts_at.getTime());
});

test('long lines are folded between characters, never inside one', () => {
    const text = `SUMMARY:${'é'.repeat(40)}${'🎲'.repeat(30)}${'x'.repeat(100)}`;
    const folded = C.fold(text);
    assert.ok(folded.split('\r\n').every((l) => Buffer.byteLength(l) <= 75 && !l.includes('\ufffd')));
    assert.equal(folded.replace(/\r\n /g, ''), text);
    assert.equal(C.fold('x'.repeat(75)), 'x'.repeat(75));
    assert.equal(C.calendarText([{ id: 1, title: 'a\u0000b\nEND:VCALENDAR', starts_at: new Date(now), created_at: new Date(now) }]).match(/\r\nEND:VCALENDAR/g).length, 1, 'a title cannot end the calendar');
});

test('"Add to calendar" on a card: a file and a link for Google, for that person only', async () => {
    const w = world(); await w.create({ title: `Raid & ${'🎲'.repeat(90)}` });
    pool.execute = pool.query = w.db.execute;
    const said = [];
    const press = () => getButtonHandler('stlib_rsvp:1:calendar')({ customId: 'stlib_rsvp:1:calendar', guildId: G, guild: w.guild, user: { id: ANA }, reply: async (m) => { said.push(m); } });
    await press();
    assert.deepEqual([said[0].flags, said[0].files[0].name, w.answers], [64, 'event.ics', []]);
    assert.equal(read(said[0].files[0].attachment.toString()).events[0].UID, uid(1));
    const url = new URL(said[0].components[0].toJSON().components[0].url);
    assert.ok(url.href.length <= 512, 'Discord takes no longer link on a button');
    assert.deepEqual([url.hostname, url.searchParams.get('action'), url.searchParams.get('dates'), url.searchParams.get('details')], ['calendar.google.com', 'TEMPLATE', '20270115T190000Z/20270115T200000Z', `https://discord.com/channels/${G}/${CH}/${w.posts[0].id}`]);
    assert.match(url.searchParams.get('text'), /^Raid & 🎲+$/u);
    w.nights[0].closed_at = new Date(now); await press();
    assert.equal(said[1].content, 'That event is over.');
});

async function served(w, fn) {
    pool.execute = pool.query = w.db.execute;
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, w.guild]]) } }) };
    const app = express();
    app.set('etag', false);   // as dashboard/server.js has it
    app.use(express.json(), (req, _res, next) => { req.user = { id: req.headers['x-as'] ?? ADMIN }; next(); });
    app.use('/api/guilds/:guildId/event-cards', api);
    app.use('/', calendarRoute);
    app.use((_req, res) => res.status(418).send('another page'));
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        await fn(async (method, url, body) => { const r = await fetch(`${origin}/api/guilds/${G}/event-cards${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; }, origin);
    } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
}

test('the calendar link: off until somebody makes it; the old one ends with a new one; no name of a member in it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const w = world();
    await w.create({ title: 'Raid night', note: `Ask <@${ADMIN}>` });
    for (const id of [ANA, BEN, CLEO]) await w.press(id, 'in');
    await served(w, async (ask, origin) => {
        // not fetch(): with an If-None-Match it asks for no cached answer as well
        const get = (link, headers = {}) => new Promise((done, fail) => http.get(origin + new URL(link).pathname, { headers }, (r) => {
            const h = r.headers; let text = '';
            r.setEncoding('utf8').on('data', (d) => { text += d; }).on('end', () => done({ status: r.statusCode, type: h['content-type'], cache: h['cache-control'], etag: h.etag, left: h['ratelimit-remaining'], robots: h['x-robots-tag'], text }));
        }).on('error', fail));
        assert.deepEqual(await ask('GET', '/calendar'), { status: 200, link: null });
        const { link } = await ask('POST', '/calendar');
        assert.match(link.url, /^https:\/\/site\.example\/calendar\/[0-9a-f]{48}\.ics$/);
        assert.deepEqual([link.webcal, link.google], [link.url.replace('https:', 'webcal:'), `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(link.url.replace('https:', 'webcal:'))}`]);
        assert.deepEqual((await ask('GET', '/calendar')).link, link, 'shown again');
        const secret = /([0-9a-f]{48})/.exec(link.url)[1];
        assert.equal(JSON.stringify(w.links).includes(secret), false, 'not kept in plain text');

        const got = await get(link.url);
        assert.deepEqual([got.status, got.type, got.cache, got.robots], [200, 'text/calendar; charset=utf-8', 'private, max-age=900', 'noindex']);
        const { head, events } = read(got.text);
        assert.deepEqual([head['X-WR-CALNAME'], events.map((e) => e.SUMMARY)], ['Test server events', ['Raid night']]);
        for (const word of ['Ana', 'Ben', 'Cleo', 'Ada', ANA, BEN, CLEO, ADMIN]) assert.equal(got.text.includes(word), false, word);
        assert.equal((await get(link.url, { 'If-None-Match': got.etag })).status, 304, 'nothing new');
        await w.edit(1, { title: 'Big raid' });
        assert.equal((await get(link.url, { 'If-None-Match': got.etag })).status, 200);
        assert.ok(Number(got.left) < 60, 'counted by the limiter');

        w.leftAt = new Date(now);
        const left = await get(link.url);
        assert.deepEqual([left.status, left.text], [404, 'Not found'], 'the bot is not in that server any more');
        w.leftAt = null;
        assert.equal((await get(link.url)).status, 200, 'and there again');

        const next = (await ask('POST', '/calendar')).link;
        assert.notEqual(next.url, link.url);
        const wrong = await get(link.url);
        assert.deepEqual([wrong.status, wrong.text, wrong.cache], [404, 'Not found', 'no-store'], 'the old one');
        for (const other of ['0'.repeat(48), 'x', `${/([0-9a-f]{48})/.exec(next.url)[1]}0`]) {
            const no = await get(`${origin}/calendar/${other}.ics`);
            assert.deepEqual({ ...no, left: 0, etag: 0 }, { ...wrong, left: 0, etag: 0 }, `${other}: the same answer`);
        }
        assert.equal((await fetch(`${origin}/elsewhere`)).status, 418, 'other pages are left alone');
        assert.equal((await get(next.url)).status, 200);
        assert.deepEqual([(await ask('DELETE', '/calendar')).link, (await get(next.url)).status], [null, 404]);
        w.before792 = true;
        assert.deepEqual([(await get(next.url)).status, (await ask('POST', '/calendar')).status, (await ask('GET', '')).status], [404, 503, 200]);
    });
});

test('the calendar has the last 30 days and what is to come', async () => {
    const w = world(); await w.create();
    const { url } = await C.newCalendarLink(G, { db: w.db });
    const token = /(\w+)\.ics$/.exec(url)[1], start = w.nights[0].starts_at.getTime();
    const count = async (at) => read(await C.calendarFor(token, { db: w.db, now: at })).events.length;
    assert.deepEqual([await count(now), await count(start + 29 * DAY), await count(start + 31 * DAY)], [1, 1, 0]);
    w.nights[0].title = null;
    assert.equal(await count(now), 0, 'a game night is not in it');
});

// ── the page and the command ────────────────────────────────────────────────────────────────

test('the page: a poll is posted, a date chosen with the event\'s own form, and the calendar link made, replaced and switched off', async () => {
    const w = polled();
    await served(w, async (ask, origin) => {
        assert.match((await ask('POST', '/polls', { ...input, title: '' })).error, /needs a title/);
        const p = await openPage('feature-config', { locals: { guild: { id: G, name: 'Test server' }, channels: [{ id: CH, name: 'events', type: 0 }, { id: OTHER, name: 'general', type: 0 }], roles: [{ id: ROLE, name: 'Raiders', position: 1 }], featureKey: 'event-reminders' },
            answer: async (method, url, body) => (/event-cards/.test(url) ? viaApp(origin, ADMIN)(method, url, body) : { status: 200, body: {} }) });
        p.window.CFPostPreview ??= { show() {} };
        p.window.HTMLInputElement.prototype.select ??= () => {};   // linkedom has none
        assert.match(p.text('cfk-dp-list'), /No poll is open/);
        assert.deepEqual(p.unnamed('#cfkEvents'), []);
        const set = (id, value) => { p.$(id).value = value; };
        await p.press('New poll');
        const dates = () => p.all('#cfk-dp-dates input');
        assert.equal(dates().length, 2);
        dates()[0].value = '2027-06-01T20:00'; dates()[1].value = '2027-06-02T20:00';
        await p.press('Add a date');
        assert.deepEqual([dates().length, dates()[2].value, dates()[2].getAttribute('aria-label')], [3, '2027-06-03T20:00', 'Date 3']);
        assert.deepEqual(p.unnamed('#cfkEvents'), []);
        while (dates().length < 25) await p.press('Add a date');
        assert.equal(p.$('cfk-dp-add').disabled, true, 'no more than Discord shows');
        while (dates().length > 3) await p.click(p.all('#cfk-dp-dates button').at(-1));
        set('cfk-dp-name', 'Movie night'); set('cfk-dp-channel', CH);
        await p.submit(p.$('cfk-dp-form'));
        assert.deepEqual([p.text('cfk-dp-form-error'), w.polls.length, w.polls[0].host_id, D.datesOf(w.polls[0]).length], ['', 1, ADMIN, 3]);

        await D.vote({ guild: w.guild, db: w.db, userId: ANA, id: 1, places: ['1'] });
        w.posts[0].deleted = true;
        await p.press('New event'); await p.press('Discard', '#cfk-ev-form');   // nothing of it stays for the poll
        const [poll] = (await ask('GET', '')).polls;
        assert.deepEqual(poll.dates.map((d) => [d.place, d.can, d.best, d.past]), [[0, { count: 0, names: [] }, false, false], [1, { count: 1, names: ['Ana'] }, true, false], [2, { count: 0, names: [] }, false, false]]);
        assert.match(poll.problem, /deleted in Discord/);
        assert.equal(JSON.stringify(poll).includes(ANA), false, 'names, not ids');
        await p.click(p.all('#cfk-dp-list .ev-dates button')[1]);
        assert.deepEqual([p.$('cfk-ev-form').hidden, p.$('cfk-ev-name').value, p.$('cfk-ev-start').disabled, p.$('cfk-ev-channel').value], [false, 'Movie night', true, CH]);
        set('cfk-ev-seats', '4');
        await p.submit(p.$('cfk-ev-form'));
        assert.equal(p.text('cfk-ev-form-error'), '');
        assert.deepEqual([w.nights[0].starts_at.getTime(), w.nights[0].seats, w.answers.map((a) => a.discord_user_id)], [D.datesOf(w.polls[0])[1], 4, [ANA]]);
        assert.match(p.text('cfk-dp-list'), /No poll is open/); assert.match(p.text('cfk-ev-list'), /Movie night/);

        await ask('POST', '/polls', { ...input, title: 'Second', dates: '2027-06-01 20:00\n2027-06-02 20:00' });
        await p.press('New poll'); set('cfk-dp-name', 'Third'); set('cfk-dp-channel', CH);
        dates()[0].value = '2027-06-01T20:00'; dates()[1].value = '2027-06-02T20:00';
        await p.submit(p.$('cfk-dp-form'));
        await p.press('Cancel poll'); await p.press('Cancel the poll');
        assert.deepEqual(w.polls.map((x) => x.cancelled), [0, 1, 0]);

        await p.press('Make the link');
        const link = p.$('cfk-cal-url').value;
        assert.match(link, /^https:\/\/site\.example\/calendar\/\w+\.ics$/);
        assert.deepEqual(p.unnamed('#cfkEvents'), []);
        assert.deepEqual(p.all('#cfk-cal-box a').map((a) => a.getAttribute('href').split(/[:?]/)[0] + a.textContent), ['webcalOpen in calendar app', 'httpsAdd to Google Calendar']);
        await p.press('Make a new link'); await p.press('Keep it', '#cfk-cal-box');
        assert.equal(p.$('cfk-cal-url').value, link);
        await p.press('Make a new link'); await p.press('Make a new link', '#cfk-cal-box .cf-notice');
        assert.notEqual(p.$('cfk-cal-url').value, link);
        await p.press('Turn off'); await p.press('Turn off', '#cfk-cal-box .cf-notice');
        assert.deepEqual([w.links, p.$('cfk-cal-url')], [[], null]);
    });
});

test('/schedule signup find-date: by the same rules, and listed', async () => {
    const w = world();
    pool.execute = pool.query = async (sql, p) => (/FROM tz_users/.test(sql) ? [[{ time_zone: 'Europe/Berlin' }]] : /FROM guild_settings/.test(sql) ? [[{ timezone: 'America/New_York' }]] : w.db.execute(sql, p));
    const run = async (sub, given = {}, may = true) => {
        const said = []; const get = (name) => given[name] ?? null; const say = async (m) => { said.push(m); };
        const interaction = { guild: w.guild, guildId: G, channel: { id: CH }, user: { id: ADMIN }, memberPermissions: { has: () => may }, reply: say, editReply: say, deferReply: async () => { interaction.deferred = true; },
            options: { getSubcommandGroup: () => 'signup', getSubcommand: () => sub, getString: get, getInteger: get, getBoolean: get, getChannel: get, getRole: get, getAttachment: get } };
        await schedule.execute(interaction);
        return said.at(-1);
    };
    const day = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
    const dates = `${day(30)} 20:00, ${day(31)} 20:00`;
    assert.match((await run('find-date', { title: 'x', dates }, false)).content, /Manage Events/);
    assert.match((await run('find-date', { title: 'x', dates: 'friday' })).content, /Date 1 cannot be read/);
    const posted = (await run('find-date', { title: 'Movie night', dates })).content;
    assert.ok(posted.startsWith(`Posted: https://discord.com/channels/${G}/${CH}/${w.posts[0].id}\nVoting closes <t:`) && posted.includes('read in Europe/Berlin'));
    const listed = (await run('list')).embeds[0].toJSON();
    assert.deepEqual([listed.description, listed.fields[0].name], ['No events yet.', 'Polls for a date (1)']);
    assert.match(listed.fields[0].value, /^\*\*Movie night\*\*, 2 dates, 0 voted, closes <t:\d+:R>\nhttps:/);
    const options = schedule.data.toJSON().options.find((o) => o.name === 'signup').options.find((o) => o.name === 'find-date').options;
    assert.deepEqual(options.filter((o) => o.required).map((o) => o.name), ['title', 'dates']);
});

test('votes stay while their poll is open, and the migration can be run again and taken back', async () => {
    assert.match(sweepGuard('event_date_votes'), /event_date_polls p WHERE p\.id = `event_date_votes`\.`poll_id` AND p\.closed_at IS NULL/);
    const log = []; const db = { query: async (sql) => { log.push(sql.replace(/\s+/g, ' ').trim()); return [{}]; } };
    await up(db);
    for (const sql of log) assert.match(sql, /^CREATE TABLE IF NOT EXISTS|^INSERT IGNORE|^ALTER TABLE steam_game_nights (ADD (COLUMN|UNIQUE KEY) IF NOT EXISTS [^,]+(, |$))+$/, sql);
    log.length = 0; await down(db);
    assert.deepEqual(log.filter((s) => /^DROP TABLE/.test(s)).length, 3);
});
