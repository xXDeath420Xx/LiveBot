import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

/*
 * A server's own songs for the music quiz (GAME-69) on the LFG & Music Quiz page: the list, the box that adds, the button that
 * removes. No database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { loadManageSection } = await import('../dashboard/services/manage-sections.js');
const { registerQuizSongRoutes } = await import('../dashboard/routes/quiz-songs.js');
const { FEATURE_SPECS } = await import('../core/feature-config-spec.js');
const { createViewEngine } = await import('../dashboard/services/view-engine.js');

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', OTHER = '100000000000000002';
let rows, away;
const real = { execute: pool.execute, query: pool.query };
test.after(() => { Object.assign(pool, real); });
pool.execute = pool.query = async (sql, p = []) => {
    if (!/music_quiz_songs/.test(sql)) return [[]];
    if (away) throw new Error('database away');
    if (/^SELECT/.test(sql)) return [rows.filter((r) => r.guild_id === p[0]).sort((a, b) => b.id - a.id)];
    if (/^INSERT/.test(sql)) { rows.push({ id: rows.length + 1, guild_id: p[0], artist: p[1], title: p[2], hints: p[3] }); return [{ insertId: rows.length }]; }
    rows = rows.filter((r) => !(r.id === p[0] && r.guild_id === p[1]));
    return [{ affectedRows: 1 }];
};
test.beforeEach(() => { away = false; recorded.length = 0; rows = [{ id: 1, guild_id: G, artist: 'Queen', title: 'Bohemian Rhapsody', hints: null }, { id: 2, guild_id: OTHER, artist: 'Theirs', title: 'Not ours', hints: '["x"]' }]; });

const app = express();
app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
app.engine('ejs', createViewEngine({ viewsDir: path.join(ROOT, 'dashboard/views'), publicDir: path.join(ROOT, 'dashboard/public') }).engine);
app.use(express.urlencoded({ extended: true }));
const recorded = [];
const guild = { id: G, name: 'A server', memberCount: 50, channels: { cache: new Map() }, roles: { cache: new Map() } };
app.get('/page/:feature', async (req, res) => res.render('partials/manage/feature-config', { guild, channels: [], roles: [], featureKey: req.params.feature, featureConfigSpecs: FEATURE_SPECS, ...await loadManageSection(req.params.feature, G, guild) }));
registerQuizSongRoutes(app, { checkAuth: (req, res, next) => { req.user = { id: '200000000000000001', username: 'maple' }; next(); }, checkGuildAdmin: (req, res, next) => next(), record: async (row) => { recorded.push(row); } });
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

async function section(feature = 'arcade') {
    const page = await (await fetch(`${base}/page/${feature}`)).text();
    const at = page.indexOf('<section class="cf-section" id="quiz-songs"');
    const html = at < 0 ? '' : page.slice(at, page.indexOf('<div id="fc-commands">'));
    return { html, text: html.replace(/<script>[^]*<\/script>/, '').replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
}
const post = async (what, body) => { const r = await fetch(`${base}/manage/${G}/quiz-songs/${what}`, { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }); return { status: r.status, ...await r.json() }; };

test('the page: the own songs of this server, a named box to add some, and every button says what it does', async () => {
    rows.push({ id: 3, guild_id: G, artist: 'ABBA', title: '<b>Waterloo</b>', hints: '["Eurovision","1974"]' });
    const { html, text } = await section();
    assert.match(text, /Your songs for the music quiz 2 Your songs come first; the built-in ones fill up the rest\./);
    assert.match(text, /&lt;b&gt;Waterloo&lt;\/b&gt; ABBA Eurovision, 1974 Remove Bohemian Rhapsody Queen Artist and first letter Remove Add songs One per line, as Artist - Title\./);
    assert.doesNotMatch(text, /Not ours|undefined|null|\[object/);
    assert.match(html, /<label[^>]* for="qs-new"/);
    assert.match(html, /<button[^>]* aria-label="Remove Bohemian Rhapsody">Remove<\/button>/);
    assert.ok(!html.includes('id="qs-search"'), 'no search for two songs');
    rows.push(...Array.from({ length: 20 }, (_, i) => ({ id: 10 + i, guild_id: G, artist: 'Band', title: `Song ${i}`, hints: null })));
    assert.ok((await section()).html.includes('id="qs-search"'));
});

test('no songs yet, a list that cannot be read, and other pages', async () => {
    rows = [];
    assert.match((await section()).text, /None yet, so the quiz has its built-in songs\./);
    away = true;
    assert.match((await section()).text, /could not be read just now/);
    assert.equal((await section('fun')).html, '');
});

test('adding: how many, what was there already, what was not understood', async () => {
    assert.deepEqual(await post('add', { songs: 'ABBA - Waterloo | Eurovision\nqueen - bohemian rhapsody\nno idea' }), { status: 200, success: true, message: 'Added 1 song. 1 song on the list already. Not understood: "no idea".' });
    assert.deepEqual(rows.at(-1), { id: 3, guild_id: G, artist: 'ABBA', title: 'Waterloo', hints: '["Eurovision"]' });
    assert.deepEqual(recorded.map((r) => [r.page, r.summary]), [['arcade', 'Added 1 song to the music quiz']]);
    assert.deepEqual(await post('add', { songs: 'Queen - Bohemian Rhapsody' }), { status: 200, success: true, message: '1 song on the list already.' });
    assert.equal(recorded.length, 1, 'nothing changed, nothing recorded');
    assert.match((await post('add', { songs: 'a\nb\nc\nd' })).error, /^Write each song as Artist - Title, for example Queen - Bohemian Rhapsody\. Not understood: "a", "b", "c" and 1 more\.$/);
    assert.equal((await post('add', {})).error, 'Write at least one song.');
    away = true;
    assert.deepEqual(await post('add', { songs: 'A - B' }), { status: 400, success: false, error: 'That could not be saved. Try again in a moment.' });
});

test('removing: only a song of this server', async () => {
    assert.match((await post('delete', { songId: '2' })).error, /not on the list any more/);
    assert.match((await post('delete', {})).error, /not on the list any more/);
    assert.equal(rows.length, 2);
    assert.deepEqual(await post('delete', { songId: '1' }), { status: 200, success: true, message: 'Removed "Bohemian Rhapsody".' });
    assert.deepEqual([rows.map((r) => r.id), recorded.at(-1).summary], [[2], 'Removed "Bohemian Rhapsody" by Queen from the music quiz']);
    const plain = await fetch(`${base}/manage/${G}/quiz-songs/add`, { method: 'POST', body: new URLSearchParams({ songs: 'A - B' }), redirect: 'manual' });
    assert.equal(plain.headers.get('location'), `/manage/${G}?page=arcade&success=Added%201%20song.`, 'without scripts it goes back to the page');
});
