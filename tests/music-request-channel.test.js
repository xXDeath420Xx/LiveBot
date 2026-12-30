/*
 * The song request channel (handlers/music/request-channel.js) adds songs with the code of /music play
 * (handlers/music/player.js addSongs) and by its rules. A fake player, database and channel; no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { handleSongRequest } = await import('../handlers/music/request-channel.js');
const pins = await import('../core/voice-pin.js');
const GUILD = '200000000000000001', REQUESTS = '300000000000000001', DJ = '400000000000000001', USER = '100000000000000001';

let row;
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, enabled: 1, request_channel_id: REQUESTS, ...row }] : []];
const fetchBefore = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('no network in tests'); };
test.after(() => { globalThis.fetch = fetchBefore; });
test.beforeEach(() => { row = {}; invalidateMusicConfigCache(GUILD); });

const track = (n, extra = {}) => ({ title: `Song ${n}`, author: `Artist ${n}`, url: `https://www.youtube.com/watch?v=song${n}`, duration: '3:00', thumbnail: null, ...extra });
function world(content, { results = [track(1)], playlist = null, inVoice = true, people = 2, channelId = REQUESTS } = {}) {
    const said = [], searched = [], played = [];
    const queue = { tracks: { data: [], size: 0 }, currentTrack: null };
    const player = {
        nodes: { get: () => (played.length ? queue : null) },
        search: async (query, opts) => {
            searched.push([query, opts]);
            const tracks = [...results];
            return { tracks, playlist: playlist ? { title: playlist, tracks: [...results] } : null, hasTracks: () => tracks.length > 0, setTracks() {}, setPlaylist() {} };
        },
        play: async (channel, result, opts) => { played.push({ channel, tracks: [...(result.playlist?.tracks ?? result.tracks)], opts }); return { track: { ...result.tracks[0], playlist: result.playlist } }; },
    };
    const voice = { id: 'v' };
    const guild = { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: { channel: voice } } }, voiceStates: { cache: new Map(Array.from({ length: people }, (_, i) => [i, { channelId: 'v' }])) } };
    const author = { id: USER, tag: 'robin', bot: false, displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => `<@${USER}>` };
    const member = { id: USER, user: author, guild, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: inVoice ? voice : null, channelId: inVoice ? 'v' : null } };
    const channel = { id: channelId, send: async (m) => { said.push(m); return { delete: async () => {} }; } };
    const message = { guild, member, author, channel, channelId, content, client: { player }, delete: async () => {} };
    return { message, said, searched, played };
}

test('a whole playlist is added, and the reply says how many', async () => {
    const w = world('https://www.youtube.com/playlist?list=PLabc', { results: [track(1), track(2), track(3)], playlist: 'Road trip' });
    assert.equal(await handleSongRequest(w.message), true);
    assert.deepEqual(w.played[0].tracks.map((t) => t.title), ['Song 1', 'Song 2', 'Song 3']);
    assert.match(w.said[0].embeds[0].data.description, /Added \*\*3\*\* tracks from YouTube playlist \*\*Road trip\*\*/);
});

test('Shorts and Spotify links go the way of /music play: any source may answer, not only the YouTube one', async () => {
    const shorts = world('https://www.youtube.com/shorts/abcDEF12345');
    await handleSongRequest(shorts.message);
    assert.equal(shorts.searched[0][0], 'https://www.youtube.com/watch?v=abcDEF12345');
    assert.equal(shorts.said[0].embeds[0].data.title, 'Song 1');

    const spotify = world('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    await handleSongRequest(spotify.message);
    assert.equal(spotify.searched[0][0], 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC');
    assert.equal(spotify.searched[0][1].searchEngine, undefined, 'no extractor is forced');
    assert.equal(spotify.played.length, 1);
    assert.equal(spotify.played[0].opts.nodeOptions.metadata.channelId, REQUESTS, 'later notices know where to go');
});

test('nothing found: the reason, to the person who asked', async () => {
    const w = world('https://www.youtube.com/watch?v=nothing', { results: [] });
    assert.equal(await handleSongRequest(w.message), true);
    assert.match(w.said[0].content, new RegExp(`^<@${USER}> No results found for: https`));
    assert.deepEqual(w.said[0].allowedMentions, { users: [USER] });
    assert.equal(w.played.length, 0);
});

test('the DJ role counts here too, and nobody is pinged by the answer', async () => {
    row = { dj_role_id: DJ };
    const w = world('https://www.youtube.com/watch?v=song1');
    assert.equal(await handleSongRequest(w.message), true);
    assert.match(w.said[0].content, new RegExp(`You need the <@&${DJ}> role`));
    assert.deepEqual(w.said[0].allowedMentions, { users: [USER] }, 'the role is only shown');
    assert.deepEqual([w.searched, w.played], [[], []]);

    invalidateMusicConfigCache(GUILD);
    const alone = world('https://www.youtube.com/watch?v=song1', { people: 1 });
    await handleSongRequest(alone.message);
    assert.equal(alone.played.length, 1, 'alone with the bot, as for /music play');
});

test('Music off, another channel, or a message without text: an ordinary message', async () => {
    row = { enabled: 0 };
    const off = world('hello there');
    assert.equal(await handleSongRequest(off.message), false);
    row = {}; invalidateMusicConfigCache(GUILD);
    const other = world('hello there', { channelId: '300000000000000002' });
    assert.equal(await handleSongRequest(other.message), false);
    const picture = world('   ');
    assert.equal(await handleSongRequest(picture.message), false);
    assert.deepEqual([off.said, other.said, picture.said, other.searched], [[], [], [], []]);
});

test('not in a voice channel: told to join one', async () => {
    const w = world('https://www.youtube.com/watch?v=song1', { inVoice: false });
    await handleSongRequest(w.message);
    assert.match(w.said[0].content, /Join a voice channel first/);
    assert.equal(w.searched.length, 0);
});

test('a text too long for one message still gets an answer', async () => {
    const w = world(`https://www.youtube.com/watch?v=${'x'.repeat(3500)}`, { results: [] });
    await handleSongRequest(w.message);
    assert.ok(w.said[0].content.length < 500);
});

test('while the bot is pinned (/voice join), a request from outside that room is told where, and nothing is searched', async () => {
    const PINNED = '300000000000000008';
    const guild = { id: GUILD, members: { me: { voice: { channelId: null } }, cache: new Map() } };
    const channel = { id: PINNED, name: 'Pinned room', guild, members: new Map([['x', { user: { bot: false } }]]), isVoiceBased: () => true, permissionsFor: () => ({ has: () => true }), toString: () => `<#${PINNED}>` };
    const connection = new EventEmitter();
    pins._setPinDeps({ acquire: async () => ({ connection, created: true }), getQueue: () => ({ guild, connection }), leaveIfIdle: async () => true, db: { execute: async () => [[]] }, transcriptionChannel: async () => null, readerDisown: async () => {}, readerSkip: async () => {} });
    await pins.pinChannel({ client: { user: { id: '900000000000000001' } }, channel, member: { id: '100000000000000002', user: {}, voice: { channelId: PINNED, channel } } });
    try {
        const w = world('https://www.youtube.com/watch?v=song1');
        assert.equal(await handleSongRequest(w.message), true);
        assert.match(w.said[0].content, new RegExp(`^<@${USER}> .*pinned in <#${PINNED}>`));
        assert.deepEqual([w.searched, w.played], [[], []]);
    } finally { await pins.unpin(GUILD); }
});
