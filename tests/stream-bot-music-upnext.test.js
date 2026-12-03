import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { upNextList, autoplayKey, sourceLabel, upNextCount } from '../core/stream-bot/music/upnext.js';
import { createMusicService } from '../core/stream-bot/music/service.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { withDefaults, defaultConfig } from '../core/stream-bot/overlays/config.js';

/*
 * "Up next" on the Now playing overlay (2026-12-02), without a database: the list (requests first, then autoplay, at most N,
 * empty when nothing is lined up), the setting (off by default), the music service's upNext() and queue-change hook, and the
 * overlay service pushing an 'upnext' frame when the list changes (a queue change, a new song, autoplay moving on).
 */

const page = () => ({ sent: [], send(e, d) { this.sent.push([e, JSON.parse(JSON.stringify(d))]); return true; }, close() {}, last(e) { return [...this.sent].reverse().find((x) => x[0] === e)?.[1]; }, all(e) { return this.sent.filter((x) => x[0] === e).map((x) => x[1]); } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (id, title, artist, viewerName) => ({ id, title, artist, viewerName, status: 'queued' });
const auto = (title, artist, from, trackKey = `sp:${title}`) => ({ item: { title, artist, trackKey }, from });

test('the list: requests first, then autoplay, at most N, with who asked or where it comes from', () => {
    const queued = [req(1, 'Golden Hour', 'Maple Hollow Band', 'Juniper'), req(2, 'Paper Boats', '', null)];
    const autoplay = [auto('Night Drive', 'The Lanterns', "Spotify: Death's Bangers"), auto('Low Tide', 'Coastline', 'Similar songs'), auto('Extra', 'X', 'Similar songs')];
    assert.deepEqual(upNextList(queued, autoplay, 3), [
        { title: 'Golden Hour', artist: 'Maple Hollow Band', label: 'Requested by Juniper', request: true },
        { title: 'Paper Boats', artist: '', label: 'Request', request: true },
        { title: 'Night Drive', artist: 'The Lanterns', label: "From Death's Bangers", request: false },
    ]);
    assert.equal(upNextList(queued, autoplay, 5).length, 5);
    assert.equal(upNextList(queued, autoplay, 5)[3].label, 'Similar song');
    assert.equal(upNextList(queued, autoplay, 1).length, 1, 'capped at N');
    assert.equal(upNextList(queued, autoplay, 99).length, 5, 'never more than 5');
    assert.equal(upNextList(queued, autoplay, 0).length, 1, 'never fewer than 1');
    assert.equal(upNextList(queued, autoplay, 2, { showRequester: false })[0].label, 'Request', 'the overlay hides who asked');
    assert.deepEqual(upNextList([], [], 3), [], 'nothing lined up: an empty list (the overlay hides the section)');
    assert.deepEqual(upNextList(null, undefined, 3), []);
    assert.deepEqual(upNextList([], autoplay, 2).map((x) => x.title), ['Night Drive', 'Low Tide'], 'autoplay alone');
    assert.equal(sourceLabel('Spotify: Liked Songs'), 'From Liked Songs');
    assert.equal(sourceLabel('Spotify album: Blue Hours'), 'From the album Blue Hours');
    assert.equal(sourceLabel('Spotify: recently played'), 'From recently played on Spotify');
    assert.equal(sourceLabel(''), 'Similar song');
    assert.deepEqual([upNextCount('4'), upNextCount('x'), upNextCount(-3)], [4, 3, 1]);
    assert.notEqual(autoplayKey(autoplay), autoplayKey(autoplay.slice(1)));
    assert.equal(autoplayKey([]), '');
});

test('the setting: off by default, 3 songs, 1 to 5', () => {
    assert.equal(defaultConfig('nowplaying').showUpNext, false);
    assert.equal(defaultConfig('nowplaying').upNextCount, 3);
    assert.equal(withDefaults('nowplaying', {}).showUpNext, false, 'an existing Now playing overlay does not change by itself');
    assert.equal(withDefaults('nowplaying', { width: 500 }).showUpNext, false);
    const on = withDefaults('nowplaying', { showUpNext: true, upNextCount: 9 });
    assert.deepEqual([on.showUpNext, on.upNextCount], [true, 5]);
    assert.equal(withDefaults('nowplaying', { upNextCount: 0 }).upNextCount, 1);
    assert.equal(withDefaults('nowplaying', { upNextCount: '' }).upNextCount, 3);
});

function fakeMusic({ queued = [] } = {}) {
    const mstore = {
        queued,
        calls: [],
        async requestsWithStatus(profileId, status, limit = 500) { this.calls.push([profileId, status, limit]); return status === 'queued' ? this.queued.slice(0, limit) : []; },
        async clearWaiting() { const n = this.queued.length; this.queued = []; return { count: n, trackKeys: [] }; },
        async getRequest(profileId, id) { return this.queued.find((r) => r.id === id) || null; },
        async setRequestStatus(profileId, id, status) { if (status !== 'queued') this.queued = this.queued.filter((r) => r.id !== id); },
    };
    const svc = createMusicService({ db: null, store: { prefix: 'x_', getProfile: async () => null, getSettingsKey: async () => null }, mstore, resolver: null, signer: null,
        spotifyWeb: null, continuation: null, radio: null, sessionFile: null, musicStatus: () => ({ vodSafe: false }) });
    return { svc, mstore };
}

test('music service: upNext reads the waiting requests, then the player\'s autoplay list; queue changes are announced', async () => {
    const { svc, mstore } = fakeMusic({ queued: [req(11, 'Golden Hour', 'Maple Hollow Band', 'Juniper')] });
    // autoplay lined up (a paused session restored: nothing starts playing, the lists are kept)
    await svc.player.restore(7, { running: false, current: { item: { title: 'Now', artist: 'A', trackKey: 'sp:now' }, userPaused: true },
        spotify: { label: "Spotify: Death's Bangers", items: [{ title: 'Night Drive', artist: 'The Lanterns', trackKey: 'sp:nd' }, { title: 'Blue', artist: 'B', trackKey: 'sp:b' }] },
        radioBuf: [{ title: 'Low Tide', artist: 'Coastline', trackKey: 'sp:lt' }] });
    const list = await svc.upNext(7, 3);
    assert.deepEqual(list.map((x) => [x.title, x.label]), [['Golden Hour', 'Requested by Juniper'], ['Night Drive', "From Death's Bangers"], ['Blue', "From Death's Bangers"]]);
    assert.deepEqual(mstore.calls.at(-1), [7, 'queued', 3], 'reads only as many requests as it shows');
    assert.equal((await svc.upNext(7, 5)).at(-1).label, 'Similar song');
    assert.equal((await svc.upNext(7, 1, { showRequester: false }))[0].label, 'Request');
    assert.notEqual(svc.autoplayKey(7, 3), '', 'autoplay key from player state');
    assert.equal(svc.autoplayKey(99, 3), '', 'a profile with no player state');

    const seen = [];
    const off = svc.onQueueChanged((pid) => seen.push(pid));
    await svc.removeRequest(7, { id: 11 }, 'mod');
    assert.deepEqual(seen, [7], 'removing a waiting request is announced');
    mstore.queued = [req(12, 'Paper Boats', '', 'Pip')];
    await svc.clearQueue(7, 'mod');
    assert.deepEqual(seen, [7, 7], 'clearing the queue is announced');
    assert.deepEqual(await svc.upNext(7, 3), [], 'cleared: requests and autoplay gone, nothing lined up');
    svc.queueChanged(7);
    assert.equal(seen.length, 3, 'media share announces through queueChanged');
    off();
    svc.queueChanged(7);
    assert.equal(seen.length, 3, 'unsubscribed');
    svc.onQueueChanged(() => { throw new Error('boom'); });
    assert.doesNotThrow(() => svc.queueChanged(7), 'a listener that throws never breaks a request');
    svc.close();
});

function overlayService(over = {}) {
    const ostore = { touch: async () => {}, get: async (pid, id) => over.overlays?.get(id) || null };
    return createOverlayService({ store: {}, ostore, timers: false, logger: null, ...over.opts });
}
const npOverlay = (id, config) => ({ id, profileId: 7, type: 'nowplaying', name: 'Song', config: withDefaults('nowplaying', config), state: {} });

test('overlay: off by default nothing changes; on, the page gets the list in hello and an upnext frame when it changes', async () => {
    let list = [{ title: 'Golden Hour', artist: 'Maple Hollow Band', label: 'Requested by Juniper', request: true }];
    const asked = [];
    const np = { item: { title: 'Now', artist: 'A', durationMs: 200000 }, requester: null, positionMs: 0, paused: false };
    const svc = overlayService({ opts: { nowPlaying: () => np, upNext: async (pid, n, o) => { asked.push([pid, n, o.showRequester]); return list.slice(0, n); }, autoplayKey: () => 'k1' } });

    const plain = npOverlay(1, {});
    const p0 = page();
    await svc.attach(plain, p0);
    assert.deepEqual(p0.last('hello').state.upNext, [], 'setting off: no list');
    assert.equal(p0.last('hello').config.showUpNext, false);
    await svc.onQueueChanged(7);
    assert.equal(p0.all('upnext').length, 0, 'setting off: no frames');
    assert.equal(asked.length, 0, 'setting off: the list is never read');

    const on = npOverlay(2, { showUpNext: true, upNextCount: 2, showRequester: false });
    const p1 = page();
    await svc.attach(on, p1);
    assert.deepEqual(p1.last('hello').state.upNext.map((x) => x.title), ['Golden Hour']);
    assert.deepEqual(asked.at(-1), [7, 2, false], 'asks for its own count and requester setting');

    await svc.onQueueChanged(7);
    assert.equal(p1.all('upnext').length, 0, 'unchanged list: nothing sent');
    list = [...list, { title: 'Night Drive', artist: 'The Lanterns', label: "From Death's Bangers", request: false }, { title: 'Third', artist: '', label: 'Similar song', request: false }];
    await svc.onQueueChanged(7);
    assert.deepEqual(p1.last('upnext').items.map((x) => x.title), ['Golden Hour', 'Night Drive'], 'a request added: pushed, capped at its count');
    await svc.onQueueChanged(8);
    assert.equal(p1.all('upnext').length, 1, 'another profile\'s queue does not touch it');

    list = list.slice(1);
    np.item = { ...np.item, title: 'Golden Hour' };
    await svc.onEvent(7, { platform: 'studio', type: 'music.song_changed', metadata: {} });
    assert.equal(p1.last('nowplaying').now.title, 'Golden Hour');
    assert.deepEqual(p1.last('upnext').items.map((x) => x.title), ['Night Drive', 'Third'], 'a new song: the list moves on');

    list = [];
    await svc.onQueueChanged(7);
    assert.deepEqual(p1.last('upnext'), { items: [] }, 'cleared: an empty list, the page hides the section');
    assert.equal(p0.all('upnext').length, 0, 'the overlay with the setting off still got nothing');
    svc.close();
});

test('overlay: a failed or out-of-date read sends nothing; the timer notices autoplay moving on from player state', async () => {
    let key = 'k1';
    let list = [{ title: 'A', artist: '', label: 'Similar song', request: false }];
    let fail = false;
    const svc = createOverlayService({ store: {}, ostore: { touch: async () => {}, get: async () => null }, logger: null, limits: { nowPlayingMs: 15 },
        nowPlaying: () => ({ item: { title: 'Now', artist: 'A' }, positionMs: 0, paused: false }),
        upNext: async () => { if (fail) throw new Error('db down'); return list; }, autoplayKey: () => key });
    const o = npOverlay(3, { showUpNext: true });
    const p = page();
    await svc.attach(o, p);
    assert.equal(p.last('hello').state.upNext[0].title, 'A');

    fail = true;
    list = [];
    await svc.onQueueChanged(7);
    assert.equal(p.all('upnext').length, 0, 'a failed read keeps what is shown');
    fail = false;

    await wait(60);
    assert.equal(p.all('upnext').length, 0, 'autoplay unchanged: the timer reads nothing');
    list = [{ title: 'B', artist: '', label: 'Similar song', request: false }];
    key = 'k2';
    await wait(80);
    assert.deepEqual(p.all('upnext').map((f) => f.items[0]?.title), ['B'], 'autoplay moved on: one frame');
    svc.close();
});

test('music service and overlay service together (the wiring in overlays/index.js): clearing the queue updates the page', async () => {
    const { svc: music } = fakeMusic({ queued: [req(21, 'Golden Hour', 'Maple Hollow Band', 'Juniper')] });
    const overlays = createOverlayService({ store: {}, ostore: { touch: async () => {}, get: async () => null }, logger: null, timers: false,
        nowPlaying: () => ({ item: { title: 'Now', artist: 'A' }, positionMs: 0, paused: false }),
        upNext: (pid, n, o) => music.upNext(pid, n, o), autoplayKey: (pid, n) => music.autoplayKey(pid, n) });
    music.onQueueChanged((pid) => overlays.onQueueChanged(pid));
    const p = page();
    await overlays.attach(npOverlay(4, { showUpNext: true }), p);
    assert.deepEqual(p.last('hello').state.upNext.map((x) => x.label), ['Requested by Juniper']);
    await music.clearQueue(7, 'mod');
    await wait(10);
    assert.deepEqual(p.last('upnext'), { items: [] });
    overlays.close();
    music.close();
});
