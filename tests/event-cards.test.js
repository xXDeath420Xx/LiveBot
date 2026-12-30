import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';

/*
 * Event sign-ups: the game night card for any event, with seats, a waiting list, a reminder and repeats. The two tables are kept in
 * memory with what their queries do; a server with two channels stands in for Discord. Game nights have to look and work as before.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const E = await import('../core/event-cards.js');
const { savePicture, PICTURE_MAX } = await import('../core/event-card-picture.js');
const { serverImageName, REF_COLUMNS } = await import('../core/server-image-uploads.js');
const { handleSteamLibraryButton } = await import('../interactions/buttons/steam_library.js');
const { collectNeeds } = await import('../core/perm-drift.js');
const { sweepGuard } = await import('../jobs/retention-sweeper.js');
const { default: api } = await import('../dashboard/routes/api/features/event-cards.js');
const { default: schedule } = await import('../commands/community/schedule.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { up } = await import('../migrations/665_event_cards.js');
const real = { execute: pool.execute, query: pool.query };
test.afterEach(() => { Object.assign(pool, real); delete globalThis.botManager; });
test.after(() => pool.end().catch(() => {}));

const G = '200000000000000001', CH = '400000000000000001', OTHER = '400000000000000002', ROLE = '500000000000000001', ADMIN = '300000000000000009', HELPER = '300000000000000008';
const [ANA, BEN, CLEO, DAN] = [1, 2, 3, 4].map((n) => `30000000000000000${n}`);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const now = Date.UTC(2026, 11, 29, 12);
const no = (code, message = 'Discord said no') => Object.assign(new Error(message), { code });
const discordTime = (at, style) => `<t:${at / 1000}:${style}>`;

function world() {
    const w = { nights: [], answers: [], posts: [], refuse: null, tick: 0, slowDiscord: null };
    const card = (id) => w.nights.find((n) => n.id === id);
    const answer = (night, user) => w.answers.find((a) => a.night_id === night && a.discord_user_id === user);
    const open = (n) => n && n.title !== null && n.closed_at === null;
    const change = (rows, values) => { for (const r of rows) Object.assign(r, values); return [{ affectedRows: rows.length }]; };
    const inOrder = (list) => [...list].sort((a, b) => a.updated_at - b.updated_at).map((a) => ({ ...a, id: a.discord_user_id }));
    w.db = { execute: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (p.includes(undefined)) throw new Error(`undefined in ${s}`);
        assert.equal((s.match(/\?/g) ?? []).length, p.length, s);
        if (w.old && /title|closed_at|waited/.test(s)) throw no('ER_BAD_FIELD_ERROR');
        if (/^INSERT IGNORE INTO steam_game_nights/.test(s)) {
            const [guild_id, channel_id, host_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, prev_id, tried_at] = p;
            if (prev_id && w.nights.some((n) => n.prev_id === prev_id)) return [{ affectedRows: 0, insertId: 0 }];
            const id = w.nights.length + 1;
            w.nights.push({ id, guild_id, channel_id, message_id: null, host_id, app_id: null, when_text: null, starts_at, note, title, image_url, seats, remind_minutes, reminded_at, ping_role_id, repeat_rule, prev_id, closed_at: null, cancelled: 0, tried_at, problem: null });
            return [{ affectedRows: 1, insertId: id }];
        }
        if (/^INSERT INTO steam_game_night_rsvps/.test(s)) {
            const had = answer(p[0], p[1]); w.tick++;
            if (!had) w.answers.push({ night_id: p[0], discord_user_id: p[1], status: p[2], waited: 0, updated_at: w.tick });
            else if (had.status !== p[2]) { if (/waited = IF/.test(s)) had.waited = 0; had.status = p[2]; had.updated_at = w.tick; }
            return [{ affectedRows: 1 }];
        }
        if (/SELECT n\.\* FROM steam_game_night_rsvps r JOIN/.test(s)) return [w.nights.filter((n) => open(n) && n.guild_id === p[1] && answer(n.id, p[0])).map((n) => ({ ...n }))];
        if (/^SELECT night_id, .* WHERE night_id IN \(\?\)/.test(s)) return [inOrder(w.answers.filter((a) => p[0].includes(a.night_id)))];
        if (/FROM steam_game_night_rsvps WHERE night_id = \?/.test(s) && /^SELECT/.test(s)) return [inOrder(w.answers.filter((a) => a.night_id === p[0]))];
        if (/SET waited = \?, updated_at = updated_at/.test(s)) return change([answer(p[1], p[2])].filter((a) => a?.waited === p[3]), { waited: p[0] });
        if (/^DELETE FROM steam_game_night_rsvps/.test(s)) { w.answers = w.answers.filter((a) => a !== answer(p[0], p[1])); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM steam_game_nights WHERE id = \? AND message_id IS NULL/.test(s)) { w.nights = w.nights.filter((n) => n.id !== p[0] || n.message_id); return [{ affectedRows: 1 }]; }
        if (/^SELECT \* FROM steam_game_nights WHERE id = \? AND guild_id = \?/.test(s)) return [w.nights.filter((n) => open(n) && n.id === p[0] && n.guild_id === p[1]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE id = \?/.test(s)) return [w.nights.filter((n) => n.id === p[0]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE guild_id = \?/.test(s)) return [w.nights.filter((n) => open(n) && n.guild_id === p[0]).map((n) => ({ ...n }))];
        if (/^SELECT \* FROM steam_game_nights WHERE closed_at IS NULL AND title IS NOT NULL/.test(s)) {
            return [w.nights.filter((n) => open(n) && (n.starts_at <= p[0] || (!n.message_id && (!n.tried_at || n.tried_at <= p[1]))
                || (!n.reminded_at && n.remind_minutes && n.starts_at > p[2] && n.starts_at - n.remind_minutes * MIN <= p[3]))).map((n) => ({ ...n }))];
        }
        if (/SET message_id = \?, problem = \?, tried_at = \?/.test(s)) return change([card(p[3])], { message_id: p[0], problem: p[1], tried_at: p[2] });
        if (/SET channel_id = \?, title = \?/.test(s)) {
            const [channel_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, id] = p;
            return change([card(id)].filter(open), { channel_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, problem: null });
        }
        if (/SET channel_id = \?, message_id = \?, problem = NULL/.test(s)) return change([card(p[2])], { channel_id: p[0], message_id: p[1], problem: null });
        if (/SET reminded_at = NULL WHERE id = \?/.test(s)) return change([card(p[0])], { reminded_at: null });
        if (/SET reminded_at = \?, problem = \? WHERE id = \? AND reminded_at IS NULL/.test(s)) return change([card(p[2])].filter((n) => !n.reminded_at), { reminded_at: p[0], problem: p[1] });
        if (/SET problem = \? WHERE id = \?/.test(s)) return change([card(p[1])], { problem: p[0] });
        if (/SET closed_at = \?/.test(s)) return change([card(p[1])].filter(open), { closed_at: p[0], ...(/cancelled = 1/.test(s) ? { cancelled: 1 } : {}) });
        if (/^SELECT/.test(s)) return [[]];
        throw new Error('unexpected SQL: ' + s);
    } };
    w.db.query = w.db.execute;
    const channel = (id, name) => ({
        id, name, isTextBased: () => true, permissionsFor: () => ({ has: () => !w.readOnly?.includes(id) }),
        send: async (m) => { await w.meanwhile?.(); if (w.refuse || w.refuseIn === id) throw no(w.refuse || 50013); const post = { id: String(900000000000000000n + BigInt(w.posts.length + 1)), in: id, ...m }; w.posts.push(post); return post; },
        messages: {
            fetch: async ({ message }) => { if (w.slowDiscord) throw no(w.slowDiscord); if (!w.posts.some((m) => m.id === message && !m.deleted)) throw no(10008); return {}; },
            edit: async (mid, m) => { const post = w.posts.find((x) => x.id === mid && !x.deleted); if (!post) throw no(10008); Object.assign(post, m, { edits: (post.edits ?? 0) + 1 }); },
            delete: async (mid) => { w.posts.find((x) => x.id === mid).deleted = true; },
        },
    });
    const cache = new Map([[CH, channel(CH, 'events')], [OTHER, channel(OTHER, 'general')]]);
    const people = { [ANA]: 'Ana', [BEN]: 'Ben', [CLEO]: 'Cleo', [DAN]: 'Dan', [ADMIN]: 'Ada' };
    // HELPER may manage the server, but not mention every role
    const helper = { id: HELPER, permissions: { has: (bit) => bit !== 8n && bit !== 1n << 17n }, roles: { highest: { position: 5 } } };
    w.guild = {
        id: G, name: 'Test server', ownerId: ADMIN, client: null, roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Raiders', mentionable: false }]]) },
        channels: { cache, fetch: async (id) => { if (!cache.has(id)) throw no(10003); return cache.get(id); } },
        members: { cache: new Map(Object.entries(people).map(([id, displayName]) => [id, { id, displayName, user: { id, username: displayName.toLowerCase() } }])), me: { permissions: { has: () => true } }, fetch: async (id) => (id === HELPER ? helper : w.guild.members.cache.get(id)) },
    };
    w.create = (input = {}, userId = ADMIN, at = now) => E.createEvent({ guild: w.guild, userId, input: { title: 'Raid night', start: '2027-01-15 20:00', timezone: 'Europe/Berlin', channel_id: CH, ...input }, db: w.db, now: at });
    w.edit = (id, input, { userId = ADMIN, at = now, tellThem = false } = {}) => { const n = card(id); return E.editEvent({ guild: w.guild, userId, id, tellThem, db: w.db, now: at, input: { ...n, start: `<t:${n.starts_at / 1000}>`, timezone: 'UTC', repeat: E.repeatOf(n.repeat_rule), ...input } }); };
    w.run = (at, botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, w.guild]]) } }) }) => E.runEventCards({ db: w.db, now: at, botManager });
    /** Somebody presses a button. Returns what only they see. */
    w.press = async (userId, status, id = 1) => {
        const night = { ...card(id) }; const said = [];
        const post = w.posts.find((m) => m.id === night.message_id);
        await E.answerEvent({ guild: w.guild, user: { id: userId }, deferUpdate: async () => {}, editReply: async (m) => { Object.assign(post, m); }, followUp: async (m) => { said.push(m.content); } }, night, status, { db: w.db });
        return said;
    };
    w.look = (n = 0) => { const e = w.posts[n].embeds[0].toJSON(); return { title: e.title, footer: e.footer?.text, ...Object.fromEntries(e.fields.map((f) => [f.name, f.value.replace(/\]\(https:\/\/discord\.com\/users\/\d+\)/g, '').replace(/\[/g, '')])), buttons: w.posts[n].components.flatMap((r) => r.toJSON().components.map((b) => b.label)) }; };
    return w;
}
const start = Date.UTC(2027, 0, 15, 19);   // 20:00 in Berlin

test('what somebody types: times in their own zone, whole numbers, a link that is one, and a sentence for the rest', () => {
    const ok = { title: ' Raid\n night ', start: '2027-01-15 20:00', timezone: 'Europe/Berlin', channel_id: CH };
    const { event } = E.cleanEvent({ ...ok, seats: '8', remind_minutes: '30', repeat: 'weekly:1', note: ' Bring potions\r\n' }, { now });
    assert.deepEqual([event.title, event.starts_at.getTime(), event.seats, event.remind_minutes, event.note], ['Raid night', start, 8, 30, 'Bring potions']);
    assert.deepEqual(JSON.parse(event.repeat_rule), { freq: 'weekly', interval: 1, tz: 'Europe/Berlin', anchor: '2027-01-15T20:00' });
    assert.equal(E.cleanEvent({ ...ok, timezone: 'nowhere' }, { now }).event.starts_at.getTime(), start + HOUR, 'without a zone: UTC');
    assert.equal(E.cleanEvent({ ...ok, start: `<t:${start / 1000}:F>` }, { now }).event.starts_at.getTime(), start);
    const relative = E.cleanEvent({ ...ok, start: 'in 2h 30m' }, { now: Date.now() }).event.starts_at - Date.now();
    assert.ok(Math.abs(relative - 150 * MIN) <= MIN);
    const refused = { title: [{ title: ' ' }, /needs a title/], long: [{ title: 'x'.repeat(201) }, /at most 200/], start: [{ start: 'friday' }, /2027-01-15 20:00/], past: [{ start: '2026-01-15 20:00' }, /in the past/], channel: [{ channel_id: '' }, /Choose a channel/],
        seats: [{ seats: '2.5' }, /between 1 and 9999/], none: [{ seats: '0' }, /empty for no limit/], reminder: [{ remind_minutes: '3' }, /between 5 and 10080/], repeat: [{ repeat: 'hourly:1' }, /how often it repeats/],
        image: [{ image_url: 'http://example.com/a.png' }, /start with https/], script: [{ image_url: 'javascript:alert(1)' }, /start with https/], note: [{ note: 'x'.repeat(1501) }, /at most 1500/] };
    for (const [what, [input, sentence]] of Object.entries(refused)) assert.match(E.cleanEvent({ ...ok, ...input }, { now }).error, sentence, what);
    assert.deepEqual([90, 30, 1440, 10080, 61].map(E.span), ['1 hour 30 minutes', '30 minutes', '1 day', '7 days', '1 hour 1 minute']);
});

test('the card: posted in the chosen channel, with the ping of the chosen role and nobody else', async () => {
    const w = world();
    const { row } = await w.create({ note: 'Bring potions', image_url: 'https://example.com/raid.png', seats: 2, remind_minutes: 30, repeat: 'weekly:1', ping_role_id: ROLE });
    assert.equal(row.message_id, w.posts[0].id);
    assert.deepEqual([w.posts[0].in, w.posts[0].content, w.posts[0].allowedMentions], [CH, `<@&${ROLE}>`, { parse: [], roles: [ROLE] }]);
    const embed = w.posts[0].embeds[0].toJSON();
    assert.deepEqual([embed.description, embed.image.url], ['Bring potions', 'https://example.com/raid.png']);
    assert.deepEqual(w.look(), { title: 'Raid night', footer: 'Everybody who is in is reminded here 30 minutes before the start.', When: `${discordTime(start, 'F')} (${discordTime(start, 'R')})`, Host: 'Ada',
        Repeats: 'Every week on Friday at 20:00 (Europe/Berlin)', 'In (0 of 2)': 'Nobody yet', buttons: ['I\'m in', 'Maybe', 'Can\'t come'] });
    assert.deepEqual(w.posts[0].components[0].toJSON().components.map((b) => b.custom_id), ['in', 'maybe', 'out'].map((s) => `stlib_rsvp:1:${s}`));

    const many = Array.from({ length: 400 }, (_, i) => ({ id: String(310000000000000000n + BigInt(i)), status: ['in', 'maybe', 'out'][i % 3], waited: 0 }));
    const { embedLength } = await import('discord.js');
    const crowd = await E.eventMessage({ ...row, title: 'x'.repeat(200), note: 'x'.repeat(1500), seats: 60 }, w.guild, { answers: many });
    assert.ok(embedLength(crowd.embeds[0].data) < 6000);
    assert.match(crowd.embeds[0].data.fields.find((f) => f.name === 'Maybe (133)').value, /> and \d+ more$/);
});

test('seats: first come, first served; the next in line is told once, and pressing again does not cost the place', async () => {
    const w = world();
    await w.create({ seats: 2 });
    assert.deepEqual(await w.press(ANA, 'in'), []);
    await w.press(BEN, 'in');
    assert.deepEqual(await w.press(CLEO, 'in'), ['All seats are taken (2). You are number 1 on the waiting list. If you get a seat, the bot mentions you here.']);
    assert.deepEqual(await w.press(DAN, 'in'), ['All seats are taken (2). You are number 2 on the waiting list. If you get a seat, the bot mentions you here.']);
    await w.press(CLEO, 'in');
    assert.deepEqual([w.look()['In (2 of 2)'], w.look()['Waiting list (2)'], w.look().buttons[0]], ['Ana, Ben', '1. Cleo, 2. Dan', 'Join the waiting list']);
    assert.equal(w.posts.length, 1, 'nobody is told while nothing changes');

    await w.press(ANA, 'out');
    assert.deepEqual([w.look()['In (2 of 2)'], w.look()['Waiting list (1)'], w.look()['Cannot come (1)']], ['Ben, Cleo', '1. Dan', 'Ana']);
    assert.deepEqual([w.posts[1].allowedMentions, w.posts[1].reply.messageReference], [{ parse: [], users: [CLEO], repliedUser: false }, w.posts[0].id]);
    assert.match(w.posts[1].content, new RegExp(`^<@${CLEO}>\nA seat is free, so you are in for \\*\\*Raid night\\*\\* `));

    assert.match((await w.press(ANA, 'in'))[0], /number 2 on the waiting list/, 'whoever comes back goes to the end of the line');
    await w.press(BEN, 'maybe');
    assert.deepEqual([w.posts.length, w.posts[2].allowedMentions.users], [3, [DAN]]);
    await w.press(DAN, 'maybe');
    assert.deepEqual(w.posts[3].allowedMentions.users, [ANA]);
    await w.press(ANA, 'out'); await w.press(ANA, 'in');
    assert.equal(w.posts.length, 4, 'taking a free seat oneself is no news');
});

test('somebody who leaves the server leaves the events too, and their seat goes to the next', async () => {
    const w = world();
    await w.create({ seats: 1 });
    await w.press(ANA, 'in'); await w.press(BEN, 'in');
    await E.dropMember(w.guild, ANA, { db: w.db });
    assert.equal(w.look()['In (1 of 1)'], 'Ben');
    assert.deepEqual(w.posts[1].allowedMentions.users, [BEN]);
    const old = world(); old.old = true;
    await E.dropMember(old.guild, ANA, { db: old.db });
});

test('the reminder: once, in time, to those who have a seat', async () => {
    const w = world();
    await w.create({ seats: 2, remind_minutes: 30 });
    for (const id of [ANA, BEN, CLEO]) await w.press(id, 'in');
    await w.press(DAN, 'maybe');
    await w.run(start - 31 * MIN);
    assert.equal(w.posts.length, 1);
    await w.run(start - 30 * MIN, { getClientForGuild: () => null });
    assert.equal(w.nights[0].reminded_at, null, 'its bot is not connected: the next minute tries again');
    await w.run(start - 29 * MIN); await w.run(start - 28 * MIN);
    assert.equal(w.posts.length, 2);
    assert.deepEqual([w.posts[1].content, w.posts[1].allowedMentions.users], [`<@${ANA}> <@${BEN}>\n**Raid night** starts ${discordTime(start, 'R')}.`, [ANA, BEN]]);

    const soon = world();
    assert.equal((await soon.create({ remind_minutes: 60, start: `<t:${(now + 40 * MIN) / 1000}>` })).late, true);
    await soon.press(ANA, 'in'); await soon.run(now + MIN);
    assert.equal(soon.posts.length, 1, 'an event that starts sooner than its reminder has none');

    const refused = world();
    await refused.create({ remind_minutes: 30 }); await refused.press(ANA, 'in');
    refused.refuse = 50013; await refused.run(start - 30 * MIN);
    assert.match(refused.nights[0].problem, /^The reminder was not posted\. The bot may not post in #events\. Allow it/);

    const crowd = world();
    await crowd.create({ remind_minutes: 30 });
    for (let i = 0; i < 130; i++) await crowd.press(String(320000000000000000n + BigInt(i)), 'in');
    await crowd.run(start - 30 * MIN);
    assert.deepEqual(crowd.posts.slice(1).map((m) => m.allowedMentions.users.length), [60, 60, 10]);
    assert.ok(crowd.posts.every((m) => (m.content ?? '').length <= 2000));
});

test('a card somebody deleted in Discord: no reminder, nothing after it, and it can be posted again with its answers', async () => {
    const w = world();
    await w.create({ remind_minutes: 30, repeat: 'daily:1' }); await w.press(ANA, 'in');
    assert.equal((await E.markDeleted(w.guild, await E.listEvents(G, { db: w.db })))[0].problem, null);
    w.posts[0].deleted = true;
    assert.match((await E.markDeleted(w.guild, await E.listEvents(G, { db: w.db })))[0].problem, /deleted in Discord/, 'the page says so at once');
    w.slowDiscord = 503;
    assert.equal((await E.markDeleted(w.guild, await E.listEvents(G, { db: w.db })))[0].problem, null, 'Discord did not say');
    w.slowDiscord = null;
    await w.run(start - 30 * MIN); await w.run(start - 29 * MIN);
    assert.equal(w.posts.length, 1);
    assert.match(w.nights[0].problem, /deleted in Discord/);
    const card = w.nights[0].message_id;
    w.refuse = 50013;
    assert.match((await E.repostEvent({ guild: w.guild, userId: ADMIN, id: 1, db: w.db, now: start - 40 * MIN })).error, /may not post/);
    assert.equal(w.nights[0].message_id, card, 'its old card stays its card');
    w.refuse = null;
    const again = await E.repostEvent({ guild: w.guild, userId: ADMIN, id: 1, db: w.db, now: start - 40 * MIN });
    assert.deepEqual([again.error, w.posts.length, w.look(1)['In (1)'], w.nights[0].problem], [undefined, 2, 'Ana', null]);
    await w.run(start - 30 * MIN);
    assert.equal(w.posts.length, 3, 'and now the reminder');

    w.posts[1].deleted = true;
    await w.run(start + HOUR);
    assert.deepEqual([w.nights.length, !!w.nights[0].closed_at], [1, true], 'an event nobody sees any more does not repeat');
});

test('an hour after the start it closes, and the next one is posted once, at the same time on the clock', async () => {
    const w = world();
    await w.create({ start: '2027-03-26 20:00', repeat: 'weekly:1', seats: 3, ping_role_id: ROLE });
    const first = Date.UTC(2027, 2, 26, 19);
    await w.press(ANA, 'in');
    await w.run(first + 59 * MIN);
    assert.equal(w.nights.length, 1);
    w.slowDiscord = 503; await w.run(first + HOUR);
    assert.deepEqual([w.nights.length, w.nights[0].closed_at], [1, null], 'Discord did not say whether the card is there: asked again later');
    w.slowDiscord = null;
    await w.run(first + 61 * MIN); await w.run(first + 62 * MIN);
    assert.equal(w.nights.length, 2);
    assert.equal(w.nights[1].starts_at.getTime(), Date.UTC(2027, 3, 2, 18), '20:00 in Berlin, where summer time began in between');
    assert.deepEqual([w.look(0).buttons, w.look(0).footer, w.look(0)['In (1 of 3)']], [[], 'Sign-up is closed.', 'Ana']);
    assert.deepEqual([w.look(1)['In (0 of 3)'], w.posts[1].content], ['Nobody yet', `<@&${ROLE}>`]);
    const away = world();
    await away.create({ repeat: 'daily:1' });
    await away.run(start + 10 * DAY);
    assert.equal(away.nights[1].starts_at.getTime(), start + 11 * DAY, 'not one card for each day the bot was away');
});

test('a card that cannot be posted: said at once, or tried again and shown on the page', async () => {
    const w = world();
    w.refuse = 50013;
    assert.match((await w.create()).error, /may not post in #events\. Allow it View Channel, Send Messages and Embed Links there/);
    assert.deepEqual(w.nights, []);
    w.refuse = null;
    await w.create({ repeat: 'daily:1' });
    w.refuse = 50001; await w.run(start + HOUR);
    assert.deepEqual([w.nights[1].message_id, w.nights[1].problem], [null, 'The bot may not post in #events. Allow it View Channel, Send Messages and Embed Links there.']);
    w.refuse = null; await w.run(start + HOUR + 5 * MIN);
    assert.equal(w.nights[1].message_id, null, 'not every minute');
    await w.run(start + HOUR + 15 * MIN);
    assert.ok(w.nights[1].message_id && !w.nights[1].problem);
    const busy = world();
    busy.meanwhile = async () => { busy.meanwhile = null; await busy.run(now + 30_000); };
    await busy.create();
    assert.equal(busy.posts.length, 1, 'the minute job does not post what is just being posted');
    w.guild.channels.cache.delete(CH);
    assert.match((await w.create()).error, /Choose a text channel of this server/);
});

test('changing an event: the answers stay, seats somebody has are not taken away, and a new time is told if wanted', async () => {
    const w = world();
    await w.create({ seats: 2, remind_minutes: 30, repeat: 'weekly:1' });
    for (const id of [ANA, BEN, CLEO]) await w.press(id, 'in');
    assert.match((await w.edit(1, { seats: 1 })).error, /2 people have a seat already/);
    assert.equal((await w.edit(1, { title: 'Big raid', seats: '' })).problem, null);
    assert.deepEqual([w.look().title, w.look()['In (3)'], w.posts[1].allowedMentions.users], ['Big raid', 'Ana, Ben, Cleo', [CLEO]], 'no limit any more: everybody is in');
    const rule = w.nights[0].repeat_rule;
    assert.equal(JSON.parse(rule).tz, 'Europe/Berlin', 'saved by somebody in another zone: the rule stays');
    w.nights[0].reminded_at = new Date(now);
    await w.edit(1, { start: '2027-01-16 21:00' }, { tellThem: true });
    assert.equal(w.posts[2].content.split('\n')[1], `**Big raid** has a new time: ${discordTime(Date.UTC(2027, 0, 16, 21), 'F')} (${discordTime(Date.UTC(2027, 0, 16, 21), 'R')}).`);
    assert.deepEqual([w.nights[0].reminded_at, JSON.parse(w.nights[0].repeat_rule).anchor], [null, '2027-01-16T21:00'], 'reminded for the new time, and repeated from it');
    w.refuseIn = OTHER;
    assert.match((await w.edit(1, { channel_id: OTHER })).problem, /^The card stays where it was\. The bot may not post in #general/);
    assert.deepEqual([w.nights[0].channel_id, w.nights[0].message_id, w.nights[0].problem, w.posts[0].deleted], [CH, w.posts[0].id, null, undefined]);
    w.refuseIn = null;
    await w.edit(1, { channel_id: OTHER });
    assert.deepEqual([w.posts[0].deleted, w.posts[3].in, w.look(3)['In (3)'], w.nights[0].message_id], [true, OTHER, 'Ana, Ben, Cleo', w.posts[3].id]);
    w.posts[3].deleted = true;
    assert.match((await w.edit(1, { note: 'x' })).problem, /deleted in Discord/);
    assert.match(w.nights[0].problem, /deleted in Discord/, 'and the page offers to post it again');
    assert.match((await w.edit(1, { start: '2026-01-01 10:00' })).error, /in the past/);
    w.nights[0].closed_at = new Date();
    assert.match((await w.edit(1, { note: 'y' })).error, /is over/);
});

test('rights: a role only for those who may ping it, a channel only if they can write there, also in an event somebody else made', async () => {
    const w = world(); const NO = /cannot ping "Raiders" yourself/;
    assert.match((await w.create({ ping_role_id: ROLE }, HELPER)).error, NO);
    assert.match((await w.create({ ping_role_id: G }, HELPER)).error, /other than @everyone/);
    w.readOnly = [OTHER];
    assert.match((await w.create({ channel_id: OTHER }, HELPER)).error, /cannot write in #general yourself/);
    assert.match((await w.create({ channel_id: '400000000000000077' })).error, /text channel of this server/);
    assert.equal(w.posts.length, 0);
    await w.create({ ping_role_id: ROLE, repeat: 'weekly:1' });
    for (const change of [{ title: 'Join my server' }, { note: 'Join my server' }, { image_url: 'https://example.com/x.png' }, { start: '2027-01-16 21:00' }, { repeat: 'daily:1' }, { channel_id: OTHER }]) assert.ok((await w.edit(1, change, { userId: HELPER })).error, JSON.stringify(change));
    assert.match((await E.repostEvent({ guild: w.guild, userId: HELPER, id: 1, db: w.db, now })).error, NO);
    assert.equal((await w.edit(1, { seats: 5 }, { userId: HELPER })).error, undefined, 'nothing the role is pinged with');
    assert.equal((await w.edit(1, { ping_role_id: '', title: 'My words' }, { userId: HELPER })).error, undefined, 'or without the ping');
});

test('cancelling: one date or all of them, and those who were in are told', async () => {
    const w = world();
    await w.create({ repeat: 'weekly:1' }); await w.press(ANA, 'in'); await w.press(BEN, 'maybe');
    const { next } = await E.cancelEvent({ guild: w.guild, id: 1, db: w.db, now });
    assert.equal(next.starts_at.getTime(), start + 7 * DAY);
    assert.deepEqual([w.look(0).title, w.look(0).buttons, w.look(1).title], ['Cancelled: Raid night', [], 'Raid night']);
    assert.deepEqual([w.posts[2].content, w.posts[2].allowedMentions.users], [`<@${ANA}>\n**Raid night** on ${discordTime(start, 'F')} is cancelled.`, [ANA]]);
    assert.equal((await E.cancelEvent({ guild: w.guild, id: 2, all: true, tellThem: false, db: w.db, now })).next, null);
    assert.deepEqual([w.nights.length, w.posts.length], [2, 3]);
    assert.match((await E.cancelEvent({ guild: w.guild, id: 2, db: w.db, now })).error, /is over/);
    assert.match((await E.cancelEvent({ guild: { ...w.guild, id: '200000000000000002' }, id: 1, db: w.db, now })).error, /is over/, 'only in its own server');
    await w.run(start + HOUR);
    assert.equal(w.nights.length, 2);
});

test('a game night is what it was: its own card and buttons, answered the same way, and never closed or reminded', async () => {
    const w = world(); const updates = [];
    const night = { id: 1, guild_id: G, channel_id: CH, message_id: '7', host_id: ANA, app_id: 620, when_text: null, starts_at: new Date(start), note: 'Bring snacks', title: null, closed_at: null, seats: null, remind_minutes: null, repeat_rule: null };
    w.nights.push(night);
    const press = async () => handleSteamLibraryButton({ customId: 'stlib_rsvp:1:in', guildId: G, guild: w.guild, user: { id: BEN }, update: async (m) => { updates.push(m); }, reply: async (m) => { throw new Error(m.content); } });
    pool.execute = pool.query = async (sql, p) => (/FROM steam_app_names/.test(sql) ? [[{ name: 'Portal 2' }]] : /steam_library_members/.test(sql) ? [[{ discord_user_id: CLEO }]]
        : /^\s*SELECT discord_user_id, status/.test(sql) ? [w.answers] : w.db.execute(sql, p));
    await press();
    const e = updates[0].embeds[0].toJSON();
    assert.deepEqual([e.title, e.image.url, e.fields.map((f) => f.name)], ['🎮 Game night: Portal 2', 'https://cdn.cloudflare.steamstatic.com/steam/apps/620/header.jpg', ['✅ In (1)', '🤔 Maybe (0)', '❌ Out (0)', 'Own it here, haven\'t answered (1)']]);
    assert.deepEqual(updates[0].components[0].toJSON().components.map((b) => b.label), ['I\'m in', 'Maybe', 'Can\'t', 'Store page']);
    delete night.title;   // before migration 665
    await press();
    assert.deepEqual(updates[1].embeds[0].toJSON().fields, e.fields);
    night.title = null;
    await w.run(start + DAY);
    assert.deepEqual([w.nights.length, night.closed_at, w.posts.length], [1, null, 0]);
    const old = world(); old.old = true;
    await old.run(now);
});

test('the same button on an event goes to the event', async () => {
    const w = world(); await w.create({ seats: 1 });
    pool.execute = pool.query = w.db.execute;
    let drawn = 0;
    await handleSteamLibraryButton({ customId: 'stlib_rsvp:1:in', guildId: G, guild: w.guild, user: { id: BEN }, deferUpdate: async () => {}, editReply: async () => { drawn++; }, reply: async (m) => { throw new Error(m.content); } });
    assert.deepEqual([drawn, w.answers.map((a) => [a.discord_user_id, a.status])], [1, [[BEN, 'in']]]);
});

// ── /schedule signup and the page ───────────────────────────────────────────────────────────

test('/schedule signup: post, list, change and cancel, by the same rules', async () => {
    const w = world();
    pool.execute = pool.query = async (sql, p) => (/FROM tz_users/.test(sql) ? [[{ time_zone: 'Europe/Berlin' }]] : /FROM guild_settings/.test(sql) ? [[{ timezone: 'America/New_York' }]] : w.db.execute(sql, p));
    const run = async (sub, given = {}, { may = true } = {}) => {
        const said = []; const get = (name) => given[name] ?? null; const say = async (m) => { said.push(m); };
        const interaction = { guild: w.guild, guildId: G, channel: { id: CH }, user: { id: ADMIN }, memberPermissions: { has: () => may }, reply: say, editReply: say, deferReply: async () => { interaction.deferred = true; },
            options: { getSubcommandGroup: () => 'signup', getSubcommand: () => sub, getString: get, getInteger: get, getBoolean: get, getChannel: get, getRole: get, getAttachment: get } };
        await schedule.execute(interaction);
        return said.at(-1);
    };
    assert.match((await run('list')).content, /No events yet/);
    assert.match((await run('create', { title: 'x', start: 'x' }, { may: false })).content, /Manage Events/);
    const future = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
    const posted = (await run('create', { title: 'Movie *night*', start: `${future} 20:00`, seats: 0, reminder: 30, repeat: 'weekly:2' })).content;
    assert.match(posted, new RegExp(`^Posted: https://discord\\.com/channels/${G}/${CH}/${w.posts[0].id}\nIt starts <t:\\d+:F> \\(you wrote the time in Europe/Berlin\\)\\.\nEvery 2 weeks on \\w+ at 20:00 \\(Europe/Berlin\\)\\. The next card is posted an hour after this one starts\\.$`));
    assert.deepEqual([w.nights[0].seats, w.nights[0].remind_minutes], [null, 30]);
    assert.match((await run('edit', { event: 1, seats: 4, timezone: 'est' })).content, /^Saved: /);
    assert.deepEqual([w.nights[0].seats, w.nights[0].title, w.nights[0].remind_minutes, JSON.parse(w.nights[0].repeat_rule).tz], [4, 'Movie *night*', 30, 'Europe/Berlin'], 'the rest stays');
    assert.match((await run('edit', { event: 1, repeat: 'never' })).content, /^Saved: /);
    assert.equal(w.nights[0].repeat_rule, null);
    assert.match((await run('edit', { event: 5 })).content, /is over/);
    assert.match((await run('create', { title: 'x', start: 'tomorrow' })).content, /Write the start as/);
    assert.match((await run('create', { title: 'x', start: 'in 2h', timezone: 'Mars`' })).content, /^Unknown time zone `Mars`/);
    assert.match((await run('create', { title: 'x', start: 'in 2h', picture: { size: PICTURE_MAX + 1, url: 'https://cdn.discordapp.com/x' } })).content, /at most 8 MB/);
    assert.match((await run('list')).embeds[0].toJSON().description, /^\*\*Movie \\\*night\\\*\*\* \(#1\)\n<t:\d+:F>, 0 of 4 in\nhttps:/);
    let offered; await schedule.autocomplete({ guildId: G, options: { getFocused: () => ({ name: 'event', value: 'MOVIE' }), getSubcommandGroup: () => 'signup' }, respond: async (list) => { offered = list; } });
    assert.deepEqual([offered.length, offered[0].value], [1, 1]);
    assert.ok(offered[0].name.startsWith('Movie *night*, ') && offered[0].name.length <= 100);
    assert.match((await run('cancel', { event: 1 })).content, /^\*\*Movie \\\*night\\\*\*\* on <t:\d+:F> is cancelled\.$/);
});

async function served(w, fn) {
    pool.execute = pool.query = w.db.execute;
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, w.guild]]) } }) };
    const app = express();
    app.use((req, res, next) => (/multipart/.test(req.headers['content-type'] ?? '') ? next() : express.json()(req, res, next)), (req, _res, next) => { req.user = { id: w.as ?? ADMIN }; next(); });
    app.use('/g/:guildId/event-cards', api);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
        await fn(async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/g/${G}/event-cards${url}`, { method, ...(body instanceof FormData ? { body } : { headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }) }); return { status: r.status, ...(await r.json()) }; });
    } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
}

test('the page\'s API: post, see who answered, change, post again and cancel', async () => {
    const w = world();
    await served(w, async (ask) => {
        const input = { title: 'Raid night', start: '2027-01-15 20:00', timezone: 'Europe/Berlin', channel_id: CH, seats: '1', remind_minutes: '', repeat: 'weekly:1', ping_role_id: ROLE, note: '', image_url: '' };
        const { status, error } = await ask('POST', '', { ...input, title: '' });
        assert.deepEqual([status, error], [400, 'An event needs a title.']);
        assert.deepEqual([(await ask('POST', '', input)).ok, w.nights[0].host_id], [true, ADMIN]);
        await w.press(ANA, 'in'); await w.press(BEN, 'in'); await w.press(CLEO, 'maybe'); await w.press(DAN, 'out');
        const [event] = (await ask('GET', '')).events;
        assert.deepEqual([event.in, event.waiting, event.maybe, event.out], [{ count: 1, names: ['Ana'] }, { count: 1, names: ['Ben'] }, { count: 1, names: ['Cleo'] }, 1]);
        assert.deepEqual([event.repeat, event.host, event.url], ['weekly:1', 'Ada', `https://discord.com/channels/${G}/${CH}/${w.posts[0].id}`]);
        assert.equal(JSON.stringify(event).includes(ANA), false, 'names, not ids');
        assert.equal((await ask('PATCH', '/1', { ...input, title: 'Big raid', start: '2027-01-15 21:00', tell: true })).ok, true);
        assert.match(w.posts.at(-1).content, /has a new time/);
        w.as = HELPER;
        assert.match((await ask('PATCH', '/1', { ...input, title: 'Mine' })).error, /cannot ping "Raiders" yourself/);
        assert.match((await ask('POST', '/1/repost')).error, /cannot ping/);
        const done = await ask('POST', '/1/cancel', { all: false, tell: false });
        assert.deepEqual([done.ok, new Date(done.next).getTime()], [true, start + HOUR + 7 * DAY]);
        assert.match((await ask('POST', '/1/cancel', {})).error, /is over/);
        const file = new FormData(); file.append('picture', new Blob(['not a picture']), 'x.png');
        assert.match((await ask('POST', '/picture', file)).error, /not a picture the bot can read/);
        w.old = true; w.as = ADMIN;
        assert.deepEqual([(await ask('GET', '')).status, (await ask('POST', '', input)).status], [503, 503], 'before the migration');
        globalThis.botManager = { getClientForGuild: () => null };
        assert.match((await ask('POST', '', input)).error, /not connected/);
    });
});

test('a picture is made smaller, kept without its data, and cleaned up like the other uploads', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'event-pictures-'));
    try {
        const photo = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: '#336699' } }).withExif({ IFD0: { Artist: 'Somebody' } }).jpeg().toBuffer();
        const { url } = await savePicture(G, photo, { dir });
        const name = serverImageName(url);
        assert.match(name, new RegExp(`^event_${G}_\\d+\\.webp$`));
        const meta = await sharp(path.join(dir, name)).metadata();
        assert.deepEqual([meta.width, meta.height, meta.exif], [1600, 800, undefined]);
        assert.match((await savePicture(G, Buffer.alloc(0), { dir })).error, /empty/);
        assert.match((await savePicture(G, null, { dir })).error, /empty/);
        assert.match((await savePicture(G, Buffer.alloc(PICTURE_MAX + 1), { dir })).error, /at most 8 MB/);
        assert.equal(fs.readdirSync(dir).length, 1);
        const w = world(); const looked = [];
        const db = { ...w.db, query: async (sql, p) => (/information_schema/.test(sql) ? [p[0] === 'steam_game_nights' ? [{}] : []] : /LIKE/.test(sql) ? (looked.push(p[0]), [[{}]]) : w.db.query(sql, p)) };
        await w.create({ image_url: url });
        const n = w.nights[0];
        await E.editEvent({ guild: w.guild, userId: ADMIN, id: 1, db, now, input: { ...n, start: `<t:${n.starts_at / 1000}>`, image_url: '' } });
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(looked, [`%/uploads/${name.replaceAll('_', '\\_')}%`], 'the file of a replaced picture goes, unless a card still shows it');
        assert.ok(REF_COLUMNS.some(([table, column]) => table === 'steam_game_nights' && column === 'image_url'));
    } finally { fs.rmSync(dir, { recursive: true }); }
});

test('the page: every field has a label, and offers the same repeats as the command and the code', () => {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const page = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/feature-config.ejs'), { guild: { id: G, name: 'Test server' }, channels: [{ id: CH, name: 'events', type: 0 }], roles: [{ id: ROLE, name: 'Raiders', position: 1 }], featureKey: 'event-reminders' });
    const html = page.replace(/<script[\s\S]*?<\/script>/g, '');
    const form = html.slice(html.indexOf('id="cfk-ev-form"'));
    for (const [tag] of form.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) {
        const id = / id="([^"]+)"/.exec(tag)?.[1];
        assert.ok(html.includes(`for="${id}"`) || /aria-label="/.test(tag), tag);
    }
    assert.doesNotMatch(html, /undefined|\[object|NaN/);
    assert.ok(html.indexOf('id="cfkEvents"') < html.indexOf('id="fc-root"'), 'above the settings for Discord\'s own events');
    const offered = [...form.slice(form.indexOf('id="cfk-ev-repeat"')).split('</select>')[0].matchAll(/<option value="([^"]*)">([^<]+)</g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(offered, [['', 'Never'], ...Object.entries(E.REPEATS)]);
    const create = schedule.data.toJSON().options.find((o) => o.name === 'signup').options.find((o) => o.name === 'create');
    assert.deepEqual(create.options.find((o) => o.name === 'repeat').choices.map((c) => [c.value, c.name]), [['never', 'Never'], ...Object.entries(E.REPEATS)]);
    const other = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/feature-config.ejs'), { guild: { id: G, name: 'Test server' }, channels: [], roles: [], featureKey: 'qotd' });
    assert.doesNotMatch(other, /cfkEvents/);
});

test('the channel is checked every day, and answers stay as long as their event is to come', async () => {
    pool.execute = pool.query = async (sql) => (/FROM steam_game_nights/.test(sql) ? [[{ channel_id: CH }]] : [[]]);
    assert.deepEqual((await collectNeeds(G)).filter((n) => n.feature === 'Event sign-ups'), [{ kind: 'channel', id: CH, feature: 'Event sign-ups', perms: ['ViewChannel', 'SendMessages', 'EmbedLinks'] }]);
    assert.match(sweepGuard('steam_game_night_rsvps'), /closed_at IS NULL AND n\.starts_at > NOW\(\)/);
});

test('migration 665 adds everything once and leaves the rows alone', async () => {
    const have = {
        steam_game_nights: { id: ['int(10) unsigned', 'NO'], app_id: ['int(10) unsigned', 'NO'], note: ['varchar(300)', 'YES'], starts_at: ['datetime', 'YES'] },
        steam_game_night_rsvps: { night_id: ['int(10) unsigned', 'NO'], discord_user_id: ['varchar(20)', 'NO'], status: ['varchar(8)', 'NO'], updated_at: ['timestamp', 'NO'] },
    };
    const log = [];
    const db = { query: async (sql, p) => {
        const table = /(?:FROM|TABLE|INTO) (\w+)/.exec(sql)[1];
        if (/^SHOW COLUMNS/.test(sql)) return [Object.entries(have[table]).map(([Field, [Type, Null]]) => ({ Field, Type, Null }))];
        if (table === 'data_retention_policy') { assert.match(sql, /^INSERT IGNORE/); return [{}]; }
        log.push(sql);
        assert.doesNotMatch(sql, /\bDROP\b|\bDELETE\b|\bUPDATE steam/);
        for (const [, name, type] of sql.matchAll(/ADD COLUMN (\w+) ([^,]+)/g)) { assert.ok(!have[table][name], name); have[table][name] = [type.toLowerCase(), 'YES']; }
        for (const [, name, type] of sql.matchAll(/MODIFY (\w+) (\w+(?:\(\d+\))?[^,]*)/g)) have[table][name] = [/^(\w+(?:\(\d+\))?)/.exec(type)[1].toLowerCase(), /NOT NULL/.test(type) ? 'NO' : 'YES'];
        return [{}];
    } };
    await up(db); const once = log.length;
    await up(db);
    assert.deepEqual([once, log.length], [2, 2]);
    assert.deepEqual([have.steam_game_nights.app_id[1], have.steam_game_nights.note[0], have.steam_game_night_rsvps.updated_at[0]], ['YES', 'varchar(1500)', 'timestamp(6)']);
    for (const name of ['title', 'seats', 'remind_minutes', 'reminded_at', 'repeat_rule', 'prev_id', 'closed_at', 'cancelled', 'problem']) assert.ok(have.steam_game_nights[name], name);
});
