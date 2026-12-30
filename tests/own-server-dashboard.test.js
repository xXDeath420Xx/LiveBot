import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { EmbedBuilder, WebhookClient } from 'discord.js';
import { dashboardRoutes } from './fixtures/dashboard-routes.js';
import { twoServers, HERE, THERE, OURS, THEIRS, GONE, MSG, STAFF, ROLE, EMOJI } from './fixtures/two-servers.js';

/*
 * What a page of one server can have the bot do with a channel id: only what is in that server. In each test the bot is in a second
 * server too, and the request, or the row it is about, names a channel there. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: logger } = await import('../utils/logger.js');
const { guildChannel, channelIn } = await import('../utils/guild-channel.js');
const { foreignId } = await import('../dashboard/middleware/same-server.js');
const { askableServer } = await import('../dashboard/services/guild-access.js');
const { default: reactionRoles } = await import('../dashboard/routes/api/features/reactionRoles.js');
const { default: olderReactionRoles } = await import('../dashboard/routes/features/reaction-roles.js');
const roles = await import('../core/reaction-role-manager.js');
const { default: todoRoutes } = await import('../dashboard/routes/api/features/todo.js');
const { default: todo } = await import('../commands/admin/todo.js');
const { default: customBot } = await import('../dashboard/routes/api/features/custom-bot.js');
const { default: communitySupport } = await import('../dashboard/routes/features/community-support.js');
const { default: kofi } = await import('../dashboard/routes/webhooks/kofi.js');
const { announce: windrose } = await import('../dashboard/services/windrose-announce.js');
const { default: encryption } = await import('../utils/encryption.js');
const real = { execute: pool.execute, query: pool.query };
test.after(async () => { Object.assign(pool, real); delete globalThis.botManager; await pool.end().catch(() => {}); });

/** The database: `rows` answers a SELECT by the table's name; what is written is kept. */
function database(rows = {}) {
    const wrote = [];
    pool.execute = pool.query = async (sql, p = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (/^SELECT/i.test(q)) { const t = q.match(/FROM (\w+)/i)?.[1]; return [(typeof rows[t] === 'function' ? rows[t](q, p) : rows[t]) ?? []]; }
        wrote.push([q, p]);
        return [{ affectedRows: 1, insertId: 7 }];
    };
    return wrote;
}
const known = { pool, logger, guildChannel, channelIn, EmbedBuilder, foreignId, askableServer, liveConfigAccess: async () => ({ ok: true }) };
const params = { guildId: HERE };

/** Ask a router as the page does, on 127.0.0.1. */
async function ask(router, w, method, path, body) {
    const app = express().use('/kofi', router).use(express.json(), (req, _res, next) => {
        Object.assign(req, { user: { id: STAFF, username: 'kestrel', guilds: [{ id: HERE, permissions: '32' }] }, isAuthenticated: () => true, guildObject: w.guild, botClient: w.client });
        next();
    });
    app.use('/api/guilds/:guildId/page', router);
    app.use('/older', router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        const form = body instanceof URLSearchParams;
        const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: form ? {} : { 'content-type': 'application/json' }, body: form || !body ? body : JSON.stringify(body) });
        const text = await r.text();
        return [r.status, text ? JSON.parse(text) : null];
    } finally { server.close(); }
}

test('smart purge: a rule is only saved with channels of the server', async () => {
    const go = dashboardRoutes({ from: 'const purgeLines = ', to: "app.post('/manage/:guildId/purge-rule/toggle'", known: { ...known, configCache: { invalidate() {} } } });
    const rule = { channel_id: OURS, ttl_unit: '3600', ttl_value: '24', name: 'Old posts' };
    twoServers().install();
    for (const body of [{ ...rule, channel_id: THEIRS }, { ...rule, log_channel_id: THEIRS }, { ...rule, channel_id: GONE }]) {
        const wrote = database();
        const r = await go('post /manage/:guildId/purge-rule/add', { params, body });
        assert.match(r.to, /error=pick_a_text_channel_in_this_server$/);
        assert.deepEqual(wrote, []);
    }
    const wrote = database();
    assert.match((await go('post /manage/:guildId/purge-rule/add', { params, body: { ...rule, log_channel_id: OURS } })).to, /success=rule_added$/);
    assert.equal(wrote.length, 1);
    assert.deepEqual(wrote[0][1].filter((v) => v === OURS).length, 2, 'the channel and the one for the report');
    assert.match((await go('post /manage/:guildId/purge-rule/add', { params, body: { ...rule, log_channel_id: '' } })).to, /success=rule_added$/, 'without a channel for the report');
});

test('a birthday card posts only in the server it is connected to', async () => {
    const go = dashboardRoutes({ from: "app.post('/card/:shareToken/connect-discord'", to: '// Freeze/unfreeze card', known: { ...known, refuseReward: async () => null } });
    const route = 'post /card/:shareToken/connect-discord';
    const card = { id: 5, slug: 'ada', creator_user_id: STAFF, card_name: 'For Ada', recipient_name: 'Ada' };
    const as = (body) => ({ params: { shareToken: 'ada' }, body: { guild_id: HERE, ...body }, user: { id: STAFF, username: 'kestrel', guilds: [{ id: HERE, permissions: '32' }] } });
    const rows = { birthday_cards: [card], birthday_card_signatures: [{ c: 2 }] };

    const w = twoServers({ cached: false }).install();   // an archived thread of the other server
    for (const body of [{ announcement_channel_id: THEIRS }, { card_channel_id: THEIRS }]) {
        const wrote = database(rows);
        const r = await go(route, as(body));
        assert.deepEqual([r.status, r.json], [400, { error: 'That channel is not in this server.' }]);
        assert.deepEqual([wrote, w.theirs, w.ours], [[], [], []]);
    }
    const wrote = database(rows);
    assert.deepEqual((await go(route, as({ announcement_channel_id: OURS }))).json, { success: true });
    assert.deepEqual([w.did(), w.theirs], [['send'], []]);
    assert.deepEqual(wrote.at(-1)[1], [MSG, OURS, 5]);
});

test('a card is connected by somebody who manages that server now, not only when they signed in', async () => {
    const route = 'post /card/:shareToken/connect-discord';
    const signedIn = { id: STAFF, username: 'kestrel', guilds: [{ id: HERE, permissions: '32' }] };
    for (const [ok, status] of [[false, 403], [true, 200]]) {
        const go = dashboardRoutes({ from: "app.post('/card/:shareToken/connect-discord'", to: '// Freeze/unfreeze card', known: { ...known, refuseReward: async () => null, liveConfigAccess: async () => ({ ok }) } });
        const w = twoServers().install();
        const wrote = database({ birthday_cards: [{ id: 5, slug: 'ada', creator_user_id: STAFF, recipient_name: 'Ada' }], birthday_card_signatures: [{ c: 2 }] });
        const r = await go(route, { params: { shareToken: 'ada' }, body: { guild_id: HERE, announcement_channel_id: OURS }, user: signedIn });
        assert.equal(r.status, status);
        assert.deepEqual([w.did(), wrote.length > 0], ok ? [['send'], true] : [[], false]);
    }
    // A server none of our bots is in, and one whose bot is still connecting: nothing is saved.
    const go = dashboardRoutes({ from: "app.post('/card/:shareToken/connect-discord'", to: '// Freeze/unfreeze card', known: { ...known, refuseReward: async () => null } });
    for (const [starting, status, error] of [[false, 403, 'The bot is not in this server.'], [true, 503, 'The bot is still starting. Try again in a minute.']]) {
        twoServers().install();
        globalThis.botManager.isStarting = () => starting;
        const wrote = database({ birthday_cards: [{ id: 5, slug: 'ada', creator_user_id: STAFF, recipient_name: 'Ada' }] });
        const r = await go(route, { params: { shareToken: 'ada' }, body: { guild_id: '200000000000000009' }, user: { ...signedIn, guilds: [{ id: '200000000000000009', permissions: '32' }] } });
        assert.deepEqual([r.status, r.json, wrote], [status, { error }, []]);
    }
});

test('a cover is drawn for a card of this server, and its file is named after that card', async () => {
    const drawn = [];
    const load = async () => ({ generateImage: async () => ({ buffer: Buffer.from('x'), contentType: 'image/png' }), persistImage: async (_b, o) => { drawn.push(o.prefix); return { url: '/uploads/x.png' }; } });
    const go = dashboardRoutes({ from: "app.post('/manage/:guildId/birthday/generate-cover'", to: '// Thank You message', known: { ...known, load } });
    const ask = (cardId) => go('post /manage/:guildId/birthday/generate-cover', { params, body: { cardId, prompt: 'balloons' } });
    database({ birthday_cards: [] });   // a card of another server, or no card at all
    for (const id of ['7', 'x/../../../elsewhere/x']) assert.match((await ask(id)).to, /error=card_not_found$/);
    assert.deepEqual(drawn, []);
    const wrote = database({ birthday_cards: [{ id: 5 }] });
    assert.match((await ask('5')).to, /success=cover_generated$/);
    assert.deepEqual([drawn, wrote.length], [['ai_cover_5'], 1]);
});

test('custom embeds: posted, changed and deleted in their own server only, whatever channel the row names', async () => {
    const block = { from: 'function customEmbedInputError', to: '// SCHEDULED PURGE ROUTES' };
    const form = { channel_id: OURS, title: 'Rules', color: '#a78bfa', embedId: '3' };
    for (const [channel, theirs] of [[THEIRS, true], [OURS, false]]) {
        const w = twoServers().install();
        const go = dashboardRoutes({ ...block, known: { ...known, client: w.client } });
        const row = { id: 3, guild_id: HERE, channel_id: channel, message_id: null, title: 'Rules', color: '#a78bfa' };
        database({ custom_embeds: [row] });
        const posted = await go('post /api/guilds/:guildId/custom-embeds/:embedId/post', { params: { ...params, embedId: '3' } });
        row.message_id = MSG;
        await go('post /manage/:guildId/edit-custom-embed', { params, body: { ...form, action: 'update_discord' } });
        await go('post /manage/:guildId/delete-custom-embed', { params, body: { embedId: '3' } });
        assert.deepEqual(w.theirs, [], 'nothing in the other server');
        assert.deepEqual(posted.json, theirs ? { success: false, error: 'Channel not found' } : { success: true, message_id: MSG });
        assert.deepEqual(w.did(), theirs ? [] : ['send', 'read', 'edit', 'read', 'delete']);
    }
    const w = twoServers().install();
    const go = dashboardRoutes({ ...block, known: { ...known, client: w.client } });
    database();
    assert.match((await go('post /manage/:guildId/create-custom-embed', { params, body: { ...form, action: 'post' } })).to, /success=created$/);
    assert.match((await go('post /manage/:guildId/create-custom-embed', { params, body: { ...form, channel_id: THEIRS, action: 'post' } })).to, /error=pick_a_text_channel/);
    assert.deepEqual([w.did(), w.theirs], [['send'], []]);
});

test('commission filter: giving a message back, or removing one, happens in the server', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        const go = dashboardRoutes({ from: "app.post('/manage/:guildId/commission-filter/undo'", to: '    // TIKTOK ROUTES', known: { ...known, invalidateCommission() {}, invalidateLinkPolicy() {} } });
        const wrote = database({ commission_spam_decisions: [{ id: 9, guild_id: HERE, channel_id: channel, message_id: MSG, user_id: STAFF, content: 'My art', via: 'phrase' }] });
        await go('post /manage/:guildId/commission-filter/undo', { params, body: { removal_id: '9' } });
        await go('post /manage/:guildId/commission-filter/review', { params, body: { decision_id: '9', decision: 'confirm' } });
        assert.deepEqual([w.did(), w.theirs], [channel === OURS ? ['send', 'delete'] : [], []]);
        assert.deepEqual(wrote.at(-1)[1].slice(0, 2), ['confirmed', channel === OURS ? 1 : 0], 'and the page does not claim it was removed');
    }
});

test('an answer to modmail reaches the member, and its copy only a channel of the server', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        const go = dashboardRoutes({ from: "app.post('/manage/:guildId/modmail/:threadId/reply'", to: "app.post('/manage/:guildId/birthday/update-card'", known });
        database({ modmail_threads: [{ id: 2, user_id: STAFF, channel_id: channel, status: 'open' }] });
        const r = await go('post /manage/:guildId/modmail/:threadId/reply', { params: { ...params, threadId: '2' }, body: { content: 'Hello' } });
        assert.deepEqual([r.json.ok, r.json.delivered, w.dms.length], [true, true, 1]);
        assert.deepEqual([w.did(), w.theirs], [channel === OURS ? ['send'] : [], []]);
    }
});

const panel = (channel, more = {}) => ({ id: 6, guild_id: HERE, channel_id: channel, message_id: MSG, panel_name: 'Colours', interaction_type: 'reaction', panel_mode: 'normal', embed_color: '#a78bfa', ...more });
const mapping = { id: 60, panel_id: 6, role_id: ROLE, emoji_id: EMOJI, label: 'Red', button_style: 'primary', used: 1 };

test('role panels: posted, refreshed, moved and deleted in their own server only', async () => {
    const page = { from: '// ===== REACTION ROLE MANAGEMENT ROUTES =====', to: '// API route to post reaction role panel to Discord' };
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers({ cached: false }).install();
        const here = channel === OURS;
        const row = panel(channel);
        database({ reaction_role_panels: () => [row], reaction_role_mappings: () => [{ ...mapping, ...row, id: 60 }] });
        const nothing = (what, want) => { assert.deepEqual(w.theirs, [], `${what}: the other server`); if (!here) assert.deepEqual(w.ours, [], what); else assert.ok(w.did().includes(want), `${what}: ${want} in its own channel, was ${w.did()}`); w.ours.length = 0; };

        const at = { guildId: HERE, panelId: 6, botClient: w.client };
        assert.equal(await roles.refreshPanelMessage(at), here ? 'updated' : 'message_gone');
        nothing('refresh', 'edit');
        assert.equal((await roles.postPanelMessage({ panel: row, mappings: [mapping], botClient: w.client })).ok, here);
        nothing('post', 'send');
        assert.equal(await roles.deleteStoredPanel(at), true, 'the row goes either way');
        nothing('delete', 'delete');
        const manager = new roles.default(w.client);
        await manager.removeRoleFromPanel(HERE, MSG, ROLE);
        nothing('/manage roles remove-role', 'unreact');

        const go = dashboardRoutes({ ...page, known: { ...known, client: w.client, preparePanelSave: async () => ({ images: {}, embed: {}, ignored: [], unsupported: [] }), isPanelColumnsUnknown: () => false } });
        await go('post /manage/:guildId/repost-rr-panel', { params, body: { panelId: '6' } });
        nothing('the Repost button', 'send');
        await go('post /manage/:guildId/remove-rr-mapping', { params, body: { mappingId: '60' } });
        nothing('taking a role off', 'read');

        await ask(reactionRoles, w, 'DELETE', `/api/guilds/${HERE}/page/panels/6/mappings/60`);
        nothing('taking a role off, newer page', 'unreact');
        const [status] = await ask(reactionRoles, w, 'PUT', `/api/guilds/${HERE}/page/panels/6`, { channel_id: here ? GONE : OURS });
        assert.deepEqual([status, w.theirs, w.ours], [here ? 400 : 200, [], []], 'moving it to another channel takes no message down anywhere else');
    }
});

test('a role panel is only saved with a channel of the server', async () => {
    const w = twoServers({ cached: false }).install();
    const wrote = database({ reaction_role_panels: [panel(OURS)], reaction_role_mappings: [mapping] });
    const go = dashboardRoutes({ from: "app.post('/manage/:guildId/create-rr-panel'", to: '// Delete reaction role panel', known: { ...known, preparePanelSave: async () => ({ images: {}, embed: {}, ignored: [], unsupported: [] }), isPanelColumnsUnknown: () => false } });
    const create = (channel_id) => go('post /manage/:guildId/create-rr-panel', { params, body: { panel_name: 'Colours', channel_id } });
    assert.match((await create(THEIRS)).to, /error=not_this_server$/);
    assert.deepEqual(await ask(reactionRoles, w, 'PUT', `/api/guilds/${HERE}/page/panels/6`, { channel_id: THEIRS }), [400, { error: 'That channel is not in this server.' }]);
    const body = (channel_id) => ({ channel_id, panel_name: 'Colours', roles: [{ role_id: ROLE, emoji_id: EMOJI }] });
    assert.deepEqual(await ask(olderReactionRoles, w, 'POST', `/older/${HERE}/reaction-roles`, body(THEIRS)), [400, { error: 'That channel is not in this server.' }]);
    assert.deepEqual([wrote, w.theirs, w.ours], [[], [], []], 'the old panel stays where it is');
    assert.match((await create(OURS)).to, /success=panel_created/);
    assert.equal((await ask(olderReactionRoles, w, 'POST', `/older/${HERE}/reaction-roles`, body(OURS)))[0], 201);
});

test('task lists: the message is kept up to date and taken down in its own server only', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        const done = channel === OURS ? (...what) => what : () => [];
        const wrote = database({ todo_lists: [{ id: 4, guild_id: HERE, channel_id: channel, message_id: MSG, title: 'To do' }], todo_items: [{ id: 1, task: 'Buy tea', completed: 0, position: 1, n: 1, next: 2 }] });
        const at = `/api/guilds/${HERE}/page/4`;
        assert.equal((await ask(todoRoutes, w, 'POST', `${at}/items`, { task: 'Buy milk' }))[0], 200);
        assert.equal((await ask(todoRoutes, w, 'DELETE', at))[0], 200);
        assert.deepEqual([w.did(), w.theirs], [done('read', 'edit', 'read', 'delete'), []], 'the page');
        w.ours.length = 0;
        for (const sub of ['clear', 'reset']) await todo.execute({ client: w.client, guildId: HERE, channelId: channel, user: { id: STAFF }, options: { getSubcommand: () => sub, getString: () => null, getInteger: () => null }, reply: async () => {} });
        assert.deepEqual([w.did(), w.theirs], [done('read', 'edit', 'read', 'delete'), []], '/todo');
        assert.equal(wrote.filter(([q]) => /^DELETE FROM todo_lists/.test(q)).length, 2, 'the list itself goes either way');
    }
});

test('taking a bot away removes its live posts in its own server only', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        database({ guild_bot_mapping: [{ bot_id: 'one', guild_id: HERE }], custom_bots: [{ bot_id: 'one', self_service: 1, owner_user_id: STAFF }], live_announcements: [{ id: 1, guild_id: HERE, channel_id: channel, message_id: MSG }] });
        assert.equal((await ask(customBot, w, 'DELETE', `/api/guilds/${HERE}/page`))[0], 200);
        assert.deepEqual([w.did(), w.theirs], [channel === OURS ? ['read', 'delete'] : [], []]);
    }
});

test('community support: the bot\'s answer is posted again in its own server only', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        database({ community_support_entries: [{ id: 3, guild_id: HERE, channel_id: channel, message_id: MSG, user_id: STAFF, entry_type: 'raid', target_username: 'ada', points_awarded: 5 }] });
        const [status] = await ask(communitySupport, w, 'POST', `/older/${HERE}/community-support/entries/3/repost`);
        assert.equal(status, channel === OURS ? 200 : 404);
        assert.deepEqual(w.theirs, []);
        assert.equal(w.did().includes('reply'), channel === OURS);
    }
});

test('a tip on Ko-fi and the news of the game server are posted in the server\'s own channel only', async () => {
    for (const channel of [THEIRS, OURS]) {
        const w = twoServers().install();
        database({ kofi_config: [{ guild_id: HERE, enabled: 1, webhook_token: 'abc', verification_token: JSON.stringify(encryption.encrypt('secret')), announce_channel_id: channel }], guild_feature_config: [{ guild_id: HERE, config: { enabled: true, announce_channel_id: channel } }] });
        const tip = { verification_token: 'secret', message_id: 'k-1', type: 'Donation', amount: '3.00', currency: 'USD', from_name: 'Ada', is_public: true };
        assert.equal((await ask(kofi, w, 'POST', '/kofi/abc', new URLSearchParams({ data: JSON.stringify(tip) })))[0], 200);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal((await windrose(w.client, { title: 'Restart', description: 'In five minutes.' })).sent, channel === OURS ? 1 : 0);
        assert.deepEqual([w.did(), w.theirs], [channel === OURS ? ['send', 'send'] : [], []]);
    }
});

test('webhook links: a server saves them for its own channels, and nobody else\'s link is ever used for its log or its alerts', async () => {
    const { sendLogEmbed } = await import('../core/log-manager.js');
    const { getWebhookClient } = await import('../utils/announcer.js');
    const link = (id) => `https://discord.com/api/webhooks/${id}/${'x'.repeat(68)}`, theirLink = link('600000000000000001'), ownLink = link('600000000000000002');
    const go = dashboardRoutes({ from: "app.post('/manage/:guildId/update-channel-webhooks'", to: "app.post('/manage/:guildId/update-logging'", known: { ...known, sealSecret: async (s) => s } });
    const w = twoServers({ cached: false }).install();
    const wrote = database();
    await go('post /manage/:guildId/update-channel-webhooks', { params, guild: w.guild, body: { channel_webhooks: { [THEIRS]: ownLink, [OURS]: ownLink, [GONE]: '' } } });
    assert.deepEqual(wrote.map(([, p]) => p), [[OURS, HERE, ownLink]]);

    // A row that is there already: the other server saved its own link for our log channel.
    const saved = [{ guild_id: THERE, channel_id: OURS, webhook_url: theirLink }];
    const rows = { channel_settings: (q, p) => saved.filter((r) => p.includes(r.channel_id) && (!/guild_id = \?/.test(q) || p.includes(r.guild_id))), logging_config: [{ log_channel_id: OURS, enabled: 1, enabled_events: null }] };
    database(rows);
    const sentBy = [];
    const send = WebhookClient.prototype.send;
    WebhookClient.prototype.send = async function () { sentBy.push(this.id); return { id: MSG }; };
    try {
        await sendLogEmbed(w.guild, 'message', new EmbedBuilder().setTitle('Message deleted'), 'message.deleted');
        assert.deepEqual([sentBy, w.did()], [[], ['send']], 'our log is posted here, not sent to their link');
        assert.notEqual((await getWebhookClient(w.client, HERE, OURS))?.id, '600000000000000001');
        saved.push({ guild_id: HERE, channel_id: OURS, webhook_url: ownLink });
        await sendLogEmbed(w.guild, 'message', new EmbedBuilder().setTitle('Message deleted'), 'message.deleted');
        assert.deepEqual(sentBy, ['600000000000000002'], 'a link of our own is used as before');
    } finally { WebhookClient.prototype.send = send; }
});
