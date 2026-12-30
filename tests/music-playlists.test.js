/*
 * A member's own playlists (core/music-playlists.js), and the commands on top of them (handlers/music/playlist.js). A fake
 * table that knows the statements used; a fake player.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the Spotify module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { invalidateMusicConfigCache } = await import('../utils/music_helpers.js');
const lists = await import('../core/music-playlists.js');
const commands = await import('../handlers/music/playlist.js');
const GUILD = '200000000000000001', ME = '100000000000000001', OTHER = '100000000000000002';

let rows, config, next;
pool.execute = async (q, p) => {
    if (/FROM music_config/.test(q)) return [[{ guild_id: GUILD, enabled: 1, ...config }]];
    const mine = (r) => r.guild_id === p[0] && r.user_id === p[1];
    if (/^SELECT COUNT/.test(q)) return [[{ count: rows.filter(mine).length }]];
    if (/^INSERT/.test(q)) {
        if (rows.some((r) => mine(r) && r.name === p[2])) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
        rows.push({ playlist_id: next, guild_id: p[0], user_id: p[1], name: p[2], songs: p[3] });
        return [{ insertId: next++ }];
    }
    const hit = (r) => mine(r) && (/playlist_id = \?/.test(q) ? r.playlist_id === p[2] : /name = \?/.test(q) ? r.name === p[2] : true);
    if (/^SELECT/.test(q)) return [rows.filter(hit).map((r) => ({ ...r }))];
    if (/^DELETE/.test(q)) { const n = rows.length; rows = rows.filter((r) => !hit(r)); return [{ affectedRows: n - rows.length }]; }
    const row = rows.find((r) => r.playlist_id === p[1] && r.user_id === p[2]);
    if (/SET name/.test(q)) {
        if (rows.some((r) => r !== row && r.user_id === row.user_id && r.name === p[0])) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
        row.name = p[0];
    } else row.songs = p[0];
    return [{ affectedRows: 1 }];
};
test.beforeEach(() => { rows = []; config = {}; next = 1; invalidateMusicConfigCache(GUILD); });
const song = (n) => ({ title: `Song ${n}`, url: `https://www.youtube.com/watch?v=${n}`, author: `Artist ${n}`, seconds: 200, thumbnail: null });

test('create, rename, add, remove and delete; only one\'s own lists are ever found', async () => {
    const list = await lists.createPlaylist(GUILD, ME, '  Evening  ');
    assert.deepEqual(list, { id: 1, name: 'Evening', songs: [] });
    await assert.rejects(() => lists.createPlaylist(GUILD, ME, 'Evening'), /already have a playlist named/);
    await assert.rejects(() => lists.createPlaylist(GUILD, ME, '   '), /Give the playlist a name/);
    await lists.createPlaylist(GUILD, ME, 'Morning');
    await assert.rejects(() => lists.renamePlaylist(GUILD, ME, 1, 'Morning'), /already have a playlist named/);
    assert.equal((await lists.renamePlaylist(GUILD, ME, 1, 'Night')).name, 'Night');

    assert.equal((await lists.addToPlaylist(GUILD, ME, 1, [song(1), song(2), { title: 'No link', url: 'file:///etc/passwd' }])).added, 2);
    assert.deepEqual((await lists.getPlaylist(GUILD, ME, 'Night')).songs[0], { title: 'Song 1', url: 'https://www.youtube.com/watch?v=1', author: 'Artist 1', seconds: 200 });
    await assert.rejects(() => lists.addToPlaylist(GUILD, ME, 1, { title: 'x', url: '' }), /no link/);
    for (const act of [() => lists.getPlaylist(GUILD, OTHER, 1), () => lists.addToPlaylist(GUILD, OTHER, 1, song(3)), () => lists.renamePlaylist(GUILD, OTHER, 1, 'Mine')]) await assert.rejects(act, /not there any more/);
    assert.equal(await lists.deletePlaylist(GUILD, OTHER, 1), false);

    await assert.rejects(() => lists.removeFromPlaylist(GUILD, ME, 1, 0, 'https://www.youtube.com/watch?v=2'), /not there any more/, 'the list changed since the member saw it');
    assert.equal((await lists.removeFromPlaylist(GUILD, ME, 1, 0, 'https://www.youtube.com/watch?v=1')).song.title, 'Song 1');
    assert.deepEqual((await lists.listPlaylists(GUILD, ME)).map((l) => [l.name, l.songs.length]), [['Night', 1], ['Morning', 0]]);
    assert.equal(await lists.deletePlaylist(GUILD, ME, 1), true);
});

test('the server\'s limits count, and a longer list is added as far as there is room', async () => {
    config = { max_playlists_per_user: 1, max_songs_per_playlist: 3 }; invalidateMusicConfigCache(GUILD);
    await lists.createPlaylist(GUILD, ME, 'One');
    await assert.rejects(() => lists.createPlaylist(GUILD, ME, 'Two'), /at most \*\*1\*\* playlists/);
    const r = await lists.addToPlaylist(GUILD, ME, 1, [song(1), song(2), song(3), song(4), song(5)]);
    assert.deepEqual([r.added, r.left, r.list.songs.length], [3, 2, 3]);
    await assert.rejects(() => lists.addToPlaylist(GUILD, ME, 1, song(6)), /is full \(3 songs max/);
});

/** /music playlist <…> by a member in a voice channel. */
function command(options, { player = {}, inVoice = true } = {}) {
    const replies = [];
    return {
        replies, guild: { id: GUILD, members: { me: { voice: {} } } }, guildId: GUILD, channel: { id: 'c' }, channelId: 'c', user: { id: ME }, client: { player },
        member: { id: ME, user: { id: ME }, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: inVoice ? { id: 'v' } : null } },
        options: { getString: (k) => options[k] ?? null, getInteger: (k) => options[k] ?? null },
        reply: async (m) => { replies.push(m); }, editReply: async (m) => { replies.push(m); },
    };
}
const run = async (name, options, more) => { const i = command(options, more); await commands[name](i); return i.replies; };

test('the commands: private answers, the playing song by its real title, and a long list that still fits', async () => {
    assert.deepEqual((await run('handleCreate', { name: 'Evening' }))[0], { content: 'Playlist **Evening** created.', ephemeral: true, allowedMentions: { parse: [] } });
    assert.match((await run('handleCreate', { name: 'Evening' }))[0].content, /already have a playlist named/);
    const playing = { nodes: { get: () => ({ isPlaying: () => true, currentTrack: { title: 'A \\*star\\*', raw: { title: 'A *star*' }, author: 'B', url: 'https://www.youtube.com/watch?v=1', durationMS: 61_000 } }) } };
    assert.match((await run('handleAdd', { name: 'Evening' }, { player: playing }))[0].content, /Added \*\*A \\\*star\\\*\*\* to the \*\*Evening\*\* playlist/);
    assert.deepEqual(JSON.parse(rows[0].songs), [{ title: 'A *star*', url: 'https://www.youtube.com/watch?v=1', author: 'B', seconds: 61 }]);
    assert.match((await run('handleAdd', { name: 'Nope' }, { player: playing }))[0].content, /don't have a playlist named/);

    await lists.addToPlaylist(GUILD, ME, 1, Array.from({ length: 900 }, (_, i) => song(i + 2)));
    const shown = (await run('handleShow', { name: 'Evening' }))[0].embeds[0].data.description;
    assert.ok(shown.length <= 4096);
    assert.match(shown, /\.\.\. and \d+ more$/);
    assert.match((await run('handleRemove', { name: 'Evening', position: 1 }))[0].content, /Removed \*\*A \\\*star\\\*\*\*/);
    assert.match((await run('handleRemove', { name: 'Evening', position: 5000 }))[0].content, /Invalid song position/);
    assert.match((await run('handleList', {}))[0].embeds[0].data.description, /^Evening \(900\)$/);
    assert.equal((await run('handleDelete', { name: 'Evening' }))[0].content, 'Playlist **Evening** deleted.');
});

test('playing a list: the first song at once, the others follow in their order, and what is gone is counted', async () => {
    await lists.createPlaylist(GUILD, ME, 'Evening');
    await lists.addToPlaylist(GUILD, ME, 1, [1, 2, 3, 4, 5, 6, 7, 8].map(song));
    const added = [], asked = [];
    let live = { channel: { id: 'v' }, addTrack: (t) => added.push(...t.map((x) => x.url.slice(-1))) };
    const player = { nodes: { get: () => live }, search: async (url) => { const n = Number(url.slice(-1)); await new Promise((r) => setTimeout(r, 12 - n)); return n === 4 ? null : { tracks: [{ url }] }; } };
    const list = await lists.getPlaylist(GUILD, ME, 1);
    const first = async ({ query }) => { asked.push(query.slice(-1)); return query.endsWith('1') ? { tracks: [], message: 'gone' } : { tracks: [{ url: query }], message: 'Added' }; };
    const played = await commands.playSaved({ client: { player }, guild: { id: GUILD }, member: { user: { id: ME } }, textChannelId: 'c', list, add: first });
    assert.deepEqual([asked, played.message], [['1', '2'], 'Playing the **Evening** playlist. 6 more songs are being added.']);
    assert.equal(await played.rest, 6);
    assert.deepEqual(added, ['3', '5', '6', '7', '8']);

    added.length = 0; live = null;
    const stopped = await commands.playSaved({ client: { player }, guild: { id: GUILD }, member: { user: { id: ME } }, textChannelId: 'c', list, add: first });
    await stopped.rest;
    assert.deepEqual(added, [], 'stopped meanwhile: nothing is added to a queue that is gone');
    const none = await commands.playSaved({ client: { player }, guild: { id: GUILD }, member: { user: { id: ME } }, textChannelId: 'c', list, add: async () => ({ tracks: [], message: 'gone' }) });
    assert.match(none.message, /None of the songs in \*\*Evening\*\* could be added/);
});

test('/music playlist play needs a voice channel and a list with songs', async () => {
    await lists.createPlaylist(GUILD, ME, 'Empty');
    assert.match((await run('handlePlay', { name: 'Empty' }))[0].content, /playlist is empty/);
    assert.match((await run('handlePlay', { name: 'Empty' }, { inVoice: false }))[0].content, /must be in a voice channel/);
    config = { enabled: 0 }; invalidateMusicConfigCache(GUILD);
    assert.match((await run('handlePlay', { name: 'Empty' }))[0].content, /disabled on this server/);
});
