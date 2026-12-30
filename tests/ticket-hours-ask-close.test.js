import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';

/*
 * Opening hours of a ticket panel, and "Ask to close": staff ask, the member says yes or no, and with a number of hours set the ticket
 * closes when nobody answers. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { cleanOpenHours, closedNotice, isOpen, nextOpening, parseOpenHours, CLOSED_TEXT } = await import('../core/ticket-hours.js');
const { askToClose, runAskedCloses } = await import('../core/ticket-ask-close.js');
const { reopenTicket } = await import('../core/ticket-manager.js');
const { handleTicketCreate } = await import('../interactions/buttons/ticket_create.js');
const { handleTicketControlButton } = await import('../interactions/buttons/ticket_controls.js');
const { default: panelRoutes } = await import('../dashboard/routes/features/ticket-panels.js');
const { default: ticketApi } = await import('../dashboard/routes/api/features/tickets.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { up } = await import('../migrations/663_ticket_hours_ask_close.js');
const real = { execute: pool.execute, query: pool.query };
test.afterEach(() => Object.assign(pool, real));
test.after(() => pool.end().catch(() => {}));

const G = '200000000000000001', MEMBER = '300000000000000001', STAFF = '300000000000000002', ROLE = '500000000000000001', CH = '400000000000000001', Q = '900000000000000001';
const HOUR = 3_600_000, now = Date.UTC(2026, 11, 29, 12);   // a Tuesday
const week = (day) => JSON.stringify([null, day, day, day, day, day, null]);   // Monday to Friday

// ── opening hours ───────────────────────────────────────────────────────────────────────────

test('open and closed: an ordinary day, one that runs past midnight, and one that is open all day', () => {
    const at = (raw, weekday, time) => { const [h, m] = time.split(':'); return isOpen(parseOpenHours(raw), { weekday, minutes: h * 60 + Number(m) }); };
    const office = week(['09:00', '17:00']);
    assert.deepEqual([at(office, 2, '08:59'), at(office, 2, '09:00'), at(office, 2, '16:59'), at(office, 2, '17:00'), at(office, 0, '12:00')], [false, true, true, false, false]);
    const night = week(['18:00', '02:00']);
    assert.deepEqual([at(night, 5, '23:00'), at(night, 6, '01:59'), at(night, 6, '02:00'), at(night, 1, '01:00')], [true, true, false, false], 'Friday\'s evening ends on Saturday');
    const always = JSON.stringify([null, ['00:00', '00:00'], null, null, null, null, null]);
    assert.deepEqual([at(always, 1, '00:00'), at(always, 1, '23:59'), at(always, 2, '00:00')], [true, true, false]);
    for (const none of [null, '', '[]', '{', JSON.stringify(Array(7).fill(null)), JSON.stringify([['9', '17']])]) assert.equal(parseOpenHours(none), null, 'always open');
});

test('the next opening is right in the server\'s time zone, over a weekend and when the clocks change', () => {
    const hours = parseOpenHours(week(['09:00', '17:00']));
    const next = (when, tz) => new Date(nextOpening(hours, tz, Date.parse(when))).toISOString();
    assert.equal(next('2026-12-29T20:00:00Z', 'UTC'), '2026-12-30T09:00:00.000Z');
    assert.equal(next('2027-01-01T18:00:00Z', 'UTC'), '2027-01-04T09:00:00.000Z', 'Friday evening to Monday');
    assert.equal(next('2026-12-30T04:00:00Z', 'America/New_York'), '2026-12-30T14:00:00.000Z', 'still Tuesday there');
    assert.equal(next('2027-03-26T20:00:00Z', 'Europe/Berlin'), '2027-03-29T07:00:00.000Z', 'summer time began on Sunday');
    assert.equal(next('2026-12-29T20:00:00Z', 'UTC-7'), '2026-12-30T16:00:00.000Z', 'an older fixed offset');
    const once = parseOpenHours(JSON.stringify([null, null, ['09:00', '10:00'], null, null, null, null]));
    assert.equal(new Date(nextOpening(once, 'UTC', now)).toISOString(), '2027-01-05T09:00:00.000Z', 'only on Tuesdays: a week from now');
});

test('what the member reads outside the hours', async () => {
    const timezone = async (id) => { assert.equal(id, G); return 'UTC'; };
    const panel = { guild_id: G, open_hours: week(['14:00', '17:00']), closed_text: null, closed_action: null };
    const at = Date.UTC(2026, 11, 29, 14) / 1000;
    assert.deepEqual(await closedNotice(panel, { now, timezone }), { refuse: true, text: `${CLOSED_TEXT}\nYou can open a ticket again <t:${at}:F> (<t:${at}:R>).` });
    assert.deepEqual(await closedNotice({ ...panel, closed_text: 'Gone fishing', closed_action: 'open' }, { now, timezone }), { refuse: false, text: `Gone fishing\nThe team is back <t:${at}:F> (<t:${at}:R>).` });
    assert.equal(await closedNotice(panel, { now: now + 3 * HOUR, timezone }), null);
    assert.equal(await closedNotice({ guild_id: G }, { now, timezone }), null, 'a panel without hours');
});

test('hours the page may save', () => {
    assert.deepEqual(cleanOpenHours(null), { value: null });
    assert.deepEqual(cleanOpenHours([null, ['09:00', '17:00'], ['', ''], null, null, null, null]), { value: '[null,["09:00","17:00"],null,null,null,null,null]' });
    assert.match(cleanOpenHours([null, ['09:00', ''], null, null, null, null, null]).error, /^Monday needs an opening and a closing time/);
    assert.match(cleanOpenHours([null, ['25:00', '26:00'], null, null, null, null, null]).error, /Monday/);
    assert.match(cleanOpenHours(Array(7).fill(null)).error, /at least one day/);
    assert.match(cleanOpenHours('always').error, /each day of the week/);
});

/** A member presses a panel's button. `panel`: its row; `tickets`: what they have open. */
async function press(panel, tickets = []) {
    const replies = [], sent = [], inserts = [];
    pool.execute = pool.query = async (sql, p) => {
        if (/FROM ticket_panels/.test(sql)) return [[{ panel_id: 3, guild_id: G, is_active: 1, ticket_category_id: '7', support_role_id: ROLE, ...panel }]];
        if (/FROM tickets WHERE guild_id/.test(sql)) return [tickets];
        if (/^INSERT INTO tickets/.test(sql)) { inserts.push(p); return [{ insertId: 9 }]; }
        if (/LAST_INSERT_ID|ticket_counters|ticket_number/.test(sql)) return [[{ n: 5, last_number: 5, next: 5 }]];
        return /^\s*SELECT/.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 5 }];
    };
    const channel = { id: CH, send: async (m) => { sent.push(m); return { id: '1' }; }, toString: () => `<#${CH}>` };
    const guild = { id: G, name: 'Test server', roles: { cache: new Map([[ROLE, {}]]) }, channels: { cache: new Map([[CH, channel]]), create: async () => channel, fetch: async () => channel }, members: { cache: new Map() } };
    const interaction = {
        customId: 'ticket_create_panel_3', guild, guildId: G, user: { id: MEMBER, username: 'kestrel', tag: 'kestrel', toString: () => `<@${MEMBER}>` }, client: {},
        reply: async (m) => { interaction.replied = true; replies.push(m); }, deferReply: async () => { interaction.deferred = true; }, editReply: async (m) => { replies.push(m); },
    };
    await handleTicketCreate(interaction);
    return { replies, sent, inserts };
}
/** Hours that are over now, whatever the time is when this runs: open for one minute, twelve hours away. */
function closedHours() {
    const at = new Date(Date.now() + 12 * HOUR);
    const time = (d) => d.toISOString().slice(11, 16);
    return JSON.stringify(Array(7).fill([time(at), time(new Date(at.getTime() + 60_000))]));
}

test('the panel\'s button outside the hours: the text and no ticket, but a member with an open ticket is sent there', async () => {
    const closed = await press({ open_hours: closedHours(), closed_text: 'We open at nine' });
    assert.deepEqual([closed.inserts.length, closed.sent.length], [0, 0]);
    assert.match(closed.replies[0].content, /^We open at nine\nYou can open a ticket again <t:\d+:F>/);
    assert.equal(closed.replies[0].ephemeral, true);
    const has = await press({ open_hours: closedHours(), max_open_per_user: 1 }, [{ channel_id: CH }]);
    assert.equal(has.replies[0].content, `You already have an open ticket: <#${CH}>`);
});

test('"open the ticket, with the text in it", and the Ask to close button on its first message', async () => {
    const buttons = (m) => m.components[0].toJSON().components.map((b) => b.custom_id);
    const w = await press({ open_hours: closedHours(), closed_action: 'open', ask_close_button: 1 });
    assert.equal(w.inserts.length, 1);
    assert.match(w.sent[0].embeds[0].toJSON().description, /^Welcome <@300000000000000001>! The support team is not here right now\.\nThe team is back <t:\d+:F>/);
    assert.deepEqual(buttons(w.sent[0]), ['ticket_close_9', 'tkt_ask:9']);
    const plain = await press({});
    assert.match(plain.sent[0].embeds[0].toJSON().description, /A support staff member will be with you shortly/);
    assert.deepEqual(buttons(plain.sent[0]), ['ticket_close_9'], 'nothing new without the switch');
});

// ── ask to close ────────────────────────────────────────────────────────────────────────────

/** One server with one open ticket. The row is a real little table: the queries of core/ticket-ask-close.js change it. */
function world({ ticket = {}, panel = {}, memberGone = false, sendFails = false, messages = [] } = {}) {
    const w = { sent: [], edited: [], closed: [], row: { id: 9, guild_id: G, panel_id: 3, channel_id: CH, user_id: MEMBER, status: 'open', claimed_by_id: null, created_at: new Date(now - 48 * HOUR), last_user_reply_at: null, last_staff_reply_at: null, close_asked_at: null, close_ask_message_id: null, close_due_at: null, ...ticket }, messages: new Map(messages) };
    w.db = { execute: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (w.old && /close_/.test(s)) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        if (/FROM ticket_panels/.test(s)) return [[{ panel_id: 3, guild_id: G, support_role_id: ROLE, ...panel }]];
        if (/FROM ticket_config/.test(s)) return [[]];
        if (/^SELECT \* FROM tickets WHERE status = 'open' AND close_due_at <= \?/.test(s)) return [w.row.status === 'open' && w.row.close_due_at && w.row.close_due_at <= p[0] ? [{ ...w.row }] : []];
        if (/^SELECT \* FROM tickets WHERE id = \?/.test(s)) return [[{ ...w.row }]];
        if (/SET close_asked_at = \?/.test(s)) {
            if (w.row.status !== 'open' || (w.row.close_asked_at && !(w.row.close_asked_at < p[2]))) return [{ affectedRows: 0 }];
            Object.assign(w.row, { close_asked_at: p[0], close_ask_message_id: null, close_due_at: null });
            return [{ affectedRows: 1 }];
        }
        if (/SET close_ask_message_id = \?, close_due_at = \?/.test(s)) { Object.assign(w.row, { close_ask_message_id: p[0], close_due_at: p[1] }); return [{ affectedRows: 1 }]; }
        if (/SET close_asked_at = NULL/.test(s)) { Object.assign(w.row, { close_asked_at: null, close_ask_message_id: null, close_due_at: null }, /last_user_reply_at = NOW/.test(s) ? { last_user_reply_at: 'now' } : {}); return [{ affectedRows: 1 }]; }
        if (/SET close_due_at = NULL WHERE/.test(s)) { const hit = w.row.close_due_at && w.row.close_due_at.getTime() === p[1].getTime(); if (hit) w.row.close_due_at = null; return [{ affectedRows: hit ? 1 : 0 }]; }
        if (/SET close_due_at = \? WHERE/.test(s)) { w.row.close_due_at = p[0]; return [{ affectedRows: 1 }]; }
        if (/SET status = 'open'/.test(s)) { w.row.status = 'open'; return [{ affectedRows: 1 }]; }
        return [{ affectedRows: 1 }];
    } };
    const unknown = (code) => Object.assign(new Error('Unknown'), { code });
    w.channel = {
        id: CH, name: 'ticket-0001',
        messages: {
            fetch: async (what) => { if (typeof what === 'object') return new Map([...w.messages].filter(([, m]) => m.author)); if (!w.messages.has(what)) throw unknown(10008); return w.messages.get(what); },
            edit: async (id, m) => { w.edited.push([id, m]); },
        },
        send: async (m) => { if (sendFails) throw new Error('Missing Permissions'); w.sent.push(m); const id = `90000000000000000${w.sent.length}`; w.messages.set(id, {}); return { id }; },
    };
    w.guild = { id: G, name: 'Test server', roles: { cache: new Set([ROLE]) }, members: { fetch: async () => { if (memberGone) throw unknown(10007); return {}; } },
        channels: { fetch: async () => { if (w.elsewhere) throw unknown('GuildChannelUnowned'); return w.channel; } } };
    w.client = { user: { id: '1' }, guilds: { cache: new Map([[G, w.guild]]) }, channels: { fetch: async () => w.channel }, users: { fetch: async (id) => ({ id, toString: () => `<@${id}>` }) } };
    w.ask = (over = {}) => askToClose({ guild: w.guild, channel: w.channel, ticket: { ...w.row }, panel: { panel_id: 3, ...panel }, actor: { id: STAFF, toString: () => `<@${STAFF}>` }, db: w.db, now, ...over });
    w.pass = (at, result = { success: true }) => runAskedCloses({ db: w.db, now: at, botManager: { getClientForGuild: () => (w.offline ? null : w.client) }, close: async (c, g, ch, t, closer, p, reason) => { w.closed.push([closer.id, reason]); if (result.success) w.row.status = 'closed'; return result; } });
    return w;
}
const text = (m) => m.embeds[0].toJSON().description;

test('asking: the member is mentioned, gets yes and no, and is told when it closes', async () => {
    const w = world({ panel: { ask_close_hours: 24 } });
    const asked = await w.ask();
    assert.deepEqual([asked.ok, asked.closesAt.getTime()], [true, now + 24 * HOUR]);
    assert.deepEqual([w.sent[0].content, w.sent[0].allowedMentions], [`<@${MEMBER}>`, { parse: [], users: [MEMBER] }]);
    assert.equal(text(w.sent[0]), `<@${STAFF}> asks if this ticket can be closed. If you still need help, press No or write here.\nWithout an answer it closes <t:${(now + 24 * HOUR) / 1000}:R>.`);
    assert.deepEqual(w.sent[0].components[0].toJSON().components.map((b) => b.custom_id), ['tkt_acy:9', 'tkt_acn:9']);
    assert.deepEqual([w.row.close_ask_message_id, w.row.close_due_at.getTime()], [Q, now + 24 * HOUR]);

    const waits = world();
    await waits.ask();
    assert.equal(waits.row.close_due_at, null, 'without a number of hours it waits');
    assert.doesNotMatch(text(waits.sent[0]), /closes </);
});

test('no question: asked twice at once, a website applicant, a member who left, a closed ticket, and one that cannot be posted', async () => {
    const twice = world();
    await twice.ask();
    assert.match((await twice.ask()).error, /just now/);
    assert.equal(twice.sent.length, 1);
    const again = await twice.ask({ now: now + HOUR });
    assert.equal(again.ok, true);
    assert.deepEqual(twice.edited, [[Q, { components: [] }]], 'the old question loses its buttons');
    assert.match((await world({ ticket: { user_id: '0' } }).ask()).error, /through the website/);
    assert.match((await world({ memberGone: true }).ask()).error, /left the server/);
    assert.match((await world({ ticket: { status: 'closed' } }).ask()).error, /already been closed/);
    const fails = world({ sendFails: true, panel: { ask_close_hours: 1 } });
    assert.match((await fails.ask()).error, /could not be posted/);
    assert.deepEqual([fails.row.close_asked_at, fails.row.close_due_at], [null, null], 'nothing runs out that nobody could read');
});

test('without an answer it closes like any other ticket, with its reason; not before, and only once', async () => {
    const w = world({ panel: { ask_close_hours: 24 } });
    await w.ask();
    assert.equal(await w.pass(now + 23 * HOUR), 0);
    w.offline = true;
    assert.equal(await w.pass(now + 24 * HOUR), 0, 'its bot is not connected');
    w.offline = false;
    assert.equal(await w.pass(now + 25 * HOUR), 1);
    assert.equal(await w.pass(now + 26 * HOUR), 0);
    assert.deepEqual(w.closed, [['1', 'The member did not answer when asked to close it']]);
    assert.match(text(w.sent[1]), /Nobody answered/);

    const failed = world({ panel: { ask_close_hours: 24 } });
    await failed.ask();
    await failed.pass(now + 24 * HOUR, { success: false, error: new Error('no') });
    assert.equal(failed.row.close_due_at.getTime(), now + 25 * HOUR, 'tried again an hour later');
});

test('it stays open when the member wrote, also while the bot was away, and when staff deleted the question', async () => {
    const wrote = world({ panel: { ask_close_hours: 24 }, messages: [['1', { author: { id: MEMBER, bot: false }, createdTimestamp: now + 2 * HOUR }]] });
    await wrote.ask();
    assert.equal(await wrote.pass(now + 24 * HOUR), 0);
    assert.deepEqual([wrote.row.status, wrote.row.close_due_at, wrote.edited.length], ['open', null, 1]);
    const staff = world({ panel: { ask_close_hours: 24 }, messages: [['1', { author: { id: STAFF, bot: false }, createdTimestamp: now + 2 * HOUR }]] });
    await staff.ask();
    assert.equal(await staff.pass(now + 24 * HOUR), 1, 'staff writing is no answer');
    const taken = world({ panel: { ask_close_hours: 24 } });
    await taken.ask();
    taken.messages.delete(Q);
    assert.equal(await taken.pass(now + 24 * HOUR), 0);
    assert.equal(taken.row.close_asked_at, null);
    const elsewhere = world({ panel: { ask_close_hours: 24 } });
    await elsewhere.ask();
    elsewhere.elsewhere = true;
    assert.equal(await elsewhere.pass(now + 24 * HOUR), 0, 'a channel of another server is not this ticket\'s');
    assert.deepEqual([elsewhere.sent.length, elsewhere.edited.length, elsewhere.closed.length], [1, 0, 0]);
    const old = world(); old.old = true;
    assert.equal(await old.pass(now), 0, 'before the migration');
});

test('reopening a ticket forgets the question', async () => {
    const w = world({ ticket: { status: 'closed', close_asked_at: new Date(now), close_ask_message_id: Q, close_due_at: new Date(now) } });
    await reopenTicket({ client: w.client, guild: w.guild, channel: w.channel, ticket: { ...w.row }, panel: null, actor: { id: STAFF }, db: w.db });
    assert.equal(await w.pass(now + 48 * HOUR), 0);
    assert.equal(w.row.status, 'open');
});

/** Somebody presses one of the three buttons in the ticket. */
async function pressed(w, action, userId, roles = []) {
    pool.execute = pool.query = w.db.execute;
    const said = [];
    const user = { id: userId, tag: 'someone', toString: () => `<@${userId}>` };
    const say = (how) => async (m) => { said.push([how, m]); };
    const interaction = { customId: `tkt_${action}:9`, guild: w.guild, guildId: G, channel: w.channel, client: w.client, user, member: { id: userId, user, roles: { cache: new Set(roles) }, permissions: { has: () => false }, toString: () => `<@${userId}>` },
        reply: say('reply'), update: say('update'), editReply: say('edit'), followUp: say('follow'), deferReply: async () => { interaction.deferred = true; }, message: {} };
    await handleTicketControlButton(interaction);
    return said;
}

test('the buttons: staff ask, only the member answers, No is a word from them, and Yes closes', async () => {
    const w = world({ panel: { closed_category_id: '7', save_transcripts: 0 } });
    assert.match((await pressed(w, 'ask', MEMBER))[0][1].content, /Only the support team/);
    assert.match((await pressed(w, 'ask', STAFF, [ROLE]))[0][1], /^Asked\. The ticket stays open until the member answers\. Delete the question to take it back\.$/);
    assert.match((await pressed(w, 'acy', STAFF, [ROLE]))[0][1].content, /Only <@300000000000000001> can answer this\. To close the ticket yourself, use Close Ticket/);

    const [how, message] = (await pressed(w, 'acn', MEMBER))[0];
    assert.deepEqual([how, message.components, text(message)], ['update', [], `<@${MEMBER}> still needs help, so this ticket stays open.`]);
    assert.deepEqual([w.row.close_asked_at, w.row.last_user_reply_at], [null, 'now'], 'staff\'s turn again');

    w.channel.send = async (m) => { w.sent.push(m); return { id: 'x' }; };
    const yes = await pressed(w, 'acy', MEMBER);
    assert.deepEqual([yes[0][0], text(yes[0][1])], ['update', `<@${MEMBER}> is done here.`]);
    assert.ok(w.sent.some((m) => /Ticket closed by <@300000000000000001>/.test(m.embeds?.[0]?.toJSON().description)), 'the ordinary close');
    w.row.status = 'closed';
    assert.match((await pressed(w, 'acn', MEMBER))[0][1].content, /already been closed/);
});

// ── the dashboard ───────────────────────────────────────────────────────────────────────────

async function served(mount, router, fn) {
    const app = express();
    app.use(express.json(), (req, res, next) => { req.user = { id: STAFF }; next(); });
    app.use(mount, router);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
        await fn(async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; });
    } finally { delete globalThis.botManager; server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
}

test('a panel saves its hours and texts, says what is wrong, and still saves before the migration', async () => {
    let columns = ['panel_id', 'ask_close_button', 'ask_close_hours', 'open_hours', 'closed_text', 'closed_action']; let saved = null;
    pool.query = async () => [columns.map((Field) => ({ Field }))];
    pool.execute = async (sql, p) => { saved = [sql.replace(/\s+/g, ' '), p]; return [{ affectedRows: 1, insertId: 4 }]; };
    await served('/manage', panelRoutes, async (ask) => {
        const url = `/manage/${G}/ticket-panels/3`;
        assert.equal((await ask('PATCH', url, { ask_close_button: true, ask_close_hours: '24', open_hours: [null, ['09:00', '17:00'], null, null, null, null, null], closed_text: ' Back soon ', closed_action: 'open' })).success, true);
        for (const name of columns.slice(1)) assert.match(saved[0], new RegExp(`${name} = \\?`));
        assert.deepEqual(saved[1].slice(0, 5), [1, 24, '[null,["09:00","17:00"],null,null,null,null,null]', 'Back soon', 'open']);
        assert.match((await ask('PATCH', url, { ask_close_hours: '999' })).error, /1 to 720/);
        assert.match((await ask('PATCH', url, { open_hours: Array(7).fill(null) })).error, /at least one day/);
        assert.match((await ask('PATCH', url, { closed_text: 'x'.repeat(1001) })).error, /1000 characters/);
        columns = ['panel_id'];
        assert.equal((await ask('POST', `/manage/${G}/ticket-panels`, { panel_name: 'Help', ticket_category_id: '400000000000000009', support_role_id: ROLE, open_hours: null, ask_close_button: false })).success, true);
        assert.doesNotMatch(saved[0], /open_hours|ask_close/);
        assert.equal((saved[0].match(/\?/g) || []).length, saved[1].length);
    });
});

test('asking from the dashboard goes through the same code', async () => {
    const w = world({ panel: { ask_close_hours: 2 } });
    pool.execute = pool.query = w.db.execute;
    globalThis.botManager = { getClientForGuild: () => w.client };
    await served(`/g/:guildId/tickets`, ticketApi, async (ask) => {
        w.guild.channels.fetch = async () => { throw Object.assign(new Error('x'), { code: 'GuildChannelUnowned' }); };
        assert.match((await ask('POST', `/g/${G}/tickets/9/ask-close`, {})).error, /channel is gone/);
        w.guild.channels.fetch = async () => w.channel;
        const answer = await ask('POST', `/g/${G}/tickets/9/ask-close`, {});
        assert.equal(answer.success, true);
        assert.equal(answer.closes_at, w.row.close_due_at.toISOString());
        assert.match(text(w.sent[0]), /^<@300000000000000002> asks if this ticket can be closed/);
        assert.equal((await ask('POST', `/g/${G}/tickets/9/ask-close`, {})).status, 409);
    });
});

test('the page: every new field has a label, and the hours are in the server\'s time zone', () => {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/tickets.ejs'), {
        guild: { id: G, name: 'Test server' }, channels: [], roles: [], categories: [], forms: [], ticketFormsList: [], ticketPanels: [], ticketConfig: {}, ticketTimezone: 'Europe/Berlin',
    }).replace(/<script[\s\S]*?<\/script>/g, '');
    const ids = ['cfk-tk-ask-button', 'cfk-tk-ask-hours', 'cfk-tk-hours-on', 'cfk-tk-closed-action', 'cfk-tk-closed-text'];
    for (const id of ids) assert.ok(html.includes(`id="${id}"`) && html.includes(`for="${id}"`), id);
    for (let day = 0; day < 7; day++) for (const end of ['from', 'to']) assert.match(html, new RegExp(`id="cfk-tk-${end}-${day}"[^>]*aria-label="\\w+day, open (from|until)"`));
    assert.match(html, /server's time zone \(Europe\/Berlin,/);
    assert.doesNotMatch(html, /undefined|\[object/);
});

test('migration 663 adds its columns once', async () => {
    const have = { ticket_panels: ['panel_id'], tickets: ['id'] };
    const db = { query: async (sql) => {
        const table = /(?:FROM|TABLE) (\w+)/.exec(sql)[1];
        if (/^SHOW COLUMNS/.test(sql)) return [have[table].map((Field) => ({ Field }))];
        for (const m of sql.matchAll(/ADD (?:COLUMN|KEY) (\w+)/g)) { assert.ok(!have[table].includes(m[1])); have[table].push(m[1]); }
        return [{}];
    } };
    await up(db); await up(db);
    assert.deepEqual(have, { ticket_panels: ['panel_id', 'ask_close_button', 'ask_close_hours', 'open_hours', 'closed_text', 'closed_action'], tickets: ['id', 'close_asked_at', 'close_ask_message_id', 'close_due_at', 'idx_close_due'] });
});
