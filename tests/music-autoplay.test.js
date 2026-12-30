/*
 * Autoplay of the music player (core/music-autoplay.js): goes on with similar songs from the stream bot's radio when the
 * queue runs out, never with the song that just played, and says so when nothing is found. The real radio with a fake
 * Deezer and a fake Spotify search; no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { continueQueue, seedOf } from '../core/music-autoplay.js';
import { createRadio } from '../core/stream-bot/music/radio.js';
import { markClip } from '../core/voice-clips.js';

const TEXT = '300000000000000001';
const spotifyId = (title) => Buffer.from(title.padEnd(16, '_')).toString('hex').slice(0, 22).padEnd(22, '0');
const hitFor = (title, artist) => ({ url: `https://open.spotify.com/track/${spotifyId(title)}`, title, artist });

function world({ history, similar = [], onSpotify = () => true, loads = () => true, gemini = [] } = {}) {
    const asked = [], added = [], said = [];
    let played = 0;
    const known = new Map();   // Spotify link → title, as the player would load it
    const search = async (q) => {
        const song = [...similar, ...[].concat(gemini)].find((s) => q === `${s.title} ${s.artist}`);
        if (!song || !onSpotify(song)) return null;
        const hit = hitFor(song.title, song.artist);
        known.set(hit.url, song);
        return hit;
    };
    const radio = createRadio({
        search, apiKey: '',
        deezer: async (path, query) => {
            asked.push([path, query.q]);
            if (path === '/search') return { status: 200, data: { data: [{ artist: { id: 7 } }] } };
            if (path === '/artist/7/radio') return { status: 200, data: { data: similar.map((s) => ({ title: s.title, artist: { name: s.artist } })) } };
            return { status: 200, data: { data: [] } };
        },
    });
    const queue = {
        guild: { id: '200000000000000001', channels: { cache: new Map([[TEXT, { isTextBased: () => true, send: async (m) => { said.push(m); } }]]) } },
        metadata: { channelId: TEXT }, history: { tracks: { toArray: () => history } },
        addTrack: (t) => added.push(t), isPlaying: () => played > 0, node: { play: async () => { played++; } },
    };
    const player = { search: async (url, opts) => ({ tracks: known.has(url) && loads(known.get(url)) ? [{ ...known.get(url), author: known.get(url).artist, url, requestedBy: opts.requestedBy }] : [] }) };
    const go = (source = 'youtube') => continueQueue({ queue, player, source, requestedBy: 'the bot' }, { radio: () => radio, recommend: async () => { if (gemini instanceof Error) throw gemini; return gemini; }, searchSpotify: search });
    return { go, asked, added, said, plays: () => played };
}
const last = { title: 'Lanterns', author: 'The Hollow', url: 'https://open.spotify.com/track/abc' };
const songs = [{ title: 'Paper Boats', artist: 'River Kids' }, { title: 'Lanterns', artist: 'The Hollow' }, { title: 'Night Bus', artist: 'Cassiopeia' }, { title: 'Lanterns (Live)', artist: 'Somebody Else' }, { title: 'Glass Hour', artist: 'Mirrors' }, { title: 'Fourth One', artist: 'Extra' }];

test('the queue goes on with three similar songs, none of them the one that just played', async () => {
    const w = world({ history: [last], similar: songs });
    const { added } = await w.go();
    assert.deepEqual(added.map((t) => t.title), ['Paper Boats', 'Night Bus', 'Glass Hour']);
    assert.deepEqual(w.added, added);
    assert.equal(w.plays(), 1, 'started once');
    assert.equal(added[0].requestedBy, 'the bot', 'counted as autoplay in the play log');
    assert.deepEqual(w.asked[0], ['/search', 'artist:"The Hollow" track:"Lanterns"']);
    assert.deepEqual(w.said, []);
});

test('short titles do not block everything that has their letters in it', async () => {
    const w = world({ history: [{ ...last, title: 'Go' }], similar: [{ title: 'Going Under', artist: 'A' }, { title: 'Go Again', artist: 'B' }, { title: 'Mango', artist: 'C' }] });
    assert.deepEqual((await w.go()).added.map((t) => t.title), ['Going Under', 'Mango']);
});

test('nothing found, or found songs that do not load: the channel is told, and nothing plays', async () => {
    for (const o of [{ similar: [] }, { similar: songs, onSpotify: () => false }, { similar: songs, loads: () => false }]) {
        const w = world({ history: [last], ...o });
        const r = await w.go();
        assert.deepEqual([r.added, w.plays()], [[], 0]);
        assert.ok(r.reason);
        assert.equal(w.said.length, 1);
        assert.equal(w.said[0].content, 'Autoplay found no similar songs after **Lanterns**, so the music ends here. Add more with `/music play`.');
        assert.deepEqual(w.said[0].allowedMentions, { parse: [] });
    }
});

test('AI recommendations come first; when they give nothing, similar songs do', async () => {
    const ai = world({ history: [last], similar: songs, gemini: [{ title: 'Lanterns', artist: 'The Hollow' }, { title: 'From Gemini', artist: 'Model' }] });
    assert.deepEqual((await ai.go('ai')).added.map((t) => t.title), ['From Gemini'], 'and never the song that just played');
    assert.deepEqual(ai.asked, [], 'the radio was not needed');
    for (const gemini of [[], new Error('quota')]) {
        const w = world({ history: [last], similar: songs, gemini });
        assert.deepEqual((await w.go('ai')).added.map((t) => t.title), ['Paper Boats', 'Night Bus', 'Glass Hour']);
    }
});

test('after a soundboard clip or spoken text nothing happens, and clips are no songs to look for', async () => {
    const clip = { title: 'airhorn.mp3', author: '', url: '/sounds/airhorn.mp3' };
    markClip(clip);
    const after = world({ history: [clip, last], similar: songs });
    assert.deepEqual(await after.go(), { added: [], reason: null });
    assert.deepEqual([after.asked, after.said, after.plays()], [[], [], 0], 'no search, and no message about it');
    const before = world({ history: [last, clip], similar: songs });
    assert.equal((await before.go()).added.length, 3);
    assert.ok(!before.asked.some(([, q]) => /airhorn/.test(q || '')));
});

test('what a played track is called, from the ways YouTube names uploads', () => {
    const of = (title, author, url = 'https://www.youtube.com/watch?v=x') => { const s = seedOf({ title, author, url }); return [s.artist, s.title]; };
    assert.deepEqual(of('The Hollow - Lanterns (Official Music Video) [4K]', 'TheHollowVEVO'), ['The Hollow', 'Lanterns']);
    assert.deepEqual(of('Lanterns', 'The Hollow - Topic'), ['The Hollow', 'Lanterns']);
    assert.deepEqual(of('Lanterns', 'TheHollowVEVO'), ['TheHollow', 'Lanterns']);
    assert.deepEqual(of('Lanterns - 2009 Remaster', 'The Hollow', 'https://open.spotify.com/track/abc'), ['The Hollow', 'Lanterns - 2009 Remaster'], 'Spotify names artist and title itself');
    assert.deepEqual(of('Lanterns (feat. Robin)', 'The Hollow'), ['The Hollow', 'Lanterns (feat. Robin)']);
});

test('a title of any length costs nothing: a direct link or a radio stream can send one', async () => {
    const started = performance.now();
    for (const title of ['('.repeat(100_000), '(official '.repeat(10_000), '[video'.repeat(17_000), `${'a - '.repeat(25_000)}`, ' '.repeat(100_000), 'x'.repeat(100_000)]) {
        const long = { title, author: title, url: title };
        const seed = seedOf(long);
        assert.ok(seed.title.length <= 300 && seed.artist.length <= 300);
        await world({ history: [long, last], similar: songs }).go();
    }
    const ms = performance.now() - started;
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
});
