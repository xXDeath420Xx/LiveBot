import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMusicService } from '../core/stream-bot/music/service.js';

/*
 * 2026-12-23: the Music page's Shuffle button (core/stream-bot/music/service.js setShuffle). It writes the music setting
 * inOrder (= !shuffle) and keeps every other stored key; a failed read saves nothing. In-memory settings, no database.
 * Playing in order after turning shuffle off mid-list is tested with the real player in tests/stream-bot-music.test.js.
 */
function rig() {
    const saved = new Map();
    const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
    const store = {
        getSettingsKey: async (pid, key) => copy(saved.get(`${pid}:${key}`)) ?? null,
        setSettingsKey: async (pid, key, value) => { saved.set(`${pid}:${key}`, copy(value)); },
        getDispatch: async () => null,
    };
    const service = createMusicService({ store, mstore: { listPlaylists: async () => [] }, hub: null });
    return { service, saved, store };
}

test('Shuffle on and off: inOrder flips, the other settings and the player link stay', async () => {
    const { service, saved, store } = rig();
    await store.setSettingsKey(1, 'music', { volume: 40, saveTo: 3, overlay: { keyHash: 'kh' }, manualVod: { track: 2 } });
    assert.deepEqual(await service.setShuffle(1, false), { ok: true, shuffle: false });
    assert.deepEqual(saved.get('1:music'), { volume: 40, saveTo: 3, overlay: { keyHash: 'kh' }, manualVod: { track: 2 }, inOrder: true });
    assert.equal((await service.settingsOf(1)).inOrder, true);
    assert.deepEqual(await service.setShuffle(1, 'true'), { ok: true, shuffle: true });
    assert.equal((await service.settingsOf(1)).inOrder, false);
    assert.equal((await service.settingsOf(1)).volume, 40);
    assert.deepEqual(await service.setShuffle(2, undefined), { ok: true, shuffle: false }, 'anything but true is off');
});

test('a settings read that fails saves nothing', async () => {
    const { service, saved, store } = rig();
    await store.setSettingsKey(1, 'music', { volume: 30 });
    store.getSettingsKey = async () => { throw new Error('database away'); };
    await assert.rejects(service.setShuffle(1, true), /database away/);
    assert.deepEqual(saved.get('1:music'), { volume: 30 });
});
