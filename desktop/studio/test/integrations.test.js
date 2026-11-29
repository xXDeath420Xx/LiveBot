'use strict';
/* 0.2.15 (W3.6): VTube Studio, Voicemod, Wave Link 3, Lumia Stream, T.I.T.S. and OBSBOT, each against a fake app on 127.0.0.1. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const dgram = require('node:dgram');
const { WebSocketServer } = require('ws');
const { createVtubeStudio, VTS_SECRET } = require('../src/main/integrations/vtubestudio');
const { createVoicemod, VOICEMOD_SECRET } = require('../src/main/integrations/voicemod');
const { createWaveLink } = require('../src/main/integrations/wavelink');
const { createLumia, LUMIA_SECRET } = require('../src/main/integrations/lumia');
const { createTits } = require('../src/main/integrations/tits');
const { createObsbot, encodeOsc, decodeOsc } = require('../src/main/integrations/obsbot');

/** A WebSocket app on 127.0.0.1: handler(msg, socket, req) → reply object or undefined. */
async function fakeApp(handler) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((r) => wss.once('listening', r));
    const got = [];
    const heads = [];
    wss.on('connection', (ws, req) => {
        heads.push(req.headers);
        ws.on('message', (d) => {
            const m = JSON.parse(String(d));
            got.push(m);
            const r = handler(m, ws, req);
            if (r !== undefined) ws.send(JSON.stringify(r));
        });
    });
    return { port: wss.address().port, got, heads, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(r); }) };
}
function secrets() {
    const box = new Map();
    return { box, getSecret: (n) => box.get(n) ?? null, setSecret: (n, v) => { if (v == null) box.delete(n); else box.set(n, v); } };
}
async function freePort() {
    const s = http.createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const p = s.address().port;
    await new Promise((r) => s.close(r));
    return p;
}

test('VTube Studio: approval once, token kept as a secret, hotkey/model/expression/move by name, revoked token cleared', async () => {
    let allowed = 'tok-123';
    const app = await fakeApp((m) => {
        const r = (messageType, data) => ({ apiName: 'VTubeStudioPublicAPI', apiVersion: '1.0', requestID: m.requestID, messageType, data });
        switch (m.messageType) {
            case 'AuthenticationTokenRequest': return r('AuthenticationTokenResponse', { authenticationToken: allowed });
            case 'AuthenticationRequest': return r('AuthenticationResponse', { authenticated: m.data.authenticationToken === allowed });
            case 'HotkeysInCurrentModelRequest': return r('HotkeysInCurrentModelResponse', { availableHotkeys: [{ name: 'Wave', hotkeyID: 'h1' }, { name: 'Cry', hotkeyID: 'h2' }] });
            case 'AvailableModelsRequest': return r('AvailableModelsResponse', { availableModels: [{ modelName: 'Fox', modelID: 'm1' }] });
            case 'ExpressionStateRequest': return r('ExpressionStateResponse', { expressions: [{ name: 'Happy', file: 'happy.exp3.json', active: false }] });
            default: return r(`${m.messageType.replace(/Request$/, '')}Response`, {});
        }
    });
    const sec = secrets();
    const settings = { enabled: false, port: app.port };
    const vts = createVtubeStudio({ getSettings: () => settings, ...sec });
    await assert.rejects(vts.handlers()['vts.hotkey']({ hotkey: 'Wave' }), { code: 'vts_off' });
    settings.enabled = true;
    await assert.rejects(vts.handlers()['vts.hotkey']({ hotkey: 'Wave' }), { code: 'needs_approval' }, 'an action never pops up an approval by itself');
    const lists = await vts.check();
    assert.deepEqual(lists, { hotkeys: ['Wave', 'Cry'], models: ['Fox'], expressions: ['happy.exp3.json'] });
    assert.equal(sec.box.get(VTS_SECRET), 'tok-123');
    assert.equal(app.got.find((m) => m.messageType === 'AuthenticationTokenRequest').data.pluginName, 'CertiFried Studio');
    assert.deepEqual(await vts.handlers()['vts.hotkey']({ hotkey: 'cry' }), { hotkey: 'Cry' });
    assert.equal(app.got.find((m) => m.messageType === 'HotkeyTriggerRequest').data.hotkeyID, 'h2');
    assert.deepEqual(await vts.handlers()['vts.model']({ model: 'Fox' }), { model: 'Fox' });
    assert.deepEqual(await vts.handlers()['vts.expression']({ expression: 'happy', state: 'on' }), { expression: 'happy.exp3.json', active: true });
    await vts.handlers()['vts.move']({ x: 0.5, size: 20, seconds: 1 });
    assert.deepEqual(app.got.find((m) => m.messageType === 'MoveModelRequest').data, { timeInSeconds: 1, valuesAreRelativeToModel: false, positionX: 0.5, size: 20 });
    await assert.rejects(vts.handlers()['vts.hotkey']({ hotkey: 'Nope' }), { code: 'not_found' });
    assert.equal(vts.status().state, 'connected');
    assert.equal(JSON.stringify(vts.status()).includes('tok-123'), false, 'the status never carries the token');
    // VTube Studio forgot the plugin: the token is dropped and the next action says to connect again
    allowed = 'other';
    vts.close();
    await assert.rejects(vts.handlers()['vts.hotkey']({ hotkey: 'Wave' }), { code: 'needs_approval' });
    assert.equal(sec.box.has(VTS_SECRET), false);
    vts.close();
    await app.close();
});

test('Voicemod: registers with the saved key first, tries the fixed ports, voice by name, toggles to a state, sounds', async () => {
    const state = { voiceChanger: false };
    const app = await fakeApp((m) => {
        const r = (actionObject) => ({ actionType: m.action, id: m.id, actionObject });
        switch (m.action) {
            case 'registerClient': return m.payload.clientKey === 'good' ? { id: m.id, payload: { status: { code: 200, description: 'Connection established' } } } : { id: m.id, payload: { status: { code: 401, description: 'error' } } };
            case 'getVoices': return r({ voices: [{ id: 'robot', friendlyName: 'Robot' }, { id: 'cave', friendlyName: 'Cave' }] });
            case 'toggleVoiceChanger': state.voiceChanger = !state.voiceChanger; return r({ value: state.voiceChanger });
            case 'getAllSoundboard': return r({ soundboards: [{ name: 'Memes', sounds: [{ id: '80', name: 'Airhorn' }] }] });
            default: return r({});
        }
    });
    const dead = await freePort();
    const sec = secrets();
    const settings = { enabled: true };
    const vm = createVoicemod({ getSettings: () => settings, ...sec, ports: [dead, app.port], timeoutMs: 500 });
    await assert.rejects(vm.handlers()['voicemod.voice']({ voice: 'robot' }), { code: 'needs_key' });
    sec.setSecret(VOICEMOD_SECRET, 'bad');
    await assert.rejects(vm.check(), { code: 'needs_key' });
    sec.setSecret(VOICEMOD_SECRET, 'good');
    assert.deepEqual(await vm.check(), { voices: ['Robot', 'Cave'], sounds: ['Airhorn'] });
    assert.equal(app.got.filter((m) => m.action === 'registerClient').length, 2);
    assert.deepEqual(await vm.handlers()['voicemod.voice']({ voice: 'cave' }), { voice: 'Cave' });
    assert.deepEqual(app.got.find((m) => m.action === 'loadVoice').payload, { voiceID: 'cave' });
    await vm.handlers()['voicemod.voice']({ voice: 'none' });
    assert.equal(app.got.filter((m) => m.action === 'loadVoice').pop().payload.voiceID, 'nofx');
    assert.deepEqual(await vm.handlers()['voicemod.toggle']({ what: 'voice_changer', state: 'on' }), { what: 'voice_changer', on: true });
    assert.deepEqual(await vm.handlers()['voicemod.toggle']({ what: 'voice_changer', state: 'on' }), { what: 'voice_changer', on: true }, 'already on: toggled twice, stays on');
    assert.deepEqual(await vm.handlers()['voicemod.sound']({ sound: 'airhorn' }), { sound: 'Airhorn' });
    assert.deepEqual(app.got.find((m) => m.action === 'playMeme').payload, { FileName: '80', IsKeyDown: true });
    await vm.handlers()['voicemod.beep']({ state: 'on' });
    assert.equal(app.got.find((m) => m.action === 'setBeepSound').payload.badLanguage, 1);
    await assert.rejects(vm.handlers()['voicemod.toggle']({ what: 'nuke' }), { code: 'bad_params' });
    vm.close();
    await app.close();
});

test('Wave Link 3: finds the EWL port, Origin streamdeck://, sets channel and mix levels on Wave Link\'s own scale', async () => {
    const other = await fakeApp((m) => ({ jsonrpc: '2.0', id: m.id, result: { appID: 'SOMETHING' } }));
    const app = await fakeApp((m) => {
        const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
        if (m.method === 'getApplicationInfo') return ok({ appID: 'EWL', interfaceRevision: 1 });
        if (m.method === 'getChannels') return ok({ channels: [{ id: 'c1', name: 'Music', isMuted: false, level: 0.8, mixes: [{ id: 'mx1', isMuted: false, level: 0.5 }] }] });
        if (m.method === 'getMixes') return ok({ mixes: [{ id: 'mx1', name: 'Stream Mix', isMuted: false, level: 1 }] });
        return ok({});
    });
    const settings = { enabled: true };
    const wl = createWaveLink({ getSettings: () => settings, readPortFile: () => null, ports: [other.port, app.port], timeoutMs: 500 });
    assert.deepEqual(await wl.check(), { channels: ['Music'], mixes: ['Stream Mix'] });
    assert.equal(app.heads[0].origin, 'streamdeck://');
    await wl.handlers()['wavelink.channel']({ channel: 'music', state: 'toggle', level: 40 });
    assert.deepEqual(app.got.find((m) => m.method === 'setChannel').params, { id: 'c1', isMuted: true, level: 0.4 });
    await wl.handlers()['wavelink.channel']({ channel: 'Music', mix: 'Stream Mix', state: 'mute' });
    assert.deepEqual(app.got.filter((m) => m.method === 'setChannel').pop().params, { id: 'c1', mixes: [{ id: 'mx1', isMuted: true }] });
    await wl.handlers()['wavelink.mix']({ mix: 'stream mix', level: 75 });
    assert.deepEqual(app.got.find((m) => m.method === 'setMix').params, { id: 'mx1', level: 0.75 });
    await assert.rejects(wl.handlers()['wavelink.mix']({ mix: 'stream mix' }), { code: 'bad_params' });
    await assert.rejects(wl.handlers()['wavelink.channel']({ channel: 'Nope', state: 'mute' }), { code: 'not_found' });
    await assert.rejects(wl.handlers()['wavelink.mix']({ mix: 'Stream Mix', level: 150 }), { code: 'bad_params' });
    settings.enabled = false;
    await assert.rejects(wl.handlers()['wavelink.mix']({ mix: 'x', level: 1 }), { code: 'wavelink_off' });
    wl.close();
    await other.close();
    await app.close();
});

test('Lumia Stream: token only in the request to 127.0.0.1, command, colour, default, tts; refused token says so', async () => {
    const got = [];
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            got.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null, host: req.headers.host });
            if (!req.url.includes('token=good')) { res.writeHead(401); res.end('{}'); return; }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(req.url.startsWith('/api/retrieve') ? JSON.stringify({ data: { options: { 'chat-command': { values: ['blue', 'party'] } } } }) : '{"status":true}');
        });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const sec = secrets();
    const settings = { enabled: true, port: srv.address().port };
    const lumia = createLumia({ getSettings: () => settings, ...sec });
    await assert.rejects(lumia.check(), { code: 'needs_key' });
    sec.setSecret(LUMIA_SECRET, 'bad');
    await assert.rejects(lumia.check(), { code: 'needs_key' });
    sec.setSecret(LUMIA_SECRET, 'good');
    assert.deepEqual(await lumia.check(), { commands: ['blue', 'party'] });
    await lumia.handlers()['lumia.command']({ command: 'party' });
    await lumia.handlers()['lumia.color']({ color: '#14640A', brightness: 50, durationMs: 4000 });
    await lumia.handlers()['lumia.default']({});
    await lumia.handlers()['lumia.tts']({ text: 'hello' });
    const sends = got.filter((g) => g.url.startsWith('/api/send'));
    assert.deepEqual(sends.map((g) => g.body), [
        { type: 'chat-command', params: { value: 'party' } },
        { type: 'rgb-color', params: { value: { r: 20, g: 100, b: 10 }, brightness: 50, transition: 0, duration: 4000 } },
        { type: 'to-default', params: {} },
        { type: 'tts', params: { value: 'hello' } },
    ]);
    assert.ok(got.every((g) => g.host.startsWith('127.0.0.1:')));
    await assert.rejects(lumia.handlers()['lumia.color']({ color: 'blue' }), { code: 'bad_params' });
    assert.equal(JSON.stringify(lumia.status()).includes('good'), false);
    await new Promise((r) => srv.close(r));
    await assert.rejects(lumia.handlers()['lumia.default']({}), { code: 'not_running' });
});

test('T.I.T.S.: throws items and activates triggers by name', async () => {
    const app = await fakeApp((m) => {
        const r = (messageType, data) => ({ apiName: 'TITSPublicApi', apiVersion: '1.0', requestID: m.requestID, messageType, data });
        if (m.messageType === 'TITSItemListRequest') return r('TITSItemListResponse', { items: [{ ID: 'i1', name: 'Tomato' }, { ID: 'i2', name: 'Shoe' }] });
        if (m.messageType === 'TITSTriggerListRequest') return r('TITSTriggerListResponse', { triggers: [{ ID: 't1', name: 'Rain' }] });
        return r(m.messageType.replace('Request', 'Response'), {});
    });
    const settings = { enabled: true, port: app.port };
    const tits = createTits({ getSettings: () => settings });
    assert.deepEqual(await tits.check(), { items: ['Tomato', 'Shoe'], triggers: ['Rain'] });
    assert.deepEqual(await tits.handlers()['tits.throw']({ item: 'tomato, Shoe', count: 500, delay: 0 }), { items: ['tomato', 'Shoe'], count: 100 });
    assert.deepEqual(app.got.find((m) => m.messageType === 'TITSThrowItemsRequest').data, { items: ['i1', 'i2'], delayTime: 0.1, amountOfThrows: 100, errorOnMissingID: false });
    assert.deepEqual(await tits.handlers()['tits.trigger']({ trigger: 'rain' }), { trigger: 'Rain' });
    assert.equal(app.got.find((m) => m.messageType === 'TITSTriggerActivateRequest').data.triggerID, 't1');
    await assert.rejects(tits.handlers()['tits.throw']({ item: 'piano' }), { code: 'not_found' });
    tits.close();
    await app.close();
    settings.enabled = false;
    await assert.rejects(tits.handlers()['tits.trigger']({ trigger: 'Rain' }), { code: 'tits_off' });
});

test('0.2.26 OBSBOT Meet: tracking goes through Meet/SetAutoFraming (group first, then single for upper, twice for close-up); no presets', async () => {
    const got = [];
    const srv = dgram.createSocket('udp4');
    srv.on('message', (b) => got.push(decodeOsc(b)));
    await new Promise((r) => srv.bind(0, '127.0.0.1', r));
    const bot = createObsbot({ getSettings: () => ({ enabled: true, port: srv.address().port, device: 0 }), timeoutMs: 300, meetStepMs: 5 });
    const run = async (mode) => {
        got.length = 0;
        assert.deepEqual(await bot.handlers()['obsbot.tracking']({ mode, series: 'meet' }), { tracking: mode, series: 'meet' });
        await new Promise((r) => setTimeout(r, 40));
        return got.map((m) => [m.address, m.args]);
    };
    const A = '/OBSBOT/WebCam/Meet/SetAutoFraming';
    assert.deepEqual(await run('off'), [[A, [0, 0]]]);
    assert.deepEqual(await run('normal'), [[A, [0, 2]]]);
    assert.deepEqual(await run('upper'), [[A, [0, 2]], [A, [0, 1]]]);
    assert.deepEqual(await run('closeup'), [[A, [0, 2]], [A, [0, 1]], [A, [0, 1]]]);
    await assert.rejects(bot.handlers()['obsbot.preset']({ preset: 1, series: 'meet' }), { code: 'bad_params', message: /no preset positions/ });
    got.length = 0;
    await bot.handlers()['obsbot.tracking']({ mode: 'upper', series: 'tiny' });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(got.map((m) => [m.address, m.args]), [['/OBSBOT/WebCam/Tiny/SetAiMode', [0, 2]]], 'Tiny cameras are unchanged');
    await new Promise((r) => srv.close(r));
});

test('OBSBOT: OSC over UDP to 127.0.0.1, device then value, check waits for ConnectedResp', async () => {
    assert.deepEqual(decodeOsc(encodeOsc('/OBSBOT/WebCam/General/SetZoom', [{ t: 'i', v: 0 }, { t: 'i', v: 55 }])), { address: '/OBSBOT/WebCam/General/SetZoom', args: [0, 55] });
    assert.deepEqual(decodeOsc(encodeOsc('/a', [{ t: 's', v: 'hey' }, { t: 'f', v: 0.5 }])).args, ['hey', 0.5]);
    assert.throws(() => encodeOsc('no slash', []), { code: 'bad_params' });
    const got = [];
    const srv = dgram.createSocket('udp4');
    let answer = true;
    srv.on('message', (b, rinfo) => {
        const m = decodeOsc(b);
        got.push({ ...m, from: rinfo.address });
        if (m.address === '/OBSBOT/WebCam/General/Connected' && answer) srv.send(encodeOsc('/OBSBOT/WebCam/General/ConnectedResp', [{ t: 'i', v: 1 }]), rinfo.port, rinfo.address);
    });
    await new Promise((r) => srv.bind(0, '127.0.0.1', r));
    const settings = { enabled: true, port: srv.address().port, device: 1 };
    const bot = createObsbot({ getSettings: () => settings, timeoutMs: 300 });
    assert.deepEqual(await bot.check(), { replied: true });
    await bot.handlers()['obsbot.preset']({ preset: 2 });
    await bot.handlers()['obsbot.preset']({ preset: 3, series: 'tail' });
    await bot.handlers()['obsbot.zoom']({ zoom: 42.4 });
    await bot.handlers()['obsbot.tracking']({ mode: 'upper' });
    await bot.handlers()['obsbot.gimbal']({ action: 'left', speed: 30 });
    await bot.handlers()['obsbot.gimbal']({ action: 'reset' });
    await bot.handlers()['obsbot.power']({ state: 'sleep' });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(got.slice(1).map((m) => [m.address, m.args]), [
        ['/OBSBOT/WebCam/Tiny/TriggerPreset', [1, 1]],
        ['/OBSBOT/Camera/Tail/TriggerPreset', [1, 2]],
        ['/OBSBOT/WebCam/General/SetZoom', [1, 42]],
        ['/OBSBOT/WebCam/Tiny/SetAiMode', [1, 2]],
        ['/OBSBOT/WebCam/General/SetGimbalLeft', [1, 30]],
        ['/OBSBOT/WebCam/General/ResetGimbal', [1, 0]],
        ['/OBSBOT/WebCam/General/WakeSleep', [1, 0]],
    ]);
    assert.ok(got.every((m) => m.from === '127.0.0.1'));
    await assert.rejects(bot.handlers()['obsbot.preset']({ preset: 4 }), { code: 'bad_params' });
    answer = false;
    assert.deepEqual(await bot.check(), { replied: false });
    assert.equal(bot.status().state, 'not_running');
    await new Promise((r) => srv.close(r));
});

test('every integration talks to 127.0.0.1 only and keeps keys out of its source and logs', () => {
    const dir = path.join(__dirname, '..', 'src', 'main', 'integrations');
    for (const f of fs.readdirSync(dir)) {
        const src = fs.readFileSync(path.join(dir, f), 'utf8');
        const hosts = src.match(/\b(?:localhost|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|[a-z0-9-]+\.(?:com|net|io|tv|dev))\b/gi) || [];
        for (const h of hosts) assert.ok(h === '127.0.0.1' || /voicemod\.net|node-wave-link|github/i.test(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) && h === '127.0.0.1', `${f}: ${h}`);
        assert.doesNotMatch(src, /logger\?*\.\w+\?*\.\([^)]*token=/i, `${f} logs a token`);
    }
});
