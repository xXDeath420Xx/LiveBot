import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChannelType, Collection, PermissionFlagsBits as P } from 'discord.js';

/*
 * The music quiz with sound (GAME-69): when the songs are played and when it stays a title quiz, that music always goes first,
 * and that the bot leaves again. The second half runs whole quizzes. No Discord, no database, no audio: core/voice-reader-manager.js
 * playFileInVoice has its own tests (tests/reader-speech.test.js).
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const { quizVoiceFor, openQuizVoice, _setQuizVoiceDepsForTests } = await import('../core/music-quiz-voice.js');
const { voiceToolHolding, setLeavePolicyDeps } = await import('../core/music-leave-policy.js');
const { invalidate } = await import('../core/feature-config.js');
const { handleStart } = await import('../commands/games/arcade-musicquiz-handler.js');

const G = '100000000000000001', VOICE = '300000000000000001', LOUNGE = '300000000000000002', TEXT = '400000000000000001', HOST = '200000000000000001', BOT = '500000000000000001';
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });

let settings = {}, w;
const real = { execute: pool.execute, query: pool.query };
test.after(() => { Object.assign(pool, real); });
pool.execute = pool.query = async (sql) => {
    if (/FROM guild_feature_config/.test(sql)) return [[{ config: JSON.stringify(settings) }]];
    return /^\s*(SELECT|SHOW)/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 7 }];
};

test.beforeEach(() => {
    settings = {}; invalidate('arcade', G);
    const me = { id: BOT, voice: { channelId: null } };
    const client = { player: {} };
    const rights = new Set([P.ViewChannel, P.Connect, P.Speak]);
    const channel = { id: VOICE, type: ChannelType.GuildVoice, joinable: true, permissionsFor: () => ({ has: (list) => list.every((f) => rights.has(f)) }) };
    const guild = { id: G, client, afkChannelId: null, members: { me, cache: new Collection() }, channels: { cache: new Collection() },
        voiceStates: { cache: new Map([[HOST, { id: HOST, channelId: VOICE, member: { user: { bot: false } } }], [BOT, { id: BOT, channelId: VOICE, member: { user: { bot: true } } }]]) } };
    const queue = { guild, tracks: { size: 0 }, metadata: {}, currentTrack: null, paused: false, isPlaying: () => false, node: { isPaused: () => queue.paused } };
    w = { me, client, rights, channel, guild, queue, connected: false, busy: false, config: { enabled: 1 }, permitted: true, silent: new Set(), startFails: false, found: [], pieces: [], deleted: [], left: [], quiet: [] };
    _setQuizVoiceDepsForTests({
        findAudio: async (song) => { w.found.push(song.song); if (w.silent.has(song.song)) throw new Error('no playable audio'); return `https://audio.example/${song.song}`; },
        cutPiece: async (url) => `/nonexistent/${url.split('/').pop()}.ogg`,
        getMusicConfig: async () => w.config,
        checkMusicPermissions: async () => ({ permitted: w.permitted, message: 'no' }),
        getGuildConnection: () => (w.connected ? {} : null),
        getGuildQueue: () => (w.connected ? queue : null),
        isMusicBusy: () => w.busy,
        quietReader: (guildId, quiet) => { w.quiet.push([guildId, quiet]); },
        leaveIfIdle: async (_queue, { reason }) => { w.left.push(reason); w.connected = false; me.voice.channelId = null; return true; },
        unlink: async (file) => { w.deleted.push(file); },
        playFileInVoice: ({ file, channel: c }) => {
            const piece = { title: file.slice('/nonexistent/'.length, -4), stopped: false, started: Promise.resolve(!w.startFails), done: Promise.resolve(), stop() { this.stopped = true; } };
            if (!w.startFails) { w.connected = true; me.voice.channelId = c.id; }
            w.pieces.push(piece);
            return piece;
        },
    });
});
const from = (voiceChannel = w.channel) => ({ client: w.client, guild: w.guild, guildId: G, channelId: TEXT, member: { id: HOST, voice: { channel: voiceChannel } }, user: { id: HOST, username: 'maple' } });
const song = (title) => ({ artist: 'A Band', song: title, hints: ['one', 'two', 'three'] });

test('sound: in the voice channel of the starter, and why not otherwise', async () => {
    assert.deepEqual(await quizVoiceFor(from()), { channel: w.channel });
    assert.match((await quizVoiceFor(from(null))).why, /^Join a voice channel before you start the quiz/);
    assert.match((await quizVoiceFor({ client: w.client, guild: w.guild })).why, /^Join a voice channel/, 'a member the bot knows nothing about');
    assert.deepEqual(await quizVoiceFor(from(), { wanted: false }), { why: null }, 'switched off on the page: no reason to give');
    const cannot = `I cannot join <#${VOICE}> or speak there.`;
    for (const [what, change, why] of [
        ['a stage', () => { w.channel.type = ChannelType.GuildStageVoice; }, cannot],
        ['the channel for people who are away', () => { w.guild.afkChannelId = VOICE; }, cannot],
        ['no right to speak', () => { w.rights.delete(P.Speak); }, cannot],
        ['full', () => { w.channel.joinable = false; }, cannot],
        ['music switched off', () => { w.config = { enabled: 0 }; }, 'Music is switched off in this server.'],
        ['music never set up', () => { w.config = null; }, 'Music is switched off in this server.'],
        ['not a DJ', () => { w.permitted = false; }, 'Only members who may play music here can have the songs played.'],
        ['the bot is in another channel', () => { w.me.voice.channelId = LOUNGE; }, `I am in <#${LOUNGE}> already.`],
        ['a song plays', () => { w.busy = true; }, 'Music is on already.'],
        ['a song is paused', () => { w.connected = true; w.queue.currentTrack = {}; w.queue.paused = true; }, 'Music is on already.'],
        ['songs wait', () => { w.connected = true; w.queue.tracks.size = 1; }, 'Music is on already.'],
        ['the AI DJ is choosing', () => { w.connected = true; w.queue.metadata.isGenerating = true; }, 'Music is on already.'],
    ]) {
        const { channel, me, guild, queue } = w;
        change();
        assert.deepEqual(await quizVoiceFor(from()), { why }, what);
        Object.assign(channel, { type: ChannelType.GuildVoice, joinable: true }); guild.afkChannelId = null; me.voice.channelId = null;
        Object.assign(queue, { currentTrack: null, paused: false, metadata: {}, tracks: { size: 0 } });
        Object.assign(w, { config: { enabled: 1 }, permitted: true, busy: false, connected: false }); w.rights.add(P.Speak);
    }
    w.channel.joinable = false; w.me.voice.channelId = VOICE;
    assert.deepEqual(await quizVoiceFor(from()), { channel: w.channel }, 'full, but the bot sits in it');
});

test('one quiz with sound at a time in a server; the connection is held while it runs, and the bot leaves afterwards', async () => {
    const voice = openQuizVoice(w);
    assert.deepEqual(await quizVoiceFor(from()), { why: 'I am playing the songs of another quiz already.' });
    assert.equal(await voiceToolHolding(G), 'held by music quiz');
    assert.deepEqual(w.quiet, [[G, true]], 'chat is not read aloud meanwhile');
    const first = song('First'), second = song('Second');
    voice.prepare(first); voice.prepare(first); voice.prepare(second);
    assert.ok(await voice.play(first));
    assert.deepEqual(w.found, ['First', 'Second'], 'each song is looked for once, ahead of its round');
    await voice.close();
    assert.equal(w.pieces[0].stopped, true);
    assert.deepEqual([w.left, w.deleted], [['music quiz over'], ['/nonexistent/Second.ogg']], 'gone again, and nothing left behind');
    assert.equal(await voiceToolHolding(G), null);
    assert.deepEqual(w.quiet.at(-1), [G, false]);
    assert.ok((await quizVoiceFor(from())).channel);
});

test('a bot that was in the channel already stays', async () => {
    w.connected = true; w.me.voice.channelId = VOICE;
    const voice = openQuizVoice(w);
    assert.ok(await voice.play(song('First')));
    await voice.close();
    assert.deepEqual(w.left, []);
    assert.equal(w.pieces[0].stopped, true);
});

test('music goes first: a round without sound while it is on, and with sound again after it', async () => {
    const voice = openQuizVoice(w);
    assert.ok(await voice.play(song('First')));
    w.busy = true;
    assert.equal(await voice.play(song('Second')), null);
    w.busy = false; w.queue.tracks.size = 3;
    assert.equal(await voice.play(song('Third')), null, 'songs are waiting');
    w.queue.tracks.size = 0;
    assert.ok(await voice.play(song('Fourth')));
    assert.deepEqual(w.pieces.map((p) => p.title), ['First', 'Fourth']);
    await voice.close();
});

test('somebody the bot has not got in memory listens, too', async () => {
    w.guild.voiceStates.cache.set(HOST, { id: HOST, channelId: VOICE, member: null });
    const voice = openQuizVoice(w);
    assert.ok(await voice.play(song('First')));
    await voice.close();
});

test('music that starts while the piece is being looked for', async () => {
    let found;
    _setQuizVoiceDepsForTests({ findAudio: () => new Promise((resolve) => { found = resolve; }) });
    const voice = openQuizVoice(w);
    const playing = voice.play(song('First'));
    w.busy = true;
    found('https://audio.example/First');
    assert.equal(await playing, null);
    assert.deepEqual(w.pieces, []);
    await voice.close();
    await new Promise(setImmediate);
    assert.deepEqual(w.deleted, ['/nonexistent/First.ogg']);
});

test('somebody disconnects or moves the bot: it stays out for the rest of the quiz', async () => {
    const voice = openQuizVoice(w);
    assert.ok(await voice.play(song('First')));
    w.connected = false; w.me.voice.channelId = null;
    assert.equal(await voice.play(song('Second')), null);
    w.me.voice.channelId = LOUNGE;
    assert.equal(await voice.play(song('Third')), null);
    assert.equal(w.pieces.length, 1);
    await voice.close();
});

test('no sound to an empty channel, for a song that cannot be found, or when joining fails', async () => {
    const voice = openQuizVoice(w);
    w.silent.add('Lost');
    assert.equal(await voice.play(song('Lost')), null);
    w.startFails = true;
    assert.equal(await voice.play(song('First')), null);
    assert.equal(w.pieces[0].stopped, true);
    w.startFails = false;
    w.guild.voiceStates.cache.get(HOST).channelId = LOUNGE;
    assert.equal(await voice.play(song('Second')), null, 'only the bot itself is left');
    assert.equal(w.pieces.length, 1);
    await voice.close();
    assert.deepEqual(w.left, [], 'it was never in');
});

// ── whole quizzes ───────────────────────────────────────────────────────────
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
function stage(voiceChannel, rounds) {
    const said = [], replies = [], collectors = [];
    const channel = { id: TEXT, send: async (m) => { said.push(m); return {}; },
        createMessageCollector: (options) => { const c = Object.assign(new EventEmitter(), options, { stop: () => c.emit('end') }); collectors.push(c); return c; } };
    const interaction = { ...from(voiceChannel), channel, options: { getInteger: () => rounds }, deferReply: async () => {}, editReply: async (m) => { replies.push(m); } };
    const embed = (m) => m.embeds[0].data;
    return { interaction, collectors, reply: () => embed(replies.at(-1)), last: () => embed(said.at(-1)), said: () => said.map(embed),
        answer: (content) => collectors.at(-1).emit('collect', { author: { id: HOST, bot: false }, content, createdTimestamp: Date.now(), react: async () => {} }) };
}

test('a quiz from a voice channel: the song is played, the hints are covered, music that starts in between goes first', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = stage(w.channel, 2);
    await handleStart(s.interaction);
    assert.equal(s.reply().title, '🎵 Music Quiz Starting!');
    assert.match(s.reply().description, new RegExp(`I play the first 15 seconds of each song in <#${VOICE}>`));
    assert.ok(!s.reply().fields.some((f) => f.name === 'Why no music'));
    t.mock.timers.tick(5000); await settle();
    assert.match(s.last().description, new RegExp(`^\\*\\*Which song is this\\?\\*\\* Listen in <#${VOICE}>\\.\\n\\nHints, tap one to read it:\\n1\\. \\|\\|.+\\|\\|\\n2\\. \\|\\|.+\\|\\|\\n3\\. \\|\\|.+\\|\\|$`));
    const played = w.pieces[0];
    s.answer('no idea');
    assert.equal(played.stopped, false);
    s.answer(played.title); await settle();
    assert.equal(played.stopped, true, 'named: the piece ends');
    assert.match(s.last().description, new RegExp(`^\\*\\*${played.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\*\\* by `));
    assert.match(s.last().fields[0].value, new RegExp(`^<@${HOST}> got it in `));
    w.busy = true;
    t.mock.timers.tick(3000); await settle();
    assert.match(s.last().description, /^\*\*Guess the song!\*\* This one comes without sound\.\n\nHints:\n1\. [^|]+\n2\. [^|]+\n3\. [^|]+$/);
    assert.equal(w.pieces.length, 1);
    s.collectors.at(-1).emit('end'); await settle();
    assert.equal(s.last().title, '🏁 Music Quiz Completed!');
    assert.deepEqual(w.left, ['music quiz over']);
});

test('without a voice channel it is the title quiz, and says so', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = stage(null, 1);
    await handleStart(s.interaction);
    assert.equal(s.reply().title, 'Song title quiz');
    assert.match(s.reply().description, /Each song has written hints, no music is played\./);
    assert.deepEqual(s.reply().fields.at(-1), { name: 'Why no music', value: 'Join a voice channel before you start the quiz, and I play the songs there.' });
    t.mock.timers.tick(5000); await settle();
    assert.match(s.last().description, /^\*\*Guess the song!\*\*\n\nHints:\n1\. [^|]+\n2\. [^|]+\n3\. [^|]+$/);
    s.collectors.at(-1).emit('end'); await settle();
    assert.equal(s.last().title, 'Song title quiz completed');
    assert.deepEqual([w.found, w.pieces, w.left], [[], [], []], 'nothing is looked for or played');
});

test('switched off on the page: the title quiz, without a reason', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    settings = { musicquiz_voice: 0 }; invalidate('arcade', G);
    const s = stage(w.channel, 1);
    await handleStart(s.interaction);
    assert.equal(s.reply().title, 'Song title quiz');
    assert.ok(!s.reply().fields.some((f) => f.name === 'Why no music'));
    t.mock.timers.tick(5000); await settle();
    s.collectors.at(-1).emit('end'); await settle();
});
