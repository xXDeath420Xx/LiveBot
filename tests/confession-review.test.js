import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';

/*
 * Confessions that wait for staff: the card in the review channel has Approve and Reject buttons, for the people who may
 * decide on the dashboard too. Both take the same path, so a confession is posted once whoever is first. Fakes only.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the handler registry loads modules that need one
const { default: pool } = await import('../utils/db.js');
const { handleConfessModal } = await import('../commands/fun/fun-confess-handler.js');
const { getButtonHandler } = await import('../interactions/handlerRegistry.js');
const { default: confessionRoutes } = await import('../dashboard/routes/features/confessions.js');

const G = '200000000000000001', POSTS = '400000000000000001', REVIEW = '400000000000000002', STAFF = '300000000000000001', MEMBER = '300000000000000002';
let rows, sent, canPost;
const real = pool.execute;
pool.execute = async (sql, p = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/FROM confession_config/.test(s)) return [[{ guild_id: G, enabled: 1, channel_id: POSTS, require_approval: 1, mod_channel_id: REVIEW, cooldown_minutes: 0 }]];
    if (/COUNT\(\*\) as count FROM confessions/.test(s)) return [[{ count: rows.length }]];
    if (/^INSERT INTO confessions/.test(s)) { rows.push({ id: rows.length + 1, guild_id: p[0], confession_number: p[1], content: p[2], channel_id: p[3], message_id: null, approved: 0 }); return [{ insertId: rows.length }]; }
    if (/FROM confessions WHERE id = \?/.test(s)) return [rows.filter(r => r.id === Number(p[0]) && r.guild_id === p[1]).map(r => ({ ...r }))];
    if (/^UPDATE confessions SET approved = \? WHERE id = \? AND guild_id = \? AND approved = 0/.test(s)) {
        const r = rows.find(x => x.id === Number(p[1]) && x.approved === 0);
        if (r) r.approved = p[0];
        return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/^UPDATE confessions SET message_id/.test(s)) { rows.find(x => x.id === Number(p[1])).message_id = p[0]; return [{}]; }
    if (/^UPDATE confessions SET approved = 0/.test(s)) { rows.find(x => x.id === Number(p[0])).approved = 0; return [{}]; }
    return [[]];
};
const channel = (id, name) => ({ id, name, isTextBased: () => true, send: async (m) => { if (id === POSTS && !canPost) throw new Error('Missing Permissions'); sent.push([name, m]); return { id: `90000000000000000${sent.length}` }; } });
const guild = {
    id: G, ownerId: '1', channels: { cache: new Map([[POSTS, channel(POSTS, 'confessions')], [REVIEW, channel(REVIEW, 'staff')]]) },
    members: { fetch: async (id) => ({ id, permissions: { has: (bit) => id === STAFF && bit === PermissionFlagsBits.ManageGuild }, roles: { cache: new Map() } }) },
};
let server;
test.before(async () => {
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    const app = express();
    app.use(confessionRoutes);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
});
test.beforeEach(() => { rows = []; sent = []; canPost = true; });
test.after(async () => { server?.close(); delete global.botManager; pool.execute = real; await pool.end().catch(() => {}); });

async function confess(text = 'I like pineapple on pizza') {
    await handleConfessModal({ customId: 'confession_modal', guild, guildId: G, user: { id: MEMBER }, fields: { getTextInputValue: () => text }, deferReply: async () => {}, editReply: async () => {} });
    const [where, card] = sent.at(-1);
    assert.equal(where, 'staff');
    return { embeds: card.embeds.map(e => e.toJSON()), components: card.components.map(c => c.toJSON()) };
}
async function press(card, label, user = STAFF) {
    const button = card.components[0].components.find(b => b.label === label);
    const calls = [];
    await getButtonHandler(button.custom_id)({
        customId: button.custom_id, guild, guildId: G, user: { id: user }, message: card, deferred: false,
        reply: async (m) => { calls.push(['reply', m]); }, deferUpdate: async () => {}, followUp: async (m) => { calls.push(['followUp', m]); },
        editReply: async (m) => { calls.push(['card', { title: m.embeds[0].toJSON().title, buttons: m.components.length }]); },
    });
    return calls;
}
const dashboard = (id, what) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: `/manage/${G}/confessions/${id}/${what}` }, (res) => { let t = ''; res.on('data', d => { t += d; }); res.on('end', () => resolve([res.statusCode, JSON.parse(t)])); }).on('error', reject).end();
});

test('the review card has both buttons and does not say who sent it; Approve posts it without a name', async () => {
    const card = await confess();
    assert.deepEqual(card.components[0].components.map(b => b.label), ['Approve', 'Reject']);
    assert.doesNotMatch(JSON.stringify(card), new RegExp(MEMBER));
    assert.deepEqual(await press(card, 'Approve'), [['card', { title: 'Confession #1: approved', buttons: 0 }]]);
    const [where, post] = sent.at(-1);
    assert.equal(where, 'confessions');
    assert.match(post.embeds[0].toJSON().description, /pineapple/);
    assert.equal(rows[0].approved, 1);
    assert.ok(rows[0].message_id);
});

test('Reject keeps it private; whoever decides second is told and nothing is posted twice', async () => {
    const card = await confess();
    assert.deepEqual(await dashboard(1, 'reject'), [200, { success: true }]);
    const late = await press(card, 'Approve');
    assert.deepEqual(late[0], ['card', { title: 'Confession #1: rejected', buttons: 0 }]);
    assert.match(late[1][1].content, /already rejected/);
    assert.equal(sent.filter(([where]) => where === 'confessions').length, 0);

    const second = await confess('again');
    const both = await Promise.all([press(second, 'Approve'), dashboard(2, 'approve')]);
    assert.equal(sent.filter(([where]) => where === 'confessions').length, 1, 'posted once');
    assert.ok(both[1][0] === 200 || both[1][0] === 409);
});

test('only people who may do it on the dashboard', async () => {
    const card = await confess();
    const [[kind, answer]] = await press(card, 'Approve', MEMBER);
    assert.equal(kind, 'reply');
    assert.match(answer.content, /Manage Server/);
    assert.equal(answer.flags, MessageFlags.Ephemeral);
    assert.equal(rows[0].approved, 0);
});

test('when the bot cannot post, the confession keeps waiting and staff read why', async () => {
    canPost = false;
    const card = await confess();
    const calls = await press(card, 'Approve');
    assert.equal(calls.length, 1, 'the card keeps its buttons');
    assert.match(calls[0][1].content, /could not post in #confessions/);
    assert.equal(rows[0].approved, 0);
    assert.equal((await dashboard(1, 'approve'))[0], 502);
    assert.equal((await dashboard(99, 'approve'))[0], 404);
});
