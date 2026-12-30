/*
 * Lyrics that follow the song in Discord (core/music-lyrics-live.js), and /music lyrics (handlers/music/features.js): one
 * private message per person, edited when the line changes and not more often, and it ends. A fake player and Discord.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const live = await import('../core/music-lyrics-live.js');
const { LyricsBusy } = await import('../core/music-lyrics.js');
const { handleLyrics } = await import('../handlers/music/features.js');
const { getButtonHandler } = await import('../interactions/handlerRegistry.js');
const GUILD = '200000000000000001', ROOM = '300000000000000001', ME = '100000000000000001', DJ = '400000000000000001';

let config;
pool.execute = async (q) => [/FROM music_config/.test(q) ? [{ guild_id: GUILD, enabled: 1, ...config }] : []];
test.beforeEach(() => { config = {}; invalidateMusicConfigCache(GUILD); });
test.afterEach(() => { live._views.clear(); });

const LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const synced = LINES.map((t, i) => `[00:${String(10 + i * 2).padStart(2, '0')}.00]${t}`).join('\n');   // a line every two seconds from 0:10
const words = { source: 'lrclib.net', instrumental: false, synced, plain: LINES.join('\n') };
const track = (n, more = {}) => ({ id: `t${n}`, title: `Song ${n}`, author: 'Artist', url: `https://www.youtube.com/watch?v=${n}`, durationMS: 60_000, ...more });

function world({ find = async () => words } = {}) {
    const w = { at: 0, edits: [], replies: [], asked: [] };
    w.queue = { currentTrack: track(1), channel: { id: ROOM }, isPlaying: () => true, node: { getTimestamp: () => ({ current: { value: w.at } }) } };
    const client = { player: { nodes: { get: () => w.queue } } };
    const guild = { id: GUILD, channels: { cache: new Map() }, members: { me: { voice: { channelId: ROOM } } }, voiceStates: { cache: new Map() } };
    w.member = { id: ME, user: { id: ME }, guild, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: { id: ROOM }, channelId: ROOM } };
    w.press = (customId = live.LYRICS_OPEN) => ({
        customId, guildId: GUILD, guild, member: w.member, user: w.member.user, client, channelId: 'c',
        reply: async (m) => { w.replies.push(m); }, deferReply: async (o) => { w.deferred = o; }, deferUpdate: async () => {}, editReply: async (m) => { w.edits.push(m); },
    });
    w.open = () => live.openLyrics(w.press(), { find: async (s) => { w.asked.push(s.title); return find(s); } });
    w.text = () => w.edits.at(-1).embeds[0].data.description;
    w.foot = () => w.edits.at(-1).embeds[0].data.footer.text;
    w.buttons = () => w.edits.at(-1).components.flatMap((r) => r.components).map((b) => b.data.custom_id);
    return w;
}

test('the button: a private message with the line that is sung now, among its neighbours', async () => {
    const w = world();
    w.at = 16_000;
    await w.open();
    assert.deepEqual(w.deferred, { ephemeral: true });
    assert.equal(w.text(), 'two\nthree\n> **four**\nfive\nsix\nseven\neight\nnine');
    assert.match(w.foot(), /^Lyrics from lrclib\.net\. They follow the song for up to 15 minutes\.$/);
    assert.deepEqual(w.buttons(), [live.LYRICS_STOP, live.LYRICS_ALL]);
    assert.deepEqual(w.edits[0].allowedMentions, { parse: [] });
    assert.equal(getButtonHandler(live.LYRICS_OPEN), live.handleLyricsButton);
});

test('it is edited when the line changes, never twice within the gap, and a fast song skips lines', async () => {
    const w = world();
    await w.open();
    assert.equal(w.edits.length, 1);
    assert.match(w.text(), /^one\ntwo\n/, 'before the first line nothing stands out');
    const start = Date.now() + 10;
    w.at = 9_700; await live.tick(start + live.MIN_GAP_MS);
    assert.match(w.text(), /^> \*\*one\*\*/);
    await live.tick(start + 2 * live.MIN_GAP_MS);
    assert.equal(w.edits.length, 2, 'the same line: no edit');
    live._views.get(`${GUILD}:${ME}`).last = start + 3 * live.MIN_GAP_MS;
    w.at = 13_700; await live.tick(start + 3 * live.MIN_GAP_MS + 500);
    assert.equal(w.edits.length, 2, 'too soon');
    w.at = 17_700; await live.tick(start + 4 * live.MIN_GAP_MS);
    assert.equal(w.edits.length, 3);
    assert.match(w.text(), /> \*\*five\*\*/, 'two lines further');
});

test('one edit at a time: while Discord is slow nothing piles up', async () => {
    const w = world();
    await w.open();
    let go;
    live._views.get(`${GUILD}:${ME}`).edit = (m) => { w.edits.push(m); return new Promise((ok) => { go = ok; }); };
    w.at = 10_000;
    const slow = live.tick(Date.now() + live.MIN_GAP_MS + 10);
    for (let i = 1; i < 6; i++) { w.at = 10_000 + i * 2_000; await live.tick(Date.now() + (i + 1) * live.MIN_GAP_MS + 10); }
    assert.equal(w.edits.length, 2);
    go(); await slow;
});

test('the next song gets its own lyrics; text without times stands still', async () => {
    const w = world({ find: async (s) => (s.title === 'Song 2' ? { source: 'lyrics.ovh', instrumental: false, synced: null, plain: 'just *text*' } : words) });
    await w.open();
    w.queue.currentTrack = track(2);
    await live.tick(Date.now() + 5_000);
    assert.deepEqual(w.asked, ['Song 1', 'Song 2']);
    assert.equal(w.edits.at(-1).embeds[0].data.title, 'Song 2');
    assert.equal(w.text(), 'just \\*text\\*');
    assert.match(w.foot(), /lyrics\.ovh\. Without times/);
    assert.deepEqual(w.buttons(), [live.LYRICS_STOP]);
    const before = w.edits.length;
    w.at = 30_000; await live.tick(Date.now() + 9_000);
    assert.equal(w.edits.length, before);
});

test('it ends: Stop, leaving the voice channel, the end of the music, and Discord\'s 15 minutes', async () => {
    const stopped = world();
    await stopped.open();
    await live.handleLyricsButton(stopped.press(live.LYRICS_STOP));
    assert.deepEqual([stopped.foot(), stopped.buttons(), live._views.size], ['Lyrics from lrclib.net. Stopped.', [], 0]);

    const left = world();
    await left.open();
    left.member.voice = { channel: null, channelId: null };
    await live.tick(Date.now() + 5_000);
    assert.match(left.foot(), /You left the voice channel/);

    const over = world();
    await over.open();
    over.queue.currentTrack = null;
    const now = Date.now();
    await live.tick(now + 1_000);
    assert.equal(over.edits.length, 1, 'the next song may still be loading');
    await live.tick(now + 30_000);
    assert.match(over.foot(), /The music has ended/);

    const long = world();
    await long.open();
    await live.tick(Date.now() + live.FOLLOW_MS + 1);
    assert.match(long.foot(), /Press Lyrics again to go on/);
    assert.equal(live._views.size, 0);
});

test('a message that is gone ends its view; opened twice, only the new one follows', async () => {
    const w = world();
    await w.open();
    const first = live._views.get(`${GUILD}:${ME}`);
    await w.open();
    assert.equal(live._views.size, 1);
    assert.notEqual(live._views.get(`${GUILD}:${ME}`), first);
    assert.match(first.over, /opened the lyrics again/);
    live._views.get(`${GUILD}:${ME}`).edit = async () => { throw new Error('Unknown Message'); };
    w.at = 12_000; await live.tick(Date.now() + 5_000);
    assert.equal(live._views.size, 0);
});

test('the whole text, and buttons from before a restart', async () => {
    const w = world();
    await w.open();
    await live.handleLyricsButton(w.press(live.LYRICS_ALL));
    assert.equal(w.replies[0].embeds[0].data.description, LINES.join('\n'));
    assert.equal(w.replies[0].ephemeral, true);
    live._views.clear();
    await live.handleLyricsButton(w.press(live.LYRICS_ALL));
    assert.match(w.replies[1].content, /are closed/);
    await live.handleLyricsButton(w.press(live.LYRICS_STOP));
    assert.deepEqual(w.edits.at(-1), { components: [] });
    assert.equal(await live.handleLyricsButton(w.press('music_lyrics_x')), false);
});

test('nobody has them, no words, the service does not answer, nothing plays, not in voice', async () => {
    const none = world({ find: async () => null });
    await none.open();
    assert.equal(none.text(), 'Nobody has the lyrics of this song.');
    const quiet = world({ find: async () => ({ source: 'lrclib.net', instrumental: true, synced: null, plain: null }) });
    await quiet.open();
    assert.equal(quiet.text(), 'This song has no words.');
    const busy = world({ find: async () => { throw new LyricsBusy('x'); } });
    await busy.open();
    assert.match(busy.text(), /does not answer right now/);
    for (const current of [null, track(3, { url: '/tmp/dj.wav', metadata: { isDJCommentary: true } })]) {
        const w = world(); w.queue.currentTrack = current;
        await w.open();
        assert.match(w.replies[0].content, /No song is playing/);
    }
    const out = world(); out.member.voice = { channel: null, channelId: null };
    await out.open();
    assert.match(out.replies[0].content, /must be in a voice channel/);
    assert.equal(out.edits.length, 0);
});

test('/music lyrics: for every listener, the text for all to read, and a button when it can follow', async () => {
    config = { dj_role_id: DJ };
    const w = world();
    const ask = (find) => handleLyrics(w.press('x'), { find });
    await ask(async () => words);
    assert.equal(w.deferred, undefined, 'a public answer');
    assert.equal(w.text(), LINES.join('\n'));
    assert.deepEqual(w.buttons(), [live.LYRICS_OPEN]);
    await ask(async () => ({ ...words, synced: null, plain: `${'x'.repeat(70)}\n`.repeat(100) }));
    assert.deepEqual(w.edits.at(-1).components, []);
    assert.ok(w.text().length <= 4096);
    assert.match(w.text(), /\n\.\.\.$/);
    await ask(async () => null);
    assert.match(w.edits.at(-1).content, /No lyrics found for \*\*Song 1\*\*/);
    await ask(async () => ({ ...words, instrumental: true, plain: null }));
    assert.match(w.edits.at(-1).content, /has no words/);
    await ask(async () => { throw new LyricsBusy('x'); });
    assert.match(w.edits.at(-1).content, /does not answer right now/);
    w.queue.isPlaying = () => false;
    await ask(async () => words);
    assert.match(w.replies.at(-1).content, /nothing playing/);
});
