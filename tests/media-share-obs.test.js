/*
 * Media Share in Studio Web's "Add to OBS" list: the server hands it over with the warnings of its own page, only to Studio Web, and
 * Studio Web adds it like an overlay.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const { createMediaShare, vodNotice } = await import('../core/stream-bot/community/media.js');
const { createOverlayService } = await import('../core/stream-bot/overlays/service.js');
const { addOverlay, cleanOverlays } = await import('../dashboard/public/js/studio-web/runner.js');

const box = () => ({ encrypt: (x) => ({ x }), decrypt: ({ x }) => x });
function world({ encryption = box(), gate = { vodSafe: false, reason: 'Studio is not connected.' }, music = true } = {}) {
    const settings = {};
    const store = { getSettingsKey: async (pid, k) => settings[k] ?? null, setSettingsKey: async (pid, k, v) => { settings[k] = v; } };
    const media = createMediaShare({ store, encryption, timers: false, musicRef: { current: music ? { service: { gateOf: () => gate } } : null } });
    const service = createOverlayService({ timers: false, store: {}, ostore: { list: async () => [{ id: 4, type: 'alerts', name: '' }], keyOf: async () => `sbo_${'a'.repeat(32)}` } });
    service.addObsSource(async () => { throw new Error('one that fails takes nothing with it'); });
    service.addObsSource((pid) => media.obsSource(pid));
    return { media, list: async (params) => (await service.onStudioRequest({ profileId: 7 }, 'overlays.list', params)).overlays };
}

test('Studio Web gets it with the warnings of its page and one lasting address; the app, which cannot add it, does not', async () => {
    const w = world();
    assert.deepEqual((await w.list({})).map((o) => o.type), ['alerts']);
    assert.deepEqual((await w.list()).map((o) => o.type), ['alerts']);
    const [, one] = await w.list({ others: true }), [, again] = await w.list({ others: true });
    assert.equal(one.url, again.url);
    assert.equal(one.url, w.media.pageUrl(await w.media.pageKey(7)), 'the address its own page shows');
    assert.match(one.notes[0], /videos on it are muted.*CertiFried Music source, which is kept off your Twitch VOD/);
    assert.equal(one.notes[1], 'VOD protection is off, so videos wait: Studio is not connected. Clips, Kick VODs and your own recordings can still contain the sound.');
    assert.match(one.notes[2], /keep it private/);
    assert.match((await world({ gate: { vodSafe: true } }).list({ others: true }))[1].notes[1], /^VOD protection is on: videos can play\. Clips/);
    assert.match((await world({ music: false }).list({ others: true }))[1].notes[1], /^Song requests are not running/);
    assert.deepEqual([vodNotice({ musicRunning: true, gate: { vodSafe: true } }).ok, vodNotice().ok], [true, false]);
    assert.equal((await world({ encryption: null }).list({ others: true })).length, 1, 'an address that cannot be kept is not offered');
});

test('Studio Web adds it as a browser source with sound, and gives a source of the same name its new address', async () => {
    const [, media] = cleanOverlays(await world().list({ others: true }));
    assert.deepEqual([media.type, media.label, media.sourceName, media.notes.length], ['mediashare', 'Media Share', 'CertiFried Media Share', 3]);
    const inputs = {}, items = [], calls = [];
    const obs = { connected: true, call: async (name, p = {}) => {
        calls.push([name, p]);
        if (/^Get(Stream|Record)Status$/.test(name)) return { outputActive: false };
        if (name === 'GetCurrentProgramScene') return { currentProgramSceneName: 'Main' };
        if (name === 'GetSceneItemList') return { sceneItems: items.map((sourceName) => ({ sourceName })) };
        if (name === 'GetInputList') return { inputs: Object.keys(inputs).map((inputName) => ({ inputName, inputKind: 'browser_source' })) };
        if (name === 'GetInputSettings') return { inputSettings: inputs[p.inputName] };
        if (name === 'CreateInput') { inputs[p.inputName] = p.inputSettings; items.push(p.inputName); }
        if (name === 'SetInputSettings') Object.assign(inputs[p.inputName], p.inputSettings);
        return {};
    } };
    assert.equal((await addOverlay(obs, media)).action, 'add');
    assert.deepEqual([inputs['CertiFried Media Share'].url, inputs['CertiFried Media Share'].reroute_audio], [media.url, true]);
    assert.ok(calls.some(([n]) => n === 'SetInputAudioMonitorType'));
    assert.equal((await addOverlay(obs, media)).action, 'there');
    const fresh = { ...media, url: media.url.replace(/.{32}$/, 'b'.repeat(32)) };
    assert.equal((await addOverlay(obs, fresh)).action, 'update');
    assert.deepEqual([Object.keys(inputs).length, inputs['CertiFried Media Share'].url], [1, fresh.url]);
    const at = (path) => [{ id: 1, url: `https://certifriedmultitool.com/stream/bot/overlay/${path}` }];
    for (const bad of [`alerts/sbs_${'a'.repeat(32)}`, 'mediashare/sbs_short', `mediashare/sbs_${'a'.repeat(32)}/status`]) assert.deepEqual(cleanOverlays(at(bad)), [], bad);
});
