import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);   // the module wants one to load; nothing is encrypted here
const { acquire, release } = await import('../core/spotify-connect-manager.js');
const { spotifyBumpedStop } = await import('../handlers/music/player.js');

/*
 * One stream per Spotify account (go-librespot session). Only a streamer's own stream takes it from a server where it
 * plays (2026-12-02). H-760: the BUMPED holder's stop function must run then, not the new holder's. acquire() used to
 * read session.stopHolder in a microtask after it had already been replaced, so the new holder's own queue was deleted
 * and told, while the bumped server was not.
 *
 * The real acquire() / release() from core/spotify-connect-manager.js on fake in-memory sessions (no go-librespot, no
 * Spotify account), and the Discord queue's real stop function (handlers/music/player.js spotifyBumpedStop) on fake
 * discord-player queues.
 */

const tick = () => new Promise((r) => setImmediate(r));
const session = (id = 'owner') => ({ id, busyGuildId: null, stopHolder: null, activeStream: null });

/** A discord-player queue as spotifyBumpedStop sees it: its guild, its text channel, delete(). */
function fakeQueue(guildId, channelId) {
    const q = {
        sent: [], deleted: 0,
        metadata: { channelId },
        guild: {
            id: guildId,
            channels: { fetch: async (id) => (id === channelId ? { id, send: async (text) => { q.sent.push(text); } } : null) },
        },
        delete() { q.deleted++; },
    };
    return q;
}

test("a stream taking the account: the bumped server's stop runs once, the stream's never", async () => {
    const s = session();
    const calls = [];
    let killed = false;
    assert.equal(acquire(s, 'guild-a', { stopHolder: (info) => calls.push(['a', info]) }), true);
    s.activeStream = { kill: () => { killed = true; } };
    assert.equal(acquire(s, 'stream:2', { takeover: true, stopHolder: (info) => calls.push(['stream', info]) }), true);
    assert.equal(killed, true, "the bumped server's ffmpeg is killed at once (the FIFO is freed)");
    assert.equal(s.activeStream, null);
    assert.equal(s.busyGuildId, 'stream:2');
    await tick();
    assert.deepEqual(calls, [['a', { preempted: true, by: 'stream:2', from: 'guild-a' }]]);
    s.stopHolder({});
    assert.equal(calls.at(-1)[0], 'stream', "the stream's stop is the one stored now");
});

test("the bumped server's stop cannot free or steal the stream's session", async () => {
    const s = session();
    acquire(s, 'guild-a', { stopHolder: () => release(s, 'guild-a') });
    acquire(s, 'stream:2', { takeover: true });
    await tick();
    assert.equal(s.busyGuildId, 'stream:2', 'release() of a guild that no longer holds it changes nothing');
});

test('in Discord nobody is bumped: one server at a time, the same one goes on quietly, and none takes it from a stream', async () => {
    const s = session();
    let stops = 0;
    const stopHolder = () => { stops++; };
    acquire(s, 'guild-a', { stopHolder });
    assert.equal(acquire(s, 'guild-b', { stopHolder }), false, 'busy in another server');
    assert.equal(acquire(s, 'guild-a', { stopHolder }), true, 'the holder itself (next track)');
    await tick();
    assert.equal(stops, 0);
    acquire(s, 'stream:2', { takeover: true });
    await tick();
    assert.equal(stops, 1);
    assert.equal(acquire(s, 'guild-a', { stopHolder }), false, 'not back while the stream plays');
    release(s, 'stream:2');
    assert.equal(acquire(s, 'guild-a', { stopHolder }), true, 'free again after the stream song');
});

test('a stop function that throws or rejects does not break the takeover', async () => {
    for (const stopHolder of [() => { throw new Error('boom'); }, async () => { throw new Error('boom'); }]) {
        const s = session();
        acquire(s, 'guild-a', { stopHolder });
        assert.equal(acquire(s, 'stream:2', { takeover: true }), true);
        await tick();
        assert.equal(s.busyGuildId, 'stream:2');
    }
});

test("Discord music: the bumped server's channel is told why and what works, and only its queue ends", async () => {
    const s = session();
    const bumped = fakeQueue('guild-a', '400000000000000001');
    acquire(s, 'guild-a', { stopHolder: spotifyBumpedStop(bumped) });
    acquire(s, 'stream:2', { takeover: true });
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(bumped.deleted, 1, "the bumped server's queue ends");
    assert.equal(bumped.sent.length, 1);
    assert.match(bumped.sent[0], /now playing on its owner's stream, which comes first\. `\/music play` works here meanwhile/);
    assert.equal(s.busyGuildId, 'stream:2');
});
