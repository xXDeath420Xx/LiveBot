/*
 * The Loupedeck plugin without Logitech's SDK: the buttons and the dial (src/actions.js), the key file Studio writes
 * (src/link.js), and the whole path from a button to CertiFried through Studio's real local bridge
 * (desktop/studio/src/main/bridge-server.js + remote-control.js) with a fake CertiFried behind it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createDeck, TTS_BUTTONS, VOLUME_STEP } from '../src/actions.js';
import { readKeyFile, keyFilePath, createLink } from '../src/link.js';
import { createStudioClient } from '../src/studio-client.js';

const require = createRequire(import.meta.url);
const { createBridgeServer, generateBridgeToken } = require('../../studio/src/main/bridge-server.js');
const { remoteHandlers } = require('../../studio/src/main/remote-control.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('buttons and the dial send remote.control; the dial stays in 0-100 and learns the real volume', async () => {
    const sent = [];
    let answerVolume = null;
    const deck = createDeck({ link: { request: async (m, p) => { sent.push([m, p]); return { state: answerVolume == null ? {} : { volume: answerVolume } }; } } });
    assert.deepEqual(TTS_BUTTONS.map((b) => b.action), ['skip', 'pause', 'resume', 'mute', 'unmute', 'clear', 'replay']);
    for (const b of TTS_BUTTONS) assert.equal((await deck.press(b.name)).ok, true);
    assert.deepEqual(sent.map(([, p]) => p.action), ['skip', 'pause', 'resume', 'mute', 'unmute', 'clear', 'replay']);
    assert.ok(sent.every(([m, p]) => m === 'remote.control' && p.what === 'tts'));
    assert.equal((await deck.press('nope')).error, 'unknown_action');
    sent.length = 0;
    await deck.turn(2);
    assert.deepEqual(sent.at(-1)[1], { what: 'tts', action: 'volume', value: 80 + 2 * VOLUME_STEP });
    await Promise.all([deck.turn(10), deck.turn(10)]);
    assert.equal(sent.at(-1)[1].value, 100, 'capped at 100');
    await deck.turn(-100);
    assert.equal(sent.at(-1)[1].value, 0);
    answerVolume = 42;
    await deck.press('tts_skip');
    assert.deepEqual(deck.state, { volume: 42, known: true });
    await deck.turn(1);
    assert.equal(sent.at(-1)[1].value, 47);
    const failing = createDeck({ link: { request: async () => { throw Object.assign(new Error('x'), { code: 'not_connected' }); } } });
    assert.deepEqual(await failing.press('tts_skip'), { ok: false, error: 'not_connected' });
});

test('the key file: where it is, what counts as valid, and the link following it', () => {
    assert.equal(keyFilePath({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }), path.join('C:\\Users\\a\\AppData\\Local', 'CertiFried', 'studio-bridge.json'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ld-'));
    const file = path.join(dir, 'k.json');
    assert.equal(readKeyFile(file), null, 'missing');
    fs.writeFileSync(file, '{bad');
    assert.equal(readKeyFile(file), null, 'malformed');
    fs.writeFileSync(file, JSON.stringify({ port: 80, token: 'sdk_abcdefghijklmnop' }));
    assert.equal(readKeyFile(file), null, 'port out of range');
    fs.writeFileSync(file, JSON.stringify({ port: 39720, token: 'not a token' }));
    assert.equal(readKeyFile(file), null);
    fs.writeFileSync(file, JSON.stringify({ port: 39720, token: 'sdk_abcdefghijklmnop', extra: 1 }));
    assert.deepEqual(readKeyFile(file), { port: 39720, token: 'sdk_abcdefghijklmnop' });
    const configured = [];
    const link = createLink({ client: { configure: (c) => configured.push(c), request: async () => ({}), stop() {} }, file, setTimer: () => null, clearTimer: () => {} });
    link.start();
    link.check();
    assert.equal(configured.length, 1, 'only when it changes');
    fs.unlinkSync(file);
    link.check();
    assert.deepEqual(configured.at(-1), { port: 39720, token: '' }, 'turned off in Studio: disconnect');
    link.stop();
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a button press goes through Studio\'s real bridge to CertiFried as remote.control', async () => {
    const token = generateBridgeToken();
    const toServer = [];
    const bridge = createBridgeServer({ port: 0, getToken: () => token, version: '0.2.23',
        handlers: remoteHandlers({ engineCall: async (method, params) => { toServer.push([method, params]); return { ok: true, state: { paused: params.action === 'pause', volume: 70 } }; } }) });
    const { port } = await bridge.start();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ld-'));
    const file = path.join(dir, 'studio-bridge.json');
    fs.writeFileSync(file, JSON.stringify({ port, token }));
    const client = createStudioClient({ pluginVersion: 'loupedeck test' });
    const link = createLink({ client, file, setTimer: () => null, clearTimer: () => {} });
    link.start();
    for (let i = 0; i < 200 && !client.connected; i++) await sleep(10);
    assert.equal(client.connected, true);
    const deck = createDeck({ link });
    assert.deepEqual(await deck.press('tts_pause'), { ok: true, state: { paused: true, volume: 70 } });
    await deck.turn(-2);
    assert.deepEqual(toServer, [['remote.control', { what: 'tts', action: 'pause' }], ['remote.control', { what: 'tts', action: 'volume', value: 60 }]]);
    const list = bridge.status().clientList;
    assert.equal(list[0].app, 'loupedeck');
    link.stop();
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
});
