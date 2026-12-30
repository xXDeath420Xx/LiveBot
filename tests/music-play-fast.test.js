/*
 * A song request is answered at once, the bot joins while the song is still being looked up, and a YouTube link is looked up
 * once (handlers/music/player.js, core/ytdlp-extractor.js). A fake resolver on a local port, a fake player, no Discord, no database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mpf-'));
process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
process.env.MUSIC_HEALTH_DATA_DIR = tmp;
delete process.env.SPOTIFY_CLIENT_ID;                 // a typed name goes straight to the YouTube search
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const { addSongs, handlePlay, lookingUp } = await import('../handlers/music/player.js');
const { YtDlpExtractor, prefetchStream } = await import('../core/ytdlp-extractor.js');
const { setLeavePolicyDeps, setLeaveCleanup, scheduleLeave, cancelLeave } = await import('../core/music-leave-policy.js');

const GUILD = '200000000000000001', ROOM = '300000000000000001', TEXT = '300000000000000002';
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, enabled: 1 }] : []];
invalidateMusicConfigCache(GUILD);
setLeavePolicyDeps({ is247: async () => false, transcribing: () => false, reading: () => false });
setLeaveCleanup(() => {});

/* What the outside world is asked: the resolver by path, YouTube's oEmbed by link. */
const asked = [];
let oembed = () => ({ ok: true, status: 200, json: async () => ({ title: 'Night Drive', author_name: 'Harbour Lights - Topic', thumbnail_url: 'https://i.example/t.jpg' }) });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://www.youtube.com/oembed')) return realFetch(url, opts);
    asked.push('oembed');
    return oembed();
};
const audio = 'https://rr1.googlevideo.com/videoplayback?itag=251&dur=212.061&expire=4102444800';
const resolver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        asked.push(req.url);
        const answer = req.url === '/info'
            ? { ok: true, entries: [{ title: 'From the full lookup', uploader: 'Someone', webpage_url: JSON.parse(body).target, duration: 100 }] }
            : { ok: true, audioUrl: audio };
        setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); }, 30);
    });
});
await new Promise((ok) => resolver.listen(0, '127.0.0.1', ok));
process.env.MUSIC_RESOLVERS = `alpha=http://127.0.0.1:${resolver.address().port}`;
process.env.MUSIC_RESOLVER_SECRET_FILE_ALPHA = path.join(tmp, 'secret');
fs.writeFileSync(process.env.MUSIC_RESOLVER_SECRET_FILE_ALPHA, 's');
test.after(() => { resolver.close(); globalThis.fetch = realFetch; fs.rmSync(tmp, { recursive: true, force: true }); });

let nextId = 0;
const link = () => `https://www.youtube.com/watch?v=abcdefgh${String(++nextId).padStart(3, '0')}`;

/** A player with one queue, that searches and streams with the real extractor. */
function world({ connect = async () => {}, joinable = true, busyWith = null, queued = false } = {}) {
    const steps = [];
    let queue = null;
    const makeQueue = () => {
        const waiting = [];
        return {
            guild, channel: null, currentTrack: null, metadata: null, options: {}, connects: 0,
            tracks: { data: [], get size() { return this.data.length; } },
            isPlaying() { return !!this.currentTrack; },
            setMetadata(m) { this.metadata = m; },
            node: { isPaused: () => false, setVolume() {} },
            async connect(ch) { this.connects++; steps.push('join'); await connect(); this.channel = ch; guild.members.me.voice.channelId = ch.id; steps.push('joined'); },
            delete() { steps.push('left'); queue = null; },
            tasksQueue: {
                acquire() { let go; const p = new Promise((ok) => { go = ok; }); waiting.push(go); if (waiting.length === 1) go(); return { getTask: () => p }; },
                release() { waiting.shift(); waiting[0]?.(); },
            },
        };
    };
    const guild = { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: { channelId: busyWith } } }, voiceStates: { cache: new Map() } };
    const extractor = new YtDlpExtractor({ player: { client: {}, extractors: {}, debug() {} } }, {});
    const player = {
        nodes: { get: () => queue, create: (g, options) => (queue ??= Object.assign(makeQueue(), { options, metadata: options.metadata })) },
        async search(query, { requestedBy }) {
            steps.push('search');
            const { playlist, tracks } = await extractor.handle(query, { requestedBy });
            steps.push(tracks.length ? 'found' : 'nothing');
            return { playlist, tracks, hasTracks: () => tracks.length > 0 };
        },
        async play(ch, result, { nodeOptions }) {
            const q = this.nodes.create(guild, nodeOptions);
            if (!q.channel) await q.connect(ch);
            const [track] = result.tracks;
            if (q.currentTrack) q.tracks.data.push(track);
            else { q.audio = await extractor.stream(track); q.currentTrack = track; steps.push('playing'); }
            return { track, queue: q };
        },
    };
    if (queued) { queue = makeQueue(); queue.channel = { id: ROOM }; queue.metadata = {}; queue.currentTrack = { title: 'Earlier song', url: 'https://www.youtube.com/watch?v=zzzzzzzzzzz' }; guild.members.me.voice.channelId = ROOM; }
    const room = { id: ROOM, guild, joinable, members: new Map() };
    const user = { id: '100000000000000001', username: 'robin' };
    const member = { id: user.id, user, guild, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: room, channelId: ROOM } };
    return { player, client: { player }, guild, member, steps, queue: () => queue };
}
const add = (w, query, extra = {}) => addSongs({ client: w.client, guild: w.guild, member: w.member, textChannelId: TEXT, query, ...extra });
test.beforeEach(() => { asked.length = 0; });

test('a YouTube link: the title from oEmbed, one lookup of the sound, and the length out of that same answer', async () => {
    const w = world();
    const added = await add(w, link());
    assert.deepEqual(asked.toSorted(), ['/resolve', 'oembed'], 'the same link is not looked up twice');
    const [track] = added.tracks;
    assert.deepEqual([track.title, track.author, track.duration], ['Night Drive', 'Harbour Lights', '3:32']);
    assert.equal(w.queue().audio, audio);
    assert.match(added.message, /^Added \*\*Night Drive\*\* by Harbour Lights \(from YouTube\) to the queue\.$/);
});

test('the bot joins while the song is still being looked up, once', async () => {
    const w = world();
    await add(w, link());
    assert.ok(w.steps.indexOf('join') < w.steps.indexOf('found'), w.steps.join(' > '));
    assert.equal(w.queue().connects, 1);
    assert.deepEqual(w.queue().metadata.channelId, TEXT, 'later notices know where to go');
    assert.equal(w.queue().metadata.source.platform, 'youtube');
});

test('a video oEmbed does not tell about (private, not for embedding) takes the full lookup, as before', async () => {
    const usual = oembed;
    oembed = () => ({ ok: false, status: 401 });
    try {
        const w = world();
        const added = await add(w, link());
        assert.equal(added.tracks[0].title, 'From the full lookup');
        assert.ok(asked.includes('/info'));
    } finally { oembed = usual; }
});

test('a link behind other songs: its sound is looked up now, and the song knows how long it is', async () => {
    const w = world({ queued: true });
    const url = link();
    const { tracks: [track] } = await add(w, url);
    assert.equal(w.queue().currentTrack.title, 'Earlier song');
    await prefetchStream(track);   // the lookup that runs already
    assert.deepEqual(asked.filter((a) => a !== 'oembed'), ['/resolve']);
    assert.equal(track.duration, '3:32');
});

test('a bot that is in a voice channel already is not moved by a lookup', async () => {
    const w = world({ busyWith: '300000000000000009' });
    w.player.search = async () => ({ tracks: [], hasTracks: () => false });
    const added = await add(w, 'https://www.youtube.com/watch?v=nothing');
    assert.equal(added.tracks.length, 0);
    assert.deepEqual(w.steps, []);
});

test('nothing found: the bot leaves the channel it joined for this', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = world();
    w.player.search = async () => ({ tracks: [], hasTracks: () => false });
    const added = await add(w, 'https://www.youtube.com/watch?v=nothing');
    assert.match(added.message, /No results found for/);
    await new Promise(setImmediate);
    assert.ok(!w.steps.includes('left'), 'not at once: the next request may be on its way');
    t.mock.timers.tick(3_000);
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    assert.ok(w.steps.includes('left'));
    cancelLeave(GUILD);
});

test('a song asked for right after the last one ended: the bot stays while it is looked up, and still leaves when there is none', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
    const w = world({ queued: true });
    w.queue().currentTrack = null;                                      // the last song is over
    scheduleLeave(w.queue(), 3_000, { reason: 'queue ended', player: w.player });
    t.mock.timers.tick(2_000);
    let found;
    w.player.search = () => new Promise((ok) => { found = () => ok({ tracks: [], hasTracks: () => false }); });
    const adding = add(w, 'https://www.youtube.com/watch?v=nothing');
    await settle();
    t.mock.timers.tick(2_000);
    await settle();
    assert.ok(!w.steps.includes('left'), 'not in the middle of looking for the next song');
    found();
    await adding;
    await settle();
    t.mock.timers.tick(3_000);
    await settle();
    assert.ok(w.steps.includes('left'));
});

test('a channel the bot cannot join: said at once, and a join that fails is not tried a second time', async () => {
    const closed = world({ joinable: false });
    assert.match((await add(closed, link())).message, new RegExp(`I can't join <#${ROOM}>`));
    assert.deepEqual([closed.steps, asked], [[], []]);

    const broken = world({ connect: async () => { throw new Error('The operation was aborted'); } });
    assert.match((await add(broken, link())).message, /An error occurred: The operation was aborted/);
    assert.deepEqual(broken.steps.filter((s) => s === 'join'), ['join']);
    cancelLeave(GUILD);
});

test('settings for a queue the request starts (the panel form with the AI DJ) reach that queue', async () => {
    const w = world();
    await add(w, link(), { metadata: { djMode: true, djVoice: 'amy' } });
    assert.equal(w.queue().metadata.djMode, true);
    assert.equal(w.queue().metadata.djVoice, 'amy');
});

test('/music play answers before anything is looked up, and then changes that same answer', async () => {
    const w = world();
    const said = [];
    const interaction = {
        client: w.client, guild: w.guild, guildId: GUILD, member: w.member, user: w.member.user, channel: { id: TEXT }, channelId: TEXT,
        options: { getString: () => link() },
        reply: async (m) => { said.push(['reply', m, [...asked], [...w.steps]]); },
        editReply: async (m) => { said.push(['edit', m]); },
    };
    await handlePlay(interaction);
    assert.deepEqual(said.map((s) => s[0]), ['reply', 'edit']);
    const [, first, askedBefore, stepsBefore] = said[0];
    assert.equal(first.content, 'Looking up your link...');
    assert.deepEqual([first.allowedMentions, askedBefore, stepsBefore], [{ parse: [] }, [], []]);
    assert.match(said[1][1].content, /^Added \*\*Night Drive\*\*/);
});

test('what somebody types is never a path: the bot\'s own sound files are not for asking', async () => {
    const w = world();
    const looked = [];
    w.player.search = async (q) => { looked.push(q); return { tracks: [], hasTracks: () => false }; };
    await add(w, ' //tmp/dj_intro.wav ');
    assert.deepEqual(looked, ['tmp/dj_intro.wav']);
    cancelLeave(GUILD);
});

test('the first answer repeats a name as plain text', () => {
    assert.equal(lookingUp('night drive'), 'Looking up **night drive**...');
    assert.equal(lookingUp('**loud** _name_'), 'Looking up **\\*\\*loud\\*\\* \\_name\\_**...');
    assert.ok(lookingUp('x'.repeat(3000)).length < 200);
});
