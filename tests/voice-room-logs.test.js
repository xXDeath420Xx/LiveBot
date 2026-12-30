import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Collection } from 'discord.js';
import { world, link, place, G, ROOM, LOUNGE, ANA, BEN, ME, RED } from './fixtures/log-world.js';
import { openPage } from './fixtures/page-script.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import { _reset } from '../utils/audit-log-correlator.js';
import { actionNotes } from '../core/rest-delete-hook.js';
import { noteKeys, ROOM_FEATURE } from '../core/action-notes.js';
import { namePlaceMentions } from '../core/embed-user-names.js';
import { getRequester } from '../core/correlation.js';
import { goneName, rememberGone } from '../core/gone-names.js';

/*
 * One visit to a "join to create" room made five cards: moved, channel created, channel updated, channel deleted, and "left Unknown
 * Channel". That the bot makes such a channel and takes it away again is nobody's decision and is not logged any more; who came and
 * went is, with the name the channel had. And a card names its channels, because it is read when they may be gone.
 */
const handler = async (name) => (await import(`../events/${name}.js`)).default;
const TALK = '300000000000000077';   // the room
const NAME = "Ana's room";
const overwrite = (id, allow = 0n, deny = 0n) => [id, { id, type: 0, allow: { bitfield: allow }, deny: { bitfield: deny } }];
const CONNECT = 1048576n;

/** A server with join to create and one room, Ana's. list: is it (still) on the bot's list of rooms? */
function server({ list = true, ...options } = {}) {
    _reset();
    actionNotes._local.clear();
    configCache.invalidateGuild?.(G);
    configCache.invalidate('logging_ignores', G);
    const rooms = new Map(list ? [[TALK, ANA]] : []);
    const w = world({
        ...options,
        answer: (sql, p) => {
            if (/FROM temp_voice_channels WHERE channel_id/.test(sql)) return [rooms.has(p[0]) ? [{ owner_id: rooms.get(p[0]), created_at: new Date() }] : []];
            if (/^DELETE FROM temp_voice_channels/.test(sql)) { rooms.delete(p[0]); return [{}]; }
            if (/FROM temp_channel_config/.test(sql)) return [[{ guild_id: G, creator_channel_id: LOUNGE, category_id: '300000000000000078', naming_template: null, required_role_id: null }]];
            return null;
        },
    });
    w.guild.voiceStates = { cache: new Map() };
    const room = (extra = {}) => w.channel(TALK, NAME, { type: 2, ...extra });
    const live = room({
        delete: async () => { w.guild.channels.cache.delete(TALK); w.deleted = (await handler('channelDelete')).execute(live); },   // as discord.js: out of the cache, then the event
    });
    w.guild.channels.cache.set(TALK, live);
    return Object.assign(w, { room, live });
}
/** The bot changes something for Ana: the note its request leaves, and what Discord's audit log says. */
async function botDoes(w, keys, raw, forId = ANA) {
    await actionNotes.put(keys, { botId: ME, label: ROOM_FEATURE, forId });
    w.entry({ user_id: ME, target_id: TALK, ...raw });
}
const made = async (w) => { await botDoes(w, [noteKeys.made(G, 'channel', NAME)], { action_type: 10 }); await (await handler('channelCreate')).execute(w.live); };
const locked = async (w) => {
    await botDoes(w, [noteKeys.rule(TALK, G)], { action_type: 14, options: { id: G, type: '0', role_name: '@everyone' } });
    await (await handler('channelUpdate')).execute(w.room({ permissionOverwrites: { cache: new Collection([overwrite(G)]) } }), w.room({ permissionOverwrites: { cache: new Collection([overwrite(G, 0n, CONNECT)]) } }));
};
const titles = (w) => w.cards().map((c) => c.title.replace(/^\S+ /, ''));
/** A voice state as discord.js has it: its channel is looked up when somebody asks. */
const state = (w, id, channelId) => ({
    id, channelId, guild: w.guild, client: w.client, member: w.guild.members.cache.get(id), serverMute: false, serverDeaf: false, selfMute: false, selfDeaf: false, streaming: false, selfVideo: false,
    get channel() { return w.guild.channels.cache.get(this.channelId) ?? null; },
});

test('a whole visit: one card for who left, with the name the channel had, and none for the channel itself', async () => {
    const w = server();
    await made(w);
    await locked(w);
    assert.deepEqual([titles(w), w.rows], [[], []], 'made and locked');
    await actionNotes.put([noteKeys.gone(TALK)], { botId: ME, label: ROOM_FEATURE });
    w.entry({ action_type: 12, user_id: ME, target_id: TALK });
    await (await handler('voiceStateUpdate')).execute(state(w, ANA, TALK), state(w, ANA, null));   // Ana leaves: the bot deletes the room before the log is written
    await w.deleted;
    assert.deepEqual(titles(w), ['Voice Channel Leave']);
    const [card] = w.cards();
    assert.equal(card.text, `${link(ANA, 'ana')} left **#${NAME}**`);
    assert.equal(card.fields.Channel, NAME);
    assert.deepEqual(w.rows.map((r) => [r.event_type, r.old_value]), [['VOICE_LEAVE', NAME]]);
});

test('from a room that is gone since to another channel: both are named', async () => {
    const w = server();
    await (await handler('voiceStateUpdate')).execute(state(w, ANA, TALK), state(w, ANA, LOUNGE));
    await w.deleted;
    const move = w.cards().find((c) => c.title.endsWith('Voice Channel Move'));
    assert.deepEqual([move?.fields.From, move?.fields.To], [NAME, 'lounge']);
});

test('made by the bot, it is left out before it is on the list, and where the bot may not read the audit log', async () => {
    for (const [canRead, id] of [[true, '300000000000000079'], [false, '300000000000000080']]) {   // rooms nobody here has heard of
        const w = server({ canRead });
        await actionNotes.put([noteKeys.made(G, 'channel', NAME)], { botId: ME, label: ROOM_FEATURE, forId: ANA });
        w.entry({ action_type: 10, user_id: ME, target_id: id });
        await (await handler('channelCreate')).execute(w.channel(id, NAME, { type: 2 }));
        assert.deepEqual([titles(w), w.rows], [[], []]);
    }
});

test('ignoring the category covers a room that is gone when the log is written', async () => {
    const CATEGORY = '300000000000000078';
    const w = server({ config: { ignored_channels: JSON.stringify([CATEGORY]) } });
    w.live.parentId = CATEGORY;
    await (await handler('voiceStateUpdate')).execute(state(w, ANA, TALK), state(w, ANA, LOUNGE));
    await w.deleted;
    assert.deepEqual(titles(w), []);
});

test('the bot makes the channel for whoever joined, and knows so while it does', async () => {
    const w = server();
    const { handleTempChannels } = await import('../events/voiceStateUpdate.js');
    let forWhom = null;
    w.guild.channels.fetch = async (id) => ({ id, type: 4, children: { cache: new Collection() }, permissionOverwrites: { cache: new Map() } });
    w.guild.channels.create = async () => { forWhom = getRequester(); throw new Error('far enough'); };
    await handleTempChannels(state(w, BEN, null), state(w, BEN, LOUNGE));   // LOUNGE is the channel to join
    assert.equal(forWhom?.userId, BEN);
});

test('what its owner does to it by hand is left out, what somebody else does is logged', async () => {
    const update = await handler('channelUpdate');
    const renamed = async (who) => {
        const w = server();
        if (who) w.entry({ action_type: 11, target_id: TALK, user_id: who, changes: [{ key: 'name', old_value: NAME, new_value: 'Quiet' }] });
        await update.execute(w.room(), w.room({ name: 'Quiet' }));
        return w.rows.map((r) => r.moderator_id);
    };
    assert.deepEqual(await renamed(ANA), []);
    assert.deepEqual(await renamed(null), [], 'nobody knows who');
    assert.deepEqual(await renamed(BEN), [BEN], 'a moderator');
    const w = server();
    w.entry({ action_type: 12, target_id: TALK, user_id: BEN });
    await (await handler('channelDelete')).execute(w.live);
    assert.deepEqual([titles(w), w.rows[0].moderator_id], [['Channel Deleted'], BEN], 'deleted by a moderator');
    const other = server();
    other.entry({ action_type: 11, target_id: LOUNGE, user_id: ANA, changes: [{ key: 'name', old_value: 'lounge', new_value: 'Quiet' }] });
    await update.execute(other.channel(LOUNGE, 'lounge', { type: 2 }), other.channel(LOUNGE, 'Quiet', { type: 2 }));
    assert.equal(other.rows.length, 1, 'an ordinary voice channel');
});

test('a server that asks for them gets all three, and the card says whose permission changed and what', async () => {
    const w = server({ config: { log_voice_rooms: 1 } });
    await made(w);
    await locked(w);
    await botDoes(w, [noteKeys.gone(TALK)], { action_type: 12 });
    await (await handler('channelDelete')).execute(w.live);
    assert.deepEqual(titles(w), ['Channel Created', 'Channel Updated', 'Channel Deleted']);
    const [, update] = w.cards();
    assert.equal(update.text, `${place(TALK, NAME)} was updated`);
    assert.equal(update.fields.Changes, '**Permissions:** @everyone may no longer join the channel');
    assert.match(update.fields.By, /· bot \(for .*ana.*, temporary voice channels\)$/);
});

test('a card names its channels: with a link while they are there, by their last name when they are gone', () => {
    const w = server();
    const says = (text, max) => namePlaceMentions(text, w.guild, max);
    assert.equal(says(`<#${ROOM}> and <#${LOUNGE}>`), `${place(ROOM, 'room')} and ${place(LOUNGE, 'lounge')}`);
    assert.equal(says('<#300000000000000055> was updated'), '<#300000000000000055> was updated', 'nobody knows its name: the reader may');
    rememberGone({ id: '300000000000000055', name: 'old_plans' });
    assert.equal(says('<#300000000000000055> was updated'), '**#old\\_plans** was updated');
    assert.equal(says(`<@&${RED}> got <@&500000000000000055>`), `<@&${RED}> got <@&500000000000000055>`, 'a role that is there stays a mention');
    rememberGone({ id: '500000000000000055', name: 'Guest' });
    assert.equal(says('<@&500000000000000055>'), '**@Guest**');
    w.guild.channels.cache.set('300000000000000056', w.channel('300000000000000056', '___hidden___', { flags: { bitfield: 1 << 17 } }));
    assert.equal(says('<#300000000000000056>'), '<#300000000000000056>', 'the bot cannot see it');
    w.guild.channels.cache.set('300000000000000057', w.channel('300000000000000057', 'Voice', { type: 4 }));
    assert.match(says('<#300000000000000057>'), /^\[Voice\]/, 'a category has no #');
    // A field holds 1,024 characters: names without links when the links do not fit, and the mentions when those do not either.
    const many = `<#${ROOM}> `.repeat(40).trim();
    assert.equal(says(many, 1024), '**#room** '.repeat(40).trim());
    assert.equal(says(many, 100), many);
});

test('the last name of something is kept for ten minutes, and never the stand-in of a hidden channel', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
    rememberGone({ id: '300000000000000060', name: 'plans' });
    rememberGone({ id: '300000000000000061', name: '___hidden___', flags: { bitfield: 1 << 17 } });
    rememberGone(null);
    assert.deepEqual([goneName('300000000000000060'), goneName('300000000000000061'), goneName(null)], ['plans', null, null]);
    t.mock.timers.setTime(1_800_000_000_000 + 9 * 60_000);
    assert.equal(goneName('300000000000000060'), 'plans');
    t.mock.timers.setTime(1_800_000_000_000 + 11 * 60_000);
    assert.equal(goneName('300000000000000060'), null);
});

test('a member who had a role that is deleted: the log has its name', async () => {
    const w = server();
    const GUEST = '500000000000000056';
    await Promise.all([
        (await handler('guildRoleDelete')).execute({ ...w.guild.roles.cache.get(RED), id: GUEST, name: 'Guest', guild: { ...w.guild, fetchAuditLogs: async () => null } }),
        (await handler('guildMemberUpdate')).execute(w.member(BEN, { roles: { cache: new Collection([[G, w.guild.roles.cache.get(G)], [GUEST, { id: GUEST }]]) } }), w.member(BEN)),
    ]);
    assert.equal(w.rows.find((r) => r.event_type === 'MEMBER_ROLES_REMOVED')?.old_value, 'Guest');
});

test('the switch on the Logging page: read, saved, and left as it is by a page that does not know it', async () => {
    const { default: router } = await import('../dashboard/routes/api/features/logging.js');
    const row = { ignored_channels: null, ignored_roles: null, ignore_bots: 0, log_counter_channels: 1, log_voice_rooms: 0 };
    pool.execute = async (sql, params = []) => {
        const set = sql.match(/SET (log_\w+) = \?/)?.[1];
        if (set) row[set] = params[0];
        return [/^\s*SELECT/i.test(sql) ? [row] : { affectedRows: 1 }];
    };
    const before = global.botManager;
    global.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, { id: G, channels: { cache: new Map() }, roles: { cache: new Map() } }]]) } }) };
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/logging', (req, _res, next) => { req.params = { guildId: req.originalUrl.split('/')[3] }; next(); }, router);
    const http = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve) => http.once('listening', resolve));
        const url = `http://127.0.0.1:${http.address().port}/api/guilds/${G}/logging/ignores`;
        const put = async (body) => (await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channels: [], roles: [], ignoreBots: false, ...body }) })).json();
        assert.equal((await (await fetch(url)).json()).voiceRooms, false, 'off');
        assert.equal((await put({ voiceRooms: true })).voiceRooms, true);
        await put({});
        assert.deepEqual([row.log_voice_rooms, row.log_counter_channels], [1, 1]);
        await put({ voiceRooms: false, counterChannels: false });
        assert.deepEqual([row.log_voice_rooms, row.log_counter_channels], [0, 0]);
    } finally { http.closeAllConnections?.(); http.close(); global.botManager = before; }

    const api = `/api/guilds/${G}/logging/ignores`;
    const p = await openPage({
        view: 'partials/manage/logging', inline: true, only: 'cfk-lg-rooms',
        locals: { guild: { id: G, name: 'Test' }, channels: [{ id: ROOM, name: 'room', type: 0 }], auditLogs: [], channelSettingsMap: new Map(), settings: { log_channel_id: ROOM, enabled_logs: '[]', log_categories: '{}', action_color_rows: {} } },
        routes: { [`GET ${api}`]: { channels: [], roles: [], ignoreBots: false, counterChannels: false, voiceRooms: true }, [`PUT ${api}`]: (_url, init) => JSON.parse(init.body) },
    });
    const box = p.$('#cfk-lg-rooms');
    assert.equal(box.checked, true, 'as the server chose');
    box.checked = false;
    await p.click(p.$('#lg-ign-save'));
    assert.deepEqual([p.fetched.at(-1).body.voiceRooms, p.text('#lg-ign-status'), p.text('label[for="cfk-lg-rooms"]')], [false, 'Saved', 'Also log temporary voice channels']);
});

test('a moderator who acts through the bot on somebody else\'s room is logged, as one who does it by hand', async () => {
    const w = server();                                      // Ana's room
    await actionNotes.put([noteKeys.thing(TALK)], { botId: ME, label: '/channel rename', forId: BEN });
    w.entry({ action_type: 11, target_id: TALK, user_id: ME, changes: [{ key: 'name', old_value: NAME, new_value: 'Quiet' }] });
    await (await handler('channelUpdate')).execute(w.room(), w.room({ name: 'Quiet' }));
    assert.deepEqual(w.rows.map((r) => [r.event_type, r.for_user_id ?? null]), [['CHANNEL_UPDATE', BEN]]);
});

test('a moderator who deletes somebody else\'s room through the bot is logged', async () => {
    const w = server();
    await actionNotes.put([noteKeys.gone(TALK)], { botId: ME, label: '/channel delete', forId: BEN });
    w.entry({ action_type: 12, target_id: TALK, user_id: ME });
    await (await handler('channelDelete')).execute(w.live);
    assert.deepEqual(titles(w), ['Channel Deleted']);
});
