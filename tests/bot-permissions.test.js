import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';
import { PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { INVITE_PERMISSIONS, botInvite, mayChange, permissionName, whatIsMissing } from '../core/bot-permissions.js';
import { needsFor } from '../core/friendly-errors.js';
import { findProblems } from '../core/perm-drift-logic.js';
import { botState, checkGuild, collectNeeds } from '../core/perm-drift.js';
import { PERMISSION_CATALOG } from '../core/bulk-role-creator.js';
import scheduledEvents from '../dashboard/routes/api/features/scheduled-events.js';
import soundboard from '../dashboard/routes/api/features/discord-soundboard.js';
import emojiManager from '../dashboard/routes/api/features/emoji-manager.js';
import emojiCommand from '../commands/tools/emoji.js';

/*
 * MKT-4: Discord split Pin Messages, Create Events and Create Expressions off in February 2026. The link that adds the bot
 * asks for them, the checks ask for the right one, and pages say what is missing. Nobody is messaged about it.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', ME = '100000000000000099', CH = '300000000000000001', VC = '300000000000000002';
const perms = (...names) => new PermissionsBitField(names);
/** A server where the bot has these permissions; `here` are the ones it has in every channel. */
function server(has, here = has) {
    const me = { id: ME, permissions: perms(...has), roles: { highest: { name: 'CertiFried', position: 5 } } };
    const channel = (id, name) => ({ id, name, flags: { bitfield: 0 }, permissionsFor: () => perms(...here) });
    return { id: G, members: { me }, roles: { cache: new Map() }, client: { user: { id: ME } }, channels: { cache: new Map([[CH, channel(CH, 'questions')], [VC, channel(VC, 'lounge')]]) } };
}

test('the link that adds the bot asks for the split permissions too, and for everything it asked for before', () => {
    const asked = new PermissionsBitField(BigInt(INVITE_PERMISSIONS));
    for (const p of ['PinMessages', 'CreateEvents', 'CreateGuildExpressions', 'ManageGuildExpressions', 'CreateInstantInvite', 'SetVoiceChannelStatus']) assert.ok(asked.has(p), p);
    assert.equal(BigInt(INVITE_PERMISSIONS) & 1643797540086n, 1643797540086n, 'the set of November is still in it');
    assert.ok(!asked.has('Administrator', false));
    const url = new URL(botInvite('123456789012345678', { guildId: G }));
    assert.deepEqual([url.origin + url.pathname, url.searchParams.get('permissions'), url.searchParams.get('scope'), url.searchParams.get('guild_id'), url.searchParams.get('disable_guild_select')],
        ['https://discord.com/oauth2/authorize', INVITE_PERMISSIONS, 'bot applications.commands', G, 'true']);
    assert.equal(new URL(botInvite('1', { admin: true })).searchParams.get('permissions'), '8');
});

test('no page or route carries a permission number of its own', () => {
    const wrong = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const f = `${dir}/${e.name}`;
            if (e.isDirectory()) { if (!['node_modules', 'public'].includes(e.name)) walk(f); } else if (/\.(js|ejs)$/.test(e.name)) {
                if (/permissions=\d{2,}/.test(fs.readFileSync(path.join(root, f), 'utf8'))) wrong.push(f);
            }
        }
    };
    ['dashboard', 'core', 'commands', 'interactions'].forEach(walk);
    assert.deepEqual(wrong, [], 'use botInvite() from core/bot-permissions.js');
});

test('the site footer\'s link comes from there', async () => {
    const footer = (locals) => ejs.renderFile(path.join(root, 'dashboard/views/partials/site-footer.ejs'), locals);
    assert.ok((await footer({ clientId: '123456789012345678', botInvite })).includes(`permissions=${INVITE_PERMISSIONS}`));
    assert.ok((await footer({ clientId: '123456789012345678' })).includes('href="/invite"'));
});

test('names are the ones in Discord\'s role settings', () => {
    assert.deepEqual(['PinMessages', 'CreateGuildExpressions', 'ManageGuildExpressions', 'CreateEvents', 'ManageGuild', 'ViewChannel', 'SendMessagesInThreads', 'SetVoiceChannelStatus'].map(permissionName),
        ['Pin Messages', 'Create Expressions', 'Manage Expressions', 'Create Events', 'Manage Server', 'View Channel', 'Send Messages in Threads', 'Set Voice Channel Status']);
    const offered = PERMISSION_CATALOG.flatMap(g => g.perms);
    assert.ok(offered.includes('PinMessages') && offered.includes('CreateEvents'));
});

test('an error names the permission Discord wants now', () => {
    assert.deepEqual(needsFor('PUT', `/channels/${CH}/messages/pins/5`).perms, ['ViewChannel', 'PinMessages']);
    assert.deepEqual(needsFor('PUT', `/channels/${CH}/pins/5`).perms, ['ViewChannel', 'PinMessages']);
    assert.deepEqual(needsFor('POST', `/guilds/${G}/emojis`).perms, ['CreateGuildExpressions']);
    assert.deepEqual(needsFor('DELETE', `/guilds/${G}/emojis/5`).perms, ['ManageGuildExpressions']);
    assert.deepEqual(needsFor('POST', `/guilds/${G}/scheduled-events`).perms, ['CreateEvents']);
    assert.deepEqual(needsFor('PATCH', `/guilds/${G}/scheduled-events/5`).perms, ['ManageEvents']);
    assert.deepEqual(needsFor('POST', `/guilds/${G}/soundboard-sounds`).perms, ['CreateGuildExpressions']);
});

test('what is missing, in words; and who may change what', () => {
    assert.equal(whatIsMissing(server(['ManageEvents']), 'make events', ['CreateEvents']), 'The bot cannot make events: its role needs Create Events. Switch that on in Server Settings, Roles.');
    assert.match(whatIsMissing(server(['PinMessages'], ['ViewChannel']), 'pin the questions', ['PinMessages'], server([]).channels.cache.get(CH)), /in #questions: it needs Pin Messages there/);
    assert.equal(whatIsMissing(server(['Administrator']), 'make events', ['CreateEvents']), null);
    assert.equal(whatIsMissing({ members: {} }, 'make events', ['CreateEvents']), null, 'not known: say nothing');
    const own = server(['CreateEvents']).members.me;
    assert.deepEqual([mayChange(own, 'Events', ME), mayChange(own, 'Events', '4'), mayChange(own, 'Events', null)], [true, false, false]);
    assert.equal(mayChange(server(['ManageEvents']).members.me, 'Events', '4'), true);
});

/** One of the dashboard's API routers on a loopback address, for a given server. */
async function api(router, guild, run) {
    const app = express();
    app.use(express.json(), (req, res, next) => { req.guildObject = guild; req.user = { id: '7', username: 'admin' }; next(); }, router);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise(r => srv.once('listening', r));
    try {
        return await run(async (method, url, body) => {
            const r = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
            return { status: r.status, body: await r.json() };
        });
    } finally { srv.close(); srv.closeAllConnections?.(); }
}
const event = (id, creatorId) => ({ id, creatorId, name: 'Game night', entityType: 3, status: 1, scheduledStartAt: new Date() });

test('events page: Manage Events alone no longer makes one, the list needs nothing, and own events can be changed', async () => {
    const calls = [];
    const withEvents = (guild) => Object.assign(guild, { scheduledEvents: {
        fetch: async (id) => (id ? event(id, id === '500000000000000001' ? ME : '400000000000000001') : new Map([['1', event('1', ME)]])),
        create: async (o) => { calls.push(['create', o.name]); return event('9', ME); },
        delete: async (id) => { calls.push(['delete', id]); },
    } });
    const future = new Date(Date.now() + 864e5).toISOString();
    const body = { name: 'Game night', scheduledStartTime: future, scheduledEndTime: future, entityType: 3, entityMetadata: { location: 'Park' } };
    await api(scheduledEvents, withEvents(server(['ManageEvents'])), async (call) => {
        const list = await call('GET', '/');
        assert.equal(list.status, 200);
        assert.match(list.body.missing, /Create Events/);
        const made = await call('POST', '/', body);
        assert.equal(made.status, 403);
        assert.match(made.body.error, /its role needs Create Events/);
        assert.deepEqual(calls, [], 'Discord is not asked');
    });
    await api(scheduledEvents, withEvents(server(['CreateEvents'])), async (call) => {
        assert.equal((await call('GET', '/')).body.missing, null);
        assert.equal((await call('POST', '/', body)).status, 200);
        const voice = await call('POST', '/', { ...body, entityType: 2, channelId: VC });
        assert.match(voice.body.error, /in #lounge: it needs View Channel and Connect there/);
        assert.equal((await call('DELETE', '/500000000000000001')).status, 200, 'its own event');
        const other = await call('DELETE', '/500000000000000002');
        assert.deepEqual([other.status, /others made.*Manage Events/.test(other.body.error)], [403, true]);
    });
    assert.deepEqual(calls, [['create', 'Game night'], ['delete', '500000000000000001']]);
});

test('soundboard and emoji pages say what is missing, and adding asks for Create Expressions', async () => {
    const old = () => Object.assign(server(['ManageGuildExpressions']), {
        premiumTier: 0,
        soundboardSounds: { fetch: async () => new Map(), create: async () => assert.fail('Discord is not asked') },
        emojis: { fetch: async () => new Map(), create: async () => assert.fail('Discord is not asked') },
        stickers: { fetch: async () => ({ map: () => [] }) },
    });
    await api(soundboard, old(), async (call) => {
        assert.match((await call('GET', '/')).body.missing, /cannot add sounds: its role needs Create Expressions/);
        assert.equal((await call('POST', '/', { name: 'horn', sound: 'data:audio/ogg;base64,AA==' })).status, 403);
    });
    await api(emojiManager, old(), async (call) => {
        assert.match((await call('GET', '/')).body.missing, /Create Expressions/);
        assert.equal((await call('POST', '/emojis/generated', { name: 'wave', png: 'data:image/png;base64,AA==' })).status, 403);
    });
    const page = fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/emoji-manager.ejs'), 'utf8') + fs.readFileSync(path.join(root, 'dashboard/views/partials/manage/discord-native.ejs'), 'utf8');
    for (const id of ['em-permission-hint', 'sb-permission-hint', 'ev-permission-hint']) assert.ok(page.includes(`id="${id}"`), id);
});

test('/emoji: listing works without any permission; adding names the one that is missing', async () => {
    const run = async (sub, guild) => {
        const said = [];
        await emojiCommand.execute({ options: { getSubcommand: () => sub, getString: () => null, getAttachment: () => null }, user: { tag: 'admin' }, reply: async (m) => said.push(m), guild });
        return said[0];
    };
    const withNone = () => Object.assign(server(['ManageGuildExpressions']), { name: 'Test', premiumTier: 0, emojis: { cache: new Map() } });
    withNone().emojis.cache.filter = () => [];
    const list = withNone(); list.emojis.cache = Object.assign(new Map(), { filter: () => ({ size: 0 }) });
    assert.ok((await run('list', list)).embeds);
    assert.match((await run('add', withNone())).content, /I need \*\*Create Expressions\*\*/);
});

test('the daily check shows it on the dashboard and tells nobody', async () => {
    const real = pool.execute;
    const said = [];
    pool.execute = async (sql) => {
        if (/FROM qotd_channels/.test(sql)) return [[{ channel_id: CH, pin_message: 1 }]];
        if (/FROM recurring_events/.test(sql)) return [[{ id: 1 }]];
        return [[]];
    };
    try {
        const needs = await collectNeeds(G);
        const guild = server(['ManageMessages', 'ManageEvents', 'ViewChannel', 'SendMessages', 'EmbedLinks']);
        const problems = findProblems(needs, botState(guild)).filter(p => /Pin Messages|Create Events/.test(p.text));
        assert.deepEqual(problems.map(p => [p.quiet, p.page]), [[true, 'qotd'], [true, undefined]]);
        assert.match(problems[0].text, /cannot Pin Messages in <#300000000000000001>/);
        const state = await checkGuild(guild, {}, {
            collectNeeds: async () => needs.filter(n => n.quiet), getDriftState: async () => ({ keys: [] }), saveDriftState: async () => {},
            getGuardSettings: async () => ({ drift_dm_owner: true }), logFeatureEvent: () => said.push('posted'),
        });
        assert.equal(state.problems.length, 2);
        assert.deepEqual(said, []);
    } finally { pool.execute = real; }
});
