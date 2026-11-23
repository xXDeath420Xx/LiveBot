'use strict';
/*
 * Studio 0.2.19: obs.add_browser_source can put CertiFried's widgets into a new, hidden-only scene of their own, against the
 * mock obs-websocket server (never a real OBS):
 *   createScene  the "CertiFried widgets" scene is created once, only for a "CertiFried " name, while OBS is idle; every
 *                source in it is hidden; the scene on air and every other scene and source stay as they were
 *   types        overlays.list addresses of every overlay type (heart rate, leaderboard, hype train ...) are accepted, and
 *                a foreign or malformed address still is not
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMockObs } = require('./mock-obs');
const { createObs } = require('../src/main/obs');
const { addBrowserSource } = require('../src/main/obs-sources');
const { cleanOverlays } = require('../src/main/obs-overlays');

const KEY = (c) => `sbo_${c.repeat(32)}`;
const URL_OF = (type, c) => `https://certifriedmultitool.com/stream/bot/overlay/${type}/${KEY(c)}`;
const OVERLAYS = { 22: { id: 22, type: 'heartrate', url: URL_OF('heartrate', 'H') }, 30: { id: 30, type: 'leaderboard', url: URL_OF('leaderboard', 'L') } };
const resolveOverlay = async (id) => OVERLAYS[id] || null;
const FULL = { positionX: 0, positionY: 0, scaleX: 1, scaleY: 1, alignment: 5, boundsType: 'OBS_BOUNDS_NONE' };

async function connected() {
    const mock = await startMockObs();
    const obs = createObs({});
    obs.configure({ enabled: true, host: '127.0.0.1', port: mock.port });
    for (let i = 0; i < 100 && !obs.connected; i++) await new Promise((r) => setTimeout(r, 30));
    assert.ok(obs.connected);
    return { mock, obs, done: async () => { obs.stop(); await mock.close(); } };
}

test('createScene: the widgets scene is made once, every source in it hidden, nothing else touched', async () => {
    const { mock, obs, done } = await connected();
    try {
        const before = JSON.stringify({ scenes: mock.state.scenes, inputs: mock.state.inputs, program: mock.state.program });
        const add = (name, overlayId) => addBrowserSource(obs, {
            name, overlayId, width: 1920, height: 1080, shutdown: true, createScene: true,
            placements: [{ scene: 'CertiFried widgets', transform: FULL }],
        }, { resolveOverlay });
        const a = await add('CertiFried – Heart rate', 22);
        assert.deepEqual(a.scenesCreated, ['CertiFried widgets']);
        assert.equal(a.sceneOnAirUnchanged, true);
        const b = await add('CertiFried – Leaderboard', 30);
        assert.deepEqual(b.scenesCreated, [], 'made only once');
        assert.equal(mock.requests.filter((q) => q.requestType === 'CreateScene').length, 1);
        const items = mock.state.scenes['CertiFried widgets'];
        assert.deepEqual(items.map((i) => [i.source, i.enabled]), [['CertiFried – Heart rate', false], ['CertiFried – Leaderboard', false]], 'all hidden');
        assert.equal(mock.state.inputs['CertiFried – Heart rate'].settings.url, URL_OF('heartrate', 'H'));
        assert.equal(mock.state.inputs['CertiFried – Heart rate'].settings.shutdown, true, 'a hidden widget does not run');
        // everything that was there before is exactly as it was
        const after = JSON.parse(JSON.stringify({ scenes: mock.state.scenes, inputs: mock.state.inputs, program: mock.state.program }));
        delete after.scenes['CertiFried widgets'];
        delete after.inputs['CertiFried – Heart rate'];
        delete after.inputs['CertiFried – Leaderboard'];
        assert.equal(JSON.stringify(after), before);
        assert.ok(!mock.requests.some((q) => ['SetCurrentProgramScene', 'RemoveScene', 'RemoveInput', 'SetSceneItemIndex', 'SetSceneItemEnabled'].includes(q.requestType)));
    } finally { await done(); }
});

test('createScene: refused for a scene not named "CertiFried ...", and nothing is made while OBS is streaming or recording', async () => {
    const { mock, obs, done } = await connected();
    try {
        const add = (scene) => addBrowserSource(obs, { name: 'CertiFried – Heart rate', overlayId: 22, createScene: true, placements: [{ scene, transform: FULL }] }, { resolveOverlay });
        await assert.rejects(add('Widgets'), (e) => e.code === 'bad_params');
        mock.state.record = true;
        await assert.rejects(add('CertiFried widgets'), (e) => e.code === 'obs_live');
        assert.equal(mock.state.scenes['CertiFried widgets'], undefined);
        mock.state.record = false;
        // without createScene a missing scene is still an error, as before
        await assert.rejects(addBrowserSource(obs, { name: 'CertiFried – Heart rate', overlayId: 22, placements: [{ scene: 'CertiFried widgets', transform: FULL }] }, { resolveOverlay }), (e) => e.code === 'scene_not_found');
    } finally { await done(); }
});

test('types: every overlay type the server lists is accepted; foreign or malformed addresses are not', () => {
    const types = ['alerts', 'chat', 'events', 'goal', 'counter', 'nowplaying', 'canvas', 'scene', 'train', 'tipjar', 'credits', 'emotewall', 'poll', 'labels', 'viewers', 'heartrate', 'boss', 'sponsors', 'clock', 'leaderboard', 'widget'];
    const list = cleanOverlays(types.map((t, i) => ({ id: i + 1, type: t, name: t, sourceName: 'CertiFried Overlay', url: URL_OF(t, 'A') })));
    assert.deepEqual(list.map((o) => o.type), types);
    assert.equal(cleanOverlays([{ id: 1, url: URL_OF('heartrate', 'A').replace('certifriedmultitool.com', 'example.com') }]).length, 0, 'another site');
    assert.equal(cleanOverlays([{ id: 1, url: `https://certifriedmultitool.com/stream/bot/overlay/sneaky/${KEY('A')}` }]).length, 0, 'an unknown type');
    assert.equal(cleanOverlays([{ id: 1, url: `${URL_OF('heartrate', 'A')}?x=1` }]).length, 0, 'a query string');
});
