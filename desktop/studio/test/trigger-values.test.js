'use strict';
/* 0.2.18 (stream bot wave 4): a trigger's values (MIDI note, file line, program name ...) go to the automation as {args.*}
 * only when the trigger's "Send what it saw" box is ticked, and obs.read answers through the router. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateTrigger, triggerValues } = require('../src/main/triggers');
const { createConfig } = require('../src/main/config');
const { createExtras } = require('../src/main/extras');
const { createUio } = require('../src/main/uio');
const { createRouter } = require('../src/main/router');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const act = { kind: 'automation', automationId: 7, automationName: 'Boss' };
const fakeSafe = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`x${s}`), decryptString: (b) => String(b).slice(1) };

test('sendValues is off by default, and only an automation can have it', () => {
    const base = { source: 'process', match: { name: 'Game.exe' }, action: act };
    assert.equal(validateTrigger(base).value.sendValues, false);
    assert.equal(validateTrigger({ ...base, sendValues: 'yes' }).value.sendValues, false, 'only a real true turns it on');
    assert.equal(validateTrigger({ ...base, sendValues: true }).value.sendValues, true);
    const studioAction = { ...base, action: { kind: 'action', type: 'obs.scene', params: { scene: 'Game' } }, sendValues: true };
    assert.equal(validateTrigger(studioAction).value.sendValues, false, 'Studio\'s own actions never send anything');
});

test('triggerValues: what each source passes, as short text with no control characters', () => {
    assert.deepEqual(triggerValues('midi', { kind: 'note_on', channel: 3, number: 60, velocity: 99, device: 'Pad' }),
        { device: 'Pad', kind: 'note_on', channel: '3', number: '60', note: '60', velocity: '99' });
    assert.deepEqual(triggerValues('midi', { kind: 'note_off', channel: 1, number: 61, value: 0 }),
        { kind: 'note_off', channel: '1', number: '61', note: '61', velocity: '0' });
    assert.deepEqual(triggerValues('midi', { kind: 'cc', channel: 1, number: 7, value: 127 }), { kind: 'cc', channel: '1', number: '7', value: '127' });
    assert.deepEqual(triggerValues('gamepad', { pad: 'xinput:0', control: 'A', down: true }), { pad: 'xinput:0', control: 'A' });
    assert.deepEqual(triggerValues('mouse', { button: 'middle', mods: ['ctrl'] }), { button: 'middle' });
    assert.deepEqual(triggerValues('file', { type: 'file.line', folder: 'Stream', file: 'game.log', line: 'boss\u0000down\r\n' }),
        { folder: 'Stream', file: 'game.log', line: 'boss down  ' });
    assert.deepEqual(triggerValues('file', { type: 'file.changed', folder: 'Stream', file: 'a.txt' }), { folder: 'Stream', file: 'a.txt' }, 'no line for a change');
    assert.deepEqual(triggerValues('process', { type: 'process.started', name: 'game.exe' }), { program: 'game.exe' });
    assert.deepEqual(triggerValues('telepathy', { x: 1 }), {});
    assert.deepEqual(triggerValues('process', {}), {}, 'nothing empty is sent');
    assert.equal(triggerValues('file', { type: 'file.line', line: 'x'.repeat(2000) }).line.length, 500);
    assert.equal(triggerValues('midi', { device: 'd'.repeat(300) }).device.length, 64);
    for (const v of Object.values(triggerValues('file', { type: 'file.line', folder: 'F', file: 'f', line: 'a\u001fb' }))) assert.doesNotMatch(v, /[\u0000-\u001f]/);
});

test('extras: a trigger sends its values only when ticked; main adds args to automations.run only when there are some', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-trvals-'));
    const config = createConfig({ dir, safeStorage: fakeSafe });
    const ran = [];
    const handlers = new Map();
    const hook = { on() {}, off() {}, start() {}, stop() {} };
    const extras = createExtras({ config, obs: { connected: false, async call() { return {}; } }, uio: createUio({ load: () => ({ uIOhook: hook, UiohookKey: {} }) }),
        helperPath: null, runAction: async (a, title, args) => { ran.push({ a, title, args }); } });
    extras.ipc((ch, fn) => handlers.set(ch, fn), { pickFolder: async () => dir });
    try {
        await handlers.get('triggers:save')({ triggers: [
            { id: 'quiet', source: 'process', match: { name: 'Game.exe' }, action: act, cooldownSec: 0 },
            { id: 'loud', source: 'process', match: { name: 'Other.exe' }, action: act, cooldownSec: 0, sendValues: true },
        ] });
        assert.deepEqual(config.get().triggers.map((t) => t.sendValues), [false, true], 'saved as ticked');
        extras._parts.runner.handle('process', { type: 'process.started', name: 'game.exe' });
        extras._parts.runner.handle('process', { type: 'process.started', name: 'other.exe' });
        await new Promise((r) => setImmediate(r));
        assert.equal(ran.length, 2);
        assert.equal(ran[0].args, null, 'unticked: only the automation id goes');
        assert.deepEqual(ran[1].args, { program: 'other.exe' });
    } finally {
        extras.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    const main = read('src', 'main', 'main.js');
    assert.match(main, /async function runBindingAction\(action, title, args = null\)/);
    assert.match(main, /automations\.run', \{ automationId: action\.automationId, \.\.\.\(args && Object\.keys\(args\)\.length \? \{ args \} : \{\}\) \}/);
    assert.match(main, /runAction: \(action, title, args\) => runBindingAction\(action, title, args\)/);
    assert.match(main, /return runBindingAction\(b\.action, `Hotkey \$\{b\.accelerator\}`\);/, 'hotkeys never send values');
});

test('window: the Send what it saw box, unticked for a new trigger, saved only for an automation', () => {
    const html = read('src', 'renderer', 'index.html');
    assert.match(html, /<label class="check" id="tr-send-row"><input type="checkbox" id="tr-send"> Send what it saw to the automation/);
    assert.doesNotMatch(html, /id="tr-send" checked/);
    const js = read('src', 'renderer', 'extras.js');
    assert.match(js, /\$\('tr-send'\)\.checked = false;/);
    assert.match(js, /sendValues: kind === 'automation' && \$\('tr-send'\)\.checked/);
});

test('obs.read through the router: announced as obsread, read-only, value as text', async () => {
    const calls = [];
    const obs = { connected: true, async call(t) { calls.push(t); if (t === 'GetCurrentProgramScene') return { sceneName: 'Just Chatting' }; if (t === 'GetInputMute') return { inputMuted: true }; return {}; } };
    const router = createRouter({ obs, sound: { play() {}, stop() {} }, library: { list: () => [] }, keys: { send() {} }, screenshotDir: os.tmpdir() });
    assert.ok(router.capabilities().includes('obsread'));
    assert.deepEqual(await router.run('obs.read', { what: 'scene' }), { ok: true, result: { value: 'Just Chatting' } });
    assert.deepEqual(await router.run('obs.read', { what: 'input_muted', input: 'Mic' }), { ok: true, result: { value: 'yes' } });
    assert.equal((await router.run('obs.read', { what: 'stream_key' })).ok, false, 'only the listed values');
    assert.ok(calls.length && calls.every((t) => /^Get/.test(t)), 'only Get requests');
    obs.connected = false;
    assert.match((await router.run('obs.read', { what: 'scene' })).error, /^obs_not_connected/);
});
