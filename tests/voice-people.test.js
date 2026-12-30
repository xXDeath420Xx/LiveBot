/*
 * Who is in a voice channel (core/voice-people.js), and what follows from it. Our bots keep 200 members of a server in memory;
 * in a larger one, people who have listened for a while are not among them any more, and discord.js leaves them out of
 * channel.members. They still count: for votes, for leaving, for sound drops and in recordings. Fakes only.
 * The rest: tests/music-leave-policy, voice-pin, voice-rooms, voice-transcription-stop and -restore, music-queue-persistence.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChannelType, Collection } from 'discord.js';

const pool = (await import('../utils/db.js')).default;
const { statesIn, peopleIn, isBotState } = await import('../core/voice-people.js');
const { handleVoteSkip } = await import('../handlers/music/controls.js');
const { RecordingSession } = await import('../core/voice-recorder.js');
const { default: VCSoundManager } = await import('../core/vc-sound-manager.js');
const reader = await import('../core/voice-reader-manager.js');
const GUILD = '200000000000000001', ROOM = '300000000000000001', OTHER = '300000000000000002';
const ROBIN = '100000000000000001', SAM = '100000000000000002', KIM = '100000000000000003', US = '900000000000000001', JUKEBOX = '900000000000000002';

/** Robin and Sam listen in ROOM next to our bot and somebody else's; Kim is alone in OTHER. Only our bot is in the member cache. */
function world() {
    const me = { id: US, user: { id: US, bot: true }, voice: {} };
    const users = new Map([[JUKEBOX, { id: JUKEBOX, bot: true }], [ROBIN, { id: ROBIN, bot: false }]]);
    const client = { user: me.user, users: { cache: users } };
    const guild = { id: GUILD, name: 'Big server', client, members: { me, cache: new Map([[US, me]]) }, channels: { cache: new Collection() }, voiceStates: { cache: new Map() } };
    const room = (id) => ({
        id, name: id, guild, type: ChannelType.GuildVoice, send: async () => {},
        get members() { return new Collection(statesIn(guild, id).filter((s) => s.member).map((s) => [s.id, s.member])); },   // as discord.js does it
    });
    for (const id of [ROOM, OTHER]) guild.channels.cache.set(id, room(id));
    const move = (id, channelId) => guild.voiceStates.cache.set(id, { id, guild, channelId, member: guild.members.cache.get(id) ?? null });
    for (const id of [US, JUKEBOX, ROBIN, SAM]) move(id, ROOM);
    move(KIM, OTHER);
    me.voice.channel = guild.channels.cache.get(ROOM);
    me.voice.channelId = ROOM;
    return { client, guild, move, room: guild.channels.cache.get(ROOM), other: guild.channels.cache.get(OTHER) };
}

test('people count without being in memory; a bot is known as one, and somebody unknown is a person', () => {
    const { guild, room } = world();
    assert.equal(room.members.size, 1, 'discord.js itself only sees our bot');
    assert.deepEqual(statesIn(guild, ROOM).map((s) => s.id), [US, JUKEBOX, ROBIN, SAM]);
    assert.deepEqual(peopleIn(guild, ROOM).map((s) => s.id), [ROBIN, SAM]);
    assert.equal(isBotState(guild.voiceStates.cache.get(JUKEBOX)), true);
    assert.deepEqual([peopleIn(guild, 'gone'), peopleIn(null, ROOM)], [[], []]);
});

/** /music voteskip by `by`, sitting in `where`, at 60 percent. */
async function vote(w, by, where) {
    pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, enabled: 1, vote_skip_enabled: 1, vote_skip_percentage: 60 }] : []];
    const replies = [];
    let skipped = 0;
    const collector = Object.assign(new EventEmitter(), { stop: (why) => collector.emit('end', new Map(), why) });
    const queue = { guild: w.guild, channel: w.room, currentTrack: { title: 'Golden Hour' }, isPlaying: () => true, node: { skip: () => { skipped++; } } };
    const member = { id: by, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: where } };
    await handleVoteSkip({
        guildId: GUILD, guild: w.guild, channelId: 'c', user: { id: by, toString: () => `<@${by}>` }, member, client: { player: { nodes: { get: () => queue } } },
        reply: async (m) => { replies.push(m); return { createMessageComponentCollector: () => collector, edit: async () => {} }; }, editReply: async () => {}, followUp: async () => {},
    });
    const text = replies[0].embeds ? replies[0].embeds[0].data.description : replies[0].content;
    collector.stop('time');
    return { text, skipped };
}

test('vote to skip: everybody who listens counts, and only they vote', async () => {
    const w = world();
    const one = await vote(w, ROBIN, w.room);
    assert.match(one.text, /Votes: \*\*1\/2\*\*/, 'Sam has a say');
    assert.equal(one.skipped, 0);
    const outside = await vote(w, KIM, w.other);
    assert.equal(outside.text, `The music plays in <#${ROOM}>. Join that channel to vote.`);
    assert.equal(outside.skipped, 0, 'somebody alone in another channel does not skip it for the others');
});

test('a recording takes in somebody who speaks up after a while, and goes on while people are there', async () => {
    const w = world();
    const heard = [];
    const ended = [];
    const recording = Object.assign(Object.create(RecordingSession.prototype), {
        client: w.client, guild: w.guild, channel: w.room, stopping: false, startedAt: Date.now(), maxMinutes: 60, optOuts: new Set([KIM]),
        speakers: new Set(), decoders: new Map(), clocks: new Map(), connection: { state: { status: 'ready' }, joinConfig: { selfDeaf: false } },
        receiver: { isSubscribed: () => false, subscribe: (id) => { heard.push(id); return new EventEmitter(); } }, stop: async (why) => { ended.push(why); },
    });
    w.move(KIM, ROOM);                                       // opted out of recordings
    for (const id of [SAM, JUKEBOX, KIM, 'nobody']) recording.onSpeaking(id);
    assert.deepEqual(heard, [SAM]);
    await recording.watch();
    assert.equal(recording.emptySince ?? null, null);
    for (const id of [ROBIN, SAM, KIM]) w.move(id, OTHER);
    await recording.watch();
    assert.ok(recording.emptySince, 'only bots are left');
    assert.deepEqual(ended, [], 'it waits a little before it stops');
});

test('sound drops: a channel full of people we do not remember is not empty', async () => {
    const w = world();
    const drops = Object.create(VCSoundManager.prototype);
    assert.equal((await drops.findTargetChannel(w.guild, { min_users_in_vc: 2 }))?.id, ROOM);
    assert.equal(await drops.findTargetChannel(w.guild, { min_users_in_vc: 3 }), null);
});

test('the chat reader leaves 15 seconds after the last person, not before', async (t) => {
    const w = world();
    let left = 0;
    const queue = { isPlaying: () => false, tracks: { size: 0 }, metadata: {}, delete: () => { left++; } };
    const client = { ...w.client, player: { nodes: { get: () => queue } } };
    async function* one() { yield 'hello.wav'; }
    const chunks = Object.assign(one(), { discard() {} });
    reader._resetReaderForTests();
    reader._setSpeechDepsForTests({ renderAudio: () => chunks, getGuildConnection: () => null, isConnectionBusy: () => false, acquireVoice: async () => ({ connection: {}, created: true }), playOnce: async () => 'finished' });
    await reader.speakTextInVoice({ client, guild: w.guild, channel: w.room, text: 'hello', voice: 'amy' });   // it joined by itself, so it leaves by itself
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const leaves = (id) => {
        w.move(id, null);
        reader.handleReaderVoiceState({ guild: w.guild, channelId: ROOM }, { guild: w.guild, client, channelId: null });
        t.mock.timers.tick(16_000);
    };
    leaves(ROBIN);
    assert.equal(left, 0, 'Sam is still there');
    leaves(SAM);
    assert.equal(left, 1);
    reader._resetReaderForTests();
});
