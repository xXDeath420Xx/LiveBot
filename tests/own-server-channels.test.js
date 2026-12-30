import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from 'discord.js';
import express from 'express';

/*
 * A channel id in a saved row or a request counts only on its own server (utils/guild-channel.js). In each test the bot is in a second
 * server too, and a row or a link of the first one names a channel there: nothing may be read, posted, edited or deleted in it, and
 * whoever can change the setting is told. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: logger } = await import('../utils/logger.js');
const { guildChannel, isChannelGone } = await import('../utils/guild-channel.js');
const { loadFormWithQuestions, pushPanel, syncPanelsForForm } = await import('../core/form-panel.js');
const { parseRecipients, serialiseRecipients } = await import('../core/form-dm.js');
const { closeTicket, closeTicketsOnLeave } = await import('../core/ticket-manager.js');
const { handleTicketControlButton } = await import('../interactions/buttons/ticket_controls.js');
const { collectNeeds, botState } = await import('../core/perm-drift.js');
const { findProblems } = await import('../core/perm-drift-logic.js');
const { default: panelRoutes } = await import('../dashboard/routes/features/ticket-panels.js');
const { default: ticketApi } = await import('../dashboard/routes/api/features/tickets.js');
const real = { execute: pool.execute, query: pool.query };
test.afterEach(() => { Object.assign(pool, real); delete globalThis.botManager; });
test.after(() => pool.end().catch(() => {}));

const HERE = '200000000000000001', THERE = '200000000000000002', OURS = '400000000000000001', THEIRS = '400000000000000002', GONE = '400000000000000003';
const MSG = '900000000000000001', BOT = '100000000000000001', STAFF = '300000000000000001', MEMBER = '300000000000000002', ROLE = '500000000000000001';
const read = (file) => fs.readFileSync(path.join(import.meta.dirname, '..', file), 'utf8');

/** One bot in two servers with a channel each. `ours` and `theirs` list what was done there. */
function bot() {
    const w = { ours: [], theirs: [], dms: [] };
    const channel = (id, guildId, log) => ({
        id, guildId, name: 'general', isTextBased: () => true, permissionOverwrites: { cache: new Map() },
        send: async (m) => { log.push('send'); return { id: MSG, m }; }, delete: async () => { log.push('delete channel'); },
        messages: {
            fetch: async (what) => { log.push('read'); return typeof what === 'object' ? new Map() : { id: what, author: { id: BOT }, edit: async () => { log.push('edit'); }, delete: async () => { log.push('delete'); } }; },
            delete: async () => { log.push('delete'); }, edit: async () => { log.push('edit'); },
        },
    });
    const all = new Map([[OURS, channel(OURS, HERE, w.ours)], [THEIRS, channel(THEIRS, THERE, w.theirs)]]);
    const no = (code) => Object.assign(new Error('no such channel'), { code });
    const user = (id) => ({ id, username: 'kestrel', tag: 'kestrel', send: async (m) => { w.dms.push(m); }, toString: () => `<@${id}>` });
    const guilds = new Map([HERE, THERE].map((id) => {
        const cache = new Map([...all].filter(([, c]) => c.guildId === id));
        return [id, {
            id, name: 'Test server', roles: { cache: new Map([[ROLE, { id: ROLE, members: new Map() }]]) }, members: { me: { permissions: { has: () => true }, roles: {} }, cache: new Map(), fetch: async (m) => ({ id: m, user: user(m), roles: { cache: new Map([[ROLE, {}]]) }, permissions: { has: () => true } }) },
            channels: { cache, fetch: async (ch) => { if (!cache.has(ch)) throw no(all.has(ch) ? 'GuildChannelUnowned' : 10003); return cache.get(ch); } },
        }];
    }));
    w.client = { user: user(BOT), isReady: () => true, guilds: { cache: guilds }, users: { cache: new Map(), fetch: async (id) => user(id) }, channels: { cache: all, fetch: async (id) => { if (!all.has(id)) throw no(10003); return all.get(id); } } };
    w.guild = guilds.get(HERE);
    globalThis.botManager = { clients: new Map([['main', w.client]]), getClientForGuild: () => w.client, getDefaultClient: () => w.client };
    return w;
}

test('discord.js itself: a channel of another server is not found through this one', async () => {
    const client = new Client({ intents: [] });
    const guild = client.guilds._add({ id: HERE, name: 'Test server', channels: [{ id: OURS, type: 0, name: 'general' }] });
    let asked = 0;
    client.rest.get = async (route) => { asked++; if (!route.includes(THEIRS)) throw Object.assign(new Error('Unknown Channel'), { code: 10003 }); return { id: THEIRS, type: 0, name: 'secret', guild_id: THERE }; };
    assert.equal((await guildChannel(guild, OURS)).name, 'general');
    assert.equal(await guildChannel(guild, THEIRS), null);
    assert.equal(await guildChannel(guild, GONE), null);
    assert.equal(asked, 2);
    for (const bad of [null, '', 'general', `${THEIRS}/messages`, '../users/@me']) assert.equal(await guildChannel(guild, bad), null);
    assert.equal(await guildChannel(null, OURS), null);
    assert.equal(asked, 2, 'only ids are looked up');
    await assert.rejects(guild.channels.fetch(THEIRS), (err) => isChannelGone(err));
    await assert.rejects(guild.channels.fetch(GONE), (err) => isChannelGone(err));
    assert.equal(isChannelGone(Object.assign(new Error('x'), { code: 503 })), false, 'Discord not answering is not a deleted channel');
});

// ── forms ───────────────────────────────────────────────────────────────────────────────────

const FORM = { form_id: 8, guild_id: HERE, form_name: 'Bug report' };

/** The form routes of dashboard/server.js, run as they are. `panelIn`: the channel the form's posted panel is in. */
function forms(w, panelIn = OURS) {
    const source = read('dashboard/server.js');
    const block = source.slice(source.indexOf('    // ===== FORMS MANAGEMENT ROUTES ====='), source.indexOf('    // ===== STARBOARD CONFIGURATION ROUTES ====='));
    const routes = new Map(), saved = [];
    const app = Object.fromEntries(['get', 'post'].map((method) => [method, (at, ...handlers) => { routes.set(`${method} ${at.replace('/manage/:guildId/forms/', '')}`, handlers.at(-1)); }]));
    pool.execute = pool.query = async (sql, p) => {
        if (/FROM ticket_forms/.test(sql)) return [[FORM]];
        if (/FROM ticket_form_questions/.test(sql)) return [[{ question_id: 1, question_text: 'What happened?', question_type: 'text' }]];
        if (/FROM form_panels/.test(sql)) return [[{ panel_id: 5, guild_id: HERE, form_id: 8, channel_id: panelIn, message_id: MSG }]];
        if (/^\s*SELECT/.test(sql)) return [[]];
        if (/^\s*(INSERT|UPDATE)/.test(sql)) saved.push([/(ticket_forms|form_panels)/.exec(sql)?.[1], p]);
        return [{ affectedRows: 1, insertId: 8 }];
    };
    const known = { app, checkAuth: null, checkGuildAdmin: null, pool, logger, guildChannel, client: w.client, loadFormWithQuestions, pushFormPanel: pushPanel, syncPanelsForForm, parseDmRecipients: parseRecipients, serialiseDmRecipients: serialiseRecipients };
    new Function(...Object.keys(known), block)(...Object.values(known));   // our own source, with these stand-ins for its imports
    const go = async (route, body = {}, params = {}) => {
        const answer = { status: 200 };
        const res = { status: (s) => { answer.status = s; return res; }, json: (j) => Object.assign(answer, j), redirect: (to) => { answer.to = to; } };
        await routes.get(route)({ params: { guildId: HERE, ...params }, body, xhr: true, get: () => '', user: { id: STAFF }, guildObject: w.guild }, res);
        await new Promise((r) => setImmediate(r));
        return answer;
    };
    return { go, saved };
}

test('a form is saved only with a channel of its own server for the responses', async () => {
    for (const [route, params] of [['post create', {}], ['post edit/:formId', { formId: '8' }]]) {
        const { go, saved } = forms(bot());
        const kept = () => saved.filter(([table]) => table === 'ticket_forms').at(-1)[1];
        for (const id of [THEIRS, GONE, 'general']) {
            const answer = await go(route, { form_name: 'Bug report', submit_channel_id: id }, params);
            assert.deepEqual([answer.status, answer.error], [400, 'That channel is not on this server. Choose another one for the responses.']);
        }
        assert.deepEqual(saved, []);
        assert.equal((await go(route, { form_name: 'Bug report', submit_channel_id: OURS }, params)).success, true);
        assert.ok(kept().includes(OURS));
        assert.equal((await go(route, { form_name: 'Bug report', submit_channel_id: '' }, params)).success, true);
        assert.ok(!kept().includes(OURS) && !kept().includes(''), 'only on the dashboard');
    }
});

test('a form\'s panel is posted and adopted only on its own server', async () => {
    const w = bot(); const { go, saved } = forms(w);
    const refused = await go('post create-panel', { form_id: 8, channel_id: THEIRS });
    assert.deepEqual([refused.status, refused.error], [400, 'That channel is not on this server, or the bot cannot see it. Choose another one.']);
    for (const server of [THERE, HERE]) {
        const link = await go('post :formId/adopt-panel', { message: `https://discord.com/channels/${server}/${THEIRS}/${MSG}` }, { formId: '8' });
        assert.deepEqual([link.status, link.error], [404, 'That message is not on this server, or the bot cannot see it.'], 'it would be overwritten with the form');
    }
    assert.deepEqual([w.theirs, saved], [[], []]);
    assert.equal((await go('post create-panel', { form_id: 8, channel_id: OURS })).success, true);
    assert.equal((await go('post :formId/adopt-panel', { message: `https://discord.com/channels/${HERE}/${OURS}/${MSG}` }, { formId: '8' })).ok, true);
    assert.ok(w.ours.includes('edit') && saved.length > 0);
});

test('a panel row that names another server\'s channel is not read, edited, deleted or posted again', async () => {
    const w = bot(); const { go } = forms(w, THEIRS);
    const { panels } = await go('get :formId/posted-panels', {}, { formId: '8' });
    assert.deepEqual([panels[0].live, panels[0].channel_name], [false, null]);
    assert.match((await go('post panels/:panelId/edit', { panel_title: 'New' }, { panelId: '5' })).error, /Saved, but could not update the message: channel not found/);
    assert.equal((await go('post panels/:panelId/delete', {}, { panelId: '5' })).ok, true, 'the row goes');
    await go('post delete/:formId', {}, { formId: '8' });
    assert.deepEqual(await syncPanelsForForm(w.client, HERE, 8), { updated: 0, failed: 1 });
    assert.deepEqual(w.theirs, []);

    const own = bot(); const ours = forms(own);
    assert.equal((await ours.go('get :formId/posted-panels', {}, { formId: '8' })).panels[0].live, true);
    assert.equal((await ours.go('post panels/:panelId/edit', { panel_title: 'New' }, { panelId: '5' })).ok, true);
    await ours.go('post panels/:panelId/delete', {}, { panelId: '5' });
    assert.deepEqual(own.ours, ['read', 'read', 'edit', 'read', 'delete']);
});

test('the daily check tells staff that the channel for the responses is gone', async () => {
    const w = bot();
    pool.execute = pool.query = async (sql) => (/FROM ticket_forms/.test(sql) ? [[{ c: OURS }, { c: THEIRS }]] : [[]]);
    const needs = (await collectNeeds(HERE)).filter((n) => n.feature === 'Form responses');
    assert.equal(needs.length, 2);
    w.guild.channels.cache.get(OURS).permissionsFor = () => ({ has: () => true });
    assert.deepEqual(findProblems(needs, botState(w.guild)).map((p) => [p.text, p.fix]), [[`The Form responses channel no longer exists (<#${THEIRS}>).`, 'Pick another channel for Form responses.']]);
});

test('the Forms page says that the channel chosen before is gone, until another one is chosen', () => {
    const page = read('dashboard/views/partials/manage/forms.ejs');
    assert.match(page, /id="fx-channel-error" hidden>The channel chosen before is not on this server any more/);
    const at = page.indexOf('    function syncDest() {'); const script = page.slice(at, page.indexOf('    }\n', at) + 6);
    const shown = (picked, saved, dest = 'channel') => {
        const els = { 'fx-channel': { value: picked }, 'fx-channel-error': {} };
        new Function('$', 'document', 'form', 'CHANNEL_NAMES', 'renderPreview', `${script}\nsyncDest();`)((id) => els[id], { querySelector: () => ({ value: dest }), querySelectorAll: () => [] }, { submit_channel_id: saved }, new Map([[OURS, 'general']]), () => {});
        return !els['fx-channel-error'].hidden;
    };
    assert.deepEqual([shown('', THEIRS), shown(OURS, THEIRS), shown(OURS, OURS), shown('', null), shown('', THEIRS, 'dashboard')], [true, false, false, false, false]);
});

// ── tickets ─────────────────────────────────────────────────────────────────────────────────

const TICKET = { id: 9, guild_id: HERE, ticket_number: 1, panel_id: 3, user_id: MEMBER, channel_id: THEIRS, claimed_by_id: null, status: 'open', subject: 'Support' };
const PANEL = { panel_id: 3, guild_id: HERE, panel_name: 'Help', support_role_id: ROLE, save_transcripts: 0, closed_category_id: null, panel_channel_id: THEIRS, panel_message_id: MSG, log_channel_id: null, is_active: 1 };
/** The database of one server with one ticket; `closed` collects the writes that close it. */
function tickets(over = {}, panel = {}) {
    const closed = [];
    pool.execute = pool.query = async (sql, p) => {
        if (/COUNT\(\*\)/.test(sql)) return [[{ count: 0 }]];
        if (/FROM tickets/.test(sql)) return [[{ ...TICKET, ...over }]];
        if (/FROM ticket_panels/.test(sql)) return [[{ ...PANEL, ...panel }]];
        if (/^\s*SELECT/.test(sql)) return [[]];
        if (/UPDATE tickets SET status = 'closed'/.test(sql)) closed.push(p);
        return [{ affectedRows: 1 }];
    };
    return closed;
}

test('closing a ticket writes to the panel\'s log channel only on its own server', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [log, ours] of [[THEIRS, []], [OURS, ['send']]]) {
        const w = bot(); tickets();
        const own = { ...w.guild.channels.cache.get(OURS), id: '400000000000000009', name: 'ticket-1' };
        const result = await closeTicket(w.client, w.guild, own, { ...TICKET, channel_id: own.id }, { id: MEMBER, tag: 'kestrel', toString: () => `<@${MEMBER}>` }, { ...PANEL, log_channel_id: log });
        assert.equal(result.success, true, result.error?.message);
        assert.deepEqual([w.theirs, w.ours], [[], ours]);
    }
});

test('a ticket row that names another server\'s channel: when the member leaves it is only marked closed', async () => {
    const w = bot(); const closed = tickets();
    assert.equal(await closeTicketsOnLeave({ id: MEMBER, guild: w.guild, client: w.client, user: { id: MEMBER } }), 1);
    assert.deepEqual([closed, w.theirs], [[[BOT, 9]], []]);
});

test('the buttons of a ticket reach its channel only on its own server', async () => {
    const w = bot(); tickets({ status: 'closed' });
    const said = []; const say = async (m) => { said.push(m); };
    const member = await w.guild.members.fetch(STAFF);
    const interaction = { customId: 'tkt_del:9', guild: w.guild, guildId: HERE, channel: { id: OURS }, client: w.client, user: member.user, member, reply: say, update: say, editReply: say, followUp: say, deferReply: async () => {}, deferUpdate: async () => {}, message: {} };
    await handleTicketControlButton(interaction);
    assert.ok(said.length > 0);
    assert.deepEqual(w.theirs, []);
});

async function served(mount, router, fn) {
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.user = { id: STAFF }; next(); });
    app.use(mount, router);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
        await fn(async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; });
    } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
}

test('a ticket panel is posted and removed only on its own server', async () => {
    const w = bot(); tickets();
    await served('/manage', panelRoutes, async (ask) => {
        const answer = await ask('POST', `/manage/${HERE}/ticket-panels/3/deploy`, {});
        assert.deepEqual([answer.status, answer.error], [400, 'The panel\'s channel is not on this server, or the bot cannot see it. Choose another one.']);
        assert.equal((await ask('DELETE', `/manage/${HERE}/ticket-panels/3`)).success, true);
        assert.deepEqual(w.theirs, []);
        tickets({}, { panel_channel_id: OURS });
        assert.equal((await ask('POST', `/manage/${HERE}/ticket-panels/3/deploy`, {})).success, true);
        assert.deepEqual(w.ours, ['delete', 'send']);
    });
});

test('the ticket details on the dashboard read, write and close only in their own server', async () => {
    const w = bot(); const closed = tickets();
    await served('/g/:guildId/tickets', ticketApi, async (ask) => {
        const url = `/g/${HERE}/tickets/9`;
        const details = await ask('GET', url);
        assert.deepEqual([details.status, details.messages], [200, []]);
        assert.match((await ask('POST', `${url}/ask-close`, {})).error, /channel is gone/);
        assert.equal((await ask('POST', `${url}/assign`, { staff_id: STAFF })).success, true);
        assert.match((await ask('POST', `${url}/close`, {})).message, /channel was already gone/);
        assert.deepEqual([w.theirs, closed.length], [[], 1]);
    });
});

test('no file of these features looks an id up across all servers', () => {
    const files = ['interactions/buttons/form_flow.js', 'interactions/buttons/ticket_controls.js', 'interactions/buttons/ticket_create.js', 'interactions/buttons/ticket_close.js',
        'core/form-panel.js', 'core/form-flow.js', 'core/form-files.js', 'core/form-dm.js', 'core/form-inbox.js', 'core/form-reply.js', 'core/ticket-manager.js', 'core/ticket-quiet.js', 'core/ticket-ask-close.js',
        'core/bump-reminder.js', 'core/boost-thanks.js', 'core/post-threads.js', 'dashboard/routes/features/ticket-panels.js', 'dashboard/routes/features/bump-reminder.js', 'dashboard/routes/api/features/tickets.js', 'dashboard/routes/api/features/channel-post-rules.js'];
    const everywhere = /(?<!guild|guildObject)\??\.channels\??\.fetch\(|\bclient\??\.channels\??\.cache/;
    const server = read('dashboard/server.js');
    const part = (from, to) => server.slice(server.indexOf(from), server.indexOf(to));
    const code = [...files.map((f) => [f, read(f)]), ['the form routes', part('    // ===== FORMS MANAGEMENT ROUTES =====', '    // ===== STARBOARD CONFIGURATION ROUTES =====')], ['a staff reply to a ticket', part("app.post('/manage/:guildId/ticket/:ticketId/reply'", "app.post('/manage/:guildId/modmail/:threadId/reply'")]];
    for (const [name, text] of code) { assert.ok(text.length > 200, name); assert.doesNotMatch(text, everywhere, name); }
});
