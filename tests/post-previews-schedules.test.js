/*
 * The previews of what comes on a date. A Twitch schedule (core/post-previews/twitch-schedule.js): the post the sync would write, with the
 * picture as the form asks for it, and nothing made, kept or turned further because somebody looked. Holidays (holiday.js): the post on the day
 * and the pinned countdown. Discord events (events.js): the post at the start and the reminder by direct message. Birthdays (birthday.js).
 * Scheduled messages (scheduled-message.js): what the editor would save, and when that comes. Reminders (reminders.js) and event sign-ups
 * (event-card.js). The weekly recap (weekly-recap.js).
 */
import { previewWorld, words, NEWS, HIDDEN, ROLE, GUILD, ADMIN } from './fixtures/preview-world.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { remember } from '../core/post-previews/outside.js';
import { delayOf } from '../core/reminder-manager.js';
import { pickTemplate, resolveBackground } from '../utils/schedule-background.js';

let account = 1000;
const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
const planned = [{ id: 'a', title: 'Chess with viewers', start_time: inDays(1), end_time: inDays(1.1), category: { id: '1', name: 'Chess' } }, { id: 'b', title: 'Off', start_time: inDays(2), end_time: inDays(2.1), canceled_until: inDays(2.1) }];
function sync(more = {}, segments = planned) {
    const row = { id: 5, guild_id: GUILD, streamer_id: 3, username: 'pixelpal', platform_user_id: String(++account), profile_image_url: null, discord_channel_id: NEWS, mention_role_id: null, custom_message: null,
        is_enabled: 1, weekly_refresh: 0, last_weekly_refresh: null, sync_interval_minutes: 360, layout: 'month', view_mode: 'monthly', background_mode: 'default', schedule_source: 'twitch', ...more };
    if (segments) remember(`schedule:${row.platform_user_id}`, async () => ({ answered: true, segments, more: false }));
    else remember(`schedule:${row.platform_user_id}`, async () => null);
    return previewWorld({ rows: [[/FROM twitch_schedule_sync_config tss/, [row]], [/FROM schedule_templates/, []]] });
}

test('the post has the picture, the streams and the line above it, as the form stands', async () => {
    const w = sync();
    const shown = await w.show('twitch-schedule', { id: 5, form: { layout: 'month', view_mode: 'weekly', accent_color: '#ff0000', mentionRoleId: ROLE, customMessage: 'This week' } });
    const [m] = shown.messages;
    assert.equal(m.content, `<@&${ROLE}> This week`);
    assert.match(m.embeds[0].image.url, /^data:image\/webp;base64,/);
    assert.deepEqual(m.embeds[0].fields.map((f) => f.name), ['Chess with viewers']);
    assert.equal(shown.note, 'Made from what pixelpal has planned.');
    assert.equal(shown.line.text, 'Next post: when pixelpal changes the schedule on Twitch, looked at every 6 hours.');
    assert.deepEqual(w.wrote, []);
});

test('nothing planned gives an example that says so; a weekly post says when', async () => {
    const shown = await sync({ weekly_refresh: 1, last_weekly_refresh: new Date(Date.now() - 6.5 * 86_400_000) }, []).show('twitch-schedule', { id: 5 });
    assert.equal(shown.note, 'Example: pixelpal has nothing planned, so these three streams are made up.');
    assert.equal(shown.messages[0].embeds[0].fields.length, 3);
    assert.match(shown.line.text, /^Next post: (today|tomorrow) \d\d:\d\d, your server's time, and the post is changed when pixelpal changes the schedule on Twitch\.$/);
    assert.match((await sync({}, null).show('twitch-schedule', { id: 5 })).note, /Twitch did not answer just now/);
    assert.equal((await sync({ is_enabled: 0, paused_reason: 'channel_deleted' }).line('twitch-schedule', { id: 5 })).text, 'Nothing comes yet: its channel was deleted, choose another one and switch it on.');
});

test('looking makes no artwork and does not turn the examples further', async () => {
    const shown = await sync({ layout: 'rows', background_mode: 'prompt', background_prompt: 'a forest', background_cache_url: null }).show('twitch-schedule', { id: 5 });
    assert.match(shown.note, /The artwork behind it is made when the schedule is posted\.$/);
    assert.match(shown.messages[0].embeds[0].image.url, /^data:/, 'the picture is there, on the plain backdrop');
    const wrote = [];
    const db = { execute: async (sql) => (/^SELECT/.test(sql.trim()) ? [[{ id: 1, mode: 'style', source_url: 'https://example.com/1.png' }, { id: 2, mode: 'style', source_url: 'https://example.com/2.png' }]] : (wrote.push(sql), [{}])) };
    const cfg = { guild_id: GUILD, background_mode: 'style', background_rotation: 'shuffle', template_bag: '[2,1]' };
    assert.equal((await pickTemplate({ ...cfg, forShow: true }, db)).id, 2);
    assert.deepEqual([await resolveBackground({ ...cfg, forShow: true }, db), wrote], [{ buffer: null, mode: 'default', cacheUrl: null, unmade: true }, []]);
    assert.equal((await pickTemplate(cfg, db)).id, 2);
    assert.equal(wrote.length, 1, 'the real post does turn it further');
});

test('a test goes out as the real post does: by hand-built request, silent and without a ping', async (t) => {
    const w = sync();
    w.client.token = 'made-up';
    const real = globalThis.fetch;
    t.after(() => { globalThis.fetch = real; });
    const requests = [];
    globalThis.fetch = async (url, init) => { requests.push({ url, payload: JSON.parse(init.body.get('payload_json')), files: init.body.has('files[0]') }); return { ok: true, json: async () => ({ id: '777' }) }; };
    const done = await w.test('twitch-schedule', { id: 5, form: { mentionRoleId: ROLE } });
    assert.equal(done.url, `https://discord.com/channels/${GUILD}/${NEWS}/777`);
    const [{ url, payload, files }] = requests;
    assert.match(url, new RegExp(`/channels/${NEWS}/messages$`));
    assert.deepEqual([payload.allowed_mentions, payload.flags, files], [{ parse: [] }, 4096, true]);
    assert.match(payload.content, /This is a test from the dashboard/);
    assert.equal(payload.embeds[0].image.url, 'attachment://pixelpal-schedule.png');
});

const holiday = (row, options = {}) => previewWorld({ rows: [[/FROM holiday_countdowns WHERE guild_id/, row ? [row] : []]], ...options });

test('a holiday: the post on the day with the name, emoji and role of the form, and when it goes out', async () => {
    const w = holiday(null);
    const form = { enabled: true, label: 'Halloween <party>', emoji: '🎃', day: true, channel_id: NEWS, role_id: ROLE };
    const shown = await w.show('holiday', { id: 'halloween', form });
    assert.equal(shown.messages[0].content, `<@&${ROLE}> 🎃 **Today is Halloween <party>!**`);
    assert.match(shown.line.text, /^Next post: \w+ 31 October, 09:00, your server's time\.$|^Next post: (today|tomorrow|\w+) 09:00, your server's time\.$/);
    assert.match(shown.note, /^Made from the next date, \w+, Oct 31, \d{4}\.$/);
    await w.test('holiday', { id: 'halloween', form });
    assert.deepEqual([w.sent[0].to, w.sent[0].allowedMentions, w.wrote], [NEWS, { parse: [] }, []]);
    assert.equal((await w.line('holiday', { id: 'halloween' })).text, 'Nothing comes yet: switch on "Post on the day" and choose a channel.');
    assert.equal((await holiday({ enabled: 0, announce_on_day: 1, announce_channel_id: NEWS }).line('holiday', { id: 'halloween' })).text, 'Nothing comes yet: switch the holiday on.');
    await assert.rejects(w.show('holiday', { id: 'no-such-day' }), { status: 404 });
});

test('a holiday: the countdown before it is pinned, with the server\'s name for it', async () => {
    const w = holiday({ enabled: 1, label_override: 'Spooky night', announce_on_day: 1, announce_channel_id: NEWS });
    assert.match((await w.line('holiday-countdown', { id: 'halloween' })).text, /choose a channel/, 'the channel of the post on the day is not its channel');
    const shown = await w.show('holiday-countdown', { id: 'halloween', form: { pin_channel_id: NEWS } });
    assert.match(shown.messages[0].embeds[0].title, /Spooky night/);
    assert.equal(shown.line.text, 'Next: when you pin it; after that the bot keeps the days up to date.');
});

const event = { event_id: '100000000000000777', event_name: 'Quiz night', description: 'Bring a friend', scheduled_start: new Date(Date.now() + 5 * 3_600_000), channel_id: NEWS, location: null };
const events = (rows, config = {}) => previewWorld({ rows: [[/FROM guild_feature_config/, [{ config: JSON.stringify(config) }]], [/FROM scheduled_events_config .*scheduled_start > NOW\(\)/, rows.filter((r) => r.scheduled_start > new Date())], [/FROM scheduled_events_config/, rows]] });

test('an event: the post when it starts, with the next event of the server and when that is', async () => {
    const w = events([event], { announce_enabled: true, announce_channel_id: NEWS });
    const shown = await w.show('event-start', { form: { announce_enabled: true, announce_channel_id: NEWS, announce_role_id: ROLE } });
    assert.equal(shown.messages[0].content, `<@&${ROLE}>`);
    assert.match(shown.messages[0].embeds[0].title, /Quiz night is starting now!/);
    assert.match(shown.line.text, /^Next post: (today|tomorrow) \d\d:\d\d, your server's time, when Quiz night starts\.$/);
    assert.match(shown.note, /^Made from your next event, Quiz night, /);
    assert.equal((await w.line('event-start', { form: { announce_enabled: false } })).text, 'Nothing comes yet: switch on "Post in a channel when an event starts".');
    assert.match((await events([]).show('event-start')).note, /^Example: this server has had no event yet/);
});

test('an event: the reminder goes to whoever asks for the test, with its buttons off', async () => {
    const w = events([event], { dm_reminders_enabled: true, reminder_minutes: 60 });
    assert.match((await w.line('event-reminder')).text, /^Next reminder: (today|tomorrow) \d\d:\d\d, your server's time, before Quiz night, to everybody who marked it as Interested\.$/);
    await w.test('event-reminder');
    assert.equal(w.sent[0].to, `dm:${ADMIN}`);
    assert.deepEqual(w.sent[0].components[0].components.map((c) => !!c.disabled), [false, true]);
    assert.deepEqual(w.wrote, []);
});

test('a holiday switched on after its hour waits for next year; one that was on already comes in a moment', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 9, 31, 12) });   // Halloween, 13:00 in Berlin
    const form = { enabled: true, day: true, channel_id: NEWS };
    const line = async (row) => (await holiday(row).line('holiday', { id: 'halloween', form })).text;
    assert.equal(await line(null), "Next post: Sunday 31 October, 09:00, your server's time.");
    assert.equal(await line({ enabled: 1, announce_on_day: 0, announce_channel_id: NEWS }), "Next post: Sunday 31 October, 09:00, your server's time.");
    const on = { enabled: 1, announce_on_day: 1, announce_channel_id: NEWS, last_announced_year: null };
    assert.equal(await line(on), 'Next post: within 15 minutes.');
    assert.equal(await line({ ...on, last_announced_year: 2026 }), "Next post: Sunday 31 October, 09:00, your server's time.");
    t.mock.timers.setTime(Date.UTC(2026, 9, 31, 7));
    assert.equal(await line(null), "Next post: today 09:00, your server's time.");
});

const GONE = '100000000000000051', LEFT = '100000000000000052';
const birthdays = (rows, { config = { announcement_channel_id: NEWS, enabled: 1, cards_enabled: 0 }, cards = [], timezone } = {}) => previewWorld({ timezone,
    rows: [[/FROM birthday_config/, config ? [config] : []], [/FROM user_birthdays/, rows], [/FROM birthday_cards c/, cards]] });

test('a birthday: the announcement for the member who is next, with the text and the age, and the day it comes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 23, 30) });   // already the 30th in Berlin
    const rows = [{ user_id: ADMIN, month: 1, day: 2, year: 1999, last_announced: '2026-01-02' }, { user_id: GONE, month: 12, day: 31, year: null, last_announced: null }, { user_id: LEFT, month: 1, day: 2, year: null, last_announced: null }];
    const w = birthdays(rows);
    const shown = await w.show('birthday', { form: { message_template: 'Cake for {user}' } });
    assert.deepEqual([shown.messages.length, shown.messages[0].content, shown.messages[0].embeds[0].title], [1, `<@${ADMIN}>`, 'Happy Birthday ada!'], 'somebody who left is passed over');
    assert.equal(shown.messages[0].embeds[0].description, `Cake for <@${ADMIN}>\n🎂 Turning **28** today!`);
    assert.equal(shown.line.text, "Next post: on 2 January 2027 at 00:00, your server's time, for ada and 1 more.");
    assert.equal(shown.note, 'Made from the next birthday, 2 January 2027. A test is about you, not about a member.');
    assert.match((await birthdays(rows, { timezone: null }).line('birthday')).text, /00:00, New York time, because your server has no time zone yet, for ada/);
    const today = [{ user_id: ADMIN, month: 12, day: 30, year: null, last_announced: null }];
    assert.equal((await birthdays(today).line('birthday')).text, 'Next post: within 15 minutes, for ada.');
    assert.match((await birthdays([{ ...today[0], last_announced: '2026-12-30' }]).line('birthday')).text, /^Next post: on 30 December 2027 at 00:00/);
});

test('a birthday: a test is about whoever asks for it; the card is shown but not posted with it', async () => {
    const w = birthdays([{ user_id: GONE, month: 1, day: 2, year: 1999, last_announced: null }], { config: { announcement_channel_id: NEWS, enabled: 1, cards_enabled: 1, message_template: '{user} is {age}' } });
    const shown = await w.show('birthday');
    assert.equal(shown.messages.length, 2);
    assert.match(shown.messages[1].embeds[0].title, /Birthday Card Has Arrived/);
    assert.match(shown.note, /^Example: nobody has saved a birthday yet, so it is yours, and the age is made up\. The card comes under it/);
    await w.test('birthday');
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0].content, new RegExp(`This is a test from the dashboard[^]*<@${ADMIN}>$`));
    assert.deepEqual([w.sent[0].allowedMentions, w.wrote], [{ parse: [] }, []]);
    assert.equal((await birthdays([], { config: null }).line('birthday')).text, 'Nothing comes yet: switch birthday announcements on, a member saves a birthday, or you add one above and choose a channel.');
});

test('a birthday card: the post that asks for signatures, in its own channel, two weeks before', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const config = { announcement_channel_id: NEWS, card_channel_id: HIDDEN, enabled: 1, cards_enabled: 1 };
    const rows = [{ user_id: ADMIN, month: 2, day: 1, year: null, last_announced: null }];
    const w = birthdays(rows, { config });
    const shown = await w.show('birthday-card');
    assert.match(shown.messages[0].embeds[0].description, /^\*\*ada\*\*'s birthday is in 14 days!/);
    assert.deepEqual(shown.messages[0].buttons.map((b) => b.label), ['Sign the Card!']);
    assert.match((await birthdays(rows, { config: { ...config, card_channel_id: NEWS } }).line('birthday-card')).text, /^Next post: on 18 January 2027 at 00:00, your server's time, for the card of ada\.$/);
    assert.match(shown.line.text, /the bot cannot see the channel/, 'its own channel is looked at, not the one of the announcement');
    const soon = [{ ...rows[0], month: 1, day: 5 }];
    assert.equal((await birthdays(soon, { config: { ...config, card_channel_id: null } }).line('birthday-card')).text, 'Next post: within 15 minutes, for the card of ada.');
    assert.equal((await birthdays(soon, { config: { ...config, card_channel_id: null }, cards: [{ user_id: ADMIN, signed: 2 }] }).line('birthday-card')).text, 'Next post: 14 days before the next birthday that has no card yet.');
    assert.equal((await birthdays(rows, { config: { ...config, card_channel_id: null, cards_enabled: 0 } }).line('birthday-card')).text, 'Nothing comes yet: switch birthday cards on.');
});

const scheduled = (row = null) => previewWorld({ rows: [[/FROM scheduled_announcements/, ([id]) => (row && Number(id) === row.id ? [row] : [])]] });
const plan = { name: '', channel_id: NEWS, ping_role_id: ROLE, message_content: 'Read the <#100000000000000011> rules', embed: null, poll: null, schedule: { mode: 'days', days: [1], time: '09:00' }, end_date: '', max_runs: '', enabled: true };

test('a scheduled message: what the editor holds, with the ping, and the next time of its schedule', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });   // a Tuesday
    const w = scheduled();
    const shown = await w.show('scheduled-message', { form: { ...plan, embed: { title: 'Rules', color: '#ff0000' } } });
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].title, shown.messages[0].embeds[0].color], [`<@&${ROLE}> Read the <#${NEWS}> rules`, 'Rules', 0xff0000]);
    assert.equal(shown.line.text, "Next post: Monday 09:00, your server's time.");
    const line = async (more) => (await w.line('scheduled-message', { form: { ...plan, ...more } })).text;
    assert.equal(await line({ channel_id: '' }), 'Nothing comes yet: choose a channel.');
    assert.equal(await line({ schedule: { mode: 'days', days: [], time: '09:00' } }), 'Nothing comes yet: pick at least one day.');
    assert.equal(await line({ enabled: false }), 'Nothing comes yet: switch it on.');
    assert.equal(await line({ schedule: { mode: 'once', once_date: '2026-12-01', once_time: '09:00' } }), 'Nothing comes yet: that date and time has already passed.');
    const empty = await w.show('scheduled-message', { form: { ...plan, ping_role_id: '', message_content: ' ' } });
    assert.deepEqual([empty.messages, empty.note], [[], 'Write a message, or add an embed or a poll, to see it here.']);
    await assert.rejects(w.test('scheduled-message', { form: { ...plan, ping_role_id: '', message_content: '' } }), /Write a message/);
});

test('a scheduled message: one that is saved keeps its time until the schedule is changed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const row = { id: 3, guild_id: GUILD, channel_id: NEWS, message_content: 'Hi', embed_data: null, poll_data: null, ping_role_id: null, schedule_type: 'interval', schedule_value: '1440', next_run: new Date(Date.UTC(2026, 11, 29, 15)), enabled: 1 };
    const w = scheduled(row);
    const every = (n) => ({ ...plan, ping_role_id: '', schedule: { mode: 'interval', interval_value: n, interval_unit: 'days' } });
    assert.equal((await w.line('scheduled-message', { id: 3, form: every(1) })).text, "Next post: today 16:00, your server's time.");
    assert.equal((await w.line('scheduled-message', { id: 3, form: every(2) })).text, "Next post: Thursday 13:00, your server's time.");
    assert.equal((await w.show('scheduled-message', { id: 3 })).messages[0].content, 'Hi', 'without a form it is what is saved');
    assert.equal((await w.line('scheduled-message', { id: 3 })).text, "Next post: today 16:00, your server's time.");
    await assert.rejects(w.show('scheduled-message', { id: 4 }), { status: 404 });
});

test('a scheduled poll: drawn with its answers; a test posts it without the ping and counts nothing', async () => {
    const w = scheduled();
    const form = { ...plan, message_content: '', poll: { question: 'What on Friday?', answers: ['Film', 'Games'], hours: '48', multi: true } };
    const shown = await w.show('scheduled-message', { form });
    assert.deepEqual(shown.messages[0].poll, { question: 'What on Friday?', hours: 48, multi: true, answers: [{ text: 'Film', emoji: null }, { text: 'Games', emoji: null }] });
    assert.equal(shown.note, 'People can vote in a test poll too. Delete it when you have seen it.');
    assert.equal((await w.show('scheduled-message', { form: { ...form, poll: { question: 'What?', answers: ['Film'] } } })).note, 'A poll needs at least two answers.');
    await w.test('scheduled-message', { form });
    assert.deepEqual([w.sent[0].poll.question, w.sent[0].allowedMentions, w.wrote], [{ text: 'What on Friday?' }, { parse: [] }, []]);
});

test('a channel reminder: what is written, who is mentioned, and when it comes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const w = previewWorld({});
    const form = { message: 'Team meeting', when: '2h', repeat: '604800', channel_id: NEWS };
    const shown = await w.show('reminder', { form });
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].description, shown.note], [`<@${ADMIN}>`, 'Team meeting', null]);
    assert.equal(shown.line.text, "Next post: today 15:00, your server's time, if you save it now, and then every week.");
    assert.equal((await w.line('reminder', { form: { channel_id: NEWS, when: 'soon' } })).text, 'Nothing comes yet: write the message and say when, for example 2h.');
    assert.equal((await w.show('reminder', { form: { channel_id: NEWS } })).note, 'Example: the text is made up until you write one.');
    await w.test('reminder', { form });
    assert.deepEqual([w.sent[0].allowedMentions, w.wrote], [{ parse: [] }, []]);
    assert.deepEqual(['30m', '2 hours', '1 w', '400d', '5s', ''].map(delayOf), [1_800_000, 7_200_000, 604_800_000, 0, 0, 0]);
});

const bumps = (row) => previewWorld({ rows: [[/FROM bump_reminders/, row ? [row] : []]] });

test('the bump reminder: its text and its role, and when it is due, quiet hours included', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 20) });   // 21:00 in Berlin
    const form = { bump_enabled: true, bump_channel_id: NEWS, bump_role_id: ROLE, bump_message: '', bump_wait: '120', bump_quiet_from: '', bump_quiet_to: '' };
    const shown = await bumps(null).show('bump-reminder', { form });
    assert.match(shown.messages[0].content, new RegExp(`^<@&${ROLE}> The server can be bumped on DISBOARD again`));
    assert.equal(shown.line.text, 'Next reminder: 2 hours after somebody bumps the server on DISBOARD.');
    assert.equal((await bumps(null).line('bump-reminder', { form: { ...form, bump_channel_id: '' } })).text, 'Next reminder: 2 hours after somebody bumps the server on DISBOARD.', 'without a channel it goes where the bump was');
    assert.equal((await bumps(null).line('bump-reminder')).text, 'Nothing comes yet: switch it on.');
    const row = { enabled: 1, wait_minutes: 120, channel_id: NEWS, role_id: null, message: 'Bump', last_bump_at: new Date(Date.UTC(2026, 11, 29, 19)), remind_at: new Date(Date.UTC(2026, 11, 29, 21)), quiet_from: null, quiet_to: null };
    assert.equal((await bumps(row).line('bump-reminder')).text, "Next reminder: today 22:00, your server's time.");
    assert.equal((await bumps(row).line('bump-reminder', { form: { bump_wait: 30 } })).text, 'Next reminder: within a minute.', 'a new wait counts from the last bump');
    assert.equal((await bumps({ ...row, quiet_from: '21:30', quiet_to: '08:00' }).line('bump-reminder')).text, 'Next reminder: when the quiet hours end, at 08:00.');
    const w = bumps({ ...row, channel_id: null });
    await assert.rejects(w.test('bump-reminder'), /Choose a channel/);
    await bumps({ ...row, channel_id: null, last_bump_channel_id: NEWS }).test('bump-reminder');
});

const cards = (row = null, answers = []) => previewWorld({ rows: [[/FROM steam_game_nights/, ([id]) => (row && Number(id) === row.id ? [row] : [])], [/FROM steam_game_night_rsvps/, answers]] });

test('an event sign-up: the card before it is posted, the reminder under it, and what comes by itself after that', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const form = { title: 'Film evening', start: '2026-12-31 20:00', timezone: 'Europe/Berlin', channel_id: NEWS, note: 'Bring snacks', image_url: '', seats: '12', remind_minutes: '60', repeat: 'weekly:1', ping_role_id: ROLE };
    const w = cards();
    const shown = await w.show('event-card', { form });
    assert.equal(shown.messages.length, 2);
    assert.deepEqual([shown.messages[0].content, shown.messages[0].embeds[0].title, shown.messages[0].embeds[0].description], [`<@&${ROLE}>`, 'Film evening', 'Bring snacks']);
    assert.match(words(shown), /In \(0 of 12\)/);
    assert.deepEqual(shown.messages[0].buttons.map((b) => b.label), ["I'm in", 'Maybe', "Can't come", 'Add to calendar']);
    assert.equal(shown.messages[1].content, `<@${ADMIN}>\n**Film evening** starts <t:${Date.UTC(2026, 11, 29, 13) / 1000}:R>.`, 'an hour before, whenever that is');
    assert.equal(shown.line.text, `Next post: when you choose "Post event", then the reminder Thursday 19:00, your server's time, and the card for the next time, an hour after the start.`);
    await w.test('event-card', { form });
    assert.deepEqual([w.sent.length, w.sent[0].components[0].components.every((c) => c.disabled), w.wrote], [1, true, []]);
    const empty = await w.show('event-card', { form: { channel_id: NEWS } });
    assert.equal(empty.note, 'Example: the title and the start are made up until you fill them in.');
    assert.equal(empty.line.text, 'Nothing comes yet: an event needs a title.');
    assert.equal((await w.show('event-card', { form: { ...form, seats: '0' } })).note, 'The number of seats has to be between 1 and 9999. Leave it empty for no limit.');
});

test('an event sign-up that is posted: with everybody who answered', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const starts = new Date(Date.UTC(2026, 11, 31, 19));
    const row = { id: 6, guild_id: GUILD, host_id: ADMIN, channel_id: NEWS, title: 'Film evening', note: null, image_url: null, seats: null, starts_at: starts, remind_minutes: null, repeat_rule: null, ping_role_id: null, message_id: '9', closed_at: null, cancelled: 0 };
    const w = cards(row, [{ id: ADMIN, status: 'in', waited: 0 }]);
    const form = { title: 'Film evening', start: `<t:${starts.getTime() / 1000}>`, timezone: 'UTC', channel_id: NEWS };
    const shown = await w.show('event-card', { id: 6, form });
    assert.match(words(shown), /In \(1\)/);
    assert.equal(shown.line.text, 'Next post: none by itself. Saving changes the card.');
    await assert.rejects(w.show('event-card', { id: 7, form }), { status: 404 });
});

test('a date poll: the card before it is posted, and what the host reads when voting closes', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });
    const form = { title: 'Film evening', dates: '2027-01-02 20:00\n2027-01-03 20:00', closes: '', timezone: 'Europe/Berlin', channel_id: NEWS, note: 'Bring snacks', ping_role_id: ROLE };
    const w = previewWorld();
    const shown = await w.show('event-dates', { form });
    assert.deepEqual([shown.messages.length, shown.messages[0].content, shown.messages[0].embeds[0].title], [2, `<@&${ROLE}>`, 'Film evening']);
    assert.match(shown.messages[0].embeds[0].description, /^Bring snacks\n\nMark every date/);
    assert.match(shown.messages[1].content, /^<@\d+>\nVoting for \*\*Film evening\*\* is closed\. The best date is <t:\d+:F>: 1 of 1 who voted can make it/);
    assert.equal(shown.line.text, `Next post: when you choose "Post poll", then the best dates for the host when voting closes, Saturday 19:00, your server's time.`);
    await w.test('event-dates', { form });
    assert.deepEqual([w.sent.length, w.sent[0].components.flatMap((r) => r.components).every((c) => c.disabled), w.wrote], [1, true, []]);
    const empty = await w.show('event-dates', { form: { channel_id: NEWS } });
    assert.equal(empty.line.text, 'Nothing comes yet: a poll needs a title.');
    assert.match(empty.note, /^Example: the title, the dates and the vote in the second message are made up\./);
    assert.equal((await w.show('event-dates', { form: { ...form, dates: 'friday' } })).note, 'Date 1 cannot be read. Write it as 2027-01-15 20:00 (year-month-day hour:minute).');
});

test('the weekly recap: the last seven days of the server, when the next one comes with the day of the form, and no AI for a look', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 29, 12) });   // a Tuesday
    const recap = (messages) => previewWorld({ rows: [[/FROM weekly_recap_config/, [{ enabled: 1, channel_id: NEWS, day_of_week: 1, hour: 9, last_posted_at: null }]], [/COUNT\(DISTINCT user_id\) AS active_members/, [{ messages, active_members: 4 }]],
        [/GROUP BY user_id/, messages ? [{ user_id: ADMIN, c: 40 }] : []], [/GROUP BY channel_id/, messages ? [{ channel_id: NEWS, c: 40 }] : []], [/FROM (message_stats|member_join_history|infractions|stream_uptime)/, [{}]]] });
    const w = recap(70);
    const shown = await w.show('weekly-recap', { form: { enabled: '1', channel_id: NEWS, day_of_week: '5', hour: '18' } });
    assert.match(words(shown), /70 total/);
    assert.deepEqual(shown.messages[0].names, { channels: { [NEWS]: 'news' }, roles: {}, users: { [ADMIN]: 'ada' } });
    assert.equal(shown.line.text, "Next post: Friday 18:00, your server's time.");
    assert.equal(shown.note, 'Made from the last seven days. The weekly post can end with a sentence about the week.');
    assert.equal((await w.line('weekly-recap')).text, "Next post: Monday 09:00, your server's time.");
    assert.equal((await w.line('weekly-recap', { form: { enabled: '0' } })).text, 'Nothing comes yet: switch the recap on.');
    await w.test('weekly-recap');
    assert.deepEqual([w.sent[0].to, w.sent[0].allowedMentions, w.wrote], [NEWS, { parse: [] }, []]);
    t.mock.timers.setTime(Date.UTC(2026, 11, 29, 13));   // what was read is kept for two minutes
    assert.match((await recap(0).show('weekly-recap')).note, /^There is nothing to report for the last seven days/);
});
