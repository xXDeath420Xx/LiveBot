/*
 * The web player's side in the bot's process (core/music-web.js): who sees what, what the buttons do and by which rules, and
 * how a dashboard process reaches it. A fake player, Discord and database; no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
delete process.env.SPOTIFY_CLIENT_ID;
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache, webPlayerUrl } = await import('../utils/music_helpers.js');
const { musicState, musicDo, musicSearch, musicLyrics, answerMusic, askMusic, plainText } = await import('../core/music-web.js');
const { LyricsBusy } = await import('../core/music-lyrics.js');
const { rpcHandlers } = await import('../core/bot-bridge/server.js');
const { isWatched } = await import('../core/music-live.js');
const { setLeavePolicyDeps } = await import('../core/music-leave-policy.js');

const GUILD = '200000000000000001', DJ = '400000000000000001', ROOM = '300000000000000001', ELSEWHERE = '300000000000000002', TEXT = '300000000000000003';
const LISTENER = '100000000000000001', DJ_PERSON = '100000000000000002', AWAY = '100000000000000003', STRANGER = '100000000000000009';
let config, playlists;
pool.execute = async (q, p) => {
    if (/FROM music_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, web_player: 1, dj_role_id: DJ, ...config }]];
    if (/FROM user_playlists/.test(q)) return [playlists.filter((l) => l.user_id === p[1] && l.playlist_id === p[2])];
    return [[]];
};
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });
const fetchBefore = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('no network in tests'); };
test.after(() => { globalThis.fetch = fetchBefore; });
test.beforeEach(() => { config = {}; playlists = []; invalidateMusicConfigCache(GUILD); });

const person = (id, name) => ({ id, username: name.toLowerCase(), globalName: name });
const track = (n, by = null, extra = {}) => ({ id: `t${n}`, title: `Song \\_${n}\\_`, raw: { title: `Song _${n}_` }, author: `Artist ${n}`, url: `https://www.youtube.com/watch?v=${n}`, thumbnail: `https://i.example/${n}.jpg`, durationMS: 180_000, requestedBy: by, ...extra });

function world({ songs = 3, privateRoom = false } = {}) {
    const did = [], sent = [];
    const users = { [LISTENER]: person(LISTENER, 'Robin'), [DJ_PERSON]: person(DJ_PERSON, 'Kim'), [AWAY]: person(AWAY, 'Alex') };
    const seen = { permissionsFor: () => ({ has: () => true }) };
    const room = { id: ROOM, name: 'Lounge', permissionsFor: () => ({ has: () => !privateRoom }) };
    const store = Array.from({ length: songs }, (_, i) => track(i + 2, users[DJ_PERSON]));
    const queue = {
        channel: room, metadata: { channelId: TEXT }, repeatMode: 0, currentTrack: track(1, users[LISTENER]),
        tracks: { get size() { return store.length; }, get data() { return store; }, toArray: () => store.slice(), clear: () => { store.length = 0; }, shuffle: () => store.reverse() },
        history: { tracks: { toArray: () => [track(0, { ...users[DJ_PERSON], bot: true })] } },
        isPlaying: () => true, setMetadata(m) { this.metadata = m; }, setRepeatMode(m) { this.repeatMode = m; }, addTrack: (t) => store.push(...[].concat(t)), delete: () => did.push('left'),
        node: {
            paused: false, volume: 80, isPaused() { return this.paused; }, setPaused(v) { this.paused = v; }, setVolume(v) { this.volume = v; },
            getTimestamp: () => ({ current: { value: 61_000 } }), skip: () => { did.push('skip'); queue.currentTrack = store.shift() ?? null; }, stop: () => did.push('stop'),
            remove: (t) => { store.splice(store.indexOf(t), 1); return t; }, move: (t, to) => { store.splice(store.indexOf(t), 1); store.splice(to, 0, t); },
        },
    };
    const guild = {
        id: GUILD, name: 'Test server', roles: { cache: new Map([[DJ, { name: 'DJ' }]]) },
        channels: { cache: new Map([[ROOM, room], [ELSEWHERE, { id: ELSEWHERE, name: 'Other room', ...seen }], [TEXT, { id: TEXT, name: 'music', ...seen, isTextBased: () => true, send: async (m) => { sent.push(m); return { edit: async (x) => { sent.push(x); } }; } }]]) },
        voiceStates: { cache: new Map([[LISTENER, { channelId: ROOM }], [DJ_PERSON, { channelId: ROOM }], [AWAY, { channelId: ELSEWHERE }]]) },
    };
    queue.guild = guild;
    const member = (id, channel, roles = []) => ({ id, user: users[id], displayName: users[id].globalName, guild, roles: { cache: new Map(roles.map((r) => [r, {}])) }, permissions: { has: () => false }, voice: { channel, channelId: channel?.id ?? null } });
    const members = new Map([[LISTENER, member(LISTENER, room)], [DJ_PERSON, member(DJ_PERSON, room, [DJ])], [AWAY, member(AWAY, guild.channels.cache.get(ELSEWHERE))]]);
    guild.members = { me: { voice: { channelId: ROOM, channel: room } }, cache: members, fetch: async (id) => { if (!members.has(id)) throw Object.assign(new Error('Unknown Member'), { code: 10007 }); return members.get(id); } };
    let live = queue;
    const searched = [];
    const player = {
        nodes: { get: () => live }, extractors: { store: new Map([['youtube', { protocols: [] }], ['spotify', { protocols: ['spsearch', 'spotify'] }]]) },
        search: async (q) => { searched.push(q); const tracks = q.startsWith('spsearch:') ? [track('s', null, { url: 'https://open.spotify.com/track/s' })] : [track(q.slice(-1), users[LISTENER], { id: `new-${q.slice(-1)}` })]; return { tracks, playlist: null, hasTracks: () => true }; },
        play: async (_c, r) => { store.push(r.tracks[0]); return { track: r.tracks[0], queue }; },
    };
    const client = { player, guilds: { cache: new Map([[GUILD, guild]]) } };
    const state = (userId, more = {}) => musicState({ guildId: GUILD, userId, ...more }, client);
    const act = (userId, action, more = {}) => musicDo({ guildId: GUILD, userId, action, ...more }, client);
    return { client, guild, queue, did, sent, searched, state, act, titles: () => store.map((t) => t.id), silence: () => { live = null; guild.members.me.voice = { channelId: null, channel: null }; } };
}

test('what plays, for a listener: position, queue, who asked, and why the buttons are not theirs', async () => {
    const w = world();
    const s = await w.state(LISTENER);
    assert.deepEqual([s.server, s.channel, s.volume, s.loop, s.total], ['Test server', 'Lounge', 80, 'off', 3]);
    assert.deepEqual(s.now, { id: 't1', title: 'Song _1_', author: 'Artist 1', url: 'https://www.youtube.com/watch?v=1', thumbnail: 'https://i.example/1.jpg', seconds: 180, by: 'Robin', position: 61_000, paused: false });
    assert.deepEqual(s.queue.map((t) => [t.id, t.by]), [['t2', 'Kim'], ['t3', 'Kim'], ['t4', 'Kim']]);
    assert.equal(s.history[0].by, 'autoplay');
    assert.equal(s.you.control, 'You need the @DJ role to control music here. Administrators can too, and anyone who is alone with the music.');
    assert.deepEqual([s.you.skip, s.you.inVoice], [null, true]);
    config = { vote_skip_enabled: 1 }; invalidateMusicConfigCache(GUILD);
    assert.equal((await w.state(LISTENER)).you.skip, 'vote');
    assert.deepEqual((await w.state(DJ_PERSON)).you, { inVoice: true, add: null, control: null, skip: 'now' });
    assert.equal((await w.state(AWAY)).you.skip, null, 'another voice channel');
    assert.equal((await w.state(LISTENER, { songs: 2 })).queue.length, 2);
    assert.equal(isWatched(GUILD), true, 'changes are told to the page from now on');
});

test('closed: not a member, switched off, Music off, or the bot is not there', async () => {
    const w = world();
    assert.deepEqual(await w.state(STRANGER), { closed: 'member' });
    assert.deepEqual(await w.act(STRANGER, 'pause', { paused: true }), { closed: 'member' });
    config = { web_player: 0 }; invalidateMusicConfigCache(GUILD);
    assert.deepEqual(await w.state(LISTENER), { closed: 'off' });
    config = { enabled: 0 }; invalidateMusicConfigCache(GUILD);
    assert.deepEqual(await w.act(DJ_PERSON, 'pause', { paused: true }), { closed: 'off' });
    assert.equal(w.queue.node.paused, false);
    assert.deepEqual(await musicState({ guildId: '200000000000000009', userId: LISTENER }, w.client), { closed: 'gone' });
});

test('Discord does not answer: that is an error, not "you are no member"', async () => {
    const w = world();
    w.guild.members.fetch = async () => { throw Object.assign(new Error('Service unavailable'), { status: 503 }); };
    await assert.rejects(() => w.state(LISTENER), /unavailable/);
});

test('a voice channel the member cannot see: no title, no queue, no names', async () => {
    config = { dj_role_id: null }; invalidateMusicConfigCache(GUILD);
    const w = world({ privateRoom: true });
    const s = await w.state(AWAY);
    assert.deepEqual([s.hidden, s.now, s.queue, s.history, s.channel, s.total], [true, null, [], [], null, 0]);
    assert.ok(!/Song|Lounge/.test(JSON.stringify(s)), 'nor the name of the channel');
    assert.match(s.you.control, /The music plays in a channel you cannot see/);
    assert.equal((await w.state(LISTENER)).now.id, 't1', 'somebody in the channel sees it');
});

test('a channel the bot itself cannot see is never shown under the placeholder Discord gives it', async () => {
    const w = world();
    const placeholder = { flags: { bitfield: 1 << 17 }, name: '___hidden___' };
    Object.assign(w.guild.channels.cache.get(ROOM), placeholder);
    Object.assign(w.guild.channels.cache.get(ELSEWHERE), placeholder);
    const s = await w.state(LISTENER);
    assert.equal(s.channel, null);
    assert.ok(s.now, 'what plays is still shown to those who hear it');
    assert.equal(plainText(`<#${ELSEWHERE}>`, w.guild, w.guild.members.cache.get(LISTENER)), 'a private channel');
});

test('the buttons do what the panel does, for those who may', async () => {
    const w = world();
    assert.match((await w.act(LISTENER, 'pause', { paused: true })).refused, /You need the @DJ role/);
    assert.equal(w.queue.node.paused, false);
    const paused = await w.act(DJ_PERSON, 'pause', { paused: true });
    assert.deepEqual([paused.message, paused.state.now.paused], [null, true]);
    assert.equal((await w.act(DJ_PERSON, 'pause', { paused: true })).state.now.paused, true, 'pressed twice: still paused');
    assert.equal((await w.act(DJ_PERSON, 'volume', { level: 35 })).state.volume, 35);
    assert.match((await w.act(DJ_PERSON, 'volume', { level: 900 })).refused, /0 to 100/);
    assert.equal(w.queue.node.volume, 35);
    assert.equal((await w.act(DJ_PERSON, 'loop', { mode: 'queue' })).state.loop, 'queue');
    await w.act(DJ_PERSON, 'move', { id: 't4', to: 0 });
    assert.deepEqual(w.titles(), ['t4', 't2', 't3']);
    await w.act(DJ_PERSON, 'move', { id: 't4', to: 99 });
    assert.deepEqual(w.titles(), ['t2', 't3', 't4']);
    await w.act(DJ_PERSON, 'remove', { id: 't3' });
    assert.deepEqual(w.titles(), ['t2', 't4']);
    assert.match((await w.act(DJ_PERSON, 'remove', { id: 't3' })).refused, /not in the queue any more/);
    await w.act(DJ_PERSON, 'shuffle');
    assert.deepEqual(w.titles(), ['t4', 't2']);
    await w.act(DJ_PERSON, 'clear');
    assert.deepEqual(w.titles(), []);
    await w.act(DJ_PERSON, 'stop');
    assert.deepEqual(w.did, ['left']);
    assert.match((await w.act(DJ_PERSON, 'constructor')).refused, /cannot|can do/);
});

test('skip: two people at once skip one song; without the DJ role it is a vote the others see', async () => {
    const w = world();
    await w.act(DJ_PERSON, 'skip', { id: 't1' });
    const second = await w.act(DJ_PERSON, 'skip', { id: 't1' });
    assert.deepEqual([w.did, second.state.now.id], [['skip'], 't2']);

    assert.match((await w.act(LISTENER, 'skip', { id: 't2' })).refused, /You need the @DJ role/, 'votes are not switched on');
    config = { vote_skip_enabled: 1, vote_skip_percentage: 100 }; invalidateMusicConfigCache(GUILD);
    const voted = await w.act(LISTENER, 'skip', { id: 't2' });
    assert.equal(voted.message, 'Your vote counts (1/2).');
    assert.deepEqual([voted.state.vote.votes, voted.state.vote.needed, voted.state.vote.voted], [1, 2, true]);
    assert.match(w.sent[0].embeds[0].data.description, /wants to skip/);
    assert.equal((await w.state(DJ_PERSON)).vote.voted, false);
    assert.match((await w.act(AWAY, 'skip', { id: 't2' })).refused, /The music plays in #Lounge/);
    await w.act(DJ_PERSON, 'skip', { id: 't2' });
    assert.deepEqual(w.did, ['skip', 'skip'], 'a DJ needs no vote');
});

test('adding a song goes the way of /music play, and the notices stay in their channel', async () => {
    const w = world();
    assert.match((await w.act(LISTENER, 'add', { query: 'https://www.youtube.com/watch?v=7' })).refused, /You need the @DJ role/);
    const added = await w.act(DJ_PERSON, 'add', { query: 'https://www.youtube.com/watch?v=7' });
    assert.equal(added.message, 'Added Song _7_ by Artist 7 (from YouTube) to the queue.');
    assert.equal(added.state.queue.at(-1).id, 'new-7');
    assert.equal(w.queue.metadata.channelId, TEXT);
    assert.match((await w.act(DJ_PERSON, 'add', { query: '  ' })).refused, /Type the name/);
    assert.match((await w.act(DJ_PERSON, 'add', { query: 'https://www.youtube.com/watch?v=7' })).refused, /already in the queue/);
});

test('a playlist of their own plays; somebody else\'s is not there', async () => {
    const w = world();
    const songs = JSON.stringify([{ title: 'A', url: 'https://www.youtube.com/watch?v=8' }, { title: 'B', url: 'https://www.youtube.com/watch?v=9' }]);
    playlists = [{ playlist_id: 5, user_id: DJ_PERSON, name: 'Evening', songs }, { playlist_id: 6, user_id: LISTENER, name: 'Mine', songs }];
    assert.equal((await w.act(DJ_PERSON, 'playlist', { id: 5 })).message, 'Playing the Evening playlist. One more song is being added.');
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
    assert.deepEqual(w.titles().slice(-2), ['new-8', 'new-9']);
    assert.match((await w.act(DJ_PERSON, 'playlist', { id: 6 })).refused, /not there any more/);
});

test('nothing plays: no controls to press, and a song can be asked for', async () => {
    const w = world();
    w.silence();
    const s = await w.state(LISTENER);
    assert.deepEqual([s.now, s.queue, s.channel, s.volume, s.vote], [null, [], null, null, null]);
    assert.match((await w.act(DJ_PERSON, 'pause', { paused: true })).refused, /Nothing is playing/);
});

test('looking for a song: Spotify first, a link is what is behind it', async () => {
    const w = world();
    const byName = await musicSearch({ guildId: GUILD, userId: AWAY, query: 'night drive' }, w.client);
    assert.deepEqual([byName.from, byName.songs[0].url, w.searched[0]], ['spotify', 'https://open.spotify.com/track/s', 'spsearch:night drive']);
    await musicSearch({ guildId: GUILD, userId: AWAY, query: ' /tmp/dj_intro.wav' }, w.client);
    assert.equal(w.searched[1], 'spsearch:tmp/dj_intro.wav', 'never a file of the bot');
    const byLink = await musicSearch({ guildId: GUILD, userId: AWAY, query: 'https://www.youtube.com/watch?v=4' }, w.client);
    assert.deepEqual([byLink.from, byLink.songs[0].title], ['link', 'Song _4_']);
    assert.deepEqual(await musicSearch({ guildId: GUILD, userId: STRANGER, query: 'x' }, w.client), { closed: 'member' });
});

test('lyrics for the page: lines with their times, text without, and only for people who may see the song', async () => {
    const asked = [];
    const words = { source: 'lrclib.net', instrumental: false, synced: '[00:10.00]one\n[00:12.00]two', plain: 'one\ntwo' };
    const ask = (w, userId, answer) => musicLyrics({ guildId: GUILD, userId }, w.client, { find: async (s) => { asked.push(s); if (answer instanceof Error) throw answer; return answer; } });
    const w = world();
    assert.deepEqual(await ask(w, LISTENER, words), { id: 't1', source: 'lrclib.net', lines: [{ at: 10_000, text: 'one' }, { at: 12_000, text: 'two' }], text: 'one\ntwo' });
    assert.deepEqual(asked[0], { title: 'Song _1_', artist: 'Artist 1', seconds: 180 });
    assert.equal((await ask(w, LISTENER, { ...words, synced: null })).lines, null);
    assert.match((await ask(w, LISTENER, null)).note, /Nobody has the lyrics/);
    assert.match((await ask(w, LISTENER, { ...words, instrumental: true, plain: null })).note, /no words/);
    assert.match((await ask(w, LISTENER, new LyricsBusy('x'))).note, /does not answer right now/);
    const secret = world({ privateRoom: true }), before = asked.length;
    assert.deepEqual(await ask(secret, AWAY, words), { id: null, note: 'No song is playing right now.' });
    assert.equal(asked.length, before);
    assert.deepEqual(await ask(w, STRANGER, words), { closed: 'member' });
});

test('a dashboard process asks the process of that server\'s bot; the bot\'s own process answers itself', async () => {
    const w = world();
    const owner = { getLocalClientForGuild: (id) => (id === GUILD ? w.client : null), getClientForGuild: () => w.client };
    const calls = [];
    const dashboard = {
        getLocalClientForGuild: () => null, getClientForGuild: () => ({ botId: 'custom-7' }),
        remoteRpc: async (method, args, key) => { calls.push([method, key]); return rpcHandlers(owner)[method](...args); },
    };
    const s = await askMusic('state', { guildId: GUILD, userId: LISTENER }, { botManager: dashboard });
    assert.equal(s.now.id, 't1');
    assert.deepEqual(calls, [['music.state', 'custom-7']]);
    assert.equal((await askMusic('state', { guildId: GUILD, userId: LISTENER }, { botManager: owner })).now.id, 't1');
    assert.equal((await answerMusic(owner, 'state', { guildId: 'x' })).ok, false);
    assert.equal((await answerMusic({ getLocalClientForGuild: () => null }, 'state', { guildId: GUILD })).ok, false);
});

test('texts written for Discord read as plain text on the page', () => {
    const w = world();
    assert.equal(plainText(`Join <#${ROOM}>, <@${LISTENER}>, or ask <@&${DJ}>: **Song \\_1\\_** <https://a.example/x>`, w.guild, w.guild.members.cache.get(LISTENER)), 'Join #Lounge, Robin, or ask @DJ: Song _1_ https://a.example/x');
    assert.equal(plainText('Added **A \\*\\*b\\*\\***\n*(Skipped 1 duplicate)* `x`', w.guild), 'Added A **b**\n(Skipped 1 duplicate) x');
    assert.match(webPlayerUrl(GUILD), new RegExp(`^https://[^/]+/player/${GUILD}$`));
});
