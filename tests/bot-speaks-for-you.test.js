// What the bot posts and pings for somebody who uses a command: only where they can write themselves, and only what they can ping themselves.
import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const real = { execute: pool.execute, query: pool.query };
let writes, settings, planned;
const run = async (sql) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (/^(INSERT|UPDATE|DELETE|REPLACE)/i.test(q)) { writes.push(q); return [{ affectedRows: 1, insertId: 7 }]; }
    if (/FROM guild_feature_config/.test(q)) return [settings ? [{ config: JSON.stringify(settings) }] : []];
    if (/FROM scheduled_announcements/.test(q)) return [planned ? [planned] : []];
    if (/FROM steam_watchers/.test(q)) return [[{ id: 1, guild_id: G, steam_name: 'x', mention_role_ids: null }]];
    return [[]];
};
beforeEach(() => { writes = []; posted = []; settings = planned = null; pool.execute = pool.query = run; });
after(async () => { Object.assign(pool, real); delete global.botManager; await pool.end().catch(() => {}); });
global.botManager = { getDefaultClient: () => ({}), guildBotMapping: new Map() };   // whom the scheduled announcements ask for their bot

const { default: announce } = await import('../commands/admin/announce.js');
const { handleAnnounce } = await import('../commands/admin/admin-mod-handler.js');
const { default: nativePoll } = await import('../commands/discord/native-poll.js');
const { default: showcase } = await import('../commands/admin/showcase.js');
const { default: activity } = await import('../commands/admin/activity.js');
const steam = await import('../commands/info/media/steam.js');
const goals = await import('../commands/games/arcade-goals-handler.js');
const hunts = await import('../commands/games/arcade-emojihunt-handler.js');
const tournaments = await import('../commands/games/tournament-handler.js');
const { default: wordgame } = await import('../commands/games/wordgame.js');
const { default: holiday } = await import('../commands/community/holiday.js');
const { default: schedule } = await import('../commands/community/schedule.js');
const planner = await import('../commands/admin/alerts/announce.js');
const { refuseAnnouncementPing } = await import('../core/announcement-manager.js');
const { invalidate: forget } = (await import('../core/feature-config.js')).default;
const { refusePingBy, refuseSettingsBy } = await import('../core/staff-rights.js');

const G = '100000000000000001', OPEN = '400000000000000001', RULES = '400000000000000002', NEWS = '400000000000000003';
const [HELPER, LOUD, ADMIN] = ['300000000000000011', '300000000000000012', '300000000000000013'];
const [QUIET_ROLE, PING_ROLE] = ['500000000000000001', '500000000000000002'];
const perms = (...flags) => new PermissionsBitField(flags);
let posted;

function server() {
    const guild = { id: G, name: 'Test', ownerId: '1', client: { user: { id: '9' } }, roles: { cache: new Collection([[QUIET_ROLE, { id: QUIET_ROLE, name: 'Everybody', mentionable: false }], [PING_ROLE, { id: PING_ROLE, name: 'News', mentionable: true }]]) } };
    const member = (id, ...flags) => [id, { id, guild, permissions: perms(...flags), roles: { cache: new Collection(), highest: { position: 10 } }, user: { id } }];
    const members = new Collection([member(HELPER, P.ManageGuild, P.ManageMessages, P.ManageChannels), member(LOUD, P.ManageGuild, P.MentionEveryone), member(ADMIN, P.Administrator)]);
    const channel = (id, name) => [id, {
        id, name, guild, guildId: G, type: ChannelType.GuildText, toString: () => `<#${id}>`, isTextBased: () => true, isThread: () => false,
        permissionsFor: (who) => (who?.id === '9' || who?.id === ADMIN ? perms(P.Administrator) : id === OPEN ? perms(P.ViewChannel, P.SendMessages, ...(who?.id === LOUD ? [P.MentionEveryone] : [])) : perms(P.ViewChannel)),
        send: async (m) => { posted.push(`${name}${m.allowedMentions?.parse?.includes('everyone') ? ' @everyone' : ''}`); return { id: '1', url: 'https://example.com' }; },
        messages: { fetch: async () => ({ id: '1', author: { id: '9' }, embeds: [], edit: async () => posted.push(`edit in ${name}`) }) },
    }];
    guild.channels = { cache: new Collection([channel(OPEN, 'general'), channel(RULES, 'rules'), channel(NEWS, 'news')]), fetch: async (id) => guild.channels.cache.get(id) };
    guild.members = { cache: members, me: { id: '9', permissions: perms(P.Administrator), roles: { highest: { position: 50 } } }, fetch: async (id) => { if (!members.has(id)) throw new Error('Unknown Member'); return members.get(id); } };
    return guild;
}
async function as(by, run, options) {
    const guild = server(), said = [];
    const value = (name) => options[name] ?? null;
    const say = async (m) => { said.push(typeof m === 'string' ? m : m.content ?? JSON.stringify(m.embeds?.[0] ?? '')); };
    await run({
        guild, guildId: G, channel: guild.channels.cache.get(OPEN), channelId: OPEN, user: { id: by, tag: 'x', username: 'x' }, member: guild.members.cache.get(by), memberPermissions: guild.members.cache.get(by).permissions, client: { user: { id: '9' } }, inGuild: () => true,
        options: { getSubcommand: () => options.sub, getSubcommandGroup: () => options.group ?? null, getString: value, getInteger: value, getBoolean: value, getAttachment: () => null, getUser: () => null, getChannel: (n) => guild.channels.cache.get(value(n)) ?? null, getRole: (n) => (value(n) === G ? { id: G, name: '@everyone' } : guild.roles.cache.get(value(n)) ?? null) },
        reply: say, editReply: say, followUp: say, deferReply: async () => {}, showModal: async () => { said.push('(form)'); },
    });
    return said.join(' ');
}

test('a command posts only where the person who uses it can write', async () => {
    const commands = {
        announce: (channel) => as(HELPER, (i) => announce.execute(i), { sub: 'post', channel }),
        'announce edit': (channel) => as(HELPER, (i) => announce.execute(i), { sub: 'edit', message: `https://discord.com/channels/${G}/${channel}/700000000000000001` }),
        'mod announce': (channel) => as(HELPER, handleAnnounce, { channel, message: 'x' }),
        'native-poll': (channel) => as(HELPER, (i) => nativePoll.execute(i), { channel, question: 'x', option1: 'a', option2: 'b' }),
        'showcase panel': (channel) => as(HELPER, (i) => showcase.execute(i), { sub: 'panel', channel }),
        'activity post': (channel) => as(HELPER, (i) => activity.execute(i), { sub: 'post', channel }),
        'alerts scheduled create': (channel) => as(HELPER, planner.execute, { sub: 'create', channel, message: 'x', 'schedule-type': 'daily', 'schedule-value': '14:00' }),
        'goals create': (channel) => as(HELPER, goals.handleCreate, { channel, title: 'x', type: 'messages', target: 10 }),
        'emojihunt start': (channel) => as(HELPER, hunts.handleStart, { channel, emoji: 'x' }),
        'steam watch': (channel) => as(HELPER, steam.execute, { sub: 'watch', app: '1', type: 'app_news', channel }),
        'wordgame setup': (channel) => as(HELPER, (i) => wordgame.execute(i), { group: 'story', sub: 'setup', channel }),
        'holiday pin': (channel) => as(HELPER, (i) => holiday.execute(i), { sub: 'pin', holiday: 'christmas', channel }),
    };
    settings = { enabled: 1 };   // goals and hunts are on
    for (const [name, use] of Object.entries(commands)) assert.match(await use(RULES), /cannot write in #rules yourself/, name);
    assert.deepEqual(posted, []);
    for (const name of ['mod announce', 'native-poll', 'showcase panel']) await commands[name](OPEN);
    assert.deepEqual(posted, ['general', 'general', 'general']);
    assert.equal(await commands.announce(OPEN), '(form)');
    assert.match(await commands['alerts scheduled create'](OPEN), /Successfully created announcement/);
    for (const name of ['goals create', 'emojihunt start', 'wordgame setup', 'holiday pin']) assert.doesNotMatch(await commands[name](OPEN), /cannot write/, name);
});

test('a tournament goes into the channel the server has chosen for them, or where the person can write', async () => {
    settings = { enabled: 1, default_channel_id: RULES };
    assert.doesNotMatch(await as(HELPER, tournaments.handleCreate, { name: 'x' }), /cannot write|turned off/);
    assert.match(await as(HELPER, tournaments.handleCreate, { name: 'x', channel: NEWS }), /cannot write in #news yourself/);
});

test('an announcement on a schedule: nobody puts their own words behind a ping they do not have', async () => {
    const edit = (by) => as(by, planner.execute, { sub: 'edit', 'announcement-id': 1, message: 'my words' });
    const turn = (by, enabled) => as(by, planner.execute, { sub: 'toggle', 'announcement-id': 1, enabled });
    planned = { id: 1, guild_id: G, channel_id: OPEN, ping_role_id: 'everyone', enabled: 0, schedule_type: 'daily', schedule_value: '14:00' };
    assert.match(await edit(HELPER), /cannot ping that in this channel yourself/);
    assert.match(await turn(HELPER, true), /cannot ping that in this channel yourself/);
    assert.deepEqual(writes, []);
    assert.match(await turn(HELPER, false), /disabled/, 'switching off stays open');
    assert.match(await edit(LOUD), /Successfully updated/);
    planned = { ...planned, ping_role_id: null, channel_id: RULES };
    assert.match(await edit(HELPER), /cannot write in #rules yourself/);
    planned = { ...planned, channel_id: OPEN };
    assert.match(await edit(HELPER), /Successfully updated/);
});

test('an announcement pings what the person could ping there, from Discord and from the page', async () => {
    assert.match(await as(HELPER, (i) => announce.execute(i), { sub: 'post', channel: OPEN, ping: G }), /cannot ping that in this channel yourself/);
    assert.match(await as(HELPER, (i) => announce.execute(i), { sub: 'post', channel: OPEN, ping: QUIET_ROLE }), /cannot ping that/);
    for (const [who, ping] of [[HELPER, PING_ROLE], [LOUD, G], [ADMIN, QUIET_ROLE]]) assert.equal(await as(who, (i) => announce.execute(i), { sub: 'post', channel: OPEN, ping }), '(form)');
    const channel = server().channels.cache.get(OPEN);
    assert.match(await refuseAnnouncementPing(channel, 'everyone', HELPER), /cannot ping/);
    assert.equal(await refuseAnnouncementPing(channel, null, HELPER), null);
});

test('a command that saves who is pinged later asks the same', async () => {
    const mention = (by, role) => as(by, steam.execute, { sub: 'mentions', 'watcher-id': 1, 'add-role': role });
    assert.match(await mention(HELPER, QUIET_ROLE), /cannot ping "Everybody" yourself/);
    assert.match(await mention(HELPER, G), /cannot ping everyone yourself/);
    assert.deepEqual(writes, []);
    await mention(HELPER, PING_ROLE);
    await mention(LOUD, G);
    assert.equal(writes.length, 2);

    assert.match(await as(HELPER, goals.handleConfig, { 'ping-role': QUIET_ROLE }), /Nothing saved: You cannot ping/);
    assert.match(await as(HELPER, goals.handleConfig, { 'announce-channel': RULES }), /Nothing saved: You cannot write in #rules/);
    const events = { getEventConfig: async () => ({}) };
    assert.match(await as(HELPER, (i) => schedule.handleDiscordSettings(i, events), { announce: true, announce_channel: OPEN, announce_role: QUIET_ROLE }), /Nothing saved: You cannot ping "Everybody" yourself/);
    assert.equal(writes.length, 2);
});

test('settings: what is saved already is not asked about, switching it on again is', async () => {
    const guild = server(), keys = { on: 'enabled', channel: 'channel_id', role: 'role_id' };
    const by = (id) => ({ guild, user: { id }, member: guild.members.cache.get(id) });
    const was = { enabled: true, channel_id: RULES, role_id: QUIET_ROLE };
    assert.equal(await refuseSettingsBy(by(HELPER), was, { other: 5 }, keys), null);
    assert.equal(await refuseSettingsBy(by(HELPER), was, { enabled: false }, keys), null);
    assert.match(await refuseSettingsBy(by(HELPER), { ...was, enabled: false }, { enabled: true }, keys), /cannot ping/);
    assert.equal(await refuseSettingsBy(by(ADMIN), was, { channel_id: OPEN, role_id: QUIET_ROLE }, keys), null);
    assert.equal(await refusePingBy(by(ADMIN), { id: G }), null);
});
