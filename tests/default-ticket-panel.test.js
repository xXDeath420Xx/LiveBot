// The default ticket panel: posted by the bot that serves the server, and its tickets open in the category chosen on the page.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ChannelType } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { createTicket, openCategory } = await import('../interactions/buttons/ticket_create.js');

const G = '100000000000000001', TEXT = '200000000000000001', CATEGORY = '200000000000000002', USER = '300000000000000001';
const run = async (sql) => {
    if (/FROM ticket_config/.test(sql)) return [[{ guild_id: G, ticket_category_id: CATEGORY }]];
    return /^\s*select/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 7 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

function server({ inCategory = 0 } = {}) {
    const did = { created: null };
    const channels = new Map([
        [TEXT, { id: TEXT, type: ChannelType.GuildText }],
        [CATEGORY, { id: CATEGORY, type: ChannelType.GuildCategory, children: { cache: { size: inCategory } } }],
    ]);
    const guild = { id: G, name: 'Test', roles: { cache: new Map(), everyone: { id: G } }, members: { me: { id: '900000000000000001' } },
        channels: { cache: channels, create: async (options) => { did.created = options; throw new Error('far enough'); } } };
    return { guild, did };
}

test('it is posted through the server as its own bot sees it, not through the main bot', () => {
    const src = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    const route = src.slice(src.indexOf("app.post('/manage/:guildId/create-ticket-panel'"), src.indexOf("page=tickets&success=created"));
    assert.ok(route.includes('req.guildObject.channels.fetch(config.panel_channel_id)'));
    assert.doesNotMatch(route, /await client\./);
});

test('a ticket from it opens in the chosen category', async () => {
    const { guild, did } = server();
    const said = [];
    await createTicket({ guild, guildId: G, user: { id: USER, username: 'someone', toString: () => `<@${USER}>` }, client: { user: { id: '900000000000000001' } },
        reply: async (m) => said.push(m), deferReply: async () => {}, editReply: async (m) => said.push(m), followUp: async () => {} });
    assert.equal(did.created?.parent, CATEGORY);
});

test('a category that is gone or full never keeps a ticket from opening', () => {
    assert.equal(openCategory(server().guild, CATEGORY), CATEGORY);
    assert.equal(openCategory(server({ inCategory: 50 }).guild, CATEGORY), null);
    assert.equal(openCategory(server().guild, '200000000000000009'), null);
    assert.equal(openCategory(server().guild, TEXT), null, 'not a category');
    assert.equal(openCategory(server().guild, null), null);
});
