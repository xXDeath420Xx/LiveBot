/*
 * Looking lyrics up (core/music-lyrics.js): lrclib.net first, the older source second, what was found is kept, and what the
 * services ask for is done. A fake network, clock and table; the answers have the shape of the real ones.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { lyricsFor, LyricsBusy, songOf, parseSynced, lineAt, _forgetLyrics } from '../core/music-lyrics.js';
import { up, down } from '../migrations/670_song_lyrics.js';

const DAY = 86_400_000;
const SYNCED = '[ar:Harbour Lights]\n[00:12.00]Lanterns lean over the water\n[00:16.50]Counting the boats\n[00:21.00]\n[00:25.10][01:05.10]Carry me over the hollow';
const record = (more = {}) => ({ id: 1, trackName: 'Night Drive', artistName: 'Harbour Lights', albumName: 'x', duration: 200, instrumental: false, plainLyrics: 'Lanterns lean over the water', syncedLyrics: SYNCED, ...more });
const http = (status, retryAfter = null) => Object.assign(new Error(`HTTP ${status}`), { status, retryAfter });

function world({ get = http(404), search = [], ovh = http(404) } = {}) {
    const asked = [], rows = new Map(), slept = [];
    const w = { asked, rows, slept, clock: Date.UTC(2026, 11, 29), get, search, ovh };
    const answer = (a) => { if (a instanceof Error) throw a; return a; };
    w.deps = {
        now: () => w.clock,
        sleep: async (ms) => { slept.push(ms); },
        getJson: async (url) => {
            const u = new URL(url);
            asked.push(u.hostname === 'lrclib.net' ? `${u.pathname.replace('/api/', '')} ${[...u.searchParams].map(([k, v]) => `${k}=${v}`).join(' ')}` : `ovh ${decodeURIComponent(u.pathname.replace('/v1/', ''))}`);
            return answer(u.hostname !== 'lrclib.net' ? w.ovh : u.pathname.endsWith('/get') ? w.get : w.search);
        },
        db: { execute: async (q, p) => {
            if (/^SELECT/.test(q)) return [rows.has(p[0]) ? [rows.get(p[0])] : []];
            rows.set(p[0], { source: p[4], instrumental: p[5], synced: p[6], plain: p[7], fetched_at: new Date(w.clock) });
            return [{}];
        } },
    };
    return w;
}
const song = { title: 'Night Drive', artist: 'Harbour Lights', seconds: 200 };
test.beforeEach(() => _forgetLyrics());

test('lrclib.net knows it: one question, with times, and the second person asks nobody', async () => {
    const w = world({ get: record() });
    const words = await lyricsFor(song, w.deps);
    assert.deepEqual([words.source, words.instrumental, words.synced], ['lrclib.net', false, SYNCED]);
    assert.deepEqual(w.asked, ['get track_name=Night Drive artist_name=Harbour Lights duration=200']);
    await lyricsFor(song, w.deps);
    _forgetLyrics();                                   // another process, or after a restart
    assert.equal((await lyricsFor(song, w.deps)).synced, SYNCED);
    assert.equal(w.asked.length, 1);
    assert.equal([...w.rows.keys()][0].length, 40);
    w.clock += 31 * DAY; _forgetLyrics();
    await lyricsFor(song, w.deps);
    assert.equal(w.asked.length, 2, 'kept for 30 days');
});

test('another recording of it: its words, and its times only when it is as long', async () => {
    const other = world({ search: [record({ duration: 260, plainLyrics: 'a longer one' }), record({ trackName: 'Night Drive Home' }), record({ artistName: 'Somebody Else' })] });
    const words = await lyricsFor(song, other.deps);
    assert.deepEqual([words.plain, words.synced], ['a longer one', null]);
    assert.deepEqual(other.slept, [250], 'a pause between two questions');
    _forgetLyrics();
    const same = world({ search: [record({ duration: 199, syncedLyrics: null }), record({ trackName: 'Night Drive - 2009 Remaster', artistName: 'Harbour Lights, Guest', duration: 202 })] });
    assert.equal((await lyricsFor(song, same.deps)).synced, SYNCED, 'the one with times, two seconds longer');
});

test('nothing there: the second source, and "nobody has them" is asked again after a day', async () => {
    const w = world({ ovh: { lyrics: "Paroles de la chanson Night Drive par Harbour Lights\r\nLanterns lean\r\n\r\n\r\n\r\nCounting the boats" } });
    assert.deepEqual(await lyricsFor(song, w.deps), { source: 'lyrics.ovh', instrumental: false, synced: null, plain: 'Lanterns lean\n\nCounting the boats' });
    assert.equal(w.asked.at(-1), 'ovh Harbour Lights/Night Drive');

    _forgetLyrics();
    const none = world();
    assert.equal(await lyricsFor(song, none.deps), null);
    const questions = none.asked.length;
    assert.equal(await lyricsFor(song, none.deps), null);
    assert.equal(none.asked.length, questions);
    none.clock += DAY + 1; none.get = record();
    assert.equal((await lyricsFor(song, none.deps)).source, 'lrclib.net');
    assert.equal(await lyricsFor({ title: 'x', artist: '' }, none.deps), null, 'no artist: nobody is asked');
});

test('a song without words', async () => {
    const w = world({ get: record({ instrumental: true, plainLyrics: null, syncedLyrics: null }) });
    assert.deepEqual(await lyricsFor(song, w.deps), { source: 'lrclib.net', instrumental: true, synced: null, plain: null });
});

test('too many requests: it waits as long as it was told, says so, and keeps nothing', async () => {
    const w = world({ get: http(429, '120') });
    await assert.rejects(() => lyricsFor(song, w.deps), LyricsBusy);
    assert.equal(w.rows.size, 0);
    const lrclib = () => w.asked.filter((a) => !a.startsWith('ovh')).length;
    assert.equal(lrclib(), 1);
    w.get = record();
    w.clock += 119_000;
    await assert.rejects(() => lyricsFor(song, w.deps), LyricsBusy);
    assert.equal(lrclib(), 1, 'not asked before the time is up');
    w.ovh = { lyrics: 'from the other one' };
    assert.equal((await lyricsFor(song, w.deps)).source, 'lyrics.ovh', 'the second source may still have it');
    _forgetLyrics(); w.rows.clear();
    await assert.rejects(() => lyricsFor(song, { ...w.deps, getJson: async () => { throw new Error('ECONNRESET'); } }), LyricsBusy);
});

test('two people at once are one question, and two songs are asked for one after the other', async () => {
    const w = world({ get: record() });
    let inside = 0, most = 0;
    const slow = { ...w.deps, getJson: async (url) => { inside++; most = Math.max(most, inside); await new Promise((r) => setTimeout(r, 5)); inside--; return w.deps.getJson(url); } };
    await Promise.all([lyricsFor(song, slow), lyricsFor(song, slow), lyricsFor({ ...song, title: 'Slow River' }, slow)]);
    assert.deepEqual([w.asked.length, most], [2, 1]);
});

test('before the migration it works without keeping anything in the database', async () => {
    const w = world({ get: record() });
    w.deps.db = { execute: async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); } };
    assert.equal((await lyricsFor(song, w.deps)).source, 'lrclib.net');
});

test('which song a track is: uploads taken apart, versions and guests left out', () => {
    const of = (title, author, url = 'https://www.youtube.com/watch?v=x', durationMS = 200_400) => { const s = songOf({ title, author, url, durationMS }); return [s.artist, s.title, s.seconds]; };
    assert.deepEqual(of('Harbour Lights - Night Drive (Official Video) [4K]', 'HarbourLightsVEVO'), ['Harbour Lights', 'Night Drive', 200]);
    assert.deepEqual(of('Night Drive', 'Harbour Lights - Topic'), ['Harbour Lights', 'Night Drive', 200]);
    assert.deepEqual(of('Night Drive (feat. Kim) - 2009 Remaster', 'Harbour Lights', 'https://open.spotify.com/track/x'), ['Harbour Lights', 'Night Drive', 200]);
    assert.deepEqual(of('Night \\*Drive\\*', 'Harbour Lights'), ['Harbour Lights', 'Night *Drive*', 200], 'without the player\'s escaping');
    assert.deepEqual(of('(Interlude)', 'Harbour Lights', 'https://open.spotify.com/track/x', 0), ['Harbour Lights', '(Interlude)', 0]);
    const start = Date.now();
    songOf({ title: `${'a - live '.repeat(20_000)}`, author: 'b'.repeat(100_000), url: 'https://open.spotify.com/track/x' });
    assert.ok(Date.now() - start < 200, 'a title of any length costs nothing');
});

test('lines with their times: in order, repeated lines, word times and the offset', () => {
    const lines = parseSynced(SYNCED);
    assert.deepEqual(lines.map((l) => [l.at, l.text]), [[12_000, 'Lanterns lean over the water'], [16_500, 'Counting the boats'], [21_000, ''], [25_100, 'Carry me over the hollow'], [65_100, 'Carry me over the hollow']]);
    assert.deepEqual([0, 12_000, 16_499, 24_000, 999_999].map((ms) => lineAt(lines, ms)), [-1, 0, 0, 2, 4]);
    assert.equal(lineAt([], 5), -1);
    assert.deepEqual(parseSynced('[offset:+500]\n[00:10.00]<00:10.00>Ca<00:10.40>rry [me]'), [{ at: 9_500, text: 'Carry [me]' }]);
    assert.deepEqual(parseSynced('no times here\n[Chorus] not a time'), []);
    assert.deepEqual(parseSynced(null), []);
});

test('the migration can run twice, and its rows are swept after 30 days', async () => {
    const said = [];
    const db = { query: async (q, p) => { said.push([q.replace(/\s+/g, ' ').trim(), p]); return [[]]; } };
    await up(db); await up(db);
    assert.match(said[0][0], /^CREATE TABLE IF NOT EXISTS song_lyrics/);
    assert.doesNotMatch(said[0][0], /user_id/);
    assert.deepEqual(said[1][1].slice(0, 3), ['song_lyrics', 'fetched_at', 30]);
    await down(db);
    assert.match(said.at(-1)[0], /DROP TABLE IF EXISTS song_lyrics/);
});
