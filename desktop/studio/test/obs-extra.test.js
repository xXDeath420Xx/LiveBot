'use strict';
/* 0.2.15: the OBS media steps (W2.13) and OBS extras (W3.10) in obs-actions.js, against a recording fake OBS. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { runObsAction, OBS_EXTRA_ACTIONS, RAW_ALLOWED } = require('../src/main/obs-actions');
const { createRouter } = require('../src/main/router');

function fakeObs(answers = {}) {
    const calls = [];
    return {
        connected: true, calls,
        async call(type, data) {
            calls.push([type, data]);
            const a = answers[type];
            if (a instanceof Error) throw a;
            return typeof a === 'function' ? a(data) : (a || {});
        },
    };
}
const notFound = () => Object.assign(new Error('not found'), { code: 600 });

test('obs.media: play, pause, restart and toggle from the media state', async () => {
    const obs = fakeObs({ GetMediaInputStatus: { mediaState: 'OBS_MEDIA_STATE_PLAYING' } });
    assert.deepEqual(await runObsAction(obs, 'obs.media', { source: 'Intro', state: 'restart' }), { source: 'Intro', media: 'restart' });
    assert.deepEqual(obs.calls.pop(), ['TriggerMediaInputAction', { inputName: 'Intro', mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' }]);
    assert.equal((await runObsAction(obs, 'obs.media', { source: 'Intro' })).media, 'pause');
    const paused = fakeObs({ GetMediaInputStatus: { mediaState: 'OBS_MEDIA_STATE_PAUSED' } });
    assert.equal((await runObsAction(paused, 'obs.media', { source: 'Intro', state: 'toggle' })).media, 'play');
    await assert.rejects(runObsAction(fakeObs({ TriggerMediaInputAction: notFound() }), 'obs.media', { source: 'Nope', state: 'play' }), { code: 'source_not_found' });
    await assert.rejects(runObsAction(obs, 'obs.media', {}), { code: 'bad_params' });
});

test('obs.media_file: only a file from an allowed folder, the right setting per source kind', async () => {
    const resolveFile = (folder, file) => {
        if (folder !== 'Clips') throw Object.assign(new Error('not on the list'), { code: 'not_allowed' });
        return `C:\\Stream\\Clips\\${file}`;
    };
    const img = fakeObs({ GetInputSettings: { inputKind: 'image_source' } });
    assert.deepEqual(await runObsAction(img, 'obs.media_file', { source: 'Pic', folder: 'Clips', file: 'win.png' }, { resolveFile }), { source: 'Pic', file: 'win.png' });
    assert.deepEqual(img.calls.pop(), ['SetInputSettings', { inputName: 'Pic', inputSettings: { file: 'C:\\Stream\\Clips\\win.png' }, overlay: true }]);
    await assert.rejects(runObsAction(img, 'obs.media_file', { source: 'Pic', folder: 'Clips', file: 'win.mp4' }, { resolveFile }), { code: 'bad_params' });

    const media = fakeObs({ GetInputSettings: { inputKind: 'ffmpeg_source' } });
    await runObsAction(media, 'obs.media_file', { source: 'Clip', folder: 'Clips', file: 'a.mp4' }, { resolveFile });
    assert.deepEqual(media.calls.pop()[1].inputSettings, { local_file: 'C:\\Stream\\Clips\\a.mp4', is_local_file: true });

    const vlc = fakeObs({ GetInputSettings: { inputKind: 'vlc_source' } });
    await runObsAction(vlc, 'obs.media_file', { source: 'V', folder: 'Clips', file: 'b.mkv' }, { resolveFile });
    assert.equal(vlc.calls.pop()[1].inputSettings.playlist[0].value, 'C:\\Stream\\Clips\\b.mkv');

    await assert.rejects(runObsAction(fakeObs({ GetInputSettings: { inputKind: 'text_gdiplus_v3' } }), 'obs.media_file', { source: 'T', folder: 'Clips', file: 'a.png' }, { resolveFile }), { code: 'not_a_media_source' });
    await assert.rejects(runObsAction(img, 'obs.media_file', { source: 'Pic', folder: 'Elsewhere', file: 'a.png' }, { resolveFile }), { code: 'not_allowed' });
    await assert.rejects(runObsAction(img, 'obs.media_file', { source: 'Pic', folder: 'Clips', file: 'a.png' }, {}), { code: 'not_allowed' });
});

test('obs.transform: position, rotation, size and flips keep the current sign', async () => {
    const obs = fakeObs({ GetCurrentProgramScene: { sceneName: 'Main' }, GetSceneItemId: { sceneItemId: 7 }, GetSceneItemTransform: { sceneItemTransform: { scaleX: -1, scaleY: 1 } } });
    const r = await runObsAction(obs, 'obs.transform', { source: 'Cam', x: 100, y: '', rotation: -90, scaleX: 2 });
    assert.equal(r.scene, 'Main');
    const set = obs.calls.find((c) => c[0] === 'SetSceneItemTransform')[1];
    assert.deepEqual(set, { sceneName: 'Main', sceneItemId: 7, sceneItemTransform: { positionX: 100, rotation: 270, scaleX: -2 } });
    obs.calls.length = 0;
    await runObsAction(obs, 'obs.transform', { scene: 'Main', source: 'Cam', flip: 'both' });
    assert.deepEqual(obs.calls.find((c) => c[0] === 'SetSceneItemTransform')[1].sceneItemTransform, { scaleX: 1, scaleY: -1 });
    await assert.rejects(runObsAction(obs, 'obs.transform', { source: 'Cam' }), { code: 'bad_params' });
    await assert.rejects(runObsAction(obs, 'obs.transform', { source: 'Cam', rotation: 999 }), { code: 'bad_params' });
});

test('obs.random_source: shows exactly one of the listed sources', async () => {
    const items = [{ sceneItemId: 1, sourceName: 'A', sceneItemEnabled: true }, { sceneItemId: 2, sourceName: 'B', sceneItemEnabled: false }, { sceneItemId: 3, sourceName: 'C', sceneItemEnabled: true }, { sceneItemId: 4, sourceName: 'Cam', sceneItemEnabled: true }];
    const obs = fakeObs({ GetSceneItemList: { sceneItems: items } });
    const r = await runObsAction(obs, 'obs.random_source', { scene: 'Main', sources: 'a, B, c' }, { random: () => 0.5 });
    assert.deepEqual(r, { scene: 'Main', shown: 'B', from: 3 });
    const sets = obs.calls.filter((c) => c[0] === 'SetSceneItemEnabled').map((c) => [c[1].sceneItemId, c[1].sceneItemEnabled]);
    assert.deepEqual(sets, [[1, false], [2, true], [3, false]], 'Cam is not in the list and is left alone');
    await assert.rejects(runObsAction(obs, 'obs.random_source', { scene: 'Main', sources: 'Nope' }), { code: 'source_not_found' });
});

test('obs.color: a Colour Source gets OBS ABGR; other sources are refused', async () => {
    const obs = fakeObs({ GetInputSettings: { inputKind: 'color_source_v3' } });
    assert.equal((await runObsAction(obs, 'obs.color', { source: 'BG', color: '#FF8000' })).color, '#ff8000');
    assert.equal(obs.calls.pop()[1].inputSettings.color, 0xff0080ff);
    await assert.rejects(runObsAction(fakeObs({ GetInputSettings: { inputKind: 'image_source' } }), 'obs.color', { source: 'X', color: '#000000' }), { code: 'not_a_color_source' });
    await assert.rejects(runObsAction(obs, 'obs.color', { source: 'BG', color: 'red' }), { code: 'bad_params' });
});

test('obs.record_chapter: only while recording', async () => {
    const rec = fakeObs({ GetRecordStatus: { outputActive: true } });
    assert.deepEqual(await runObsAction(rec, 'obs.record_chapter', { name: 'Boss fight' }), { chapter: 'Boss fight' });
    assert.deepEqual(rec.calls.pop(), ['CreateRecordChapter', { chapterName: 'Boss fight' }]);
    await assert.rejects(runObsAction(fakeObs({ GetRecordStatus: { outputActive: false } }), 'obs.record_chapter', {}), { code: 'not_recording' });
});

test('obs.raw: off unless allowed, only the listed requests are sent, data must be a JSON object', async () => {
    const obs = fakeObs({ GetSceneList: { scenes: [{ sceneName: 'Main' }] } });
    await assert.rejects(runObsAction(obs, 'obs.raw', { request: 'GetSceneList' }), { code: 'raw_off' });
    await assert.rejects(runObsAction(obs, 'obs.raw', { request: 'GetSceneList' }, { allowRaw: () => false }), { code: 'raw_off' });
    const allow = { allowRaw: () => true };
    const r = await runObsAction(obs, 'obs.raw', { request: 'GetSceneList' }, allow);
    assert.equal(r.request, 'GetSceneList');
    assert.match(r.response, /Main/);
    const refused = ['GetStreamServiceSettings', 'SetStreamServiceSettings', 'SetProfileParameter', 'SetInputSettings', 'GetInputSettings', 'RemoveScene', 'CreateInput', 'CreateSourceFilter', 'CreateScene',
        'SaveSourceScreenshot', 'GetSourceScreenshot', 'GetSourceFilter', 'GetSourceFilterList', 'SetInputName', 'PressInputPropertiesButton', 'CallVendorRequest', 'SetCurrentSceneTransitionSettings',
        'GetRecordDirectory', 'GetLastReplayBufferReplay', 'OpenSourceProjector', 'SomethingObsAddsLater'];
    for (const request of refused) await assert.rejects(runObsAction(obs, 'obs.raw', { request }, allow), { code: 'raw_blocked' }, request);
    assert.deepEqual(obs.calls.map((c) => c[0]), ['GetSceneList'], 'nothing else reached OBS');
    assert.deepEqual([...RAW_ALLOWED].filter((r) => /Settings|Directory|Screenshot|Path|Create|Remove|Name$/.test(r)), [], 'no settings, files, or anything that adds, removes or renames');
    await assert.rejects(runObsAction(obs, 'obs.raw', { request: 'SetCurrentProgramScene', data: '[1]' }, allow), { code: 'bad_params' });
    await assert.rejects(runObsAction(obs, 'obs.raw', { request: 'SetCurrentProgramScene', data: '{nope' }, allow), { code: 'bad_params' });
    await assert.rejects(runObsAction(obs, 'obs.raw', { request: 'lowercase' }, allow), { code: 'bad_params' });
    await runObsAction(obs, 'obs.raw', { request: 'SetCurrentProgramScene', data: '{"sceneName":"BRB"}' }, allow);
    assert.deepEqual(obs.calls.pop(), ['SetCurrentProgramScene', { sceneName: 'BRB' }]);
});

test('obs.browser_url: no address on this PC or a private network, except the pages of our own overlays', async () => {
    const obs = fakeObs({ GetInputSettings: { inputKind: 'browser_source' } });
    const open = (url, ctx) => runObsAction(obs, 'obs.browser_url', { source: 'Page', url }, ctx);
    for (const url of ['http://127.0.0.1:8080/x', 'http://localhost/x', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.5]/', 'http://10.1.2.3/', 'http://172.20.0.1/', 'http://192.168.1.1/admin',
        'http://169.254.169.254/latest/meta-data', 'http://100.64.0.9/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://router/', 'http://nas.local/', 'http://pc.home.arpa/', 'http://localhost./']) {
        await assert.rejects(open(url), { code: 'not_allowed' }, url);
    }
    assert.deepEqual(obs.calls, [], 'OBS was not asked anything');
    assert.equal((await open('https://example.com/card?x=1')).url, 'https://example.com/card?x=1');
    assert.equal((await open('http://8.8.8.8/')).url, 'http://8.8.8.8/', 'a public number is a site like any other');
    const ctx = { ownPages: () => ['https://certifriedmultitool.com', 'http://127.0.0.1:43392'] };
    assert.equal((await open('http://127.0.0.1:43392/captions', ctx)).url, 'http://127.0.0.1:43392/captions', 'Studio\'s own captions page');
    await assert.rejects(open('http://127.0.0.1:43393/captions', ctx), { code: 'not_allowed' }, 'another port is another program');
    await assert.rejects(open('http://127.0.0.1:43392/captions', { ownPages: () => { throw new Error('no settings'); } }), { code: 'not_allowed' });
});

test('the router passes the folder check and the raw switch through, and announces obsextra', async () => {
    const obs = fakeObs({ GetInputSettings: { inputKind: 'image_source' } });
    let allowed = false;
    const router = createRouter({ obs, sound: {}, library: {}, keys: {}, obsContext: { resolveFile: () => 'C:\\F\\a.png', allowRaw: () => allowed }, extraCapabilities: () => ['midi'] });
    for (const t of OBS_EXTRA_ACTIONS) assert.ok(router.handles(t), t);
    assert.equal((await router.run('obs.media_file', { source: 'Pic', folder: 'F', file: 'a.png' })).ok, true);
    assert.match((await router.run('obs.raw', { request: 'GetVersion' })).error, /^raw_off/);
    allowed = true;
    assert.equal((await router.run('obs.raw', { request: 'GetVersion' })).ok, true);
    assert.deepEqual(router.capabilities().slice(-3), ['obsextra', 'obsread', 'midi']);   // 0.2.18: obsread (obs.read)
    obs.connected = false;
    assert.match((await router.run('obs.media', { source: 'x' })).error, /^obs_not_connected/);
});

// 0.2.18 (stream bot wave 4, O18): obs.read answers with { value } as text, read-only requests only.
test('obs.read: scene, outputs, volume, text and filter as text; unknown values refused', async () => {
    const { runObsAction: run } = require('../src/main/obs-actions');
    const calls = [];
    const obs = { connected: true, async call(t, d) {
        calls.push(t);
        const r = { GetCurrentProgramScene: { sceneName: 'Game' }, GetStreamStatus: { outputActive: true, outputTimecode: '01:02:03.456' }, GetRecordStatus: { outputActive: true, outputPaused: true },
            GetInputVolume: { inputVolumeMul: 0.725 }, GetInputSettings: { inputKind: 'text_gdiplus_v3', inputSettings: { text: 'Hello' } }, GetSourceFilter: { filterEnabled: false } }[t];
        if (!r) throw Object.assign(new Error('nope'), { code: 600 });
        return r;
    } };
    assert.equal((await run(obs, 'obs.read', { what: 'scene' })).value, 'Game');
    assert.equal((await run(obs, 'obs.read', { what: 'stream_time' })).value, '01:02:03');
    assert.equal((await run(obs, 'obs.read', { what: 'recording' })).value, 'paused');
    assert.equal((await run(obs, 'obs.read', { what: 'input_volume', input: 'Mic' })).value, '73');
    assert.equal((await run(obs, 'obs.read', { what: 'text', input: 'T' })).value, 'Hello');
    assert.equal((await run(obs, 'obs.read', { what: 'filter_enabled', source: 'Cam', filter: 'Blur' })).value, 'no');
    await assert.rejects(run(obs, 'obs.read', { what: 'nope' }), /unknown value/);
    assert.ok(calls.every((t) => /^Get/.test(t)));
});
