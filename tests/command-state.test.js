/*
 * Who may use a chat command, and what the pages say about it (services/certifried-bot/command-state.js, command-edit.js saveBuiltin).
 * A moderators-only command stays one when it is switched on from any page; a command of the streamer alone answers only the
 * streamer; the pages show what the bot does. The real chat handler and the real routes run on in-memory tables: no database, no chat.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import pool from '../utils/db.js';
import { chatBotTables } from './fixtures/chat-bot-tables.js';
import { builtinState, builtinList, limitsOf } from '../services/certifried-bot/command-state.js';
import { invalidateChannelCache, invalidateGlobalCache, getAvailableCommands } from '../services/certifried-bot/command-registry.js';
import { handleMessage } from '../services/certifried-bot/command-handler.js';
import { mountChannelCommandRoutes, commandsPageData } from '../dashboard/routes/channel-bot-commands.js';
import { createBasicsRouter } from '../dashboard/routes/studio-web-basics.js';
import { commandList } from '../core/stream-bot/channel-basics/public-page.js';
import { _setStreamBotForTests } from '../core/stream-bot/moderation/chat-hooks.js';
import { sweepExpired } from '../services/certifried-bot/command-edit.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const real = { query: pool.query, execute: pool.execute };
_setStreamBotForTests(async () => { throw new Error('no stream bot in this test'); });
test.after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

function use(db) {
    Object.assign(pool, { query: db.query, execute: db.execute });
    invalidateGlobalCache(); invalidateChannelCache(31);
    return db;
}
/** The two command pages' API and the full page's, all on one app. */
function site(db) {
    const a = express();
    a.use(express.json());
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '100000000000000777', username: 'juniper' }; req.session = {}; next(); });
    mountChannelCommandRoutes(a, { base: '/full', guard: (req, res, next) => next(), resolve: async () => ({ id: 31 }) });
    const store = { prefix: 'stream_bot_', ensureProfile: async () => ({ id: 7, settings: {} }), getProfileByOwner: async () => ({ id: 7 }),
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }], getTwitchGrant: async () => null, profilesForChannel: async () => [] };
    a.use(createBasicsRouter({ getSb: async () => ({ store }), db, bots: {}, limits: { read: 1000, save: 1000 } }));
    return async (method, url, body) => {
        const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
        try {
            const r = await fetch(`http://127.0.0.1:${s.address().port}${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
            return { status: r.status, body: await r.json().catch(() => null) };
        } finally { s.closeAllConnections?.(); s.close(); }
    };
}
let line = 0;
/** What the bot answers to one chat line, as an array of its replies. */
async function says(message, { mod = false, me = false, user = '501' } = {}) {
    const out = [];
    await handleMessage({ platform: 'twitch', channelId: '900000001', channelName: 'maplehollow_tv', userId: me ? '900000001' : user, username: me ? 'maplehollow_tv' : `viewer${user}`, message,
        messageId: `m${++line}`, isBroadcaster: me, isMod: mod, reply: (t) => { out.push(t); } });
    return out;
}

test('switched on from either page, a command for moderators still answers only moderators and the streamer', async () => {
    const ways = {
        'the starter set': (call) => call('POST', '/stream/bot/api/basics/commands/twitch/900000001/starter'),
        'the switch on the full page': (call) => call('POST', '/full/900000001/commands/winner/toggle', { enabled: true }),
        'a save on the full page that is not about who may use it': (call) => call('PUT', '/full/900000001/commands/winner', { cooldown_override: 5 }).then(() => call('POST', '/full/900000001/commands/winner/toggle', { enabled: true })),
        'a save in Studio Web that is not about who may use it': (call) => call('PUT', '/stream/bot/api/basics/commands/twitch/900000001/winner', { enabled: true, aliases: [] }),
    };
    for (const [how, go] of Object.entries(ways)) {
        const db = use(chatBotTables());
        const r = await go(site(db));
        assert.equal(r.status, 200, how);
        assert.deepEqual(await says('!winner'), [], `${how}: a viewer gets no answer`);
        assert.equal((await says('!winner', { mod: true })).length, 1, `${how}: a moderator does`);
        assert.equal((await says('!winner', { me: true })).length, 1, `${how}: so does the streamer`);
    }
});

test('!so keeps its limit through the full page, and choosing Everyone is still a choice', async () => {
    const db = use(chatBotTables());
    const call = site(db);
    const so = async () => (await getAvailableCommands(31)).find((c) => c.commandKey === 'so');
    await call('POST', '/full/900000001/commands/so/toggle', { enabled: false });
    await call('POST', '/full/900000001/commands/so/toggle', { enabled: true });
    assert.equal((await so()).modOnly, true);
    assert.equal((await call('PUT', '/full/900000001/commands/so', { mod_only: false, broadcaster_only: false })).status, 200);
    assert.equal((await so()).modOnly, false, 'the streamer opened it on purpose');
    await call('PUT', '/full/900000001/commands/so', { mod_only: false, broadcaster_only: true });
    assert.deepEqual([(await so()).modOnly, (await so()).broadcasterOnly], [false, true]);
});

test('a command for the streamer alone answers nobody else, and !commands does not list it', async () => {
    const db = use(chatBotTables({ custom: [{ command_name: 'donate', response: 'tip jar', broadcaster_only: 1 }, { command_name: 'discord', response: 'join us' }], overrides: [{ command_key: 'commands', is_enabled: 1 }] }));
    assert.deepEqual(await says('!donate'), []);
    assert.deepEqual(await says('!donate', { mod: true }), [], 'not a moderator either');
    assert.deepEqual(await says('!donate', { me: true }), ['tip jar']);
    assert.deepEqual(await says('!discord'), ['join us'], 'the others still answer everybody');
    const listed = (await getAvailableCommands(31)).filter((c) => !c.modOnly && !c.broadcasterOnly).map((c) => c.key);
    assert.ok(listed.includes('discord') && !listed.includes('donate'));
    // The full page keeps the limit when it only switches the command, and can set and lift it.
    const call = site(db);
    const put = (body) => call('PUT', '/full/900000001/custom/1', { response: 'tip jar', cooldown: 5, is_enabled: true, ...body });
    await put({ mod_only: false }); assert.equal(db.custom[0].broadcaster_only, 1);
    await put({ mod_only: true, broadcaster_only: false }); assert.deepEqual([db.custom[0].mod_only, db.custom[0].broadcaster_only], [1, 0]);
    assert.equal((await call('POST', '/full/900000001/custom', { command_name: 'mine', response: 'x', cooldown: 5, broadcaster_only: true })).status, 200);
    assert.equal(db.custom.at(-1).broadcaster_only, 1);
});

test('no cooldown means no cooldown; 5 seconds only when nothing is stored', async () => {
    use(chatBotTables({ custom: [{ command_name: 'fast', cooldown: 0 }, { command_name: 'slow', cooldown: 60 }, { command_name: 'old', cooldown: null }] }));
    assert.equal((await says('!fast')).length + (await says('!fast')).length, 2);
    assert.equal((await says('!slow')).length + (await says('!slow')).length, 1);
    assert.equal((await says('!old')).length + (await says('!old')).length, 1);
});

test('a save on the full page changes only what it sent: the reply stays, and an off command stays off', async () => {
    const db = use(chatBotTables({ overrides: [{ command_key: 'lurk', is_enabled: 1, custom_response: '{{username}} went quiet', custom_name: 'hide', cmd_options: '{"when":"live"}' }] }));
    const call = site(db);
    assert.equal((await call('PUT', '/full/900000001/commands/lurk', { custom_aliases: ['afk'], cooldown_override: '', mod_only: false })).status, 200);
    const lurk = db.overrides.find((o) => o.command_key === 'lurk');
    assert.deepEqual([lurk.custom_response, lurk.custom_name, lurk.cmd_options, lurk.custom_aliases, lurk.cooldown_override], ['{{username}} went quiet', 'hide', '{"when":"live"}', '["afk"]', null]);
    await call('PUT', '/full/900000001/commands/lurk', { custom_response: '' });
    assert.equal(lurk.custom_response, null, 'an emptied reply goes back to the ready-made one');
    await call('PUT', '/full/900000001/commands/uptime', { cooldown_override: 30 });
    assert.deepEqual(await says('!uptime'), [], 'changing a ready-made command does not switch it on');
    assert.equal((await call('PUT', '/full/900000001/commands/uptime', { cooldown_override: 99999 })).status, 400);
});

test('the page shows each command as the bot treats it; a game that is off lists nothing', async () => {
    const db = use(chatBotTables({ channel: { features_enabled: '{"commands":true,"spark":true}' }, overrides: [{ command_key: 'uptime', is_enabled: 1, mod_only: null, broadcaster_only: null }, { command_key: 'game', is_enabled: 0, custom_aliases: '["cat"]' }] }));
    const { commands } = await commandsPageData(db, 31);
    const by = Object.fromEntries(commands.map((c) => [c.key, c]));
    assert.deepEqual([by.uptime.on, by.uptime.changed], [true, false], 'switched on, nothing else changed');
    assert.equal(by.title.on, false, 'ready-made commands wait to be switched on');
    assert.deepEqual([by.game.on, by.game.changed, by.game.aliasBox], [false, true, ['cat']]);
    assert.deepEqual([by.so.on, by.so.modOnly], [true, true], 'the older ones answer, with their own limit');
    assert.deepEqual([by.winner.on, by.winner.modOnly], [false, true]);
    assert.ok(by.spark && by.tokes, 'the game that is on, and the help that goes with it');
    for (const k of ['lit', 'sesh', 'strain', 'trivia']) assert.equal(by[k], undefined, `${k}: its game is off`);
    const views = path.join(root, 'dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/channel-bot/commands-body.ejs'), { channel: db.channels[0], commands, customCommands: db.custom, apiBase: '/x', showTimers: false });
    const box = (k) => new RegExp(`id="cmd-on-${k}"[^>]*>`).exec(html)[0].includes('checked');
    assert.deepEqual(['uptime', 'title', 'so', 'game'].map(box), [true, false, true, false]);
    assert.match(/id="cmd-who-so"[\s\S]*?<\/select>/.exec(html)[0], /value="mods" selected/);
    assert.match(html, /id="cmd-re-uptime"/); assert.doesNotMatch(html, /id="cmd-re-so"/, 'a reply box only where a reply of yours is used');
});

test('names: a renamed command gives up its old ones, a ready-made one uses only its own list, the others add to theirs', () => {
    const own = (k, aliases) => ({ command_key: k, default_aliases: JSON.stringify(aliases), cooldown_default: 0, mod_only: 0 });
    const names = (k, theirs, row) => { const s = builtinState({ own: own(k, theirs), row, feats: null }); return [s.name, ...s.aliases]; };
    assert.deepEqual(names('game', ['category'], null), ['game', 'category']);
    assert.deepEqual(names('game', ['category'], { custom_aliases: '[]' }), ['game']);
    assert.deepEqual(names('game', ['category'], { custom_name: 'Playing', custom_aliases: null }), ['playing']);
    assert.deepEqual(names('so', ['shoutout'], { custom_aliases: '["hype"]' }), ['so', 'shoutout', 'hype']);
    assert.equal(builtinState({ own: own('so', []) }).cooldown, 0, 'a default of 0 is 0');
    assert.deepEqual(limitsOf({ mod_only: null, broadcaster_only: null }, { mod_only: 1 }), { modOnly: true, broadcasterOnly: false });
    assert.deepEqual(limitsOf({ mod_only: 0 }, { mod_only: 1 }), { modOnly: false, broadcasterOnly: false });
    assert.equal(builtinList([own('so', [])], [{ command_key: 'so', is_enabled: 0 }], 'not json')[0].on, false);
});

test('the public page and what the AI replies know leave out games that are off and commands that are not for viewers', async () => {
    const all = { overrides: [{ command_key: 'uptime', is_enabled: 1, custom_name: 'live', custom_aliases: null }, { command_key: 'winner', is_enabled: 1, mod_only: null }], custom: [{ command_name: 'donate', broadcaster_only: 1 }, { command_name: 'discord' }] };
    assert.deepEqual((await commandList(chatBotTables(all), 31)).commands.map((c) => c.name), ['discord', 'live', 'source']);
    const games = await commandList(chatBotTables({ ...all, channel: { features_enabled: '{"commands":true,"tokes":true}' } }), 31);
    assert.deepEqual(games.commands.map((c) => c.name), ['discord', 'lit', 'live', 'source', 'tokes']);
});

test('copying a Kick channel\'s settings to another copies who may use each command, its name and its options', async () => {
    const sql = [];
    Object.assign(pool, { query: async (q) => { sql.push(q); return [[]]; }, execute: async (q) => { sql.push(q); return [/SELECT id FROM tokes_channels WHERE platform = 'kick'/.test(q) ? [{ id: sql.length }] : []]; } });
    const { default: kick } = await import('../dashboard/routes/kick-channel.js');
    const a = express();
    a.use(express.json(), (req, res, next) => { req.session = { tokesUser: { id: 5 } }; next(); }, kick);
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const r = await fetch(`http://127.0.0.1:${s.address().port}/kick/api/channel/11/copy-config`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{"from":"12"}' });
    s.closeAllConnections?.(); s.close();
    assert.equal(r.status, 200);
    for (const table of ['tokes_channel_commands', 'tokes_custom_commands']) {
        const copy = sql.find((q) => q.includes(`INSERT INTO ${table}`)).replace(/\s+/g, ' ');
        const [into, from] = [/\(([^)]+)\) SELECT/.exec(copy)[1], /SELECT \?, (.+?) FROM/.exec(copy)[1]].map((x) => x.split(',').map((c) => c.trim()));
        assert.deepEqual(into.slice(1), from, `${table}: each column goes to its own`);
        for (const c of ['mod_only', 'broadcaster_only', 'cmd_options']) assert.ok(into.includes(c), `${table}.${c}`);
    }
});

test('reply style, live only and an end date can be set on a ready-made command; after the date it is switched off', async () => {
    const db = use(chatBotTables());
    const call = site(db);
    const save = (options) => call('PUT', '/stream/bot/api/basics/commands/twitch/900000001/lurk', { enabled: true, aliases: [], options });
    const r = await save({ reply: 'mention', when: 'any', expiresAt: null, crowd: { count: 0, seconds: 60 } });
    assert.equal(r.status, 200); assert.equal(r.body.defaults.find((d) => d.key === 'lurk').options.reply, 'mention');
    assert.match((await says('!lurk'))[0], /viewer501/);
    assert.equal((await save({ reply: 'shout' })).status, 400);
    await call('PUT', '/stream/bot/api/basics/commands/twitch/900000001/lurk', { enabled: true, aliases: [] });
    assert.equal(JSON.parse(db.overrides[0].cmd_options).reply, 'mention', 'a save that does not send them keeps them');
    const day = new Date(Date.now() + 86_400_000).toISOString();
    await save({ expiresAt: day });
    const sweep = { query: async (sql, p) => (/FROM tokes_channel_commands WHERE is_enabled = 1 AND cmd_options LIKE/.test(sql) ? [db.overrides.filter((o) => o.is_enabled && /expiresAt/.test(o.cmd_options || ''))] : db.query(sql, p)) };
    assert.deepEqual(await sweepExpired(sweep), { off: 0, deleted: 0 });
    assert.deepEqual(await sweepExpired(sweep, Date.now() + 2 * 86_400_000), { off: 1, deleted: 0 });
    assert.deepEqual([db.overrides[0].is_enabled, db.overrides[0].cmd_options], [0, null]);
    assert.match(fs.readFileSync(path.join(root, 'dashboard/public/js/studio-web/commands.js'), 'utf8'), /options: \{ reply: how\.value, when: when\.value/, 'the page sends them');
});
