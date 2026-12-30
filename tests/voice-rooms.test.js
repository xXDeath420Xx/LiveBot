/*
 * Voice rooms members make for themselves (core/voice-rooms.js, events/voiceStateUpdate.js, /voice transfer and claim): an
 * empty room never stays behind, a room with people in it is never deleted, and a hand-over gives the new owner the rights on
 * Discord: once, not to somebody who may not have a room, and not their voice back. A fake server and a fake table.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const pool = (await import('../utils/db.js')).default;
const { sweepRooms, removeRoomIfEmpty } = await import('../core/voice-rooms.js');
const { handleTempChannels } = await import('../events/voiceStateUpdate.js');
const { default: voice } = await import('../commands/voice/voice.js');
const GUILD = '200000000000000001', CREATOR = '300000000000000001', CATEGORY = '300000000000000002', ROOM = '300000000000000009';
const ROBIN = '100000000000000001', SAM = '100000000000000002', KIM = '100000000000000003', BOT = '900000000000000001';
const MEMBER_ROLE = '400000000000000001', VIP_ROLE = '400000000000000002', MUTED = '400000000000000003', CREATOR2 = '300000000000000003';

let rooms;      // temp_voice_channels
let creators;   // temp_channel_config
let migrated;   // has migration 583 run?
pool.execute = async (q, p = []) => {
    if (/FROM temp_channel_config/.test(q)) return [creators];
    if (/^INSERT INTO temp_voice_channels/.test(q)) {
        if (!migrated && /creator_channel_id/.test(q)) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        rooms.set(p[0], { channel_id: p[0], guild_id: p[1], owner_id: p[2], creator_channel_id: p[3] ?? null, created_at: new Date(0) });
        return [{}];
    }
    if (/^DELETE FROM temp_voice_channels/.test(q)) { rooms.delete(p[0]); return [{}]; }
    if (/^UPDATE temp_voice_channels SET owner_id = \? WHERE channel_id = \? AND owner_id = \?/.test(q)) {
        const r = rooms.get(p[1]);
        if (r?.owner_id !== p[2]) return [{ affectedRows: 0 }];
        r.owner_id = p[0];
        return [{ affectedRows: 1 }];
    }
    if (/FROM temp_voice_channels WHERE channel_id/.test(q)) return [rooms.has(p[0]) ? [{ ...rooms.get(p[0]) }] : []];
    if (/FROM temp_voice_channels WHERE created_at/.test(q)) return [[...rooms.values()]];
    return [[]];
};
const creator = (over = {}) => ({ guild_id: GUILD, creator_channel_id: CREATOR, category_id: CATEGORY, naming_template: '{username}\'s room', required_role_id: null, ...over });
test.beforeEach(() => { rooms = new Map(); creators = [creator()]; migrated = true; });

/** A permission overwrite as discord.js holds it. type 1: a member, 0: a role. */
const overwrite = (id, allow = [], deny = [], type = 1) => ({ id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) });

/** `inVoice`: user id → channel id. Nobody is in the member cache, as in a big server of a custom bot. */
function world({ inVoice = {}, moveFails = false, deleteFails = false, category = [], roles = {} } = {}) {
    const states = new Collection(Object.entries(inVoice).map(([id, channelId]) => [id, { id, channelId, member: null }]));
    const channels = new Collection();
    const deleted = [];
    const parent = { id: CATEGORY, type: ChannelType.GuildCategory, permissionOverwrites: { cache: new Map(category.map((o) => [o.id, o])) }, children: { cache: new Collection() } };
    const guild = { id: GUILD, available: true, voiceStates: { cache: states }, members: { cache: new Map(), me: {}, fetch: async (id) => member(id, 'x') }, roles: { cache: new Map(), everyone: { id: GUILD } } };
    const make = (id, name = 'a room') => {
        const edits = [];
        const channel = {
            id, name, guild, parent, client: { user: { id: BOT } }, type: ChannelType.GuildVoice, edits, get members() { return new Collection(); },
            permissionOverwrites: { cache: new Map(), edit: async (who, options, more) => { edits.push([who, options, more.type]); } },
            delete: async () => { if (deleteFails) throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); channels.delete(id); deleted.push(id); },
        };
        channels.set(id, channel);
        return channel;
    };
    let created = null;
    channels.set(CATEGORY, parent);
    guild.channels = {
        cache: channels,
        fetch: async (id) => channels.get(id) ?? Promise.reject(Object.assign(new Error('Unknown Channel'), { code: 10003 })),
        create: async (options) => { created = options; return make(ROOM, options.name); },
    };
    const member = (id, displayName) => ({
        id, displayName, guild, user: { id, tag: displayName }, roles: { cache: new Map([GUILD, ...(roles[id] ?? [])].map((r) => [r, { id: r }])) },
        voice: { setChannel: async (c) => { if (moveFails) throw Object.assign(new Error('Target user is not connected to voice.'), { code: 40032 }); states.set(id, { id, channelId: c.id }); } },
    });
    const client = { guilds: { cache: new Map([[GUILD, guild]]) } };
    /** Somebody goes from one channel to another (null: not in voice), as Discord reports it. */
    const moves = (id, from, to) => {
        states.set(id, { id, channelId: to });
        const m = member(id, id === ROBIN ? 'Robin' : 'Sam');
        return handleTempChannels({ guild, id, channelId: from, member: m }, { guild, id, channelId: to, member: m, disconnect: async () => {} });
    };
    return { guild, client, channels, make, member, moves, deleted, options: () => created };
}
const record = (id, over = {}) => rooms.set(id, { channel_id: id, guild_id: GUILD, owner_id: ROBIN, creator_channel_id: CREATOR, created_at: new Date(0), ...over });

test('a room is made and its owner moved in; when the last person leaves it goes away', async () => {
    const w = world();
    await w.moves(ROBIN, null, CREATOR);
    assert.equal(w.options().name, 'Robin\'s room');
    assert.equal(rooms.get(ROOM).owner_id, ROBIN);
    await w.moves(SAM, null, ROOM);
    await w.moves(ROBIN, ROOM, null);
    assert.deepEqual(w.deleted, [], 'Sam is still in it, though not in the member cache');
    await w.moves(SAM, ROOM, CREATOR.replace(/1$/, '5'));
    assert.deepEqual([w.deleted, rooms.size], [[ROOM], 0]);
});

test('the member was gone before the bot could move them in: the room does not stay behind', async () => {
    const w = world({ moveFails: true });
    await w.moves(ROBIN, null, CREATOR);
    assert.deepEqual([w.deleted, rooms.size], [[ROOM], 0]);
});

test('at the start of the bot: empty rooms go, rooms with people stay', async () => {
    const w = world({ inVoice: { [SAM]: '300000000000000021' } });
    for (const id of ['300000000000000020', '300000000000000021']) { w.make(id); record(id); }
    record('300000000000000022');   // somebody deleted that channel by hand
    assert.equal(await sweepRooms(w.client), 2);
    assert.deepEqual(w.deleted, ['300000000000000020']);
    assert.deepEqual([...rooms.keys()], ['300000000000000021']);
});

test('at the start of the bot: a server that is not there yet, or that another bot looks after, is left alone', async () => {
    const w = world();
    w.make('300000000000000020'); record('300000000000000020');
    assert.equal(await sweepRooms(w.client, { skip: async (id) => id === GUILD }), 0);
    w.guild.available = false;
    assert.equal(await sweepRooms(w.client), 0);
    assert.deepEqual([w.deleted, rooms.size], [[], 1]);
});

test('the bot may not delete the room, or cannot ask Discord: the record stays for the next time', async () => {
    const w = world({ deleteFails: true });
    w.make('300000000000000020'); record('300000000000000020');
    assert.equal(await sweepRooms(w.client), 0);
    assert.equal(rooms.size, 1);
    const offline = world();
    offline.guild.channels.fetch = async () => { throw new Error('ECONNRESET'); };
    assert.equal(await removeRoomIfEmpty(offline.guild, '300000000000000020'), false);
    assert.equal(rooms.size, 1);
    assert.equal(await removeRoomIfEmpty(offline.guild, CREATOR), false, 'an ordinary voice channel is never touched');
});

/** /voice <sub> by `by`, who is in ROOM. */
async function command(w, sub, by, target = null) {
    const room = w.channels.get(ROOM);
    const replies = [];
    const member = { ...w.member(by, 'x'), voice: { channel: room } };
    await voice.execute({
        guild: w.guild, member, user: member.user, reply: async (m) => { replies.push(m.content); }, client: w.client,
        options: { getSubcommandGroup: () => null, getSubcommand: () => sub, getUser: () => (target ? { id: target, toString: () => `<@${target}>` } : null) },
    });
    return replies[0];
}
const editOf = (room, who) => room.edits.filter(([id]) => id === who).map(([, options]) => options);
const CONTROLS = ['ManageChannels', 'MoveMembers'], ALL = [...CONTROLS, 'ViewChannel', 'Connect', 'Speak'];
/** A room of Robin's with Robin and Sam in it. */
function shared(options = {}) {
    const w = world({ inVoice: { [ROBIN]: ROOM, [SAM]: ROOM }, ...options });
    const room = w.make(ROOM);
    room.permissionOverwrites.cache.set(ROBIN, overwrite(ROBIN, ALL));
    record(ROOM);
    return { w, room };
}

test('kick: finds somebody in the room whom the bot has not cached', async () => {
    const { w } = shared();
    const out = [];
    w.guild.voiceStates.cache.get(SAM).disconnect = async (why) => { out.push(why); };
    assert.match(await command(w, 'kick', ROBIN, SAM), /Kicked <@100000000000000002>/);
    assert.equal(out.length, 1);
    assert.match(await command(w, 'kick', ROBIN, KIM), /isn't in this room/);
});

test('transfer: the new owner can manage the room on Discord, the old one no longer can', async () => {
    const { w, room } = shared();
    assert.match(await command(w, 'transfer', ROBIN, SAM), /Ownership transferred to <@100000000000000002>/);
    assert.equal(rooms.get(ROOM).owner_id, SAM);
    assert.deepEqual(editOf(room, SAM), [{ ManageChannels: true, MoveMembers: true, ViewChannel: true, Connect: true }]);
    assert.deepEqual(editOf(room, ROBIN), [{ ManageChannels: null, MoveMembers: null }], 'they may still come back in, like a trusted person');
    assert.ok(room.edits.every(([, , type]) => type === 1), 'works for people who are not cached');
    assert.match(await command(w, 'transfer', ROBIN, SAM), /Only the owner of this room/);
});

test('claim: only when the owner really left, also when the bot has not cached them', async () => {
    const { w, room } = shared();
    assert.match(await command(w, 'claim', SAM), /original owner is still in the room/);
    assert.deepEqual([rooms.get(ROOM).owner_id, room.edits], [ROBIN, []]);
    w.guild.voiceStates.cache.delete(ROBIN);
    assert.match(await command(w, 'claim', SAM), /claimed the room/);
    assert.equal(rooms.get(ROOM).owner_id, SAM);
});

test('two people claim at once: one gets the room, the other is told and gets no rights', async () => {
    const { w, room } = shared({ inVoice: { [SAM]: ROOM, [KIM]: ROOM } });
    const answers = await Promise.all([command(w, 'claim', SAM), command(w, 'claim', KIM)]);
    assert.equal(answers.filter((a) => /claimed the room/.test(a)).length, 1);
    assert.equal(answers.filter((a) => /has a new owner already/.test(a)).length, 1);
    const winner = rooms.get(ROOM).owner_id;
    assert.deepEqual(editOf(room, winner === SAM ? KIM : SAM), []);
    assert.equal(editOf(room, winner).length, 1);
});

test('a member who was silenced stays silent: by claiming a room, and by making one', async () => {
    const { w, room } = shared({ inVoice: { [SAM]: ROOM }, roles: { [SAM]: [MUTED] } });
    await command(w, 'claim', SAM);
    assert.ok(!('Speak' in editOf(room, SAM)[0]), 'neither given nor taken away');

    const flags = (names) => names.map((n) => PermissionFlagsBits[n]);
    const made = async (o) => { const x = world(o); await x.moves(ROBIN, null, CREATOR); return x.options().permissionOverwrites.find((p) => p.id === ROBIN); };
    assert.deepEqual(await made({}), { id: ROBIN, allow: flags(ALL), deny: [] });
    assert.deepEqual((await made({ category: [overwrite(MUTED, [], ['Speak'], 0)], roles: { [ROBIN]: [MUTED] } })).allow, flags(ALL.slice(0, 4)), 'by a role');
    assert.deepEqual(await made({ category: [overwrite(ROBIN, [], ['Speak'])] }), { id: ROBIN, allow: flags(ALL.slice(0, 4)), deny: flags(['Speak']) }, 'by name');
    assert.deepEqual((await made({ category: [overwrite(GUILD, [], ['Speak'], 0)] })).allow, flags(ALL), 'where nobody may speak, the owner of a room may');
});

test('the channel a room was made from asks for a role: whoever takes the room over needs it too', async () => {
    creators = [creator({ required_role_id: VIP_ROLE }), creator({ creator_channel_id: CREATOR2, required_role_id: MEMBER_ROLE })];
    const taken = async (roles, origin) => {
        const { w, room } = shared({ inVoice: { [SAM]: ROOM }, roles: { [SAM]: roles } });
        record(ROOM, { creator_channel_id: origin });
        const answer = await command(w, 'claim', SAM);
        assert.equal(room.edits.length > 0, rooms.get(ROOM).owner_id === SAM, 'no rights without the room');
        return rooms.get(ROOM).owner_id === SAM ? true : answer;
    };
    assert.equal(await taken([MEMBER_ROLE], CREATOR), `You need the <@&${VIP_ROLE}> role to own this room, because the channel it was made from asks for it.`);
    assert.equal(await taken([VIP_ROLE], CREATOR), true);
    assert.equal(await taken([MEMBER_ROLE], CREATOR2), true);
    assert.match(await taken([MEMBER_ROLE], null), new RegExp(`<@&${VIP_ROLE}>`), 'not known where it came from: every role any of the channels asks for');
    assert.equal(await taken([MEMBER_ROLE, VIP_ROLE], null), true);

    const { w } = shared({ roles: {} });
    assert.equal(await command(w, 'transfer', ROBIN, SAM), `<@${SAM}> needs the <@&${VIP_ROLE}> role to own this room, because the channel it was made from asks for it.`);
    assert.equal(rooms.get(ROOM).owner_id, ROBIN);
});

test('where a room came from is stored, and rooms are made before that column exists too', async () => {
    await world().moves(ROBIN, null, CREATOR);
    assert.equal(rooms.get(ROOM).creator_channel_id, CREATOR);
    rooms.clear(); migrated = false;
    await world().moves(ROBIN, null, CREATOR);
    assert.equal(rooms.get(ROOM).owner_id, ROBIN);
});

test('Discord refuses the permissions: the room still belongs to its owner, and nobody is told otherwise', async () => {
    const { w, room } = shared();
    room.permissionOverwrites.edit = async () => { throw new Error('Missing Permissions'); };
    assert.match(await command(w, 'transfer', ROBIN, SAM), /Something went wrong: Missing Permissions/);
    assert.equal(rooms.get(ROOM).owner_id, ROBIN);
});

test('a hand-over that stopped half way is put right by the next one; the bot and what the category gives are left alone', async () => {
    const STAFF = '100000000000000007', TRUSTED = '100000000000000008';
    const { w, room } = shared({ category: [overwrite(STAFF, CONTROLS)] });
    for (const o of [overwrite(KIM, ALL), overwrite(BOT, ALL), overwrite(STAFF, CONTROLS), overwrite(TRUSTED, ['Connect', 'ViewChannel']), overwrite(VIP_ROLE, CONTROLS, [], 0)]) room.permissionOverwrites.cache.set(o.id, o);
    await command(w, 'transfer', ROBIN, SAM);
    assert.deepEqual(room.edits.map(([id]) => id).sort(), [ROBIN, SAM, KIM].sort());
    assert.deepEqual(editOf(room, KIM), [{ ManageChannels: null, MoveMembers: null }]);
});
