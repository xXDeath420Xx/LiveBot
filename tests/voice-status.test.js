/*
 * The line under a voice channel (core/voice-status.js) and the song in it (core/music-voice-status.js). What a person wrote
 * there is never touched; ours is cleared at the end, after a move and after a restart. Discord is a small stand-in that keeps
 * the lines, reports changes as the gateway does, and wants Manage Channels from a bot that is not in the channel.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const vs = await import('../core/voice-status.js');
const song = await import('../core/music-voice-status.js');
const { markClip } = await import('../core/voice-clips.js');
const { musicPlaybackFrom } = await import('../dashboard/services/music-settings.js');
const { logged, ANA, ME, VOICE } = await import('./fixtures/audit-entry.js');
const { up, down } = await import('../migrations/691_voice_channel_status.js');

const BOT = '900000000000000001', A = '300000000000000001', B = '300000000000000002';
const { SetVoiceChannelStatus, ManageChannels, ViewChannel } = PermissionFlagsBits;
let rows, config, words;
pool.execute = async (q, p = []) => {
    if (/^SELECT status, kind FROM voice_channel_status/.test(q)) return [rows.has(p[0]) ? [{ ...rows.get(p[0]) }] : []];
    if (/^SELECT guild_id, channel_id FROM voice_channel_status/.test(q)) return [[...rows].filter(([, r]) => r.kind === p[0]).map(([channel_id, r]) => ({ channel_id, guild_id: r.guild_id }))];
    if (/^INSERT INTO voice_channel_status/.test(q)) { rows.set(p[0], { guild_id: p[1], kind: p[2], status: p[3] }); return [{}]; }
    if (/^UPDATE voice_channel_status/.test(q)) { Object.assign(rows.get(p[2]), { kind: p[0], status: p[1] }); return [{}]; }
    if (/^DELETE FROM voice_channel_status/.test(q)) { rows.delete(p[0]); return [{}]; }
    if (/FROM music_config/.test(q)) return [config ? [config] : []];
    if (/FROM automod_rules/.test(q)) return [words ? [{ id: 1, is_enabled: 1, config: JSON.stringify({ words, exceptions: [] }) }] : []];
    return [[]];
};

let serial = 0;
/** A server with two voice channels, A and B, and the bot in `at`. `lines`: what stands under them, on Discord itself. */
function world({ at = A, may = [SetVoiceChannelStatus, ManageChannels, ViewChannel], lines = {}, answers = true, limited = 0 } = {}) {
    const id = `2100000000000${String(++serial).padStart(5, '0')}`;
    const discord = { lines: new Map(Object.entries(lines)), puts: [], asked: 0, limited };
    const client = Object.assign(new EventEmitter(), { user: { id: BOT }, ws: new EventEmitter(), guilds: { cache: new Map() } });
    vs.watchVoiceStatus(client);
    const report = (channelId, status) => client.ws.emit('VOICE_CHANNEL_STATUS_UPDATE', { id: channelId, guild_id: id, status });
    const me = { id: BOT, voice: { channelId: at } };
    const guild = { id, name: 'Test server', available: true, client, members: { me }, channels: { cache: new Map() }, shard: { send: ({ op, d }) => {
        assert.deepEqual([op, d], [43, { guild_id: id, fields: ['status'] }]);
        discord.asked++;
        if (answers) queueMicrotask(() => client.ws.emit('CHANNEL_INFO', { guild_id: id, channels: [...discord.lines].map(([c, status]) => ({ id: c, status })) }));
    } } };
    client.guilds.cache.set(id, guild);
    client.rest = { put: async (path, { body }) => {
        const channelId = /^\/channels\/(\d+)\/voice-status$/.exec(path)[1];
        if (!may.includes(SetVoiceChannelStatus) || (me.voice.channelId !== channelId && !may.includes(ManageChannels))) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
        if (discord.limited-- > 0) throw Object.assign(new Error(), { name: 'RateLimitError[/channels/:id/voice-status]', retryAfter: 30 });
        discord.puts.push([channelId, body.status]);
        if (body.status) discord.lines.set(channelId, body.status); else discord.lines.delete(channelId);
        report(channelId, body.status);
    } };
    for (const channelId of [A, B]) guild.channels.cache.set(channelId, { id: channelId, type: ChannelType.GuildVoice, guild, client, permissionsFor: () => new PermissionsBitField(may) });
    const person = (channelId, status) => { if (status) discord.lines.set(channelId, status); else discord.lines.delete(channelId); report(channelId, status); };
    return { id, guild, client, discord, person, me, a: guild.channels.cache.get(A), b: guild.channels.cache.get(B) };
}
test.beforeEach(() => { rows = new Map(); config = { enabled: 1, song_status: null }; words = null; });

test('it asks Discord once, writes, replaces and clears its own line', async () => {
    const w = world();
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: One', 'song'), { done: true });
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: Two', 'song'), { done: true });
    assert.deepEqual(await vs.setVoiceStatus(w.a, ' Playing:  Two ', 'song'), { done: true });
    assert.deepEqual(w.discord.puts, [[A, 'Playing: One'], [A, 'Playing: Two']], 'the same line is not sent again');
    assert.equal(rows.get(A).status, 'Playing: Two');
    assert.deepEqual(await vs.clearVoiceStatus(w.a, 'song'), { done: true });
    assert.deepEqual([w.discord.lines.size, rows.size, w.discord.asked], [0, 0, 1]);
    w.client.emit('shardReady');
    await vs.setVoiceStatus(w.a, 'Playing: Three', 'song');
    assert.equal(w.discord.asked, 2, 'after a new connection it asks again');
});

test('what a person wrote stays: before us, over our line, and in the other channel', async () => {
    const w = world({ lines: { [A]: 'Homework, please be quiet' } });
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: One', 'song'), { taken: true });
    assert.deepEqual(await vs.clearVoiceStatus(w.a, 'song'), { taken: true });
    w.person(A, null);
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: One', 'song'), { done: true });
    w.person(A, 'Movie night');
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: Two', 'song'), { taken: true });
    assert.deepEqual(await vs.clearVoiceStatus(w.a, 'song'), { taken: true });
    assert.equal(w.discord.lines.get(A), 'Movie night');
    assert.equal(rows.size, 0, 'it is not ours any more');
    assert.deepEqual(w.discord.puts, [[A, 'Playing: One']]);
});

test('when Discord does not say what is there, nothing is written', async (t) => {
    const w = world({ answers: false });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const wait = vs.setVoiceStatus(w.a, 'Playing: One', 'song');
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5_000);
    assert.deepEqual(await wait, { unknown: true });
    assert.deepEqual([w.discord.puts, rows.size], [[], 0]);
});

test('a topic is somebody\'s: a song does not replace it, a topic replaces a song', async () => {
    const w = world();
    await vs.setVoiceStatus(w.a, 'Playing: One', 'song');
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Study hour <@123456789012345678> <:pen:123456789012345678>', 'topic'), { done: true });
    assert.equal(w.discord.lines.get(A), 'Study hour @123456789012345678 <:pen:123456789012345678>', 'no mention, the server\'s emoji stays');
    assert.deepEqual(await vs.setVoiceStatus(w.a, 'Playing: Two', 'song'), { taken: true });
    assert.deepEqual(await vs.clearVoiceStatus(w.a, 'song'), { taken: true });
    assert.deepEqual(await vs.setVoiceStatus(w.a, '', 'topic'), { done: true });
    assert.equal(w.discord.lines.size, 0);
});

test('without the permission nothing happens, and it is named; Manage Channels only for a channel the bot is not in', async () => {
    const none = world({ may: [ViewChannel] });
    assert.deepEqual(await vs.setVoiceStatus(none.a, 'x', 'song'), { missing: ['Set Voice Channel Status'] });
    assert.equal(none.discord.asked, 0);
    const some = world({ may: [ViewChannel, SetVoiceChannelStatus] });
    assert.deepEqual(await vs.setVoiceStatus(some.a, 'x', 'song'), { done: true });
    assert.deepEqual(await vs.setVoiceStatus(some.b, 'x', 'topic'), { missing: ['Manage Channels'] });
});

/** A player as discord-player has it, as far as the song line looks at it. */
function music(w) {
    const player = { events: new EventEmitter(), nodes: new Map() };
    song.attachSongStatus(player);
    const queue = { guild: w.guild, channel: w.a, currentTrack: null, deleted: false };
    player.nodes.set(w.id, queue);
    globalThis.player = player;
    invalidateMusicConfigCache(w.id);
    return { queue, play: (track) => { queue.currentTrack = track; player.events.emit('playerStart', queue, track); }, emit: (name) => player.events.emit(name, queue) };
}
const later = async (t, ms) => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); if (ms) { t.mock.timers.tick(ms); for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); } };
const ONE = { title: 'Golden Hour', author: 'Maple Hollow Band', url: 'https://open.spotify.com/track/1' };

test('the song shows once it has settled, and goes when the queue runs out', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world(), m = music(w);
    m.play({ title: 'Skipped at once', author: 'x', url: 'https://open.spotify.com/track/2' });
    m.play(ONE);
    await later(t, 1_500);
    assert.deepEqual(w.discord.puts, [[A, 'Playing: Golden Hour by Maple Hollow Band']]);
    const clip = { title: 'airhorn', url: '/sounds/airhorn.mp3' };
    markClip(clip);
    m.play(clip);
    await later(t, 1_500);
    m.play({ title: 'DJ Commentary', metadata: { isDJCommentary: true } });
    await later(t, 1_500);
    assert.equal(w.discord.puts.length, 1, 'a clip or the DJ talking is no song');
    m.play({ title: 'Lanterns (Official Video)', author: 'Hollow - Topic', url: 'https://www.youtube.com/watch?v=1' });
    await later(t, 1_500);
    assert.equal(w.discord.lines.get(A), 'Playing: Lanterns by Hollow');
    m.queue.currentTrack = null;
    m.emit('emptyQueue');
    await later(t);
    assert.deepEqual([w.discord.lines.size, rows.size], [0, 0]);
});

test('the bot is moved, or thrown out: the line goes with it', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world(), m = music(w);
    m.play(ONE);
    await later(t, 1_500);
    w.me.voice.channelId = B; m.queue.channel = w.b;
    await song.botChangedChannel({ guild: w.guild, channelId: A }, { guild: w.guild, channelId: B });
    assert.equal(w.discord.lines.has(A), false);
    await later(t, 1_500);
    assert.match(w.discord.lines.get(B), /^Playing: Golden Hour/);
    w.me.voice.channelId = null; m.queue.deleted = true;
    await song.botChangedChannel({ guild: w.guild, channelId: B }, { guild: w.guild, channelId: null });
    m.emit('queueDelete');
    await later(t, 5_000);
    assert.deepEqual([w.discord.lines.size, rows.size], [0, 0]);
});

test('a restart: cleared before the end, and after a crash at the next start, but never what somebody wrote meanwhile', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world(), m = music(w);
    m.play(ONE);
    await later(t, 1_500);
    await song.clearSongsNow();
    assert.deepEqual([w.discord.lines.size, rows.size], [0, 0]);
    // A crash: the rows are what is left.
    rows.set(A, { guild_id: w.id, kind: 'song', status: 'Playing: Old' });
    rows.set(B, { guild_id: w.id, kind: 'song', status: 'Playing: Older' });
    rows.set('300000000000000009', { guild_id: w.id, kind: 'song', status: 'Playing: a channel that is gone' });
    w.person(A, 'Playing: Old'); w.person(B, 'Movie night');
    w.me.voice.channelId = null;
    await song.clearOldSongs(w.client, { skip: async (id) => id !== w.id });
    assert.deepEqual([...w.discord.lines], [[B, 'Movie night']]);
    assert.equal(rows.size, 0);
    // A server another bot looks after: its line is that bot's to clear.
    const other = world({ lines: { [A]: 'Playing: Theirs' } });
    rows.set(A, { guild_id: other.id, kind: 'song', status: 'Playing: Theirs' });
    await song.clearOldSongs(other.client, { skip: async (id) => id === other.id });
    assert.deepEqual([other.discord.lines.get(A), rows.size, other.discord.puts.length], ['Playing: Theirs', 1, 0]);
});

test('the switch: on where the permission is there, until somebody chooses', async (t) => {
    assert.deepEqual([[null, true], [null, false], [undefined, true], [1, false], [0, true], ['0', true]].map(([v, may]) => song.songStatusChosen({ song_status: v }, may)), [true, false, true, true, false, false]);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    config = { enabled: 1, song_status: 0 };
    const w = world(), m = music(w);
    m.play(ONE);
    await later(t, 1_500);
    assert.deepEqual([w.discord.puts, w.discord.asked], [[], 0]);
    // Only a switch somebody moved is stored: saving the volume in a server without the permission must not switch it off for good.
    assert.ok(!('song_status' in musicPlaybackFrom({ songStatusWas: '0' })));
    assert.ok(!('song_status' in musicPlaybackFrom({ songStatusWas: '1', songStatus: 'on' })));
    assert.equal(musicPlaybackFrom({ songStatusWas: '1' }).song_status, 0);
    assert.equal(musicPlaybackFrom({ songStatusWas: '0', songStatus: 'on' }).song_status, 1);
});

test('Discord is busy: the song of then is written a moment later', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world({ limited: 1 }), m = music(w);
    m.play(ONE);
    await later(t, 1_500);
    assert.deepEqual([w.discord.puts, rows.size], [[], 0]);
    m.queue.currentTrack = { title: 'Two', author: 'Hollow', url: 'https://open.spotify.com/track/2' };
    await later(t, 530);
    assert.deepEqual(w.discord.puts, [[A, 'Playing: Two by Hollow']]);
});

test('a title with a word the server filters is not shown', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    words = ['badword'];
    const w = world(), m = music(w);
    m.play({ ...ONE, title: 'The badword song' });
    await later(t, 1_500);
    assert.deepEqual(w.discord.puts, [[A, 'Playing music']]);
});

test('the server log gets no entry per song: our own lines are not logged, other people\'s are', async () => {
    const lines = async (user_id) => {
        const said = [];
        for (const action_type of [192, 193]) said.push(...await logged({ action_type, user_id, target_id: VOICE, options: { channel_id: VOICE } }, { events: ['voiceChannelStatus'] }));
        return said.length;
    };
    assert.deepEqual([await lines(ME), await lines(ANA)], [0, 2]);
});

test('before the migration nothing is written, and it can run twice', async () => {
    const execute = pool.execute;
    pool.execute = async () => { throw Object.assign(new Error('no such table'), { code: 'ER_NO_SUCH_TABLE' }); };
    try {
        const w = world();
        assert.deepEqual(await vs.setVoiceStatus(w.a, 'x', 'topic'), { unknown: true });
        assert.deepEqual(w.discord.puts, []);
        assert.deepEqual(await vs.ourLines('song'), []);
        await vs.forgetVoiceStatus(A);
    } finally { pool.execute = execute; }
    const sql = [];
    const db = { query: async (q) => { sql.push(q); return [{}]; } };
    await up(db); await up(db); await down(db);
    assert.ok(sql.every((q) => !/^\s*CREATE TABLE(?! IF NOT EXISTS)|ADD COLUMN(?! IF NOT EXISTS)/.test(q)));
});
