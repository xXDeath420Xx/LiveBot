import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

/*
 * Quiet tickets: per panel, staff are reminded when a member waits too long, and a ticket nobody writes in is closed
 * after a notice a day before. Both are off unless a number of days is set. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { quietState, runQuietTickets } = await import('../core/ticket-quiet.js');
const { reopenTicket } = await import('../core/ticket-manager.js');
const { default: panelRoutes } = await import('../dashboard/routes/features/ticket-panels.js');
const { up } = await import('../migrations/617_quiet_tickets.js');
const real = { execute: pool.execute, query: pool.query };
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const DAY = 86_400_000, now = Date.UTC(2026, 11, 20, 12);
const ago = (d) => new Date(now - d * DAY);
const G = '200000000000000001', MEMBER = '300000000000000001', STAFF = '300000000000000002', ROLE = '500000000000000001', ROLE2 = '500000000000000002', CH = '400000000000000001';
const steps = (t) => quietState({ created_at: ago(10), ...t }, now).steps;

test('nothing is due while both settings are off', () => {
    assert.deepEqual(steps({ last_user_reply_at: ago(9) }), []);
    assert.deepEqual(steps({ last_user_reply_at: ago(9), remind_staff_days: null, close_quiet_days: 0 }), []);
});

test('staff are reminded once for each wait', () => {
    const t = { remind_staff_days: 2 };
    assert.deepEqual(steps(t), ['remind'], 'opened and never answered');
    assert.deepEqual(steps({ ...t, last_user_reply_at: ago(0.5) }), ['remind'], 'writing again does not restart the wait for a first answer');
    assert.deepEqual(steps({ ...t, staff_reminded_at: ago(1) }), [], 'already reminded');
    assert.deepEqual(steps({ ...t, last_staff_reply_at: ago(3), last_user_reply_at: ago(5) }), [], 'staff had the last word');
    assert.deepEqual(steps({ ...t, last_staff_reply_at: ago(5), last_user_reply_at: ago(1) }), [], 'a new wait has to last as long');
    assert.deepEqual(steps({ ...t, last_staff_reply_at: ago(5), last_user_reply_at: ago(3), staff_reminded_at: ago(8) }), ['remind'], 'a new wait, a new reminder');
});

test('a ticket closes only after its member was told a day before, and a message keeps it open', () => {
    const t = { close_quiet_days: 7, last_user_reply_at: ago(9), last_staff_reply_at: ago(8) };
    assert.deepEqual(steps({ ...t, last_staff_reply_at: ago(5) }), []);
    assert.deepEqual(steps({ ...t, last_staff_reply_at: ago(6) }), ['warn']);
    assert.deepEqual(steps(t), ['warn'], 'long quiet when the setting is switched on: told first, not closed at once');
    assert.deepEqual(steps({ ...t, close_warned_at: ago(0.5) }), [], 'told less than a day ago');
    assert.deepEqual(steps({ ...t, close_warned_at: ago(1) }), ['close']);
    assert.deepEqual(steps({ ...t, close_warned_at: ago(1), last_user_reply_at: ago(0.2) }), [], 'somebody wrote');
    assert.deepEqual(steps({ ...t, close_warned_at: ago(8.5), last_staff_reply_at: ago(8) }), ['warn'], 'a notice from before that message does not count');
    assert.deepEqual(steps({ ...t, close_warned_at: ago(1), reopened_at: ago(0.5) }), [], 'reopened: the days start again');
});

/** The bot in one server with one ticket channel; `db.updates` lists the marks set on the ticket. */
function world(ticket, { messages = [], panel = {}, fetchError = null, sendFails = false, before617 = false } = {}) {
    const sent = [], updates = [], closed = [];
    const row = { id: 9, guild_id: G, panel_id: 3, channel_id: CH, user_id: MEMBER, claimed_by_id: null, created_at: ago(10), ...ticket };
    const channel = {
        id: CH, messages: { fetch: async () => new Map(messages.map((m, i) => [String(i), { author: { id: m.by, bot: !!m.bot }, createdTimestamp: ago(m.days).getTime() }])) },
        send: async (p) => { if (sendFails) throw new Error('Missing Permissions'); sent.push({ content: p.content, text: p.embeds[0].toJSON().description, mentions: p.allowedMentions }); },
    };
    const guild = { id: G, roles: { cache: new Set([ROLE, ROLE2]) }, channels: { fetch: async () => { if (fetchError) throw Object.assign(new Error('x'), { code: fetchError }); return channel; } } };
    const client = { user: { id: '1' }, guilds: { cache: new Map([[G, guild]]) }, channels: { fetch: async () => channel } };
    const db = { execute: async (sql, p) => {
        if (/FROM tickets t/.test(sql)) { if (before617) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); return [[row]]; }
        if (/FROM ticket_panels/.test(sql)) return [[{ panel_id: 3, support_role_id: ROLE, support_role_ids: `["${ROLE2}"]`, ...panel }]];
        updates.push([/SET\s+(\w+)/.exec(sql)[1], p[0]]);
        return [{ affectedRows: 1 }];
    } };
    const close = async (c, g, ch, t, closer, pn, reason) => { closed.push(reason); return { success: true }; };
    const run = (over = {}) => runQuietTickets({ db, now, botManager: { getClientForGuild: () => client }, close, ...over });
    return { sent, updates, closed, run };
}

test('the reminder mentions the staff roles, or only whoever claimed the ticket', async () => {
    const w = world({ remind_staff_days: 3 });
    assert.deepEqual(await w.run(), { reminded: 1, warned: 0, closed: 0 });
    assert.deepEqual(w.sent, [{ content: `<@&${ROLE}> <@&${ROLE2}>`, text: 'This ticket has been waiting for an answer from staff for 10 days.', mentions: { parse: [], users: [], roles: [ROLE, ROLE2] } }]);
    assert.deepEqual(w.updates, [['staff_reminded_at', 9]]);

    const claimed = world({ remind_staff_days: 3, claimed_by_id: STAFF });
    await claimed.run();
    assert.deepEqual([claimed.sent[0].content, claimed.sent[0].mentions], [`<@${STAFF}>`, { parse: [], users: [STAFF], roles: [] }]);
});

test('the notice mentions the member and says when; the close is an ordinary close with its reason', async () => {
    const w = world({ close_quiet_days: 7, last_staff_reply_at: ago(6) });
    await w.run();
    assert.equal(w.sent[0].content, `<@${MEMBER}>`);
    assert.equal(w.sent[0].text, `Nobody has written here for 6 days. This ticket closes <t:${(now + DAY) / 1000}:R> unless somebody writes a message in it.`);
    assert.deepEqual(w.updates, [['close_warned_at', 9]]);
    assert.equal(w.closed.length, 0);

    const due = world({ close_quiet_days: 7, last_staff_reply_at: ago(8), close_warned_at: ago(1.1) });
    assert.deepEqual(await due.run(), { reminded: 0, warned: 0, closed: 1 });
    assert.deepEqual(due.closed, ['Nobody wrote in it for 8 days']);
    assert.equal(due.sent[0].content, undefined, 'no ping');

    const failed = world({ close_quiet_days: 7, last_staff_reply_at: ago(8), close_warned_at: ago(1.1) });
    await failed.run({ close: async () => ({ success: false, error: new Error('no') }) });
    assert.deepEqual(failed.updates, [['close_warned_at', 9]], 'tried again a day later, not every hour');
});

test('what the bot missed while it was away counts, and other bots do not', async () => {
    const w = world({ remind_staff_days: 3, close_quiet_days: 5 }, { messages: [{ by: '7', bot: true, days: 0.1 }, { by: STAFF, days: 1 }, { by: MEMBER, days: 2 }] });
    assert.deepEqual(await w.run(), { reminded: 0, warned: 0, closed: 0 });
    assert.deepEqual(w.sent, []);
    const bots = world({ remind_staff_days: 3 }, { messages: [{ by: '7', bot: true, days: 0.1 }] });
    assert.equal((await bots.run()).reminded, 1);
});

test('nothing is marked when the post failed; a channel that is gone closes the ticket quietly', async () => {
    const w = world({ close_quiet_days: 7 }, { sendFails: true });
    await w.run();
    assert.deepEqual(w.updates, [], 'so the member is told before anything closes');
    const gone = world({ close_quiet_days: 7 }, { fetchError: 10003 });
    await gone.run();
    assert.deepEqual(gone.updates, [['status', CH]]);
    const elsewhere = world({ close_quiet_days: 7, remind_staff_days: 1 }, { fetchError: 'GuildChannelUnowned' });
    await elsewhere.run();
    assert.deepEqual([elsewhere.sent, elsewhere.updates, elsewhere.closed], [[], [['status', CH]], []], 'a channel of another server is not this ticket\'s: nothing is posted in it');
    const down = world({ close_quiet_days: 7 }, { fetchError: 500 });
    await down.run();
    assert.deepEqual(down.updates, [], 'Discord not answering is not a deleted channel');
    assert.deepEqual(await world({}, { before617: true }).run(), { reminded: 0, warned: 0, closed: 0 });
    assert.deepEqual(await world({ remind_staff_days: 1 }).run({ botManager: { getClientForGuild: () => null } }), { reminded: 0, warned: 0, closed: 0 });
});

test('reopening starts the days again, also before the migration', async () => {
    for (const missing of [false, true]) {
        const sql = [];
        const db = { execute: async (s) => { sql.push(s); if (/reopened_at/.test(s) && missing) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); return [{ affectedRows: 1 }]; } };
        const channel = { id: CH, name: 't', permissionOverwrites: { cache: new Map(), edit: async () => {}, delete: async () => {} }, send: async () => {} };
        const out = await reopenTicket({ client: { users: { fetch: async () => null } }, guild: { id: G }, channel, ticket: { id: 9, user_id: MEMBER, ticket_number: 1 }, panel: null, actor: { id: STAFF }, db });
        assert.equal(out.ok, true);
        assert.ok(sql.some(s => /SET reopened_at = NOW\(\)/.test(s)));
    }
});

// ── the settings on a panel ─────────────────────────────────────────────────────────────────
async function save(method, body, { migrated = true } = {}) {
    const writes = [];
    pool.query = async (sql) => { assert.match(sql, /SHOW COLUMNS FROM ticket_panels/); return [[{ Field: 'panel_name' }, ...(migrated ? [{ Field: 'remind_staff_days' }, { Field: 'close_quiet_days' }] : [])]]; };
    pool.execute = async (sql, p) => { if (/ticket_panels/.test(sql)) writes.push([sql, p]); return [{ insertId: 5, affectedRows: 1 }]; };   // the server log reads its colours in between
    const app = express().use(express.json()).use(panelRoutes);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/${G}/ticket-panels${method === 'PATCH' ? '/5' : ''}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json(), writes };
    } finally { server.close(); }
}
const panel = { panel_name: 'Help', ticket_category_id: '600000000000000001', support_role_id: ROLE };

test('a panel saves both numbers, empty is off, and a wrong one is explained', async () => {
    const made = await save('POST', { ...panel, remind_staff_days: '2', close_quiet_days: '7' });
    assert.equal(made.status, 200);
    const [sql, values] = made.writes[0];
    assert.equal(sql.match(/\?/g).length, values.length);
    assert.match(sql, /web_twitch_required, remind_staff_days, close_quiet_days\s*\)/);
    assert.deepEqual(values.slice(-2), [2, 7]);
    assert.deepEqual((await save('POST', panel)).writes[0][1].slice(-2), [null, null], 'off unless asked for');

    const changed = await save('PATCH', { remind_staff_days: '', close_quiet_days: '14' });
    assert.match(changed.writes[0][0], /SET remind_staff_days = \?, close_quiet_days = \?/);
    assert.deepEqual(changed.writes[0][1].slice(0, 2), [null, 14]);
    const wrong = await save('PATCH', { close_quiet_days: '1' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'Close quiet tickets after must be a whole number of days from 2 to 365, or empty for off.');
    assert.equal((await save('PATCH', { remind_staff_days: '1.5' })).status, 400);
});

test('until the migration has run a panel still saves, without the two numbers', async () => {
    const made = await save('POST', { ...panel, remind_staff_days: '2' }, { migrated: false });
    assert.equal(made.status, 200);
    assert.doesNotMatch(made.writes[0][0], /remind_staff_days/);
    assert.equal(made.writes[0][0].match(/\?/g).length, made.writes[0][1].length);
    const changed = await save('PATCH', { panel_name: 'Help', remind_staff_days: '2' }, { migrated: false });
    assert.equal(changed.status, 200);
    assert.doesNotMatch(changed.writes[0][0], /remind_staff_days/);
});

test('migration 617 adds the columns once', async () => {
    const have = { ticket_panels: ['panel_id'], tickets: ['id'] };
    const db = { query: async (sql) => {
        const table = /(?:FROM|TABLE) (\w+)/.exec(sql)[1];
        if (/^SHOW/.test(sql)) return [have[table].map(Field => ({ Field }))];
        for (const m of sql.matchAll(/ADD COLUMN (\w+)/g)) { assert.ok(!have[table].includes(m[1])); have[table].push(m[1]); }
        return [{}];
    } };
    await up(db);
    await up(db);
    assert.deepEqual(have, { ticket_panels: ['panel_id', 'remind_staff_days', 'close_quiet_days'], tickets: ['id', 'staff_reminded_at', 'close_warned_at', 'reopened_at'] });
});
