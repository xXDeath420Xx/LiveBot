/*
 * Spotify plays from a person's own account and from nobody else's: the bot owner's is for the owner's own requests and
 * stream, never a fallback for others (core/spotify-connect-manager.js getSessionForUser). Everybody without a linked
 * account gets the same song from YouTube with /music play, and /spotify says how to link one. Fakes only.
 */
process.env.BOT_OWNER_ID = '900000000000000001';      // read when the module loads
import './fixtures/test-log-dir.js';
import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the module wants one to load; nothing is encrypted here
const pool = (await import('../utils/db.js')).default;
const { getSession, getSessionForUser, acquire, registerSession } = await import('../core/spotify-connect-manager.js');
const { spotifyConnectStream } = await import('../handlers/music/player.js');
const { default: spotify } = await import('../commands/music/spotify.js');

const OWNER = '900000000000000001', ROBIN = '100000000000000001', LINKED = '100000000000000002', BOT = '100000000000000009';
const TRACK = 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC';

// The owner's account is playing on a stream throughout, so nothing here can start music on it, even with the rule broken.
const ownerAccount = getSession('owner');
acquire(ownerAccount, 'stream:1', { takeover: true });

// LINKED has a row nobody can read, so starting that account fails before anything is started.
let linked = true;
pool.execute = async (q, [id] = []) => {
    if (/FROM music_config/.test(q)) return [[{ guild_id: 'g', enabled: 1 }]];
    if (/FROM spotify_links/.test(q)) return [id === LINKED && linked ? [{ credentials: 'not readable' }] : []];
    return [[]];
};

test('the account somebody plays from: the owner\'s for the owner alone, nobody\'s without a link', async () => {
    assert.equal(await getSessionForUser(OWNER), ownerAccount, 'the owner\'s own requests keep using it');
    for (const id of [ROBIN, BOT, null, undefined]) assert.equal(await getSessionForUser(id), null, String(id));
    assert.equal(await getSessionForUser(LINKED), null, 'a linked account that does not start is not replaced by the owner\'s');
});

test('an account that was unlinked is not used again, even while it is still running', async () => {
    const running = http.createServer((req, res) => res.end('{}')).listen(0, '127.0.0.1');   // answers like a running account
    await new Promise((r) => running.once('listening', r));
    const session = registerSession(`u_${LINKED}`, running.address().port, '/nowhere');
    assert.equal(await getSessionForUser(LINKED), session, 'linked and running');
    linked = false;
    assert.equal(await getSessionForUser(LINKED), null);
    linked = true;
    await new Promise((r) => { running.close(r); running.closeAllConnections(); });
});

/** What the hook answers for a Spotify song asked for by `id`, and what the channel is told. */
async function song(guildId, id) {
    const sent = [];
    const queue = {
        metadata: { channelId: 'c' },
        guild: { id: guildId, channels: { cache: new Map([['c', { isTextBased: () => true, send: async (m) => { sent.push(m.content); } }]]) } },
    };
    const stream = await spotifyConnectStream({ title: 'Golden Hour', url: TRACK, requestedBy: id && { id } }, null, queue);
    await new Promise((r) => setImmediate(r));
    return { stream, sent };
}

test('/music, the request channel, autoplay: a song asked for without an own account comes from YouTube, without a word', async () => {
    for (const id of [ROBIN, LINKED, BOT, undefined]) assert.deepEqual(await song('g1', id), { stream: null, sent: [] }, String(id));
    assert.equal(ownerAccount.busyGuildId, 'stream:1');
});

test('the owner\'s own song while their stream plays: from YouTube, and the channel is told why', async () => {
    const { stream, sent } = await song('g2', OWNER);
    assert.equal(stream, null);
    assert.deepEqual(sent, ['Your Spotify account is playing on your stream right now, so this is playing from **YouTube** instead.']);
    assert.equal(ownerAccount.busyGuildId, 'stream:1', 'the stream keeps it');
});

/** /spotify <sub> by `id`; the last answer, whether it was private, and whether the public "thinking" was shown. */
async function run(sub, id, { voice = { id: 'v' } } = {}) {
    let answer, deferred = false;
    const take = async (m) => { answer = typeof m === 'string' ? { content: m } : m; };
    await spotify.execute({
        guildId: 'g', guild: { id: 'g', channels: { cache: new Map() }, members: { me: { voice: {} } }, voiceStates: { cache: new Map() } }, channelId: 'c', user: { id },
        member: { id, roles: { cache: new Map() }, permissions: { has: () => false }, voice: { channel: voice } },
        options: { getSubcommand: () => sub, getString: () => TRACK },
        reply: take, editReply: take, deferReply: async () => { deferred = true; },
    });
    return { text: answer.content, hidden: answer.ephemeral === true, deferred };
}

test('/spotify play without a linked account: how to link one, and what works without, before anything else is asked', async () => {
    const r = await run('play', ROBIN, { voice: null });
    assert.match(r.text, /your own Spotify Premium account, and you have not linked one yet/);
    assert.match(r.text, /`\/spotify link` links it/);
    assert.match(r.text, /`\/music play` with the same link works: it plays the songs from YouTube/);
    assert.deepEqual([r.hidden, r.deferred], [true, false], 'only they see it');
});

test('/spotify play: a linked account that does not start, and one that is playing on a stream, are said as such', async () => {
    assert.match((await run('play', LINKED)).text, /^Your linked Spotify account did not start\. .*`\/music play`/);
    assert.match((await run('play', OWNER)).text, /^Your Spotify account is already playing on your stream, .*`\/music play` works here meanwhile/);
    assert.equal(ownerAccount.busyGuildId, 'stream:1');
});
