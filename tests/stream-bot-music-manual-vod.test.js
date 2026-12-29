import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMusicService, manualOf, VOD_TRACKS, sameTrackError } from '../core/stream-bot/music/service.js';

/*
 * 2026-12-21: OBS without CertiFried Studio (core/stream-bot/music/service.js setManualVod / gateOf / gateFor / prepare).
 * A streamer on plain OBS confirms on the Music page that the "CertiFried Music" source is off their Twitch VOD track.
 * That confirmation opens the VOD gate only while no Studio is connected; a connected Studio's own check always decides.
 * In-memory settings, a fake hub; no database, no sockets.
 */

function rig({ studio = null } = {}) {
    const saved = new Map();
    const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
    const store = {
        getSettingsKey: async (pid, key) => copy(saved.get(`${pid}:${key}`)) ?? null,
        setSettingsKey: async (pid, key, value) => { saved.set(`${pid}:${key}`, copy(value)); },
        getDispatch: async () => null,
        getProfile: async (id) => ({ id }),
    };
    const mstore = { listPlaylists: async () => [] };
    const hub = {
        studio, dispatched: 0,
        connected: () => (hub.studio ? [{ deviceId: 7, kind: 'studio', connectedAt: new Date(), state: { music: { ...hub.studio } } }] : []),
        async dispatch() { hub.dispatched++; return { id: null, status: 'none', devices: 0 }; },
    };
    const service = createMusicService({ store, mstore, hub, now: () => Date.parse('2026-12-21T23:30:00Z') });
    return { service, hub, saved, store };
}

test('the stored confirmation: tracks 1 to 6 only', () => {
    assert.deepEqual([...VOD_TRACKS], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(manualOf({ manualVod: { track: 2, at: '2026-12-21T23:30:00.000Z' } }), { track: 2, liveTrack: 1, clash: false, at: '2026-12-21T23:30:00.000Z' });
    assert.deepEqual(manualOf({ manualVod: { track: '4', liveTrack: '3' } }), { track: 4, liveTrack: 3, clash: false, at: null });
    assert.deepEqual(manualOf({ manualVod: { track: 2, liveTrack: 9 } }), { track: 2, liveTrack: 1, clash: false, at: null }, 'a bad stream track reads as 1');
    for (const bad of [null, {}, { manualVod: null }, { manualVod: { track: 0 } }, { manualVod: { track: 7 } }, { manualVod: { track: 'x' } }]) assert.equal(manualOf(bad), null);
});

test('no Studio and no confirmation: the gate stays shut and no song is prepared', async () => {
    const { service } = rig();
    const g = await service.gateFor(1);
    assert.equal(g.vodSafe, false);
    assert.equal(g.manual, false);
    assert.match(g.reason, /Studio is not connected/);
    assert.equal((await service.prepare(1)).ok, false);
    assert.equal(await service.manualVodOf(1), null);
});

test('the streamer confirms track 3: the gate opens without Studio and each song is prepared without asking anyone', async () => {
    const { service, hub, saved } = rig();
    const r = await service.setManualVod(1, { on: true, track: '3' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.manualVod, { track: 3, liveTrack: 1, clash: false, at: '2026-12-21T23:30:00.000Z' });
    assert.deepEqual(saved.get('1:music').manualVod, { track: 3, liveTrack: 1, at: '2026-12-21T23:30:00.000Z' });
    const g = service.gateOf(1);   // synchronous readers (the media page status) see it at once
    assert.equal(g.vodSafe, true);
    assert.equal(g.vodTrack, 3);
    assert.equal(g.liveTrack, 1);
    assert.equal(g.manual, true);
    assert.equal(g.studio, false);
    assert.deepEqual(await service.prepare(1), { ok: true, vodTrack: 3, manual: true });
    assert.equal(hub.dispatched, 0, 'no Studio to ask');
    assert.equal((await service.gateFor(2)).vodSafe, false, "another streamer's gate is untouched");
    const st = await service.status(1);
    assert.equal(st.vod.vodSafe, true);
    assert.equal(st.vod.manual, true);
    assert.equal(st.studioOnline, false);
});

test('a track outside 1 to 6 is refused and nothing is stored', async () => {
    const { service, saved } = rig();
    for (const track of [0, 7, 'x', null, undefined]) {
        const r = await service.setManualVod(1, { on: true, track });
        assert.equal(r.ok, false);
        assert.match(r.error, /1 to 6/);
    }
    assert.equal(saved.get('1:music'), undefined);
    assert.equal((await service.gateFor(1)).vodSafe, false);
});

test('saving the settings or applying the preset keeps the confirmation (and the player link)', async () => {
    const { service, saved, store } = rig();
    await store.setSettingsKey(1, 'music', { overlay: { keyHash: 'kh', keyEnc: null } });
    await service.setManualVod(1, { on: true, track: 2 });
    const v = await service.saveSettings(1, { volume: 40 });
    assert.equal(v.ok, true);
    assert.equal(saved.get('1:music').volume, 40);
    assert.equal(saved.get('1:music').manualVod.track, 2);
    assert.equal(saved.get('1:music').overlay.keyHash, 'kh');
    await service.applyPreset(1);
    assert.equal(saved.get('1:music').manualVod.track, 2);
    assert.equal((await service.gateFor(1)).vodSafe, true);
});

test('turning it off shuts the gate again', async () => {
    const { service, saved } = rig();
    await service.setManualVod(1, { on: true, track: 2 });
    const r = await service.setManualVod(1, { on: false });
    assert.deepEqual(r, { ok: true, manualVod: null });
    assert.equal('manualVod' in saved.get('1:music'), false);
    assert.equal(service.gateOf(1).vodSafe, false);
    assert.equal((await service.prepare(1)).ok, false);
});

test('a connected Studio always decides: its "not safe" wins over the confirmation, and it is still asked before each song', async () => {
    const { service, hub } = rig({ studio: { vodSafe: false, reason: 'Desktop Audio is on the VOD track.' } });
    await service.setManualVod(1, { on: true, track: 2 });
    const g = await service.gateFor(1);
    assert.equal(g.vodSafe, false);
    assert.equal(g.studio, true);
    assert.equal(g.manual, false);
    assert.match(g.reason, /Desktop Audio/);
    await service.prepare(1);
    assert.equal(hub.dispatched, 1, 'Studio was asked, not skipped');
    hub.studio = { vodSafe: true, vodTrack: 5 };
    const ok = await service.gateFor(1);
    assert.equal(ok.vodSafe, true);
    assert.equal(ok.vodTrack, 5, "Studio's track, not the streamer's");
    hub.studio = null;   // Studio closes: the confirmation applies again
    assert.equal((await service.gateFor(1)).vodTrack, 2);
});

test('a confirmation saved elsewhere (another process, a restart) is picked up on the next read', async () => {
    const { service, store } = rig();
    await store.setSettingsKey(1, 'music', { manualVod: { track: 4, at: '2026-12-21T00:00:00.000Z' } });
    assert.equal(service.gateOf(1).vodSafe, false, 'nothing read yet');
    assert.equal((await service.gateFor(1)).vodTrack, 4);
    assert.equal(service.gateOf(1).vodTrack, 4);
    assert.deepEqual(await service.prepare(1), { ok: true, vodTrack: 4, manual: true });
});

test("a settings read that fails saves nothing (the other settings are never wiped)", async () => {
    const { service, saved, store } = rig();
    await store.setSettingsKey(1, "music", { volume: 30, overlay: { keyHash: "kh" } });
    store.getSettingsKey = async () => { throw new Error("database away"); };
    await assert.rejects(service.setManualVod(1, { on: true, track: 2 }), /database away/);
    assert.deepEqual(saved.get("1:music"), { volume: 30, overlay: { keyHash: "kh" } });
});

// 2026-12-29: a streamer had the stream and the Twitch VOD both on track 1. Taking the music off "VOD track 1" took it off
// the stream as well: she heard it (monitoring), her viewers did not. The page now asks for both tracks and refuses one track.
test('the stream track is stored with the VOD track; the same track for both is refused and nothing is stored', async () => {
    const { service, saved } = rig();
    for (const [track, liveTrack] of [[1, 1], [1, undefined], [3, '3'], ['2', 2]]) {
        const r = await service.setManualVod(1, { on: true, track, liveTrack });
        assert.equal(r.ok, false, `VOD ${track} / stream ${liveTrack}`);
        assert.equal(r.error, sameTrackError(Number(track)));
        assert.match(r.error, /cannot reach viewers without ending up in the VOD/);
    }
    for (const liveTrack of [0, 7, 'x']) assert.match((await service.setManualVod(1, { on: true, track: 2, liveTrack })).error, /your stream uses, 1 to 6/);
    assert.equal(saved.get('1:music'), undefined);
    assert.equal((await service.gateFor(1)).vodSafe, false);
    const ok = await service.setManualVod(1, { on: true, track: 1, liveTrack: 2 });
    assert.equal(ok.ok, true, 'any two different tracks are fine, VOD on 1 included');
    assert.deepEqual(saved.get('1:music').manualVod, { track: 1, liveTrack: 2, at: '2026-12-21T23:30:00.000Z' });
    const g = await service.gateFor(1);
    assert.equal(g.vodTrack, 1);
    assert.equal(g.liveTrack, 2);
});

test('an older confirmation with both on one track keeps the gate open (it is VOD-safe) and is marked as a clash for the page', async () => {
    const { service, store } = rig();
    await store.setSettingsKey(1, 'music', { manualVod: { track: 1, at: '2026-12-25T00:32:18.188Z' } });
    const own = await service.manualVodOf(1);
    assert.deepEqual(own, { track: 1, liveTrack: 1, clash: true, at: '2026-12-25T00:32:18.188Z' });
    const g = await service.gateFor(1);
    assert.equal(g.vodSafe, true, 'songs are not suddenly held mid-stream');
    assert.equal(g.vodTrack, 1);
});
