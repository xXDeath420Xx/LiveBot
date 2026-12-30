import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * The songs of the music quiz (GAME-69): the built-in list, what counts as an answer, the lines a server types on its page,
 * and which songs a quiz gets. No database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const { BUILT_IN_SONGS, MAX_ROUNDS, createQuizSongs, parseSongs, hintsFor, isCorrectAnswer, normalizeAnswer } = await import('../core/music-quiz-songs.js');

const G = '100000000000000001';
function fakeDb() {
    const rows = [];
    return { rows, execute: async (sql, p) => {
        if (/^SELECT/.test(sql)) return [rows.filter((r) => r.guild_id === p[0]).sort((a, b) => b.id - a.id)];
        if (/^INSERT/.test(sql)) { rows.push({ id: rows.length + 1, guild_id: p[0], artist: p[1], title: p[2], hints: p[3] }); return [{ insertId: rows.length }]; }
        if (/^DELETE/.test(sql)) { const i = rows.findIndex((r) => r.id === p[0] && r.guild_id === p[1]); if (i >= 0) rows.splice(i, 1); return [{ affectedRows: i >= 0 ? 1 : 0 }]; }
        throw new Error(sql);
    } };
}

test('the built-in songs: many, each once, three hints, and no hint gives the title away', () => {
    assert.ok(BUILT_IN_SONGS.length >= 7 * MAX_ROUNDS, `${BUILT_IN_SONGS.length} songs`);
    assert.equal(new Set(BUILT_IN_SONGS.map((s) => normalizeAnswer(s.song))).size, BUILT_IN_SONGS.length);
    for (const s of BUILT_IN_SONGS) {
        assert.equal(s.hints.length, 3, s.song);
        for (const h of s.hints) assert.ok(!isCorrectAnswer(h, s.song) && !h.includes('|'), `${s.song}: ${h}`);
        assert.ok(isCorrectAnswer(s.song, s.song), s.song);
    }
});

test('what counts as the answer', () => {
    for (const [said, title] of [
        ['livin on a prayer', "Livin' on a Prayer"], ['Living on a prayer!!', "Livin' on a Prayer"], ["don't stop believing", "Don't Stop Believin'"], ['rollin in the deep', 'Rolling in the Deep'],
        ['single ladies', 'Single Ladies (Put a Ring on It)'], ['single ladies put a ring on it', 'Single Ladies (Put a Ring on It)'], ['satisfaction', "(I Can't Get No) Satisfaction"], ['wonderwall', 'Wonderwall - Remastered'],
        ['Группа крови', 'Группа крови'], ['夜に駆ける', '夜に駆ける'], ['deja vu', 'Déjà Vu'],
    ]) assert.ok(isCorrectAnswer(said, title), `${said} for ${title}`);
    for (const [said, title] of [['ladies', 'Single Ladies (Put a Ring on It)'], ['группа', 'Группа крови'], ['no idea', 'Happy'], ['...', 'Happy'], ['', 'Happy']]) assert.ok(!isCorrectAnswer(said, title), `${said} for ${title}`);
});

test('the lines of the page: one song each, hints after a |, and what is not a song is given back', () => {
    const { songs, unread } = parseSongs('Queen - Bohemian Rhapsody\r\n  ABBA –  Dancing Queen | Swedish group |  | 1976 | a | b\n\nJay-Z - 99 Problems\njust a title\n - No artist\nBand - !!!\nA - ' + 'x'.repeat(201));
    assert.deepEqual(songs, [
        { artist: 'Queen', song: 'Bohemian Rhapsody', hints: [] },
        { artist: 'ABBA', song: 'Dancing Queen', hints: ['Swedish group', '1976', 'a'] },
        { artist: 'Jay-Z', song: '99 Problems', hints: [] },
    ]);
    assert.deepEqual(unread.map((l) => l.slice(0, 12)), ['just a title', '- No artist', 'Band - !!!', `A - ${'x'.repeat(8)}`]);
    assert.ok(JSON.stringify(parseSongs(`A - B | ${'"'.repeat(900)} | ${'"'.repeat(900)} | ${'"'.repeat(900)}`).songs[0].hints).length <= 1000, 'fits its column');
    assert.deepEqual(parseSongs(undefined), { songs: [], unread: [] });
});

test('a song without hints gets two that do not say the title', () => {
    assert.deepEqual(hintsFor({ artist: 'Queen', song: '(You\'re My) Best Friend', hints: [] }), ['By Queen', '4 words, the first letter is Y']);
    assert.deepEqual(hintsFor({ artist: 'PSY', song: 'gentleman' }), ['By PSY', 'One word, the first letter is G']);
    assert.deepEqual(hintsFor({ artist: 'X', song: 'Y', hints: ['own'] }), ['own']);
});

test('adding and removing: nothing twice, and only in the own server', async () => {
    const db = fakeDb(), songs = createQuizSongs({ db });
    assert.deepEqual(await songs.add(G, parseSongs('Queen - Bohemian Rhapsody\nqueen - BOHEMIAN rhapsody!\nABBA - Waterloo | Eurovision').songs), { added: 2, known: 1 });
    assert.deepEqual(await songs.add(G, parseSongs('ABBA - Waterloo').songs), { added: 0, known: 1 });
    assert.deepEqual((await songs.own(G)).map((s) => [s.song, s.hints]), [['Waterloo', ['Eurovision']], ['Bohemian Rhapsody', []]]);
    assert.equal(await songs.remove('100000000000000002', 1), null);
    assert.equal(db.rows.length, 2);
    assert.equal((await songs.remove(G, '1')).song, 'Bohemian Rhapsody');
    assert.equal(await songs.remove(G, 'x'), null);
});

test('a quiz: the server\'s own songs first, no song twice, and other built-in ones than last time', async () => {
    const songs = createQuizSongs({ db: fakeDb() });
    await songs.add(G, parseSongs('Queen - Bohemian Rhapsody\nABBA - Waterloo\nA Band - Our Song').songs);
    const seen = [];
    for (let quiz = 0; quiz < 3; quiz++) {
        const picked = await songs.pick({ guildId: G, count: 10 });
        const titles = picked.map((s) => s.song);
        assert.equal(new Set(titles).size, 10);
        for (const own of ['Bohemian Rhapsody', 'Waterloo', 'Our Song']) assert.ok(titles.includes(own), own);
        seen.push(titles.filter((t) => !['Bohemian Rhapsody', 'Waterloo', 'Our Song'].includes(t)));
    }
    assert.equal(new Set(seen.flat()).size, 21, 'three quizzes in a row without the same built-in song');
    const noTable = createQuizSongs({ db: { execute: async () => { throw new Error("Table 'music_quiz_songs' doesn't exist"); } } });
    assert.equal((await noTable.pick({ guildId: G, count: 5 })).length, 5, 'before the migration: the built-in songs');
});
