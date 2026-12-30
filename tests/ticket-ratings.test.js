import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Ticket ratings: the stars and comments members give a closed ticket were saved and shown nowhere. The Tickets page
 * shows the average and the latest ones, of this server only. Fakes only.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const G = '200000000000000001', MEMBER = '300000000000000001', STAFF = '300000000000000002', GONE = '300000000000000003', BOT = '300000000000000004';
const feedback = [
    { guild_id: G, rating: 5, comment: 'Quick & kind <b>', submitted_at: new Date('2026-12-20T10:00:00Z'), id: 41, ticket_number: 7, subject: 'Lost my role', user_id: MEMBER, claimed_by_id: STAFF, closed_by_id: '1' },
    { guild_id: G, rating: 2, comment: null, submitted_at: new Date('2026-12-19T10:00:00Z'), id: 40, ticket_number: null, subject: null, user_id: GONE, claimed_by_id: null, closed_by_id: STAFF },
    { guild_id: G, rating: 4, comment: null, submitted_at: new Date('2026-12-18T10:00:00Z'), id: 39, ticket_number: 5, subject: null, user_id: MEMBER, claimed_by_id: null, closed_by_id: MEMBER },
    { guild_id: G, rating: 3, comment: null, submitted_at: new Date('2026-12-17T10:00:00Z'), id: 38, ticket_number: 4, subject: null, user_id: MEMBER, claimed_by_id: null, closed_by_id: BOT },
    { guild_id: '200000000000000009', rating: 1, comment: 'another server', submitted_at: new Date(), id: 99, ticket_number: 1, subject: 'x', user_id: MEMBER, claimed_by_id: null, closed_by_id: null },
];
const real = pool.execute;
pool.execute = async (sql, [guildId]) => {
    if (/FROM ticket_config/.test(sql)) return [[]];
    assert.match(sql, /JOIN tickets t ON t\.id = f\.ticket_id\s+WHERE t\.guild_id = \?/, 'only this server');
    const mine = feedback.filter(f => f.guild_id === guildId);
    if (/AVG/.test(sql)) return [[{ n: mine.length, average: mine.length ? String(mine.reduce((a, f) => a + f.rating, 0) / mine.length) : null }]];
    return [mine];
};
test.after(async () => { pool.execute = real; await pool.end().catch(() => {}); });

const members = new Map([[MEMBER, { displayName: 'Robin' }], [STAFF, { displayName: 'Sam' }]]);
const guild = { id: G, name: 'Test server', members: { cache: members }, client: { user: { id: BOT }, users: { cache: new Map() } } };
const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
const page = (section) => createViewEngine({ viewsDir: views, cache: false })
    .renderFile(path.join(views, 'partials/manage/tickets.ejs'), { guild, ticketPanels: [], ticketConfig: null, channels: [], categories: [], roles: [], ...section })
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '').replace(/\s+/g, ' ');
const ratingsOf = (html) => /<h2[^>]*id="tk-ratings-title">[\s\S]*?<\/section>/.exec(html)[0];

test('the page gets the average and the latest ratings of its own server', async () => {
    const { ticketRatings } = await loadManageSection('tickets', G, guild);
    assert.equal(ticketRatings.count, 4);
    assert.equal(ticketRatings.average, 3.5);
    assert.deepEqual(ticketRatings.latest.map(r => [r.rating, r.member, r.staff]), [[5, 'Robin', 'Sam'], [2, null, 'Sam'], [4, 'Robin', null], [3, 'Robin', null]],
        'a member who closed their own ticket, or the bot, did not help');
});

test('it shows them: the stars, the comment as text, who helped, and the ticket behind it', async () => {
    const html = ratingsOf(page(await loadManageSection('tickets', G, guild)));
    assert.match(html, /3\.5 of 5 on average, 4 ratings/);
    assert.match(html, /5 of 5<\/span> <span>#7 Lost my role<\/span>/);
    assert.match(html, /Quick &amp; kind &lt;b&gt;/);
    const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    assert.match(text, /From Robin Helped by Sam/);
    assert.match(text, new RegExp(`2 of 5 Support ticket From ${GONE} Helped by Sam`), 'a name the page does not have yet is looked up in the browser');
    assert.match(html, new RegExp(`data-user-id="${GONE}"`));
    assert.doesNotMatch(text.slice(text.indexOf('4 of 5')), /Helped by/);
    assert.match(html, /data-tk-view="41"/, 'Details opens the ticket');
});

test('a server without ratings, or a page without the data, says so', async () => {
    assert.match(ratingsOf(page(await loadManageSection('tickets', '200000000000000005', guild))), /No ratings yet\./);
    assert.match(ratingsOf(page({})), /No ratings yet\./);
});
