/*
 * Whose turn it is on the Tickets page: "Waiting on staff" stayed on a ticket after somebody had answered it from the dashboard, until
 * the page was loaded again, and an answer to modmail said "Sent." although the member takes no DMs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageType, PermissionFlagsBits } from 'discord.js';
import { openPage, demo } from './fixtures/page-script.js';
import pool from '../utils/db.js';
import { handleModmailStaffMessage } from '../core/modmail-manager.js';

const at = (day) => `2026-05-${String(day).padStart(2, '0')}T10:00:00.000Z`;
const row = (id, day, state) => ({
    id, ticket_number: id, subject: `Subject ${id}`, user_id: '100000000000000009', channel_id: `1000000000000001${id}`, created_at: at(day),
    awaiting_response: state === 'staff' ? 1 : 0, last_staff_reply_at: state === 'member' ? at(day + 1) : null,
});
const page = (locals, routes = {}) => openPage({
    view: 'partials/manage/tickets', inline: true, only: 'cfk-tk-page', routes,
    locals: { guild: demo.guild, ticketPanels: [], ticketConfig: null, channels: [], categories: [], roles: [], ...locals },
});
const shown = (p, list) => p.$$(`${list} > .cf-list-item`).map((r) => [r.querySelector('form').dataset.endpoint.split('/').at(-2), r.querySelector('.tk-turn')?.textContent || '']);
const reply = async (p, id, kind = 'ticket') => {
    const form = p.$(`form[data-endpoint$="/${kind}/${id}/reply"]`);
    form.querySelector('input').value = 'Have a look now.';
    await p.submit(form);
    return form.parentElement.querySelector('.tk-reply-status').textContent;
};
const TICKETS = '#cfk-tk-ticket-list';
// As the page's query sorts them: waiting on staff first, then the newest.
const open = [row(14, 20, 'staff'), row(12, 10, 'staff'), row(13, 15, 'member'), row(11, 5, null)];

test('a sent reply: the badge, the number and the order become what a reload shows', async () => {
    const p = await page({ openTickets: open }, { 'POST /manage/': { ok: true } });
    assert.deepEqual(shown(p, TICKETS), [['14', 'Waiting on staff'], ['12', 'Waiting on staff'], ['13', 'Waiting on the member'], ['11', '']]);
    assert.equal(p.text('#cfk-tk-waiting'), '2');

    assert.equal(await reply(p, 12), 'Sent.');
    assert.equal(p.text('#cfk-tk-waiting'), '1');
    const reload = await page({ openTickets: [open[0], open[2], row(12, 10, 'member'), open[3]] });
    assert.deepEqual(shown(p, TICKETS), shown(reload, TICKETS));
    assert.equal(p.$$(`${TICKETS} .is-warn`).length, 1);

    // One nobody had written in, at the very end; and a second answer to the same ticket changes nothing more.
    assert.equal(await reply(p, 11), 'Sent.');
    assert.equal(await reply(p, 12), 'Sent.');
    assert.deepEqual(shown(p, TICKETS), [['14', 'Waiting on staff'], ['13', 'Waiting on the member'], ['12', 'Waiting on the member'], ['11', 'Waiting on the member']]);
});

test('a reply that did not go out changes nothing, and modmail that did not reach the member is not "Sent."', async () => {
    const threads = [row(3, 20, 'staff'), row(2, 10, 'staff')];
    const p = await page({ openTickets: open, openModmail: threads }, {
        'POST /manage/': { status: 409, ok: false, error: 'ticket is closed' },
        [`POST /manage/${demo.guild.id}/modmail/3/reply`]: { ok: true, delivered: false, error: "the member isn't accepting DMs" },
        [`POST /manage/${demo.guild.id}/modmail/2/reply`]: { ok: true, delivered: true },
    });
    p.$('[data-modmail-id="3"]').parentElement.id = 'modmail-list';
    const before = shown(p, TICKETS);
    assert.equal(await reply(p, 14), 'Not sent: ticket is closed');
    assert.deepEqual([shown(p, TICKETS), p.text('#cfk-tk-waiting')], [before, '2']);
    assert.equal(await reply(p, 3, 'modmail'), "Not sent: the member isn't accepting DMs");
    assert.equal(p.$('[data-modmail-id="3"] input').value, 'Have a look now.', 'the text is still there');
    assert.equal(await reply(p, 2, 'modmail'), 'Sent.');
    assert.deepEqual(shown(p, '#modmail-list'), [['3', 'Waiting on staff'], ['2', 'Waiting on the member']]);
    assert.equal(p.text('#cfk-tk-waiting'), '2', 'the number counts tickets');
});

test('modmail from Discord: staff have answered once the member could read it', async (t) => {
    const real = pool.execute;
    t.after(() => { pool.execute = real; });
    const updates = [];
    const thread = { id: 5, user_id: '100000000000000009', channel_id: '100000000000000500', status: 'open' };
    pool.execute = async (sql) => {
        if (/^\s*UPDATE modmail_threads/.test(sql)) updates.push(sql.match(/last_\w+/g).sort().join(' '));
        return [/FROM modmail_threads/.test(sql) ? [thread] : []];
    };
    const answer = async (send) => {
        updates.length = 0;
        const said = [];
        await handleModmailStaffMessage({
            id: '100000000000000900', type: MessageType.Default, content: 'Have a look now.', createdAt: new Date(),
            author: { id: '100000000000000002', username: 'sam', displayAvatarURL: () => 'https://cdn.example/a.png' },
            channel: { id: thread.channel_id }, guild: { id: '100000000000000001', name: 'Maple Hollow', iconURL: () => null },
            member: { displayName: 'Sam', permissions: { has: (f) => f === PermissionFlagsBits.ManageGuild } },
            attachments: new Map(), stickers: new Map(),
            client: { user: { id: '100000000000000003' }, users: { fetch: async () => ({ send }) } },
            react: async () => {}, reply: async (m) => { said.push(m.content); },
        });
        return said;
    };
    assert.deepEqual(await answer(async () => {}), []);
    assert.deepEqual(updates, ['last_activity_at last_staff_reply_at']);
    const closed = Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
    assert.match((await answer(async () => { throw closed; }))[0], /Not delivered/);
    assert.deepEqual(updates, ['last_activity_at'], 'the member still waits');
});
