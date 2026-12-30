/*
 * The message with buttons in the chat of a member's own voice room (core/voice-room-panel.js), and the actions it shares with
 * the /voice commands (core/voice-room-actions.js): only the room's owner changes it, a third new name is answered at once
 * instead of ten minutes later, nobody is pinged, what a server has set for a command counts for its button, and an owner
 * neither lets in whom the server keeps out nor lifts what staff set. A fake server, no Discord and no database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the registry's modules want one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const panel = await import('../core/voice-room-panel.js');
const { roomAction, isLocked } = await import('../core/voice-room-actions.js');
const { refuseToWait, withoutWaiting, waitOf } = await import('../core/rest-patience.js');
const { default: voice } = await import('../commands/voice/voice.js');
const { runUniversalCommand } = await import('../core/universal-commands.js');
const { up, down } = await import('../migrations/690_voice_room_buttons.js');

const ROOM = '300000000000000009', CATEGORY = '300000000000000002', CREATOR = '300000000000000001', BOT = '900000000000000001';
const ROBIN = '100000000000000001', SAM = '100000000000000002', KIM = '100000000000000003';
const { Administrator, Connect, ViewChannel, ManageChannels, SetVoiceChannelStatus, Speak, SendMessages } = PermissionFlagsBits;
const EVERYTHING = Object.values(PermissionFlagsBits).filter((bit) => bit !== Administrator);   // an administrator lacks nothing

let serial = 0, room, buttonsOn, words, migrated, rules, creators;
pool.execute = async (q, p = []) => {
    if (/FROM temp_voice_channels/.test(q)) return [room ? [{ ...room }] : []];
    if (/SET panel_message_id/.test(q)) { if (!migrated) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); room.panel_message_id = p[0]; return [{}]; }
    if (/^UPDATE temp_voice_channels SET owner_id/.test(q)) { if (room.owner_id !== p[2]) return [{ affectedRows: 0 }]; room.owner_id = p[0]; return [{ affectedRows: 1 }]; }
    if (/FROM guild_command_restrictions/.test(q)) return [rules[p[1]] ? [{ guild_id: p[0], command_name: p[1], allowed: 1, ...rules[p[1]] }] : []];
    if (/FROM temp_channel_config/.test(q)) return [creators];
    if (/FROM guild_feature_config/.test(q)) return [buttonsOn === null ? [] : [{ config: JSON.stringify({ room_buttons: buttonsOn }) }]];
    if (/FROM automod_rules/.test(q)) return [words ? [{ id: 1, is_enabled: 1, config: JSON.stringify({ words, exceptions: [] }) }] : []];
    return [[]];
};
test.beforeEach(() => { room = { channel_id: ROOM, owner_id: ROBIN, panel_message_id: null }; buttonsOn = null; words = null; migrated = true; rules = {}; creators = [{ creator_channel_id: CREATOR, required_role_id: null }]; });

/** A permission overwrite as discord.js holds it. type 1: a member, 0: a role. */
const overwrite = (id, allow = [], deny = [], type = 1) => ({ id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) });

/** What somebody may do in a place, the way Discord works it out: @everyone, then their roles (allowed wins), then their name. */
function worksOut(place, who) {
    const own = [...place.permissionOverwrites.cache.values()], result = new PermissionsBitField(EVERYTHING);
    const step = (list) => { for (const o of list) result.remove(o.deny); for (const o of list) result.add(o.allow); };
    step(own.filter((o) => o.id === place.guild.id));
    step(own.filter((o) => o.id !== place.guild.id && who.roles.cache.has(o.id)));
    step(own.filter((o) => o.id === who.id));
    return result;
}

/**
 * Robin's room with Robin and Sam in it; Kim is not. `may`: what the bot may do there. category, creator and inRoom: the
 * permissions of the category, of the channel rooms are made from, and further ones of the room. roles: who has which.
 */
function world({ closedCategory = false, may = null, inside = [ROBIN, SAM], category = [], creator = [], inRoom = [], roles = {}, strangers = [] } = {}) {
    const id = `2000000000000${String(++serial).padStart(5, '0')}`;   // a server of its own per test: settings are cached
    const edits = [], sent = [], names = [];
    const everyone = { id };
    const cache = (list) => new Collection(list.map((o) => [o.id, o]));
    const user = (who) => ({ id: who, tag: who });
    const client = { user: { id: BOT }, users: { cache: { get: user }, fetch: async (who) => user(who) }, commands: new Collection([['voice', Object.assign(voice, { category: 'voice' })]]), managersReady: true };
    const guild = { id, name: 'Test server', client, roles: { everyone, cache: new Map() }, channels: { cache: new Map() },
        members: { me: { id: BOT, voice: {} }, cache: new Map(), fetch: async (who) => { if (strangers.includes(who)) throw new Error('Unknown Member'); return member(who); } },
        voiceStates: { cache: new Collection(inside.map((who) => [who, { id: who, channelId: ROOM, member: null }])) } };
    const place = (channelId, list) => {
        const p = { id: channelId, guild, permissionOverwrites: { cache: cache(list) }, permissionsFor: (who) => (who.id === BOT ? new PermissionsBitField(may ?? EVERYTHING) : worksOut(p, who)) };
        guild.channels.cache.set(channelId, p);
        return p;
    };
    const parent = place(CATEGORY, [...(closedCategory ? [overwrite(id, [], [Connect], 0)] : []), ...category]);
    place(CREATOR, creator);
    const channel = Object.assign(place(ROOM, [...parent.permissionOverwrites.cache.values(), ...inRoom, overwrite(ROBIN, [ManageChannels, Connect, ViewChannel])]), {
        name: 'Robin\'s Channel', parent, client, type: ChannelType.GuildVoice, userLimit: 0,
        setName: async (name) => { names.push(name); channel.name = name; }, setUserLimit: async (n) => { channel.userLimit = n; },
        send: async (m) => { sent.push(m); return { id: '500000000000000001' }; },
        messages: { edit: async (messageId, m) => { sent.push({ edited: messageId, ...m }); } },
    });
    // As discord.js does it: only the permissions named change; true allows, false denies, null is neither.
    channel.permissionOverwrites.edit = async (who, options) => {
        const target = who.id ?? who, now = channel.permissionOverwrites.cache.get(target) ?? overwrite(target);
        edits.push([target, options]);
        const allow = new PermissionsBitField(now.allow), deny = new PermissionsBitField(now.deny);
        for (const [name, value] of Object.entries(options)) {
            allow.remove(PermissionFlagsBits[name]); deny.remove(PermissionFlagsBits[name]);
            if (value === true) allow.add(PermissionFlagsBits[name]); else if (value === false) deny.add(PermissionFlagsBits[name]);
        }
        channel.permissionOverwrites.cache.set(target, { ...now, allow, deny });
    };
    channel.permissionOverwrites.delete = async (who) => { edits.push([who.id ?? who, 'deleted']); channel.permissionOverwrites.cache.delete(who.id ?? who); };
    const member = (who) => ({ id: who, guild, user: { id: who, tag: who }, roles: { cache: Object.assign(new Collection([id, ...(roles[who] ?? [])].map((r) => [r, { id: r }]))) }, permissions: new PermissionsBitField([ViewChannel, Connect, SendMessages]),
        voice: { channel: inside.includes(who) ? channel : null }, toString: () => `<@${who}>` });
    return { guild, channel, edits, sent, names, member, client };
}

/** Somebody presses, fills in or picks; what they were told and shown. */
function press(w, who, customId, { value = null, picked = [] } = {}) {
    const out = { text: null, form: null, ask: null, hidden: null, edited: null, pings: [] };
    const say = (m) => { out.text = m.content; out.pings.push(m.allowedMentions); if (m.components?.length) out.ask = m.components[0].toJSON().components[0]; };
    const interaction = {
        customId, client: w.client, guild: w.guild, guildId: w.guild.id, channel: w.channel, channelId: ROOM, member: w.member(who), user: { id: who },
        message: { edit: async (m) => { out.edited = m; } }, fields: { getTextInputValue: () => value }, users: new Collection(picked.map((id) => [id, { id }])),
        reply: async (m) => { out.hidden = m.flags === 64; say(m); }, deferReply: async (o) => { out.hidden = o.flags === 64; }, deferUpdate: async () => { out.hidden = true; },
        editReply: async (m) => say(m), showModal: async (m) => { out.form = m.toJSON(); },
    };
    const run = customId.startsWith('vroomf:') ? panel.handleRoomForm : customId.startsWith('vroomi:') ? panel.handleRoomPick : panel.handleRoomButton;
    return run(interaction).then(() => out);
}
/** Somebody types `/voice …` in the chat of the room; the answer. */
async function type(w, who, text) {
    const replies = [];
    const message = {
        id: '1', client: w.client, guild: w.guild, guildId: w.guild.id, channel: w.channel, channelId: ROOM, member: w.member(who), author: { id: who, tag: who, bot: false }, content: `/voice ${text}`, createdTimestamp: 0,
        mentions: { users: new Collection(), channels: new Collection(), roles: new Collection() }, attachments: new Collection(), reply: async (m) => { replies.push(m.content ?? m); return { id: '2', delete: async () => {} }; },
    };
    await runUniversalCommand(message, ['voice', ...text.split(' ')], '/');
    return replies[0] ?? null;
}
const labels = (m) => m.components.flatMap((r) => r.toJSON().components.map((b) => b.label));
const textOf = (m) => m.embeds[0].data.description;

test('a new room gets one message: whose it is, without a ping, and what can be done', async () => {
    const w = world();
    assert.equal(await panel.postRoomPanel(w.channel), true);
    assert.equal(w.sent.length, 1);
    assert.deepEqual(labels(w.sent[0]), ['Rename', 'Limit', 'Lock', 'Invite', 'Topic', 'Claim']);
    assert.match(textOf(w.sent[0]), new RegExp(`This room belongs to <@${ROBIN}>`));
    assert.match(textOf(w.sent[0]), /Discord allows two new names in ten minutes/);
    assert.deepEqual(w.sent[0].allowedMentions, { parse: [] });
    assert.doesNotMatch(JSON.stringify(w.sent[0]), /undefined|@everyone|@here/);
    assert.equal(room.panel_message_id, '500000000000000001');
});

test('no message: switched off, or the bot may not write there; without the topic permission there is no Topic button', async () => {
    buttonsOn = 0;
    const off = world();
    assert.equal(await panel.postRoomPanel(off.channel), false);
    buttonsOn = null;
    const mute = world({ may: [ViewChannel, Connect] });
    assert.equal(await panel.postRoomPanel(mute.channel), false);
    assert.deepEqual([off.sent, mute.sent], [[], []]);
    const plain = world({ may: EVERYTHING.filter((bit) => bit !== SetVoiceChannelStatus) });
    await panel.postRoomPanel(plain.channel);
    assert.ok(!labels(plain.sent[0]).includes('Topic'));
    assert.doesNotMatch(textOf(plain.sent[0]), /Topic/);
    migrated = false;
    assert.equal(await panel.postRoomPanel(world().channel), true, 'before the migration it is posted all the same');
});

test('only the owner, and only from inside the room; everybody else is told and changes nothing', async () => {
    const w = world();
    for (const what of ['lock', 'rename', 'limit', 'invite', 'topic']) {
        const r = await press(w, SAM, `vroom:${what}`);
        assert.match(r.text, /Only the owner of this room can do that\. When the owner has left, anybody in it can claim it/, what);
        assert.equal(r.hidden, true, 'only they see it');
        assert.equal(r.form, null);
    }
    assert.equal((await press(w, KIM, 'vroom:claim')).text, 'You are not in this room. Join it first.');
    assert.match((await press(w, SAM, 'vroomf:rename', { value: 'Sam was here' })).text, /Only the owner/, 'nor by sending the form without the button');
    assert.match((await press(w, SAM, 'vroomi:trust', { picked: [KIM] })).text, /Only the owner/);
    assert.deepEqual([w.edits, w.names], [[], []]);
    room = null;
    assert.match((await press(w, ROBIN, 'vroom:lock')).text, /isn't a temp voice channel/);
});

test('rename: a form, and a third new name is answered at once with the time it works again', async () => {
    const w = world();
    const { form } = await press(w, ROBIN, 'vroom:rename');
    const [{ description, component: input }] = form.components;
    assert.deepEqual([form.custom_id, input.value, input.max_length], ['vroomf:rename', 'Robin\'s Channel', 100]);
    assert.equal(description, 'Discord allows two new names in ten minutes.');
    assert.equal((await press(w, ROBIN, 'vroomf:rename', { value: '  Quiet \n corner ' })).text, 'Renamed to **Quiet corner**.');
    assert.deepEqual(w.names, ['Quiet corner']);
    w.channel.setName = async () => {
        // what the connection does with Discord's "not now" while this request is running
        assert.equal(refuseToWait({ url: `https://discord.com/api/v10/channels/${ROOM}`, global: false }), true);
        throw Object.assign(new Error(), { name: 'RateLimitError[/channels/:id]', retryAfter: 480_000, sublimitTimeout: 480_000, timeToReset: 0 });
    };
    const { text } = await press(w, ROBIN, 'vroomf:rename', { value: 'Third name' });
    const when = Number(/again <t:(\d+):R>/.exec(text)[1]);
    assert.match(text, /^Discord allows two new names in ten minutes, and this room has had them\./);
    assert.ok(Math.abs(when - Date.now() / 1000 - 480) < 5);
});

test('every other request waits for Discord as before', async () => {
    const info = { url: `https://discord.com/api/v10/channels/${ROOM}`, global: false };
    assert.equal(refuseToWait(info), false);
    await withoutWaiting(`/channels/${ROOM}`, async () => {
        assert.equal(refuseToWait(info), true);
        assert.equal(refuseToWait({ ...info, global: true }), false);
        assert.equal(refuseToWait({ ...info, url: `${info.url}/messages` }), false);
    });
    await assert.rejects(withoutWaiting(`/channels/${ROOM}`, async () => { throw new Error('no'); }));
    assert.equal(refuseToWait(info), false, 'over, also after an error');
    assert.equal(waitOf(new Error('Missing Permissions')), null);
});

test('names and topics: a word the server filters and invites to other servers are refused', async () => {
    words = ['badword'];
    const w = world();
    assert.match((await press(w, ROBIN, 'vroomf:rename', { value: 'my badword room' })).text, /a word this server does not allow/);
    assert.match((await press(w, ROBIN, 'vroomf:topic', { value: 'come to discord.me/elsewhere' })).text, /An invite to another server/);
    assert.deepEqual(w.names, []);
});

test('limit: a number Discord allows, else what to type', async () => {
    const w = world();
    assert.equal((await press(w, ROBIN, 'vroomf:limit', { value: '5' })).text, 'User limit set to **5**.');
    assert.equal(w.channel.userLimit, 5);
    for (const value of ['lots', '', '-1', '2.5']) assert.match((await press(w, ROBIN, 'vroomf:limit', { value })).text, /a number from 1 to 99/, value);
    assert.equal((await press(w, ROBIN, 'vroomf:limit', { value: '0' })).text, 'User limit removed.');
});

test('lock and unlock: the message follows; a room in a closed category never opens to everybody', async () => {
    const w = world();
    const locked = await press(w, ROBIN, 'vroom:lock');
    assert.deepEqual(w.edits.at(-1), [w.guild.id, { Connect: false }]);
    assert.ok(labels(locked.edited).includes('Unlock'));
    assert.equal(isLocked(w.channel), true);
    const open = await press(w, ROBIN, 'vroom:unlock');
    assert.deepEqual(w.edits.at(-1), [w.guild.id, { Connect: null }]);
    assert.ok(labels(open.edited).includes('Lock'));
    const staff = world({ closedCategory: true });
    assert.match((await press(staff, ROBIN, 'vroom:unlock')).text, /closed to everyone, so the room is too/);
    assert.deepEqual(staff.edits.at(-1), [staff.guild.id, { Connect: false }]);
});

test('invite: the people chosen may join, and the owner gets a link to send', async () => {
    const w = world();
    const asked = await press(w, ROBIN, 'vroom:invite');
    assert.deepEqual([asked.ask.custom_id, asked.ask.max_values, asked.hidden], ['vroomi:trust', 25, true]);
    const r = await press(w, ROBIN, 'vroomi:trust', { picked: [SAM, KIM] });
    assert.deepEqual(w.edits, [[SAM, { Connect: true, ViewChannel: true }], [KIM, { Connect: true, ViewChannel: true }]]);
    assert.match(r.text, new RegExp(`<@${SAM}>, <@${KIM}> can join now.*\\nThe bot has not told them\\. .*https://discord\\.com/channels/${w.guild.id}/${ROOM}$`));
    assert.ok(r.pings.every((p) => JSON.stringify(p) === '{"parse":[]}'));
});

test('what the server has set for a command counts for its button, form and list, in the same words', async () => {
    const STAFF = '400000000000000001';
    rules = {
        'voice:lock': { allowed: 0 }, 'voice:rename': { allowed_roles: JSON.stringify([STAFF]) }, 'voice:trust': { allowed: 0, denial_message: 'Ask a moderator to let people in.' },
        'voice:limit': { allowed_channels: JSON.stringify(['300000000000000077']) }, 'voice:topic': { admin_only: 1 }, 'voice:claim': { denied_roles: JSON.stringify([STAFF]) },
    };
    const w = world({ roles: { [SAM]: [STAFF] } });
    const same = async (who, what, typed, also = null) => {
        const said = await type(w, who, typed), r = await press(w, who, `vroom:${what}`);
        assert.ok(said, `the typed command is refused: ${typed}`);
        assert.equal(r.text, said, what);
        assert.deepEqual([r.form, r.ask, r.hidden], [null, null, true], what);
        if (also) assert.equal((await press(w, who, ...also)).text, said, `${what}, sent without the button`);
    };
    await same(ROBIN, 'lock', 'lock');
    await same(ROBIN, 'rename', 'rename quiet', ['vroomf:rename', { value: 'quiet' }]);
    await same(ROBIN, 'limit', 'limit 5', ['vroomf:limit', { value: '5' }]);
    await same(ROBIN, 'topic', 'topic hello', ['vroomf:topic', { value: 'hello' }]);
    await same(ROBIN, 'invite', `trust ${KIM}`, ['vroomi:trust', { picked: [KIM] }]);
    assert.equal((await press(w, ROBIN, 'vroom:invite')).text, 'Ask a moderator to let people in.');
    w.guild.voiceStates.cache.delete(ROBIN);
    await same(SAM, 'claim', 'claim');
    assert.deepEqual([w.edits, w.names, w.channel.userLimit, room.owner_id], [[], [], 0, ROBIN], 'and nothing was changed');
});

test('a cooldown the server set: opening the form does not use it up, sending it does', async () => {
    rules = { 'voice:rename': { cooldown_seconds: 600 } };
    const w = world();
    assert.ok((await press(w, ROBIN, 'vroom:rename')).form);
    assert.equal((await press(w, ROBIN, 'vroomf:rename', { value: 'One' })).text, 'Renamed to **One**.');
    const again = await press(w, ROBIN, 'vroom:rename');
    assert.equal(again.form, null);
    assert.equal(again.text, await type(w, ROBIN, 'rename Two'));
    assert.deepEqual(w.names, ['One']);
});

test('invite and trust: nobody comes in whom the server keeps out, and the answer names them', async () => {
    const QUARANTINE = '400000000000000002', LEE = '100000000000000004', NEW = '100000000000000005', GONE = '100000000000000006';
    const w = world({ category: [overwrite(QUARANTINE, [], [ViewChannel], 0), overwrite(LEE, [], [Connect])], roles: { [KIM]: [QUARANTINE] }, strangers: [GONE] });
    const r = await press(w, ROBIN, 'vroomi:trust', { picked: [KIM, LEE, NEW, GONE] });
    assert.deepEqual(w.edits, [[NEW, { Connect: true, ViewChannel: true }]], 'the others of the same invitation do');
    assert.match(r.text, new RegExp(`^<@${NEW}> can join now, .*\\nNot invited: <@${KIM}>, <@${LEE}>\\. The permissions of this server keep them out .*\\nNot found in this server: <@${GONE}>\\.\\nThe bot has not told them`));
    assert.match(await type(w, ROBIN, `trust ${KIM}`), new RegExp(`^Not invited: <@${KIM}>`));
    assert.equal(w.edits.length, 1);

    // Blocked by staff in this very room, by name or through a role.
    const blocked = world({ inRoom: [overwrite(QUARANTINE, [], [Connect], 0), overwrite(LEE, [], [Connect])], roles: { [KIM]: [QUARANTINE] } });
    assert.match((await press(blocked, ROBIN, 'vroomi:trust', { picked: [KIM, LEE] })).text, /^Not invited: /);
    assert.deepEqual(blocked.edits, []);

    // Closed to everybody but some: whoever cannot even join the channel rooms are made from is not verified yet.
    const VERIFIED = '400000000000000003';
    const doors = () => [overwrite(`2000000000000${String(serial + 1).padStart(5, '0')}`, [], [ViewChannel, Connect], 0), overwrite(VERIFIED, [ViewChannel, Connect], [], 0)];
    const gated = world({ category: doors(), creator: doors(), roles: { [KIM]: [VERIFIED] } });
    assert.match((await press(gated, ROBIN, 'vroomi:trust', { picked: [KIM, NEW] })).text, new RegExp(`^<@${KIM}> can join now, .*\\nNot invited: <@${NEW}>\\.`));
});

test('invite: a locked room and a category closed to everybody are no reason to refuse, there it is the way in', async () => {
    const w = world({ closedCategory: true });
    await press(w, ROBIN, 'vroom:lock');
    assert.match((await press(w, ROBIN, 'vroomi:trust', { picked: [KIM] })).text, /can join now, also while the room is locked/);
    assert.deepEqual(w.edits.at(-1), [KIM, { Connect: true, ViewChannel: true }]);
});

test('untrust takes back the invitation and nothing else: a mute, a block and the category\'s own word stay', async () => {
    const LEE = '100000000000000004', PAT = '100000000000000005', ALEX = '100000000000000006';
    const w = world({
        category: [overwrite(PAT, [ViewChannel], [Connect])],
        inRoom: [overwrite(KIM, [Connect, ViewChannel], [Speak, SendMessages]), overwrite(LEE, [ViewChannel, Speak], [Connect]), overwrite(PAT, [Connect, ViewChannel]), overwrite(BOT, [Connect, ViewChannel, ManageChannels])],
    });
    const now = (who) => { const o = w.channel.permissionOverwrites.cache.get(who); return o && [o.allow.toArray(), o.deny.toArray()]; };
    assert.match(await type(w, ROBIN, `untrust ${KIM}`), new RegExp(`Revoked <@${KIM}>'s trust`));
    assert.deepEqual(now(KIM), [[], ['SendMessages', 'Speak']], 'muted by staff before, and still');
    await type(w, ROBIN, `untrust ${LEE}`);
    assert.deepEqual(now(LEE), [['Speak'], ['Connect']], 'the block of this member stays');
    await type(w, ROBIN, `untrust ${PAT}`);
    assert.deepEqual(now(PAT), [['ViewChannel'], ['Connect']], 'back to what the category says');
    const edits = w.edits.length, owner = now(ROBIN), bot = now(BOT);
    assert.match(await type(w, ROBIN, `untrust ${ROBIN}`), /is the owner of this room/);
    assert.match(await type(w, ROBIN, `untrust ${BOT}`), /The bot has to get into this room/);
    assert.match(await type(w, ROBIN, `untrust ${ALEX}`), /has no invitation to this room, so nothing was changed/);
    assert.deepEqual([w.edits.length, now(ROBIN), now(BOT)], [edits, owner, bot]);
});

test('claim: anybody in the room once the owner has left, and the message names the new one', async () => {
    const w = world();
    assert.match((await press(w, SAM, 'vroom:claim')).text, /original owner is still in the room/);
    w.guild.voiceStates.cache.delete(ROBIN);
    const r = await press(w, SAM, 'vroom:claim');
    assert.match(r.text, new RegExp(`You've claimed the room, <@${SAM}>`));
    assert.equal(room.owner_id, SAM);
    assert.match(textOf(r.edited), new RegExp(`belongs to <@${SAM}>`));
});

test('the typed command does the same, and brings the message up to date', async () => {
    const w = world();
    room.panel_message_id = '500000000000000001';
    const replies = [];
    const type = (who, sub, options = {}) => voice.execute({
        guild: w.guild, member: w.member(who), user: { id: who, tag: who }, reply: async (m) => { replies.push(m); },
        options: { getSubcommandGroup: () => null, getSubcommand: () => sub, getString: (k) => options[k] ?? null, getInteger: (k) => options[k] ?? null, getUser: () => options.user ?? null },
    });
    await type(ROBIN, 'lock');
    assert.match(replies.at(-1).content, /Room locked/);
    assert.equal(w.sent.at(-1).edited, '500000000000000001');
    assert.ok(labels(w.sent.at(-1)).includes('Unlock'));
    await type(SAM, 'rename', { name: 'mine' });
    assert.match(replies.at(-1).content, /Only the owner of this room/);
    await type(ROBIN, 'rename', { name: 'Reading room' });
    assert.deepEqual(w.names, ['Reading room']);
    await type(KIM, 'info');
    assert.match(replies.at(-1).content, /You need to be in a voice channel/);
    await type(ROBIN, 'info');
    assert.equal(replies.at(-1).embeds[0].data.fields.find((f) => f.name === 'State').value, '🔒 Locked');
});

test('the buttons, the forms and the list find their way after a restart', async () => {
    const { getButtonHandler, getModalHandler, getSelectMenuHandler } = await import('../interactions/handlerRegistry.js');
    for (const what of ['rename', 'limit', 'lock', 'unlock', 'invite', 'topic', 'claim']) assert.equal(getButtonHandler(`vroom:${what}`), panel.handleRoomButton);
    for (const what of ['rename', 'limit', 'topic']) assert.equal(getModalHandler(`vroomf:${what}`), panel.handleRoomForm);
    assert.equal(getSelectMenuHandler('vroomi:trust'), panel.handleRoomPick);
});

test('a mistake of Discord is one sentence, not silence', async () => {
    const w = world();
    w.channel.permissionOverwrites.edit = async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); };
    assert.match((await press(w, ROBIN, 'vroom:lock')).text, /has to give it \*\*Manage Channels\*\* and \*\*Manage Roles\*\* in this category/);
    await assert.rejects(roomAction('lock', { channel: w.channel, member: w.member(ROBIN) }), /Missing Permissions/);
});

test('migration 690: every server that has such rooms finds it in Recent changes once, and can switch it off there', async () => {
    const rows = [], sql = [];
    const db = { query: async (q, p) => {
        sql.push(q);
        if (/FROM temp_channel_config/.test(q)) return [[{ guild_id: '1' }, { guild_id: '2' }]];
        if (/^SELECT guild_id FROM dashboard_changes/.test(q)) return [rows.map((r) => ({ guild_id: r[0] }))];
        if (/^INSERT INTO dashboard_changes/.test(q)) rows.push(p);
        return [{}];
    } };
    await up(db); await up(db);
    assert.deepEqual(rows.map((r) => r[0]), ['1', '2']);
    const detail = JSON.parse(rows[0][4]);
    const { getSpec } = await import('../core/feature-config-spec.js');
    const field = getSpec(detail.feature).fields.find((f) => f.key in detail.after);
    assert.equal(field.default, detail.after[field.key], 'what it says is on now is the default');
    assert.match(rows[0][3], new RegExp(`${field.label}: off → on`));
    await down(db);
    assert.match(sql.at(-1), /DROP COLUMN IF EXISTS panel_message_id/);
});
