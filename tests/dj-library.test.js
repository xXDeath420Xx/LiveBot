/*
 * The AI DJ's lists (core/dj-library.js): presets, what it never plays and favourites, on the AI DJ page
 * (dashboard/routes/api/features/dj-library.js, partials/manage/_dj-library.ejs) and with /music settings djpreset, djblock and
 * djfavorite, by the same rules. A change reaches the DJ in the process where it plays. A fake database, player and server.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { changeLogMiddleware, _setDb } from '../core/dashboard-changes.js';
import { attachForTest, receiveForTest } from '../core/cache-bus.js';
import { dialogStandIn } from './fixtures/dialog.js';

// linkedom is not a direct dependency (it comes with rettiwt-api): without it the page test is skipped, never failed.
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below */ }

const pool = (await import('../utils/db.js')).default;
const GUILD = '200000000000000001', OTHER = '200000000000000002', STAFF = '100000000000000001';

let tables, changes, forgotten, published;
/** The three tables with their unique keys, as far as the queries go. */
const COLUMNS = { ai_dj_playlists: ['guild_id', 'name', 'description', 'config', 'created_by'], ai_dj_blacklist: ['guild_id', 'song_identifier', 'entry_type', 'title', 'artist', 'reason', 'added_by'], ai_dj_favorites: ['guild_id', 'song_title', 'artist', 'url', 'priority', 'added_by'] };
const KEY = { ai_dj_playlists: (r) => r.name.toLowerCase(), ai_dj_blacklist: (r) => r.song_identifier, ai_dj_favorites: (r) => `${r.song_title}|${r.artist}`.toLowerCase() };
pool.execute = async (q, p) => {
    const table = /(?:FROM|INTO|UPDATE) (ai_dj_\w+)/.exec(q)?.[1], rows = tables[table];
    assert.ok(rows, `unexpected: ${q}`);
    if (/^SELECT/.test(q)) return [rows.filter((r) => r.guild_id === p[0] && (!/AND name = \?/.test(q) || r.name.toLowerCase() === p[1].toLowerCase()))];
    if (/^INSERT/.test(q)) {
        const row = Object.fromEntries(COLUMNS[table].map((c, i) => [c, p[i]])), old = rows.find((r) => r.guild_id === row.guild_id && KEY[table](r) === KEY[table](row));
        if (!old) { rows.push({ id: rows.reduce((n, r) => Math.max(n, r.id), 0) + 1, times_used: 0, ...row }); return [{ affectedRows: 1 }]; }
        for (const c of COLUMNS[table]) if (new RegExp(`\\b${c} = COALESCE\\(VALUES\\(${c}\\), ${c}\\)`).test(q) ? row[c] !== null : new RegExp(`\\b${c} = VALUES`).test(q)) old[c] = row[c];
        return [{ affectedRows: 2 }];
    }
    if (/^DELETE/.test(q)) {
        const by = /AND (\w+) (?:=|IN)/.exec(q)[1], before = rows.length;
        tables[table] = rows.filter((r) => !(r.guild_id === p[0] && p.slice(1).includes(r[by])));
        return [{ affectedRows: before - tables[table].length }];
    }
    throw new Error(`unexpected: ${q}`);
};
_setDb({ execute: async (q, p) => { changes.push({ user: p[2], page: p[3], summary: p[6] }); return [{ insertId: 1 }]; } });
const lib = await import('../core/dj-library.js');
const router = (await import('../dashboard/routes/api/features/dj-library.js')).default;
const { handleDJPreset, handleDJBlock, handleDJFavorite } = await import('../handlers/music/dj-library.js');

let server, base;
const before = { player: global.player, djManager: global.djManager };
test.before(async () => {
    const app = express();
    app.use(express.json(), (req, res, next) => { req.user = { id: STAFF, username: 'Staff' }; next(); }, changeLogMiddleware());
    app.use('/api/guilds/:guildId/dj-library', router);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
    await attachForTest({ pub: { publish: async (channel, m) => { published.push(JSON.parse(m)); } }, sub: null });
});
test.after(() => { server?.close(); Object.assign(global, before); });
test.beforeEach(() => {
    tables = { ai_dj_playlists: [], ai_dj_blacklist: [], ai_dj_favorites: [] };
    changes = []; forgotten = []; published = [];
    global.djManager = { invalidateDJLibrary: (id) => forgotten.push(id) };
    global.player = undefined;
});
const call = async (part, method = 'GET', body, guildId = GUILD) => {
    const r = await fetch(`${base}/api/guilds/${guildId}/dj-library${part}`, { method, headers: { Referer: `${base}/manage/${guildId}?page=ai-dj`, ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) });
    return [r.status, await r.json().catch(() => null)];
};
const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(done(), 'in time'); };
/** A slash command as the handlers read it. → what it answered */
const command = async (run, options) => {
    let said = null;
    await run({ guildId: GUILD, user: { id: STAFF }, client: {}, memberPermissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild), reply: async (m) => { said = m.content ?? m.embeds[0].data.description; },
        options: { getString: (k) => options[k] ?? null, getInteger: (k) => options[k] ?? null } });
    return said;
};
const session = (titles, djMode = true) => {
    const tracks = titles.map(([title, author]) => ({ title, author }));
    global.player = { nodes: new Map([[GUILD, { metadata: { djMode }, tracks: { toArray: () => [...tracks] }, removeTrack: (t) => tracks.splice(tracks.indexOf(t), 1) }]]) };
    return () => tracks.map((t) => t.title);
};

test('the page and the command change the same lists', async () => {
    assert.deepEqual(await call('/presets', 'POST', { name: ' Game night ', prompt: 'upbeat, no vocals', description: 'Fridays', genre: '' }), [200, { success: true, message: 'Saved Game night.' }]);
    assert.match(await command(handleDJPreset, { action: 'list' }), /\*\*Game night\*\* — prompt "upbeat, no vocals"\n {2}_Fridays_/);
    assert.match(await command(handleDJBlock, { action: 'add', type: 'artist', value: 'The Example Band' }), /Added to the AI DJ blocklist/);
    assert.match(await command(handleDJFavorite, { action: 'add', song: 'First Song', artist: 'Somebody', weight: 4 }), /Added \*\*First Song\*\* by Somebody \(weight 4\)/);
    assert.deepEqual(await call(''), [200, {
        presets: [{ id: 1, name: 'Game night', description: 'Fridays', used: 0, prompt: 'upbeat, no vocals' }],
        blocked: [{ id: 1, name: 'The Example Band', type: 'artist', artist: '', reason: '' }],
        favorites: [{ id: 1, name: 'First Song', artist: 'Somebody', weight: 4 }],
    }]);
    assert.deepEqual((await call('', 'GET', undefined, OTHER))[1], { presets: [], blocked: [], favorites: [] });
});

test('a name that is taken replaces that preset; the page can empty the note, the command keeps it', async () => {
    await call('/presets', 'POST', { name: 'Study', prompt: 'lo-fi', description: 'Quiet' });
    assert.match(await command(handleDJPreset, { action: 'save', name: 'study', genre: 'ambient' }), /Updated the AI DJ preset/);
    assert.deepEqual([tables.ai_dj_playlists.length, tables.ai_dj_playlists[0].config, tables.ai_dj_playlists[0].description], [1, '{"genre":"ambient"}', 'Quiet']);
    assert.deepEqual((await call('/presets', 'POST', { name: 'STUDY', prompt: 'rain', description: '' }))[1].message, 'Changed STUDY.');
    assert.deepEqual([tables.ai_dj_playlists.length, tables.ai_dj_playlists[0].description], [1, '']);
});

test('what cannot be saved is refused with one sentence, and nothing changes', async () => {
    for (const [list, body, error] of [
        ['presets', { prompt: 'rain' }, 'Give the preset a name.'],
        ['presets', { name: 'Empty', description: 'only a note' }, 'Give at least one of prompt, song, artist, genre or playlist link.'],
        ['blocked', { type: 'song', artist: 'Somebody' }, 'Name the song the DJ must not play.'],
        ['blocked', { type: 'artist', title: 'A song' }, 'Name the artist the DJ must not play.'],
        ['blocked', { type: 'song', title: '???' }, 'That is not something I can match: use letters or numbers.'],
        ['favorites', { artist: 'Somebody' }, 'Name the song.'],
        ['favorites', { title: 'A song' }, 'Give the artist too: the DJ needs it to find similar music.'],
        ['favorites', { title: 'A song', artist: 'Somebody', weight: '11' }, 'How often it is picked is a number from 1 to 10.'],
        ['favorites', { title: 'A song', artist: 'Somebody', weight: 'often' }, 'How often it is picked is a number from 1 to 10.'],
    ]) assert.deepEqual(await call(`/${list}`, 'POST', body), [400, { error }], `${list} ${JSON.stringify(body)}`);
    assert.equal((await call('/something', 'POST', { name: 'x' }))[0], 404);
    assert.deepEqual([tables, changes, forgotten], [{ ai_dj_playlists: [], ai_dj_blacklist: [], ai_dj_favorites: [] }, [], []]);
});

test('Recent changes says what was added, changed and removed, and by whom', async () => {
    await call('/presets', 'POST', { name: 'Study', prompt: 'lo-fi' });
    await call('/blocked', 'POST', { type: 'song', title: 'Baby Shark', artist: 'Somebody', reason: 'no' });
    await call('/blocked', 'POST', { type: 'artist', title: 'left over in a hidden field', artist: 'The Example Band' });
    await call('/favorites', 'POST', { title: 'First Song', artist: 'Somebody', weight: '' });
    await call('/favorites', 'POST', { title: 'First Song', artist: 'Somebody', weight: '3' });
    for (const id of ['presets/1', 'blocked/1', 'blocked/2', 'favorites/1']) assert.deepEqual(await call(`/${id}`, 'DELETE'), [200, { success: true, message: 'Removed.' }], id);
    await until(() => changes.length === 9);
    assert.deepEqual(changes.map((c) => c.summary), [
        'Added the AI DJ preset Study', 'Added "Baby Shark" by Somebody in what the AI DJ never plays', 'Added everything by The Example Band in what the AI DJ never plays',
        'Added "First Song" by Somebody in the AI DJ favourites', 'Changed "First Song" by Somebody in the AI DJ favourites',
        'Removed the AI DJ preset Study', 'Removed "Baby Shark" by Somebody from what the AI DJ never plays', 'Removed everything by The Example Band from what the AI DJ never plays',
        'Removed "First Song" by Somebody from the AI DJ favourites',
    ]);
    assert.ok(changes.every((c) => c.user === 'Staff' && c.page === 'ai-dj'));
});

test('an entry that is gone, or of another server, cannot be removed', async () => {
    await call('/blocked', 'POST', { type: 'song', title: 'Baby Shark' });
    for (const guildId of [OTHER, GUILD, GUILD]) await call('/blocked/1', 'DELETE', undefined, guildId);
    await until(() => changes.length >= 2);
    assert.deepEqual([tables.ai_dj_blacklist, changes.length], [[], 2], 'removed once, by its own server');
    assert.deepEqual(await call('/blocked/1', 'DELETE'), [404, { error: 'That is no longer on the list. Somebody else has removed it.' }]);
    assert.equal((await call('/blocked/1%20or%201', 'DELETE'))[0], 404);
});

test('a running session drops the queued songs that were just blocked, and nothing else', async () => {
    const queued = session([['Baby Shark', 'Pinkfong'], ['Africa', 'Toto'], ['Example Song', 'The Example Band']]);
    await lib.addFavorite(GUILD, { title: 'Baby Shark', artist: 'Pinkfong' }, STAFF);
    assert.deepEqual(queued(), ['Baby Shark', 'Africa', 'Example Song'], 'a favourite takes nothing out');
    assert.equal((await lib.block(GUILD, { type: 'song', title: 'Baby Shark' }, STAFF)).removed, 1);
    assert.deepEqual(queued(), ['Africa', 'Example Song']);
    assert.match(await command(handleDJBlock, { action: 'add', type: 'artist', value: 'The Example Band' }), /Removed 1 queued track it matched\./);
    assert.deepEqual(forgotten, [GUILD, GUILD, GUILD], 'the next picks see the new lists');
    const members = session([['Africa', 'Toto']], false);
    assert.equal((await lib.block(GUILD, { type: 'song', title: 'Africa' }, STAFF)).removed, 0);
    assert.deepEqual(members(), ['Africa'], 'without the DJ the queue is what members asked for');
});

test('a change on the dashboard reaches the DJ in another process', async () => {
    await call('/blocked', 'POST', { type: 'song', title: 'Baby Shark' });
    await call('/favorites', 'POST', { title: 'First Song', artist: 'Somebody' });
    await call('/favorites/1', 'DELETE');
    await until(() => published.length === 3);
    forgotten = [];
    const queued = session([['Baby Shark (Official Video)', 'Pinkfong'], ['Africa', 'Toto']]);
    for (const m of published) assert.equal(receiveForTest(JSON.stringify({ ...m, o: 'another process' })), 'applied');
    assert.deepEqual([queued(), forgotten], [['Africa'], [GUILD, GUILD, GUILD]]);
});

/** The page part with its script running, talking to the routes above. */
async function openPage({ answer = true } = {}) {
    const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'views');
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/_dj-library.ejs'), { guild: { id: GUILD } });
    const { document, Event } = parseHTML(`<!doctype html><html><body>${html.replace(/<script>[\s\S]*<\/script>/, '')}</body></html>`);
    const asked = [];
    // What linkedom lacks and every browser has.
    for (const form of document.querySelectorAll('form')) {
        const first = [...form.querySelectorAll('input')].map((n) => [n, n.value]);
        form.reset = () => { for (const [n, value] of first) n.value = value; };
    }
    for (const n of document.querySelectorAll('input, [tabindex]')) n.focus = () => { document.focused = n; };
    vm.runInNewContext(/<script>([\s\S]*)<\/script>/.exec(html)[1], { document, fetch: (url, init) => fetch(base + url, init), CFDialog: Object.assign(dialogStandIn({ yes: answer }), { asked }) });
    const list = (key) => document.querySelector(`[data-list="${key}"]`), $ = (key, name) => list(key).querySelector(`[name="${name}"]`);
    const items = (key) => [...list(key).querySelectorAll('.cf-list-item')], said = (key) => list(key).querySelector('[data-status]').textContent;
    const press = (item, label) => [...item.querySelectorAll('button')].find((b) => b.textContent === label).click();
    const submit = async (key, values) => { for (const [k, v] of Object.entries(values)) $(key, k).value = v; const was = said(key); list(key).querySelector('form').dispatchEvent(new Event('submit', { cancelable: true })); await until(() => said(key) !== was && said(key) !== 'Saving'); };
    await until(() => !/Loading/.test(document.body.textContent));
    return { document, Event, list, $, items, said, press, submit, asked };
}
const page = parseHTML ? test : test.skip;

page('the page: empty lists say so; an entry added there is on the list, as text and never HTML', async () => {
    const p = await openPage();
    assert.deepEqual(['presets', 'blocked', 'favorites'].map((k) => p.list(k).querySelector('[data-empty]').textContent), ['No presets yet.', 'Nothing is blocked.', 'No favourites yet.']);
    await p.submit('presets', { name: '<b>Bold</b>', prompt: 'rain', description: 'for <i>evenings</i>' });
    await until(() => p.items('presets').length === 1);
    assert.match(p.items('presets')[0].textContent, /<b>Bold<\/b>Not started yetPrompt: rainNote: for <i>evenings<\/i>/);
    assert.equal(p.items('presets')[0].querySelector('b, i'), null);
    assert.deepEqual([p.said('presets'), p.$('presets', 'name').value, p.list('presets').querySelector('[data-empty]').hidden], ['Saved <b>Bold</b>.', '', true]);
    await p.submit('favorites', { title: 'First Song' });
    assert.deepEqual([p.said('favorites'), p.$('favorites', 'title').value], ['Give the artist too: the DJ needs it to find similar music.', 'First Song'], 'what was typed stays');
    await p.submit('favorites', { artist: 'Somebody', weight: '7' });
    await until(() => p.items('favorites').length === 1);
    assert.match(p.items('favorites')[0].textContent, /First Songby SomebodyWeight 7/);
});

page('the page: a whole artist needs no song; Edit fills in the form; Remove asks first', async () => {
    tables.ai_dj_playlists.push({ id: 3, guild_id: GUILD, name: 'Study', description: 'Quiet', times_used: 1, config: '{"prompt":"lo-fi","playlistLink":"https://example.com/list"}' });
    const no = await openPage({ answer: false });
    no.press(no.items('presets')[0], 'Remove');
    assert.deepEqual([no.asked, tables.ai_dj_playlists.length], [['Remove Study from this list?'], 1]);

    const p = await openPage();
    assert.match(p.items('presets')[0].textContent, /StudyStarted 1 timePrompt: lo-fiPlaylist: https:\/\/example\.com\/listNote: Quiet/);
    p.press(p.items('presets')[0], 'Edit');
    assert.deepEqual(['name', 'prompt', 'song', 'playlistLink', 'description'].map((k) => p.$('presets', k).value), ['Study', 'lo-fi', '', 'https://example.com/list', 'Quiet']);
    assert.equal(p.list('presets').querySelector('details').open, true);
    p.press(p.items('presets')[0], 'Remove');
    await until(() => p.said('presets') === 'Removed.' && !p.items('presets').length);
    assert.equal(tables.ai_dj_playlists.length, 0);

    const song = p.list('blocked').querySelector('[data-song-only]');
    assert.equal(song.hidden, false);
    for (const o of p.$('blocked', 'type').querySelectorAll('option')) o.selected = o.value === 'artist';
    p.$('blocked', 'type').dispatchEvent(new p.Event('change'));
    assert.equal(song.hidden, true);
    await p.submit('blocked', { artist: 'The Example Band' });
    await until(() => p.items('blocked').length === 1);
    assert.match(p.items('blocked')[0].textContent, /The Example BandEverything by this artist/);
});

page('the page: every control has a name, and a failure is said', async () => {
    tables.ai_dj_blacklist.push({ id: 1, guild_id: GUILD, song_identifier: 'song:baby shark|', entry_type: 'song', title: 'Baby Shark', artist: null, reason: null });
    const p = await openPage();
    for (const n of p.document.querySelectorAll('#dl input, #dl select')) assert.ok(p.document.querySelector(`label[for="${n.id}"]`)?.textContent.trim(), n.id);
    for (const n of p.document.querySelectorAll('#dl button')) assert.ok(n.getAttribute('aria-label') || n.textContent.trim());
    assert.match(p.items('blocked')[0].textContent, /Baby SharkBy anybody/);
    assert.doesNotMatch(p.document.querySelector('#dl').textContent, /undefined|null|NaN/);
    const execute = pool.execute;
    pool.execute = async () => { throw new Error('connection lost'); };
    try {
        p.press(p.items('blocked')[0], 'Remove');
        await until(() => p.said('blocked') === 'Could not remove that. Try again in a minute.');
        await until(() => /Could not load this list/.test(p.list('blocked').textContent));
    } finally { pool.execute = execute; }
});
