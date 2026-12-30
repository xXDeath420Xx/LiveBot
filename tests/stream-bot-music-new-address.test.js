/*
 * A new address for the song request player: the page that is open with the old one is closed, so it hears no more songs and no longer counts
 * as the open player. No database, no network.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMusic } from '../core/stream-bot/music/index.js';

test('after a new address the page with the old one is closed', async () => {
    let music = null;
    const store = { prefix: 'stream_bot_', getSettingsKey: async () => structuredClone(music), setSettingsKey: async (pid, key, v) => { music = structuredClone(v); }, getProfile: async () => ({ id: 7, enabled: true, settings: { music } }), listChannels: async () => [] };
    const db = { query: async (sql, p) => (/overlay\.keyHash/.test(sql) ? [music?.overlay?.keyHash === p[0] ? [{ id: 7 }] : []] : [[]]) };
    db.execute = db.query;
    const { service } = createMusic({ db, store, direct: null, resolver: {}, signer: { sign: () => ({ exp: 1, sig: 'x' }), verify: () => true } });
    const old = await service.overlayKey(7);
    const hit = await service.profileForKey(old);
    let closed = 0;
    const heard = [];
    service.player.attachOverlay(7, hit.keyHash, { send: (event) => heard.push(event), close() { closed++; } });
    const fresh = await service.overlayKey(7, { rotate: true });
    assert.notEqual(fresh, old);
    assert.equal(await service.profileForKey(old), null, 'the old address no longer opens');
    assert.equal(closed, 1, 'the page that is open with it is closed');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(heard.at(-1), 'stop', 'and stops playing');
    assert.equal((await service.player.status(7)).overlays, 0, 'nor does it count as the open player');
});
