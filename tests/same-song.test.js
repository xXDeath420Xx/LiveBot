import test from 'node:test';
import assert from 'node:assert/strict';
import { sameSong, songKey, filterDuplicates } from '../core/same-song.js';

/* Which songs count as "already in the queue" (core/same-song.js). */
const song = (title, author = 'Harbour Lights', durationMS = 180_000, url = `https://www.youtube.com/watch?v=${encodeURIComponent(title + author + durationMS)}`) => ({ title, author, durationMS, url });

test('the same link is the same song, wherever it was found', () => {
    const a = song('Tide', undefined, undefined, 'https://www.youtube.com/watch?v=abc');
    assert.ok(sameSong(a, song('Something else', 'Nobody', 5000, 'https://www.youtube.com/watch?v=abc&si=xyz&list=RDabc&index=2&start_radio=1')));
    assert.ok(!sameSong({ title: '', author: '' }, { title: '', author: '' }), 'two without anything are not the same');
});

test('another upload of the same recording is the same song', () => {
    for (const title of ['Tide (Official Video)', 'Tide [HD]', 'Tide (feat. Marlow)', 'TIDE (Remastered 2011)', 'Tide (Official Music Video) [4K]', 'Tide - (Lyrics)', 'Tide feat. Marlow']) assert.ok(sameSong(song(title), song('Tide')), title);
    assert.ok(sameSong(song('Tide', 'Harbour Lights - Topic'), song('Tide', 'Harbour Lights')));
});

test('another recording is another song', () => {
    for (const title of ['Tide (Live)', 'Tide (Official Live Video)', 'Tide [1 HOUR]', 'Tide (Marlow Remix)', 'Tide (Acoustic)', 'Tide (Sped Up)', 'Tide, Pt. 2']) assert.ok(!sameSong(song(title), song('Tide')), title);
    assert.ok(!sameSong(song('Tide', undefined, 3_750_000), song('Tide', undefined, 131_000)), 'an hour of it');
    assert.ok(sameSong(song('Tide', undefined, 190_000), song('Tide', undefined, 0)), 'no length known: the title decides');
});

test('letters of every script count', () => {
    const by = 'Ayase / YOASOBI';
    assert.ok(!sameSong(song('YOASOBI「アイドル」 Official Music Video', by), song('YOASOBI「夜に駆ける」 Official Music Video', by)));
    assert.ok(sameSong(song('Кино - Группа крови (Official Video)', 'Кино'), song('Кино - Группа крови', 'Кино')));
    assert.notEqual(songKey('夜に駆ける'), '');
});

test('covers by others are welcome, as many as somebody likes', () => {
    const queue = ['One', 'Two', 'Three', 'Four'].map((who) => song('Tide', who));
    assert.equal(filterDuplicates([song('Tide', 'Five')], queue).accepted.length, 1);
});

test('a playlist keeps one of each, and says what the others are the same as', () => {
    const a = song('Tide'), b = song('Gull'), again = song('Tide (Official Video)');
    const { accepted, rejected } = filterDuplicates([a, b, again], [song('Mast')]);
    assert.deepEqual(accepted, [a, b]);
    assert.deepEqual(rejected, [{ track: again, of: a }]);
});
