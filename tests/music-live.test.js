/* "The music changed" (core/music-live.js): one message for a burst, over the cache bus too, and none while nobody looks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { attachForTest, receiveForTest } from '../core/cache-bus.js';
import { attachMusicLive, musicChanged, noteWatching, onMusicChanged, isWatched, SETTLE_MS, WATCH_MS } from '../core/music-live.js';

const GUILD = '200000000000000001', OTHER = '200000000000000002';
const settle = () => new Promise((r) => setTimeout(r, SETTLE_MS + 40));
const sent = [];
await attachForTest({ pub: { publish: async (_channel, msg) => { sent.push(JSON.parse(msg)); } }, sub: null });

test('nobody has the page open: nothing is said or sent', async () => {
    const heard = [];
    const off = onMusicChanged((id) => heard.push(id));
    musicChanged(GUILD);
    musicChanged(null);
    await settle();
    off();
    assert.deepEqual([heard, sent, isWatched(GUILD)], [[], [], false]);
});

test('a burst of player events is one message, here and in the other processes', async () => {
    const heard = [];
    const off = onMusicChanged((id) => heard.push(id));
    const player = { events: new EventEmitter() };
    attachMusicLive(player);
    noteWatching(GUILD);
    const queue = { guild: { id: GUILD } };
    for (const e of ['playerSkip', 'audioTrackRemove', 'playerStart', 'volumeChange']) player.events.emit(e, queue);
    player.events.emit('playerStart', { guild: { id: OTHER } });
    await settle();
    assert.deepEqual(heard, [GUILD]);
    assert.deepEqual(sent.map((m) => [m.n, m.a]), [['core/music-live.js#changed', [GUILD]]]);
    off();
});

test('a change in another process reaches the pages that hang on this one', () => {
    const heard = [];
    const offs = [onMusicChanged(() => { throw new Error('a page that is gone'); }), onMusicChanged((id) => heard.push(id))];
    assert.equal(receiveForTest(JSON.stringify({ o: 'another-process', n: 'core/music-live.js#changed', a: [OTHER] })), 'applied');
    assert.deepEqual(heard, [OTHER]);
    for (const off of offs) off();
});

test('a server counts as watched for a while after a page asked', () => {
    noteWatching(OTHER, 1_000);
    assert.equal(isWatched(OTHER, 1_000 + WATCH_MS - 1), true);
    assert.equal(isWatched(OTHER, 1_000 + WATCH_MS), false);
});
