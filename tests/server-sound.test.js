/*
 * One of the server's own Discord sounds through the bot (/soundboard-play, core/server-sound.js). The stand-in Discord
 * plays it only for somebody who is in the channel and neither deafened nor muted, as its documentation says; the bot comes
 * in or takes the deafening off for it and goes back to how it was.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const pool = (await import('../utils/db.js')).default;
let settings = null;
pool.execute = async (q) => (/FROM guild_feature_config/.test(q) ? [settings ? [{ config: JSON.stringify(settings) }] : []] : [[]]);
const { default: command } = await import('../commands/discord/soundboard-play.js');
const { setLeavePolicyDeps } = await import('../core/music-leave-policy.js');
let serverSound = null;
try { serverSound = await import('../core/server-sound.js'); } catch { /* the code before this was written */ }
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });

const ROOM = '300000000000000001', OTHER = '300000000000000002', BOT = '900000000000000001', SAM = '100000000000000002', DJS = '400000000000000001';
const { Connect, Speak, UseSoundboard, ViewChannel } = PermissionFlagsBits;
const ALL = [Connect, Speak, UseSoundboard, ViewChannel];
let serial = 0;

/** `at`: where the bot is, deafened; `song`: music plays there. */
function world({ at = null, song = false, may = ALL, mine = ALL, muted = false, sounds = ['airhorn', 'Sad Trombone'], lost = [], slow = 50 } = {}) {
    const id = `2300000000000${String(++serial).padStart(5, '0')}`;   // a server of its own per test: settings are cached
    const did = [];
    const voice = { channelId: at, selfDeaf: at ? true : undefined, serverMute: muted, serverDeaf: false, suppress: false };
    let queue = null;
    const play = async (channelId, name) => {
        if (voice.channelId !== channelId || voice.selfDeaf || voice.serverMute) throw Object.assign(new Error('Invalid voice state'), { code: 50168 });
        did.push(`played ${name}`);
    };
    const connect = (channelId, selfDeaf) => {
        const connection = { state: { status: 'ready' }, joinConfig: { channelId, selfDeaf }, rejoin: (c) => {
            Object.assign(connection.joinConfig, c);
            did.push(c.selfDeaf ? 'deafened' : 'hears');
            setTimeout(() => { voice.selfDeaf = c.selfDeaf; }, slow);   // Discord notes it a moment later
        } };
        queue.connection = connection;
        queue.channel = guild.channels.cache.get(channelId);
    };
    const make = () => ({
        guild, tracks: { size: 0 }, metadata: {}, currentTrack: song ? {} : null, node: { isPaused: () => false }, isPlaying: () => song,
        connect: async (channel, { deaf }) => { did.push(`joined ${channel.name}`); connect(channel.id, deaf); setTimeout(() => Object.assign(voice, { channelId: channel.id, selfDeaf: deaf }), slow); },
        delete: () => { did.push('left'); queue = null; Object.assign(voice, { channelId: null }); },
    });
    const guild = { id, name: 'Test server', members: { me: { id: BOT } }, voiceStates: { cache: new Map([[BOT, voice]]) }, channels: { cache: new Map() }, roles: { cache: new Map([[DJS, {}]]) },
        soundboardSounds: { fetch: async () => { if (!sounds) throw new Error('no answer'); return new Collection(sounds.map((name, i) => [`70000000000000000${i}`, { soundId: `70000000000000000${i}`, name, guildId: id, available: !lost.includes(name) }])); } } };
    const channel = (channelId, name, type = ChannelType.GuildVoice) => ({ id: channelId, name, guild, type, toString: () => `<#${channelId}>`, permissionsFor: (who) => new PermissionsBitField(who.id === BOT ? may : mine), sendSoundboardSound: (s) => play(channelId, s.name) });
    for (const [c, name] of [[ROOM, 'lounge'], [OTHER, 'cinema']]) guild.channels.cache.set(c, channel(c, name));
    const client = { user: { id: BOT }, player: { nodes: { get: () => queue, create: () => (queue ??= make()) } }, rest: { post: async (url) => play(/channels\/(\d+)/.exec(url)[1], 'by hand') } };
    if (at) { queue = make(); connect(at, true); }
    return { id, did, guild, client, voice, channel, get queue() { return queue; } };
}
async function native(w, wanted, { member = {}, channel = undefined } = {}) {
    const replies = [];
    const say = async (m) => { replies.push(m.content); };
    const who = { id: SAM, guild: w.guild, permissions: new PermissionsBitField([]), roles: { cache: new Map() }, voice: { channel: channel === undefined ? w.guild.channels.cache.get(ROOM) : channel, serverMute: false, serverDeaf: false }, ...member };
    await command.execute({ guild: w.guild, member: who, user: { id: SAM }, client: w.client, inGuild: () => true, options: { getString: () => wanted }, deferReply: async () => {}, reply: say, editReply: say });
    return replies.at(-1);
}
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
/** Let `ms` go by in steps, as the code waits in steps. */
async function pass(t, ms) { for (let gone = 0; gone < ms; gone += 50) { await settle(); t.mock.timers.tick(50); } await settle(); }
/** Start it, let `ms` pass, and hand back what it answered (undefined: it is not done yet). */
async function during(t, ms, promise) { let answer; promise.then((a) => { answer = a; }); await pass(t, ms); return answer; }
test.beforeEach(() => { settings = null; });

test('nobody is in voice: the bot comes in undeafened, plays it and leaves again', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    assert.equal(await during(t, 1_000, native(w, 'airhorn')), `🔊 Played **airhorn** in <#${ROOM}>.`);
    assert.deepEqual(w.did, ['joined lounge', 'played airhorn']);
    await pass(t, 4_300);
    assert.equal(w.did.length, 2, 'not before the sound is over');
    await pass(t, 6_000);
    assert.deepEqual(w.did, ['joined lounge', 'played airhorn', 'left']);
});

test('music plays: the deafening comes off for the sound and goes back on, and the music is not touched', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ at: ROOM, song: true });
    await during(t, 1_000, native(w, 'sad trombone'));
    assert.deepEqual(w.did, ['hears', 'played Sad Trombone'], 'typed in any case');
    await pass(t, 10_000);
    assert.deepEqual(w.did, ['hears', 'played Sad Trombone', 'deafened']);
    assert.equal(w.queue.isPlaying(), true);
});

test('two sounds in a row: back to how it was before the first, once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ at: ROOM, song: true });
    await during(t, 3_000, native(w, 'airhorn'));
    await during(t, 3_000, native(w, 'airhorn'));
    await pass(t, 4_000);
    assert.deepEqual(w.did, ['hears', 'played airhorn', 'played airhorn'], 'the second one is still playing');
    await pass(t, 9_000);
    assert.deepEqual(w.did.slice(3), ['deafened']);
});

test('captions or a recording have started since: the bot goes on hearing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ at: ROOM, song: true });
    await during(t, 1_000, serverSound.playServerSound(w.client, w.guild.channels.cache.get(ROOM), { name: 'airhorn' }, { listening: async () => true }));
    await pass(t, 10_000);
    assert.deepEqual(w.did, ['hears', 'played airhorn']);
});

test('it never leaves another channel for a sound, and says what is missing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const elsewhere = world({ at: OTHER });
    assert.match(await during(t, 1_000, native(elsewhere, 'airhorn')), /could not come into .*already busy in #cinema/);
    const poor = world({ may: [Connect, ViewChannel] });
    assert.match(await during(t, 500, native(poor, 'airhorn')), /The bot needs \*\*Speak\*\* and \*\*Use Soundboard\*\* in/);
    const muted = world({ muted: true });
    assert.match(await during(t, 1_000, native(muted, 'airhorn')), /The bot is muted or deafened by this server/);
    assert.deepEqual([elsewhere.did, poor.did, muted.did], [[], [], ['joined lounge']]);
    await pass(t, 10_000);
    assert.deepEqual(muted.did, ['joined lounge', 'left']);
});

test('only for members who could play it themselves and may play clips here', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ask = async (o, m) => { const w = world(o); const a = await during(t, 1_000, native(w, 'airhorn', m)); assert.deepEqual(w.did, [], a); return a; };
    assert.match(await ask({ mine: [Speak] }), /don't have permission to use the soundboard/);
    assert.match(await ask({ mine: [UseSoundboard] }), /don't have permission/);
    assert.match(await ask({}, { member: { voice: { channel: world().guild.channels.cache.get(ROOM), serverMute: true } } }), /You are muted or deafened/);
    assert.match(await ask({}, { channel: null }), /Join a voice channel first/);
    assert.match(await ask({}, { channel: { type: ChannelType.GuildStageVoice } }), /not on a stage/);
    settings = { play_role_ids: JSON.stringify([DJS]) };
    assert.match(await ask({}), /^Only <@&400000000000000001>, members with Manage Server can play clips here\.$/);
    const w = world();
    assert.match(await during(t, 1_000, native(w, 'airhorn', { member: { roles: { cache: new Map([[DJS, {}]]) } } })), /Played/);
});

test('a name nobody has, no sounds at all, one that is locked, or no answer: said in words', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.match(await during(t, 500, native(world(), 'nope')), /no Discord sound called "nope"\. It has: airhorn, Sad Trombone\./);
    assert.match(await during(t, 500, native(world({ sounds: [] }), 'nope')), /no Discord sounds of its own/);
    assert.match(await during(t, 500, native(world({ lost: ['airhorn'] }), 'airhorn')), /fewer boosts/);
    assert.match(await during(t, 500, native(world({ sounds: null }), 'airhorn')), /Try again in a moment/);
});
