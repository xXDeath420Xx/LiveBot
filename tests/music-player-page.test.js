/*
 * The web player's page (dashboard/routes/music-player.js, views/music-player.ejs, /js/music-player.js): the answers of the
 * routes, and the page's own script in a stand-in browser. The bot's process, the database and Discord are fakes.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { parseHTML } from 'linkedom';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { dialogStandIn } from './fixtures/dialog.js';

const pool = (await import('../utils/db.js')).default;
const { createMusicPlayerRouter, playersOf, askedFor } = await import('../dashboard/routes/music-player.js');
const { musicHandler, tellMusicPages, socketIsMember } = await import('../dashboard/socket/handlers/music.js');
const { noteWatching, musicChanged, SETTLE_MS } = await import('../core/music-live.js');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUILD = '200000000000000001', ME = '100000000000000001';

const song = (n, by = 'Kim') => ({ id: `t${n}`, title: `Song ${n}`, author: `Artist ${n}`, url: `https://www.youtube.com/watch?v=${n}`, thumbnail: null, seconds: 180, by });
const stateWith = (more = {}) => ({
    server: 'Test <b>server</b>', channel: 'Lounge', at: 0, volume: 80, loop: 'off', vote: null, you: { inVoice: true, add: null, control: null, skip: 'now' },
    now: { ...song(1, 'Robin'), position: 61_000, paused: false }, queue: [song(2), song(3), song(4)], total: 3, history: [song(9)], ...more,
});

let rows;
pool.execute = async (q, p) => {
    if (/FROM music_play_log/.test(q)) return [[{ last: 9, title: 'A \\*star\\*', author: 'B', url: 'https://www.youtube.com/watch?v=8', seconds: 61 }]];
    if (/^INSERT/.test(q)) { rows.push({ playlist_id: rows.length + 1, user_id: p[1], name: p[2], songs: p[3] }); return [{ insertId: rows.length }]; }
    if (/^UPDATE user_playlists SET songs/.test(q)) { rows.find((r) => r.playlist_id === p[1]).songs = p[0]; return [{ affectedRows: 1 }]; }
    if (/^UPDATE user_playlists SET name/.test(q)) { rows.find((r) => r.playlist_id === p[1]).name = p[0]; return [{ affectedRows: 1 }]; }
    if (/^DELETE/.test(q)) { rows = rows.filter((r) => r.playlist_id !== p[2]); return [{ affectedRows: 1 }]; }
    if (/FROM user_playlists/.test(q)) return [rows.filter((r) => r.user_id === p[1] && (p[2] === undefined || r.playlist_id === p[2]))];
    return [[]];
};
test.beforeEach(() => { rows = []; });

async function site({ answer = async () => stateWith() } = {}) {
    const asked = [];
    const app = express();
    app.engine('ejs', createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), publicDir: path.join(root, 'dashboard/public') }).engine);
    app.set('view engine', 'ejs'); app.set('views', path.join(root, 'dashboard/views'));
    app.use(express.json(), (req, _res, next) => { const on = req.headers['x-user'] !== 'none'; req.user = on ? { id: ME, username: 'robin', guilds: [{ id: GUILD, permissions: req.headers['x-perms'] ?? '0' }] } : null; req.isAuthenticated = () => on; next(); });
    app.use(createMusicPlayerRouter({ ask: async (method, args) => { asked.push([method, args]); return answer(method, args); } }));
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, url, body, headers = {}) => { const r = await fetch(base + url, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* a page */ } return { status: r.status, text, json, location: r.headers.get('location'), cache: r.headers.get('cache-control') }; };
    return { asked, call, close: () => server.close() };
}

test('the page: what plays is in it, names are text, and only people who manage the server get the way to the setting', async (t) => {
    const s = await site(); t.after(s.close);
    const page = await s.call('GET', `/player/${GUILD}`);
    assert.equal(page.status, 200);
    assert.equal(page.cache, 'no-store');
    assert.deepEqual(s.asked[0], ['state', { guildId: GUILD, userId: ME }]);
    assert.match(page.text, /Music in Test &lt;b&gt;server&lt;\/b&gt;/);
    assert.ok(!page.text.includes('<b>server</b>'), 'also not in the data for the script');
    assert.doesNotMatch(page.text, /undefined|\[object Object\]/);
    assert.ok(!page.text.includes('?page=music'));
    assert.match((await s.call('GET', `/player/${GUILD}`, null, { 'x-perms': '32' })).text, new RegExp(`/manage/${GUILD}\\?page=music`));
    const { document } = parseHTML(page.text);
    for (const field of document.querySelectorAll('main input, main select')) assert.ok(document.querySelector(`label[for="${field.id}"]`), `${field.id} has a label`);
    assert.equal((await s.call('GET', `/player/${GUILD}`, null, { 'x-user': 'none' })).location, `/auth/discord?returnTo=${encodeURIComponent(`/player/${GUILD}`)}`);
    assert.equal((await s.call('GET', '/player/x')).status, 404);
});

test('nothing to see: each reason in words, and a page that tries again only when that helps', async (t) => {
    let why;
    const s = await site({ answer: async () => { if (why === 'throws') throw new Error('restarting'); return { closed: why }; } }); t.after(s.close);
    for (const [reason, status, text, retry] of [['member', 403, /for members of the server/, false], ['off', 403, /not switched on/, false], ['gone', 404, /not in this server/, false], ['starting', 503, /still starting/, true], ['throws', 503, /restarting/, true]]) {
        why = reason;
        const page = await s.call('GET', `/player/${GUILD}`);
        assert.equal(page.status, status, reason);
        assert.match(page.text, text);
        assert.equal(page.text.includes('data-retry'), retry, reason);
        const api = await s.call('GET', `/api/player/${GUILD}/state`);
        assert.equal(api.status, status);
        assert.match(api.json.error, text);
        assert.equal((await s.call('GET', `/api/player/${GUILD}/mine`)).status, status, 'playlists too');
    }
    assert.equal((await s.call('GET', `/api/player/${GUILD}/state`, null, { 'x-user': 'none' })).status, 401);
});

test('a button is passed on with the member from the sign-in, not from the request', async (t) => {
    const s = await site({ answer: async (method) => (method === 'do' ? { refused: 'You need the @DJ role.', state: stateWith() } : stateWith()) }); t.after(s.close);
    const r = await s.call('POST', `/api/player/${GUILD}/do`, { action: 'move', id: 't2', to: 1, userId: '1', guildId: '2', songs: 300 });
    assert.deepEqual([r.status, r.json.ok, r.json.message, r.json.state.total], [200, false, 'You need the @DJ role.', 3]);
    const [method, args] = s.asked[0];
    assert.equal(method, 'do');
    assert.deepEqual({ userId: args.userId, guildId: args.guildId, action: args.action, id: args.id, to: args.to, songs: args.songs }, { userId: ME, guildId: GUILD, action: 'move', id: 't2', to: 1, songs: 300 });
});

test('playlists over the page: made, filled from a link, renamed, read, emptied and deleted', async (t) => {
    const s = await site({ answer: async (method, { query }) => (method === 'search' ? { songs: query.includes('list') ? [song(5), song(6)] : [], from: 'link' } : stateWith()) }); t.after(s.close);
    const api = `/api/player/${GUILD}`;
    assert.deepEqual((await s.call('POST', `${api}/playlists`, { name: 'Evening' })).json, { playlist: { id: 1, name: 'Evening', count: 0 } });
    assert.match((await s.call('POST', `${api}/playlists`, { name: ' ' })).json.error, /Give the playlist a name/);
    const filled = await s.call('POST', `${api}/playlists/1/songs`, { link: 'https://www.youtube.com/playlist?list=x' });
    assert.deepEqual([filled.json.message, filled.json.playlist.count], ['Saved to Evening: 2 songs.', 2]);
    assert.match((await s.call('POST', `${api}/playlists/1/songs`, { link: 'https://example.com/nothing' })).json.error, /Nothing was found/);
    assert.match((await s.call('POST', `${api}/playlists/1/songs`, { link: 'some song' })).json.error, /Paste a link/);
    assert.equal((await s.call('POST', `${api}/playlists/1/songs`, { song: { title: 'One', url: 'https://www.youtube.com/watch?v=1' } })).json.message, 'Saved to Evening: One.');
    assert.equal((await s.call('POST', `${api}/playlists/1`, { name: 'Night' })).json.playlist.name, 'Night');
    assert.deepEqual((await s.call('GET', `${api}/playlists/1`)).json.playlist.songs.map((x) => x.title), ['Song 5', 'Song 6', 'One']);
    assert.equal((await s.call('DELETE', `${api}/playlists/1/songs/0?url=${encodeURIComponent('https://www.youtube.com/watch?v=5')}`)).json.message, 'Removed Song 5.');
    assert.equal((await s.call('DELETE', `${api}/playlists/1/songs/0?url=${encodeURIComponent('https://www.youtube.com/watch?v=5')}`)).status, 400, 'pressed twice: the next song stays');
    assert.equal((await s.call('GET', `${api}/playlists/x`)).status, 400);
    const mine = (await s.call('GET', `${api}/mine`)).json;
    assert.deepEqual([mine.playlists, mine.asked[0].title], [[{ id: 1, name: 'Night', count: 2 }], 'A *star*']);
    assert.equal((await s.call('DELETE', `${api}/playlists/1`)).json.gone, true);
    assert.ok((await askedFor(GUILD, ME))[0].url);
});

test('the start page lists servers the person is in, with the player on and the bot there', async () => {
    const seen = [];
    const db = { query: async (_q, p) => { seen.push(p); return [[{ guild_id: '200000000000000002', enabled: 1, web_player: 1 }, { guild_id: '200000000000000001', enabled: 1, web_player: 1 }, { guild_id: '200000000000000003', enabled: 0, web_player: 1 }, { guild_id: '200000000000000004', enabled: 1, web_player: 1 }]]; } };
    const botManager = { getClientForGuild: (id) => ({ guilds: { cache: new Map(id === '200000000000000004' ? [] : [[id, {}]]) } }) };
    const guilds = [1, 2, 3, 4].map((n) => ({ id: `20000000000000000${n}`, name: ['', 'Zebra', 'apple', 'Off', 'Gone'][n], icon: null }));
    assert.deepEqual((await playersOf({ guilds }, { db, botManager })).map((g) => g.name), ['apple', 'Zebra']);
    assert.deepEqual(seen[0][0].length, 4);
    assert.deepEqual(await playersOf({ guilds: [] }, { db, botManager }), []);
    assert.deepEqual(await playersOf(null, { db, botManager }), []);
});

test('the live room: members only, and every page in it is told that something changed', async () => {
    const guild = { members: { fetch: async (id) => { if (id !== ME) throw new Error('Unknown Member'); return { id }; } } };
    const options = { resolveGuild: (id) => (id === GUILD ? guild : null) };
    assert.equal(await socketIsMember({ id: ME }, GUILD, options), true);
    for (const [user, id] of [[{ id: '100000000000000009' }, GUILD], [{ id: ME, kind: 'guest' }, GUILD], [null, GUILD], [{ id: ME }, '200000000000000009'], [{ id: ME }, { x: 1 }]]) assert.equal(await socketIsMember(user, id, options), false);
    const joined = [], emitted = [], on = {};
    musicHandler(null, { user: { id: ME }, on: (e, fn) => { on[e] = fn; }, join: (r) => joined.push(r) }, options);
    await on['music:join'](GUILD);
    await on['music:join'](GUILD);
    await on['music:join']('200000000000000009');
    assert.deepEqual(joined, [`music:${GUILD}`]);
    const stop = tellMusicPages({ to: (room) => ({ emit: (...a) => emitted.push([room, ...a]) }) });
    noteWatching(GUILD);
    musicChanged(GUILD);
    await new Promise((r) => setTimeout(r, SETTLE_MS + 40));
    stop();
    assert.deepEqual(emitted, [[`music:${GUILD}`, 'music:changed']]);
});

/* ---- the script, in a stand-in browser */
const script = fs.readFileSync(path.join(root, 'dashboard/public/js/music-player.js'), 'utf8');
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };
async function browser(first, answers = {}, { phone = false } = {}) {
    const s = await site({ answer: async () => first });
    const html = (await s.call('GET', `/player/${GUILD}`)).text;
    s.close();
    const { window, document } = parseHTML(html);
    const calls = [];
    let current = first;
    const fetch = async (url, o = {}) => {
        const where = url.replace(`/api/player/${GUILD}`, ''), body = o.body ? JSON.parse(o.body) : null;
        calls.push([o.method, where, body]);
        const key = Object.keys(answers).find((k) => where.startsWith(k));
        const d = key ? await answers[key](body, where) : where.startsWith('/state') ? { state: current } : where === '/do' ? { ok: true, message: null, state: current } : where === '/mine' ? { playlists: [{ id: 1, name: 'Evening', count: 2 }], asked: [] } : {};
        return { ok: !d.error, status: d.error ? 400 : 200, json: async () => d };
    };
    const ear = {}, sent = [];
    const context = vm.createContext({ window, document, fetch, console, JSON, Object, Array, Math, Number, String, Date, encodeURIComponent, setTimeout: (fn, ms) => { if (ms < 1_000) fn(); return 0; }, clearTimeout: () => {}, setInterval: () => 0, CFDialog: dialogStandIn({ text: 'Night' }), location: { reload() {} } });
    window.io = () => ({ on: (e, fn) => { ear[e] = fn; }, emit: (...a) => sent.push(a) });
    window.matchMedia = () => ({ matches: phone });
    Object.defineProperty(document.getElementById('mp-loop'), 'value', { value: '', writable: true });   // linkedom's is read-only
    vm.runInContext(script, context);
    await settle();
    const $ = (id) => document.getElementById(id);
    const press = async (el) => { el.dispatchEvent(new window.Event('click', { bubbles: true })); await settle(); };
    const submit = async (id) => { $(id).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); await settle(); };
    return { window, document, $, calls, press, submit, ear, sent, set: (n) => { current = n; }, act: (name) => document.querySelector(`[data-act="${name}"]`), done: () => calls.filter((c) => c[1] === '/do').map((c) => c[2]) };
}

test('the script draws the state: text never becomes HTML, and the buttons say what they do', async () => {
    const b = await browser(stateWith({ now: { ...song(1, 'Robin'), title: '<img src=x onerror=alert(1)>', position: 61_000, paused: false } }));
    assert.equal(b.$('mp-name').querySelector('img'), null);
    assert.equal(b.$('mp-name').textContent, '<img src=x onerror=alert(1)>');
    assert.equal(b.$('mp-by').textContent, 'Artist 1, asked for by Robin');
    assert.match(b.$('mp-time').textContent, /^1:0\d of 3:00$/);
    assert.equal(b.$('mp-waiting').textContent, '3 songs, 9:00');
    const rows = [...b.document.querySelectorAll('#mp-queue li')];
    assert.deepEqual(rows.map((r) => r.dataset.id), ['t2', 't3', 't4']);
    assert.equal(rows[0].querySelector('[data-act="up"]').hasAttribute('disabled'), true);
    for (const button of b.document.querySelectorAll('main button')) assert.ok((button.getAttribute('aria-label') || button.textContent).trim(), 'every button has a name');
    assert.doesNotMatch(b.$('mp').textContent, /undefined|NaN|null/);
    assert.deepEqual(b.sent, [], 'joins the room when the socket is up');
    b.ear.connect();
    assert.deepEqual(b.sent, [['music:join', GUILD]]);
});

test('the script sends what was pressed: pause, skip that song, move, remove, clear', async () => {
    const b = await browser(stateWith());
    await b.press(b.act('pause'));
    await b.press(b.act('skip'));
    const row = b.document.querySelectorAll('#mp-queue li')[1];
    await b.press(row.querySelector('[data-act="up"]'));
    await b.press(b.document.querySelectorAll('#mp-queue li')[1].querySelector('[data-act="remove"]'));
    await b.press(b.act('clear'));
    assert.deepEqual(b.done().map(({ songs, ...rest }) => rest), [{ action: 'pause', paused: true }, { action: 'skip', id: 't1' }, { action: 'move', id: 't3', to: 0 }, { action: 'remove', id: 't3' }, { action: 'clear' }]);
});

test('dragging a song puts it where it was let go', async () => {
    const b = await browser(stateWith());
    const [first, second, third] = b.document.querySelectorAll('#mp-queue li');
    for (const r of [first, second, third]) r.getBoundingClientRect = () => ({ top: 0, height: 40 });
    const at = (type, row, clientY) => { const e = new b.window.Event(type, { bubbles: true, cancelable: true }); e.clientY = clientY; row.dispatchEvent(e); };
    at('dragstart', first, 5);
    b.set(stateWith({ queue: [song(3), song(4)], total: 2 }));
    b.ear['music:changed'](); await settle();
    assert.equal(b.document.querySelectorAll('#mp-queue li').length, 3, 'the list does not change under the hand');
    at('dragover', third, 30); at('drop', third, 30);
    await settle();
    assert.deepEqual(b.done()[0], { action: 'move', songs: 100, id: 't2', to: 2 }, 'behind the last of the others');
});

test('a list is not drawn again while a button in it is being pressed, but as soon as it is let go', async () => {
    const b = await browser(stateWith());
    const pointer = async (type, button, on) => { const e = new b.window.Event(type, { bubbles: true }); e.button = button; on.dispatchEvent(e); await settle(); };
    const shown = () => [...b.document.querySelectorAll('#mp-queue li')].map((r) => r.dataset.id);
    const row = b.document.querySelector('#mp-queue li');
    await pointer('pointerdown', 0, row.querySelector('[data-act="down"]'));
    b.set(stateWith({ queue: [song(4)], total: 1 }));
    b.ear['music:changed'](); await settle();
    assert.deepEqual(shown(), ['t2', 't3', 't4']);
    assert.equal(b.document.querySelector('#mp-queue li'), row);
    await pointer('pointerup', 0, b.window);
    assert.deepEqual(shown(), ['t4']);
    // the right button opens a menu, and nobody says when that is over
    await pointer('pointerdown', 2, b.document.querySelector('#mp-queue li'));
    b.set(stateWith({ queue: [song(3)], total: 1 }));
    b.ear['music:changed'](); await settle();
    assert.deepEqual(shown(), ['t3']);
});

test('on a phone the queue starts short, because the form to add a song comes below it', async () => {
    const long = stateWith({ queue: Array.from({ length: 30 }, (_, i) => song(i + 2)), total: 30 });
    const b = await browser(long, {}, { phone: true });
    assert.equal(b.document.querySelectorAll('#mp-queue li').length, 5);
    assert.equal(b.$('mp-waiting').textContent, '30 songs, the first 5 are shown');
    assert.equal(b.$('mp-more').hidden, false);
    await b.press(b.act('more'));
    assert.equal(b.document.querySelectorAll('#mp-queue li').length, 30);
    assert.ok(b.calls.some((c) => c[1] === '/state?songs=205'));
    assert.equal(b.$('mp-more').hidden, true);
    assert.equal((await browser(long)).document.querySelectorAll('#mp-queue li').length, 30, 'with more room all of it');
});

test('without the right to it: the reason, no arrows, and a vote instead of a skip', async () => {
    const no = 'You need the @DJ role to control music here.';
    const b = await browser(stateWith({ you: { inVoice: true, add: no, control: no, skip: 'vote' }, vote: { votes: 1, needed: 2, voted: false, endsAt: 0 } }));
    assert.equal(b.$('mp-why').textContent, no);
    assert.equal(b.act('skip').textContent, 'Vote to skip (1 of 2)');
    assert.equal(b.act('pause').hasAttribute('disabled') || b.act('pause').disabled === true, true);
    assert.equal(b.document.querySelector('#mp-queue [data-act="up"]'), null);
    assert.ok(b.document.querySelector('#mp-queue [data-act="save"]'), 'saving to one\'s own playlist is always possible');
    b.set(stateWith({ you: { inVoice: true, add: no, control: no, skip: 'vote' }, vote: { votes: 1, needed: 2, voted: true, endsAt: 0 } }));
    b.ear['music:changed'](); await settle();
    assert.equal(b.act('skip').disabled, true, 'one vote each');
});

test('adding: "Looking up" at once, then the bot\'s answer; results can be added or saved to a new playlist', async () => {
    let let_go;
    const b = await browser(stateWith(), {
        '/do': (body) => new Promise((ok) => { let_go = () => ok({ ok: true, message: `Added ${body.query}`, state: stateWith() }); }),
        '/search': () => ({ songs: [song(7)], from: 'spotify' }),
        '/playlists/3/songs': () => ({ message: 'Saved to Night: Song 7.', playlist: { id: 3 } }),
        '/playlists': () => ({ playlist: { id: 3, name: 'Night', count: 0 } }),
    });
    b.$('mp-query').value = 'night drive';
    await b.submit('mp-add');
    assert.equal(b.$('mp-add-status').textContent, 'Looking up night drive...');
    let_go(); await settle();
    assert.equal(b.$('mp-add-status').textContent, 'Added night drive');
    assert.equal(b.$('mp-query').value, '');

    b.$('mp-query').value = 'night drive';
    await b.press(b.act('look'));
    assert.equal(b.$('mp-youtube').hidden, false);
    await b.press(b.$('mp-found').querySelector('[data-act="save"]'));
    assert.equal(b.$('mp-save-song').textContent, 'Song 7');
    b.$('mp-savename').value = 'Night';
    await b.submit('mp-savenew');
    assert.deepEqual(b.calls.filter((c) => c[0] === 'POST' && c[1].startsWith('/playlists')).map((c) => [c[1], c[2].name ?? c[2].song.url]), [['/playlists', 'Night'], ['/playlists/3/songs', 'https://www.youtube.com/watch?v=7']]);
    assert.equal(b.$('mp-status').textContent, 'Saved to Night: Song 7.');
});

test('lyrics: asked for when opened, the sung line stands out, and the next song brings its own', async () => {
    let next = { id: 't1', source: 'lrclib.net', lines: [{ at: 0, text: 'first' }, { at: 60_000, text: '<b>second</b>' }, { at: 90_000, text: '' }], text: 'x' };
    const b = await browser(stateWith({ now: { ...song(1), position: 61_000, paused: true } }), { '/lyrics': () => next });
    const asked = () => b.calls.filter((c) => c[1] === '/lyrics').length;
    assert.deepEqual([asked(), b.$('mp-lyrics').hidden], [0, true], 'nobody has opened them');
    await b.press(b.act('lyrics'));
    assert.equal(b.act('lyrics').getAttribute('aria-expanded'), 'true');
    assert.equal(b.$('mp-lyrics').hidden, false);
    const verses = [...b.document.querySelectorAll('.mp-verse')];
    assert.deepEqual(verses.map((v) => [v.textContent, v.classList.contains('is-now')]), [['first', false], ['<b>second</b>', true], ['\u2026', false]]);
    assert.match(b.$('mp-lyrics').textContent, /Lyrics from lrclib\.net\./);
    b.set(stateWith({ now: { ...song(1), position: 91_000, paused: true } })); b.ear['music:changed'](); await settle();
    assert.equal(b.document.querySelector('.mp-verse.is-now').textContent, '\u2026');
    assert.equal(asked(), 1, 'the same song: not again');
    next = { id: 't2', note: 'Nobody has the lyrics of this song.' };
    b.set(stateWith({ now: { ...song(2), position: 0, paused: true } })); b.ear['music:changed'](); await settle();
    assert.deepEqual([asked(), b.$('mp-lyrics').textContent], [2, 'Nobody has the lyrics of this song.']);
    await b.press(b.act('lyrics'));
    assert.equal(b.$('mp-lyrics').hidden, true);
});

test('nothing plays, or it plays where the member cannot look', async () => {
    const quiet = await browser(stateWith({ now: null, queue: [], total: 0, history: [], volume: null, channel: null }));
    assert.equal(quiet.$('mp-silent-title').textContent, 'Nothing is playing.');
    assert.equal(quiet.$('mp-controls').hidden, true);
    assert.equal(quiet.$('mp-queue-empty').hidden, false);
    const elsewhere = await browser({ server: 'S', channel: null, at: 0, hidden: true, now: null, queue: [], total: 0, history: [], you: { inVoice: false, add: 'Join a voice channel in Discord first.', control: 'x', skip: null } });
    assert.match(elsewhere.$('mp-silent-title').textContent, /cannot see/);
    assert.equal(elsewhere.$('mp-queue-empty').hidden, true);
    assert.equal(elsewhere.act('add').disabled, true);
});
