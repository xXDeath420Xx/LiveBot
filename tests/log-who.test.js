import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection, AuditLogEvent as A } from 'discord.js';
import { world, link, G, ROOM, LOUNGE, ANA, BEN, TICKER, ME, RED, BLUE } from './fixtures/log-world.js';
import { claimEntry, waitForEntry, recordEntry, _dumpCache, _reset } from '../utils/audit-log-correlator.js';
import { whoDid, asks } from '../core/log-who.js';
import { actionNotes, wrapRestPrototype } from '../core/rest-delete-hook.js';
import { runWithCorrelation } from '../core/correlation.js';

/*
 * The first question to a moderation log is who did it. Discord's audit log has the answer, and every kind of log asks it
 * now: on the card in Discord ("By") and in the row (moderator_id), without a request to Discord.
 */

const handler = async (name) => (await import(`../events/${name}.js`)).default;
const soon = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
test.beforeEach(() => { _reset(); actionNotes._local.clear(); });

const overwrite = (id, allow = 0n, deny = 0n, type = 0) => [id, { id, type, allow: { bitfield: allow }, deny: { bitfield: deny } }];
const rules = (...list) => ({ permissionOverwrites: { cache: new Collection(list) } });
const thing = (w, extra) => ({ guild: w.guild, client: w.client, ...extra });
const withRoles = (w, ...ids) => ({ roles: { cache: new Collection([G, ...ids].map((id) => [id, w.guild.roles.cache.get(id)])) } });

// One line per kind of log: the event, what Discord's audit log says of it, and which card and row come out.
const KINDS = [
    ['channelCreate', 'CHANNEL_CREATE', 'Channel Created', (w) => [w.guild.channels.cache.get(ROOM)], { action_type: 10, target_id: ROOM }],
    ['channelUpdate', 'CHANNEL_UPDATE', 'Channel Updated', (w) => [w.channel(ROOM, 'room'), w.channel(ROOM, 'cinema')],
        { action_type: 11, target_id: ROOM, changes: [{ key: 'name', old_value: 'room', new_value: 'cinema' }] }],
    ['channelUpdate', 'CHANNEL_UPDATE', 'Channel Updated', (w) => [w.channel(ROOM, 'room'), w.channel(ROOM, 'room', rules(overwrite(RED, 2048n)))],
        { action_type: 13, target_id: ROOM, options: { id: RED, type: '0', role_name: 'Red' }, changes: [{ key: 'allow', new_value: '2048' }] }],
    ['channelDelete', 'CHANNEL_DELETE', 'Channel Deleted', (w) => [w.guild.channels.cache.get(ROOM)], { action_type: 12, target_id: ROOM }],
    ['channelPinsUpdate', 'CHANNEL_PINS_UPDATE', 'Channel Pins Updated', (w) => [w.guild.channels.cache.get(ROOM), Date.now()],
        { action_type: 74, target_id: BEN, options: { channel_id: ROOM, message_id: '600000000000000001' } }],
    ['guildRoleCreate', 'ROLE_CREATE', 'Role Created', (w) => [w.guild.roles.cache.get(RED)], { action_type: 30, target_id: RED }],
    ['guildRoleUpdate', 'ROLE_UPDATE', 'Role Updated', (w) => [w.guild.roles.cache.get(RED), { ...w.guild.roles.cache.get(RED), name: 'Crimson' }],
        { action_type: 31, target_id: RED, changes: [{ key: 'name', old_value: 'Red', new_value: 'Crimson' }] }],
    ['guildRoleDelete', 'ROLE_DELETE', 'Role Deleted', (w) => [w.guild.roles.cache.get(RED)], { action_type: 32, target_id: RED }],
    ['guildUpdate', 'GUILD_UPDATE', 'Server Updated', (w) => [{ ...w.guild, verificationLevel: 0 }, Object.assign(w.guild, { verificationLevel: 3 })],
        { action_type: 1, target_id: G, changes: [{ key: 'verification_level', old_value: 0, new_value: 3 }] }],
    ['guildMemberUpdate', 'MEMBER_ROLES_ADDED', 'Roles Added', (w) => [w.member(BEN), w.member(BEN, withRoles(w, RED))],
        { action_type: 25, target_id: BEN, changes: [{ key: '$add', new_value: [{ id: RED, name: 'Red' }] }] }],
    ['guildMemberUpdate', 'MEMBER_ROLES_REMOVED', 'Roles Removed', (w) => [w.member(BEN, withRoles(w, RED)), w.member(BEN)],
        { action_type: 25, target_id: BEN, changes: [{ key: '$remove', new_value: [{ id: RED, name: 'Red' }] }] }],
    ['guildMemberUpdate', 'MEMBER_NICKNAME_UPDATE', 'Nickname Changed', (w) => [w.member(BEN), w.member(BEN, { nickname: 'Benny' })],
        { action_type: 24, target_id: BEN, changes: [{ key: 'nick', new_value: 'Benny' }] }],
    ['guildMemberUpdate', 'MEMBER_TIMEOUT', 'Member Timed Out', (w) => [w.member(BEN), w.member(BEN, { communicationDisabledUntilTimestamp: Date.now() + 60_000 })],
        { action_type: 24, target_id: BEN, changes: [{ key: 'communication_disabled_until', new_value: '2030-01-01T00:00:00Z' }] }],
    ['guildMemberUpdate', 'MEMBER_TIMEOUT_REMOVE', 'Timeout Removed', (w) => [w.member(BEN, { communicationDisabledUntilTimestamp: Date.now() + 60_000 }), w.member(BEN)],
        { action_type: 24, target_id: BEN, changes: [{ key: 'communication_disabled_until', old_value: '2030-01-01T00:00:00Z' }] }],
    ['guildBanRemove', 'GUILD_BAN_REMOVE', 'Member Unbanned', (w) => [thing(w, { user: w.client.users.cache.get(BEN) })], { action_type: 23, target_id: BEN }],
    ['inviteDelete', 'INVITE_DELETE', 'Invite Deleted', (w) => [thing(w, { code: 'abc123', channel: w.guild.channels.cache.get(ROOM), uses: 0 })],
        { action_type: 42, changes: [{ key: 'code', old_value: 'abc123' }] }],
    ['threadDelete', 'THREAD_DELETE', 'Thread Deleted', (w) => [thing(w, { id: '700000000000000001', name: 'plans', parentId: ROOM, parent: w.guild.channels.cache.get(ROOM), ownerId: BEN })],
        { action_type: 112, target_id: '700000000000000001' }],
    ['guildScheduledEventUpdate', 'SCHEDULED_EVENT_UPDATE', 'Scheduled Event Updated', (w) => [thing(w, { id: '700000000000000002', name: 'Quiz' }), thing(w, { id: '700000000000000002', name: 'Quiz night' })],
        { action_type: 101, target_id: '700000000000000002' }],
    ['guildScheduledEventDelete', 'SCHEDULED_EVENT_DELETE', 'Scheduled Event Deleted', (w) => [thing(w, { id: '700000000000000002', name: 'Quiz' })],
        { action_type: 102, target_id: '700000000000000002' }],
    ['stageInstanceCreate', 'STAGE_INSTANCE_CREATE', 'Stage Started', (w) => [thing(w, { id: '700000000000000003', channelId: LOUNGE, topic: 'Talk', privacyLevel: 2 })],
        { action_type: 83, target_id: '700000000000000003', options: { channel_id: LOUNGE } }],
    ['autoModerationRuleDelete', 'AUTOMOD_RULE_DELETE', 'AutoMod Rule Deleted', (w) => [thing(w, { id: '700000000000000004', name: 'Links' })],
        { action_type: 142, target_id: '700000000000000004' }],
    // Cards for these are never posted; the rows are.
    ['guildEmojiDelete', 'EMOJI_DELETE', null, (w) => [thing(w, { id: '700000000000000005', name: 'wave', url: 'https://cdn.example/e.png' })], { action_type: 62, target_id: '700000000000000005' }],
    ['guildStickerDelete', 'STICKER_DELETE', null, (w) => [thing(w, { id: '700000000000000006', name: 'hi', url: 'https://cdn.example/s.png' })], { action_type: 92, target_id: '700000000000000006' }],
    ['guildSoundboardSoundDelete', 'SOUNDBOARD_SOUND_DELETE', null, (w) => [thing(w, { soundId: '700000000000000007', name: 'horn' })], { action_type: 132, target_id: '700000000000000007' }],
];

for (const [event, type, title, args, raw] of KINDS) {
    test(`${event} (${type}): the card and the row say who did it`, async () => {
        const w = world();
        w.entry({ user_id: ANA, reason: 'Clean up', ...raw });
        await (await handler(event)).execute(...args(w));
        const row = w.rows.find((r) => r.event_type === type);
        assert.ok(row, `a ${type} row`);
        assert.equal(row.moderator_id, ANA);
        assert.equal(row.reason, 'Clean up');
        assert.equal(row.metadata.by, undefined, 'a person needs no words besides the id');
        if (!title) { assert.deepEqual(w.said, []); return; }
        const card = w.cards().find((c) => c.title.endsWith(title));
        assert.ok(card, `a card "${title}"`);
        assert.ok(Object.values(card.fields).some((v) => v.includes(link(ANA, 'ana')) || v === `ana (${ANA})`), JSON.stringify(card.fields));
        assert.equal(card.fields.Reason, 'Clean up');
    });
}

test('the entry may come after the event', async () => {
    const w = world();
    const done = (await handler('guildRoleCreate')).execute(w.guild.roles.cache.get(BLUE));
    await soon(30);
    assert.deepEqual(w.rows, [], 'waiting');
    w.entry({ action_type: 30, target_id: BLUE, user_id: ANA });
    await done;
    assert.equal(w.rows[0].moderator_id, ANA);
});

test('two changes in a row are each put down to the person who made them, and an entry counts once', async () => {
    const w = world();
    const update = await handler('channelUpdate');
    const rename = (from, to) => update.execute(w.channel(ROOM, from), w.channel(ROOM, to));
    w.entry({ action_type: 11, target_id: ROOM, user_id: ANA, changes: [{ key: 'name', old_value: 'room', new_value: 'cinema' }] });
    w.entry({ action_type: 11, target_id: ROOM, user_id: BEN, changes: [{ key: 'name', old_value: 'cinema', new_value: 'kitchen' }] });
    await Promise.all([rename('room', 'cinema'), rename('cinema', 'kitchen')]);
    assert.deepEqual(w.rows.map((r) => [JSON.parse(r.new_value).name, r.moderator_id]), [['cinema', ANA], ['kitchen', BEN]]);

    w.rows.length = 0;
    await rename('room', 'cinema');
    assert.equal(w.rows[0].moderator_id, null, 'both entries are used up: nobody is named, after waiting for another');
    assert.equal(w.rows[0].metadata.by, undefined);
    assert.ok(!('By' in w.cards().at(-1).fields));
});

test('an entry about another change of the same channel is not taken for this one', async () => {
    const w = world();
    // Ana moved the channel to another category, which is not logged; a moment later somebody renamed it.
    w.entry({ action_type: 11, target_id: ROOM, user_id: ANA, changes: [{ key: 'parent_id', old_value: null, new_value: LOUNGE }] });
    const done = (await handler('channelUpdate')).execute(w.channel(ROOM, 'room'), w.channel(ROOM, 'cinema'));
    await soon(20);
    w.entry({ action_type: 11, target_id: ROOM, user_id: BEN, changes: [{ key: 'name', old_value: 'room', new_value: 'cinema' }] });
    await done;
    assert.equal(w.rows[0].moderator_id, BEN);
});

test('one save that changes permissions of several roles uses up all its entries', async () => {
    const w = world();
    const update = await handler('channelUpdate');
    const both = (allow) => w.channel(ROOM, 'room', rules(overwrite(RED, allow), overwrite(BLUE, allow)));
    for (const id of [RED, BLUE]) w.entry({ action_type: 14, target_id: ROOM, user_id: ANA, options: { id, type: '0' } });
    await update.execute(both(0n), both(2048n));
    const second = update.execute(w.channel(ROOM, 'room', rules(overwrite(BLUE, 2048n))), w.channel(ROOM, 'room', rules(overwrite(BLUE, 1024n))));
    w.entry({ action_type: 14, target_id: ROOM, user_id: BEN, options: { id: BLUE, type: '0' } });
    await second;
    assert.deepEqual(w.rows.map((r) => r.moderator_id), [ANA, BEN]);
});

test('a bot is named like a person, with a mark; also one nobody here has in memory', async () => {
    const w = world();
    const rename = async () => {
        w.entry({ action_type: 11, target_id: ROOM, user_id: TICKER, changes: [{ key: 'name', old_value: 'room', new_value: 'live now' }] });
        await (await handler('channelUpdate')).execute(w.channel(ROOM, 'room'), w.channel(ROOM, 'live now'));
        return [w.cards().at(-1).fields.By, w.rows.at(-1)];
    };
    const [by, row] = await rename();
    assert.equal(by, `${link(TICKER, 'ticker')} · bot`);
    assert.equal(row.moderator_id, TICKER);
    assert.deepEqual(row.metadata.by, { bot: true });
    // Its role in the server says so without asking Discord what kind of account it is.
    w.client.users.cache.delete(TICKER); w.guild.members.cache.delete(TICKER);
    assert.deepEqual((await rename())[1].metadata.by, { bot: true });
});

test('nobody is named where Discord has no entry, and nothing waits where the bot may not read them', async () => {
    const w = world({ canRead: false });
    const started = Date.now();
    await (await handler('guildMemberUpdate')).execute(w.member(BEN), w.member(BEN, { nickname: 'Benny' }));
    assert.ok(Date.now() - started < 900, 'no wait without View Audit Log');
    assert.equal(w.rows[0].moderator_id, null);
    assert.ok(!('By' in w.cards()[0].fields));
    assert.ok(!JSON.stringify(w.cards()).includes('Unknown'), 'and nothing is claimed');
});

test('a timeout by Discord AutoMod names AutoMod, not the member who set it off', async () => {
    const w = world();
    w.entry({ action_type: 145, target_id: BEN, user_id: BEN, options: { auto_moderation_rule_name: 'Bad words', auto_moderation_rule_trigger_type: '1', channel_id: ROOM } });
    await (await handler('guildMemberUpdate')).execute(w.member(BEN), w.member(BEN, { communicationDisabledUntilTimestamp: Date.now() + 60_000 }));
    assert.equal(w.cards()[0].fields.By, 'Discord AutoMod');
    assert.equal(w.rows[0].moderator_id, null);
    assert.deepEqual(w.rows[0].metadata.by, { name: 'Discord AutoMod' });
    assert.equal(w.rows[0].reason, 'Rule: Bad words');
});

// ── our own bot: for whom ─────────────────────────────────────────────────────────────

/** Our bot sends this to Discord, through the hook every request passes. */
async function ourBotSends(method, fullRoute, { body, reason, forWhom = null, bot = ME } = {}) {
    class Rest { async resolveRequest() { return { fetchOptions: { headers: { Authorization: `Bot ${Buffer.from(bot).toString('base64')}.x.y` } } }; } }
    wrapRestPrototype(Rest.prototype);
    const send = () => new Rest().resolveRequest({ method, fullRoute, body, reason });
    await (forWhom ? runWithCorrelation(null, send, forWhom) : send());
}

test('our own bot says for whom it acted, and through what', async () => {
    const w = world();
    await ourBotSends('PATCH', `/guilds/${G}/members/${BEN}`, { body: { communication_disabled_until: '2030-01-01T00:00:00Z' }, forWhom: { userId: ANA, via: '/mod timeout' } });
    w.entry({ action_type: 24, target_id: BEN, user_id: ME, reason: 'Spam', changes: [{ key: 'communication_disabled_until', new_value: '2030-01-01T00:00:00Z' }] });
    await (await handler('guildMemberUpdate')).execute(w.member(BEN), w.member(BEN, { communicationDisabledUntilTimestamp: Date.now() + 60_000 }));
    assert.equal(w.cards()[0].fields.By, `${link(ME, 'helper')} · bot (for ${link(ANA, 'ana')}, /mod timeout)`);
    const [row] = w.rows;
    assert.equal(row.moderator_id, ME);
    assert.equal(row.for_user_id, ANA);
    assert.deepEqual(row.metadata.by, { bot: true, ours: true, how: '/mod timeout' });
});

test('on the dashboard the feature is said with it; a role from the Role manager is only "dashboard"', async () => {
    const { actionNotes } = await import('../core/rest-delete-hook.js');
    const w = world();
    const roleDeleted = await handler('guildRoleDelete');
    for (const [id, label, how] of [[RED, 'server tune-up', 'server tune-up, dashboard'], [BLUE, 'dashboard', 'dashboard']]) {
        await actionNotes.put([`gone:${id}`], { botId: ME, label, forId: ANA, via: 'dashboard' });
        w.entry({ action_type: 32, target_id: id, user_id: ME });
        await roleDeleted.execute(w.guild.roles.cache.get(id));
        assert.equal(w.rows.at(-1).metadata.by.how, how);
    }
});

test('a member who picked their own role is not told the role was given "for" them', async () => {
    const w = world();
    await ourBotSends('PUT', `/guilds/${G}/members/${BEN}/roles/${RED}`, { reason: 'Reaction Role: Button added', forWhom: { userId: BEN } });
    w.entry({ action_type: 25, target_id: BEN, user_id: ME, reason: 'Reaction Role: Button added', changes: [{ key: '$add', new_value: [{ id: RED, name: 'Red' }] }] });
    await (await handler('guildMemberUpdate')).execute(w.member(BEN), w.member(BEN, withRoles(w, RED)));
    const by = w.cards().find((c) => c.title.endsWith('Roles Added')).fields.By;
    assert.ok(by.startsWith(`${link(ME, 'helper')} · bot`) && !by.includes('for '), by);
    assert.equal(w.rows.find((r) => r.event_type === 'MEMBER_ROLES_ADDED').for_user_id, BEN, 'the row still says who asked');
});

test('where the bot may not read the audit log it still knows what it did itself, and only that', async () => {
    const w = world({ canRead: false });
    const update = await handler('guildMemberUpdate');
    await ourBotSends('PUT', `/guilds/${G}/members/${BEN}/roles/${RED}`, { forWhom: { userId: ANA, via: 'dashboard' } });
    await update.execute(w.member(BEN), w.member(BEN, withRoles(w, RED)));
    // Ben has the other role already, so giving it changes nothing; a moment later somebody takes it away.
    await ourBotSends('PUT', `/guilds/${G}/members/${BEN}/roles/${BLUE}`);
    await update.execute(w.member(BEN, withRoles(w, BLUE)), w.member(BEN));
    assert.deepEqual(w.rows.map((r) => [r.event_type, r.moderator_id, r.for_user_id ?? null]), [['MEMBER_ROLES_ADDED', ME, ANA], ['MEMBER_ROLES_REMOVED', null, null]]);
});

test('where Discord would know, what the bot tried is not taken for what happened', async () => {
    const { logMemberLeave } = await import('../core/log-manager.js');
    const w = world();
    await ourBotSends('DELETE', `/guilds/${G}/members/${BEN}`, { reason: 'Join gate' });   // Discord refused: the member stayed, and left later
    await logMemberLeave(w.member(BEN));
    assert.deepEqual(w.rows.map((r) => [r.event_type, r.moderator_id]), [['GUILD_MEMBER_LEAVE', null]]);
});

test('before the new column is there the row is kept without it', async () => {
    const w = world({ answer: (sql) => { if (/for_user_id/.test(sql)) throw Object.assign(new Error("Unknown column 'for_user_id'"), { code: 'ER_BAD_FIELD_ERROR' }); } });
    await ourBotSends('DELETE', `/guilds/${G}/roles/${RED}`, { forWhom: { userId: ANA, via: 'dashboard' } });
    w.entry({ action_type: 32, target_id: RED, user_id: ME });
    await (await handler('guildRoleDelete')).execute(w.guild.roles.cache.get(RED));
    assert.equal(w.rows.length, 1);
    assert.equal(w.rows[0].moderator_id, ME);
    assert.match(w.cards()[0].fields.By, /for \[ana\].*dashboard/);
});

test('cleared reactions: Discord writes no entry, so only our own bot can be named', async () => {
    const w = world();
    const message = { id: '600000000000000009', guild: w.guild, client: w.client, channel: w.guild.channels.cache.get(ROOM), url: 'https://discord.com/channels/1/2/3' };
    const clear = await handler('messageReactionRemoveAll');
    await clear.execute(message, new Map());
    assert.equal(w.rows[0].moderator_id, null);
    await ourBotSends('DELETE', `/channels/${ROOM}/messages/${message.id}/reactions`, { forWhom: { userId: ANA, via: '/poll end' } });
    await clear.execute(message, new Map());
    assert.deepEqual([w.rows[1].moderator_id, w.rows[1].for_user_id], [ME, ANA]);
    await clear.execute(message, new Map());
    assert.equal(w.rows[2].moderator_id, null, 'what it did once stands for one clearing');
});

// ── beside the other work, never before it ─────────────────────────────────────────────

test('what else an event does is not held up by the wait', async () => {
    const w = world();
    const done = (await handler('inviteDelete')).execute(thing(w, { code: 'late99', channel: w.guild.channels.cache.get(ROOM), uses: 1 }));
    const marked = () => w.sqls.some((q) => /UPDATE invite_tracking/.test(q));
    for (let i = 0; i < 50 && !marked(); i++) await soon(10);
    assert.ok(marked(), 'the invite is marked as deleted at once');
    assert.deepEqual(w.rows, [], 'while the log still waits');
    w.entry({ action_type: 42, user_id: ANA, changes: [{ key: 'code', old_value: 'late99' }] });
    await done;
    assert.equal(w.rows[0].moderator_id, ANA);
});

test('a log reads what changed before it waits', async () => {
    const w = world();
    const live = w.channel(ROOM, 'cinema');
    const done = (await handler('channelUpdate')).execute(w.channel(ROOM, 'room'), live);
    live.name = 'kitchen';   // discord.js changes this object when the next update comes
    await soon(20);
    w.entry({ action_type: 11, target_id: ROOM, user_id: ANA, changes: [{ key: 'name', old_value: 'room', new_value: 'cinema' }] });
    await done;
    assert.equal(w.cards()[0].fields.Changes, '**Name:** room → cinema');
    assert.equal(w.rows[0].moderator_id, ANA);
});

test('the row keeps the time it happened, not the time the log had waited until', async () => {
    const w = world();
    const at = Date.now();
    const by = await whoDid(w.guild, asks.roleCreated(w.guild.roles.cache.get(BLUE)), { waitMs: 5 });
    assert.ok(by.at - at < 5 && by.id === null);
    const { saveAuditLog } = await import('../core/log-manager.js');
    await saveAuditLog(G, 'ROLE_CREATE', null, BLUE, null, null, 'Role created', null, null, 'Blue', {}, { ...by, at: Date.now() - 2100 });
    assert.equal(w.rows[0].timestamp, 2);
    assert.match(w.sqls.at(-1), /NOW\(\) - INTERVAL \? SECOND/);
});

// ── voice ────────────────────────────────────────────────────────────────────────────

const state = (w, id, channelId, extra = {}) => ({ id, guild: w.guild, client: w.client, member: w.guild.members.cache.get(id), channelId, channel: w.guild.channels.cache.get(channelId) || null, ...extra });

test('somebody moved in voice: named only when the entry can mean nobody else', async () => {
    const { logVoiceMove, logVoiceLeave } = await import('../core/log-manager.js');
    const w = world();
    const one = logVoiceMove(state(w, BEN, ROOM), state(w, BEN, LOUNGE));
    w.entry({ action_type: 26, user_id: ANA, options: { channel_id: LOUNGE, count: '1' } });
    await one;
    assert.equal(w.rows[0].moderator_id, ANA);
    assert.equal(w.cards()[0].fields['Moved by'], link(ANA, 'ana'));

    await soon(1300);
    const two = [logVoiceMove(state(w, BEN, ROOM), state(w, BEN, LOUNGE)), logVoiceMove(state(w, TICKER, ROOM), state(w, TICKER, LOUNGE))];
    w.entry({ action_type: 26, user_id: ANA, options: { channel_id: LOUNGE, count: '1' } });
    await Promise.all(two);
    assert.deepEqual(w.rows.slice(1).map((r) => r.moderator_id), [null, null], 'one of the two went by themselves, and nobody can say which');

    await logVoiceLeave(state(w, BEN, LOUNGE));
    assert.equal(w.rows.at(-1).moderator_id, null, 'who leaves by themselves was not disconnected');
});

test('a server mute names who did it, also when the member has left voice meanwhile', async () => {
    const w = world();
    const voice = await handler('voiceStateUpdate');
    const quiet = { serverDeaf: false, selfMute: false, selfDeaf: false, streaming: false, selfVideo: false };
    const live = state(w, BEN, LOUNGE, { ...quiet, serverMute: true });
    const done = voice.execute(state(w, BEN, LOUNGE, { ...quiet, serverMute: false }), live);
    await soon(40);
    Object.assign(live, { channel: null, channelId: null, serverMute: false });
    w.entry({ action_type: 24, target_id: BEN, user_id: ANA, changes: [{ key: 'mute', old_value: false, new_value: true }] });
    await done;
    const [card] = w.cards();
    assert.ok(card?.title.endsWith('Server Muted'), JSON.stringify(w.cards()));
    assert.equal(card.fields.By, link(ANA, 'ana'));
});

// ── what others read from the same entries ─────────────────────────────────────────────

test('anti-nuke is told the same as before: the person, once, and before the log', async () => {
    const w = world();
    const told = [];
    w.client.antiNukeManager = {
        trackChannelDelete: async (guild, channel, executor) => { told.push(['channel', guild.id, channel.id, executor.id, w.rows.length]); },
        trackRoleDelete: async (guild, role, executor) => { told.push(['role', guild.id, role.id, executor.id, w.rows.length]); },
        trackKick: async (guild, target, executor) => { told.push(['kick', guild.id, target.id, executor.id]); },
    };
    w.entry({ action_type: 12, target_id: ROOM, user_id: ANA });
    await (await handler('channelDelete')).execute(w.guild.channels.cache.get(ROOM));
    w.entry({ action_type: 32, target_id: RED, user_id: ANA });
    await (await handler('guildRoleDelete')).execute(w.guild.roles.cache.get(RED));
    await (await handler('guildAuditLogEntryCreate')).execute(w.entry({ action_type: 20, target_id: BEN, user_id: ANA }), w.guild);
    assert.deepEqual(told, [['channel', G, ROOM, ANA, 0], ['role', G, RED, ANA, 1], ['kick', G, BEN, ANA]]);
});

test('an entry a log has taken is still there for anti-nuke and the kick check', async () => {
    const w = world();
    w.entry({ action_type: 20, target_id: BEN, user_id: ANA });
    assert.equal((await claimEntry(w.guild, { actions: [A.MemberKick], targetId: BEN })).executorId, ANA);
    assert.equal(await claimEntry(w.guild, { actions: [A.MemberKick], targetId: BEN, waitMs: 0 }), null);
    assert.equal((await waitForEntry(G, A.MemberKick, BEN, 10)).executorId, ANA);
    assert.equal((await waitForEntry(G, A.MemberKick, BEN, 10)).executorId, ANA, 'as often as it is asked');
});

test('nothing keeps waiting for an entry that never came', async () => {
    const w = world();
    assert.equal(await waitForEntry(G, A.RoleDelete, RED, 5), null);
    assert.equal(await claimEntry(w.guild, { actions: [A.RoleDelete], targetId: RED, waitMs: 5 }), null);
    assert.deepEqual(_dumpCache(), { entries: 0, waiters: 0, claims: 0 });
    const late = waitForEntry(G, A.RoleDelete, RED, 500);
    recordEntry(w.guild, { action: A.RoleDelete, targetId: RED, executorId: ANA });
    assert.equal((await late).executorId, ANA);
});

const cardBy = (w, title) => w.cards().find((c) => c.title.endsWith(title))?.fields.By;

test('two moderators time the same member out through the bot in the same second: the log names the one whose timeout it was', async () => {
    const w = world();
    const until = new Date(Date.now() + 600_000).toISOString();
    await ourBotSends('PATCH', `/guilds/${G}/members/${TICKER}`, { body: { communication_disabled_until: until }, reason: 'Spam', forWhom: { userId: ANA, via: '/timeout' } });
    await ourBotSends('PATCH', `/guilds/${G}/members/${TICKER}`, { body: { communication_disabled_until: until }, reason: 'Raid', forWhom: { userId: BEN, via: '/timeout' } });
    w.entry({ action_type: 24, target_id: TICKER, user_id: ME, reason: 'Spam', changes: [{ key: 'communication_disabled_until', new_value: until }] });
    await (await handler('guildMemberUpdate')).execute(w.member(TICKER), w.member(TICKER, { communicationDisabledUntilTimestamp: Date.parse(until) }));
    assert.equal(cardBy(w, 'Member Timed Out'), `${link(ME, 'helper')} · bot (for ${link(ANA, 'ana')}, /timeout)`);
});

test('the second click, which Discord refuses, does not take the first one\'s place', async () => {
    const w = world();
    await ourBotSends('DELETE', `/guilds/${G}/roles/${RED}`, { reason: 'Not used', forWhom: { userId: ANA, via: 'dashboard' } });
    await ourBotSends('DELETE', `/guilds/${G}/roles/${RED}`, { reason: 'Old', forWhom: { userId: BEN, via: 'dashboard' } });   // Unknown Role: it is gone already
    w.entry({ action_type: 32, target_id: RED, user_id: ME, reason: 'Not used' });
    await (await handler('guildRoleDelete')).execute(w.guild.roles.cache.get(RED));
    assert.match(cardBy(w, 'Role Deleted'), new RegExp(`for ${link(ANA, 'ana').replace(/[[\]().*+?^$|\\]/g, '\\$&')}`));
});

test('a role the bot gives by itself is not put down to whoever had it given a few minutes ago', async () => {
    const w = world();
    // Ana gives Ben a role with a command. Ben leaves, comes back, and the bot gives him all his roles again in one request.
    await ourBotSends('PUT', `/guilds/${G}/members/${BEN}/roles/${RED}`, { reason: 'For the team', forWhom: { userId: ANA, via: '/utilities roles give' } });
    await ourBotSends('PATCH', `/guilds/${G}/members/${BEN}`, { body: { roles: [RED, BLUE] }, reason: 'Sticky roles: back in the server' });
    w.entry({ action_type: 25, target_id: BEN, user_id: ME, reason: 'Sticky roles: back in the server', changes: [{ key: '$add', new_value: [{ id: RED, name: 'Red' }, { id: BLUE, name: 'Blue' }] }] });
    await (await handler('guildMemberUpdate')).execute(w.member(BEN), w.member(BEN, withRoles(w, RED, BLUE)));
    assert.doesNotMatch(cardBy(w, 'Roles Added'), /ana/);
});

test('nor is a channel\'s permission, when the whole channel was saved after it', async () => {
    const w = world();
    const rule = (allow, deny) => ({ permissionOverwrites: { cache: new Collection([[RED, { id: RED, type: 0, allow: { bitfield: allow }, deny: { bitfield: deny } }]]) } });
    await ourBotSends('PUT', `/channels/${ROOM}/permissions/${RED}`, { reason: 'Quiet please', forWhom: { userId: ANA, via: '/admin mod lock' } });
    await ourBotSends('PATCH', `/channels/${ROOM}`, { body: { permission_overwrites: [] }, reason: 'Raid lockdown over' });
    w.entry({ action_type: 14, target_id: ROOM, user_id: ME, reason: 'Raid lockdown over', options: { id: RED, type: '0', role_name: 'Red' }, changes: [{ key: 'deny', old_value: '2048', new_value: '0' }] });
    await (await handler('channelUpdate')).execute(w.channel(ROOM, 'room', rule(0n, 2048n)), w.channel(ROOM, 'room', rule(0n, 0n)));
    assert.doesNotMatch(cardBy(w, 'Channel Updated'), /ana/);
});

test('the same reason twice in the same second: the bot is named, neither moderator is', async () => {
    const w = world();
    const until = new Date(Date.now() + 600_000).toISOString();
    for (const userId of [ANA, BEN]) await ourBotSends('PATCH', `/guilds/${G}/members/${TICKER}`, { body: { communication_disabled_until: until }, reason: 'Spam', forWhom: { userId, via: '/timeout' } });
    w.entry({ action_type: 24, target_id: TICKER, user_id: ME, reason: 'Spam', changes: [{ key: 'communication_disabled_until', new_value: until }] });
    await (await handler('guildMemberUpdate')).execute(w.member(TICKER), w.member(TICKER, { communicationDisabledUntilTimestamp: Date.parse(until) }));
    assert.equal(cardBy(w, 'Member Timed Out'), `${link(ME, 'helper')} · bot (/timeout)`);
});

test('two of our bots in one server: the copy the quiet one got is not taken for the next change', async () => {
    const [active, quiet] = [world(), world({ me: '400000000000000098' })];
    const taken = [];
    for (const who of [ANA, BEN]) {   // the same change twice, by two people; both bots get both entries, one of them logs
        for (const w of [active, quiet]) w.entry({ action_type: 11, target_id: ROOM, user_id: who, changes: [{ key: 'name', new_value: 'cinema' }] });
        taken.push((await claimEntry(active.guild, { actions: [A.ChannelUpdate], targetId: ROOM, waitMs: 0 }))?.executorId);
    }
    assert.deepEqual(taken, [ANA, BEN]);
});

test('leaving: kicked once is logged as kicked once, without asking Discord again', async () => {
    const { logMemberLeave } = await import('../core/log-manager.js');
    const w = world();
    w.entry({ action_type: 20, target_id: BEN, user_id: ANA, reason: 'Spam' });
    await logMemberLeave(w.member(BEN), { kick: null });
    await logMemberLeave(w.member(BEN), { kick: null });   // came back and left by themselves
    assert.deepEqual(w.rows.map((r) => [r.event_type, r.moderator_id, r.reason]), [['GUILD_MEMBER_KICK', ANA, 'Spam'], ['GUILD_MEMBER_LEAVE', null, null]]);
    assert.equal(w.cards()[0].fields.Moderator, `ana (${ANA})`);
    const e = w.entry({ action_type: 20, target_id: TICKER, user_id: ANA });
    _reset();
    await logMemberLeave(w.member(TICKER), { kick: e });   // the gateway never sent it, Discord had to be asked
    assert.equal(w.rows.at(-1).event_type, 'GUILD_MEMBER_KICK');
});
