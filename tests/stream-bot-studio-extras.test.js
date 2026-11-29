import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STUDIO_EXTRA_ACTIONS } from '../core/stream-bot/devices/studio-extras.js';
import * as actionsMod from '../core/stream-bot/actions.js';

/*
 * The CertiFried Studio 0.2.15 catalogue entries (core/stream-bot/devices/studio-extras.js): every action is carried out by
 * Studio, named by a capability Studio 0.2.15 announces, handled in Studio's source, and validated here before it is saved.
 * No database: the catalogue is pure.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const studioSrc = (() => {
    const out = [];
    (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.js')) out.push(fs.readFileSync(p, 'utf8')); } })(path.join(root, 'desktop/studio/src/main'));
    return out.join('\n');
})();
for (const def of STUDIO_EXTRA_ACTIONS) actionsMod.registerActionType({ ...def });
const check = (steps) => actionsMod.validateActions(steps, {});

test('every 0.2.15 action is a Studio action with a capability Studio announces and a handler in Studio', () => {
    const caps = new Set(['obsextra', 'midi', 'files', 'vts', 'voicemod', 'wavelink', 'lumia', 'tits', 'obsbot']);
    assert.ok(studioSrc.includes("'obsextra', 'obsread', ...extraCapabilities()"), 'the router announces obsextra (and obsread from 0.2.18)');
    assert.ok(studioSrc.includes("capabilities: () => ['midi', 'files', ...APPS]"), 'extras.js announces midi, files and the apps');
    const types = new Set();
    for (const d of STUDIO_EXTRA_ACTIONS) {
        assert.equal(d.target, 'studio', d.type);
        assert.ok(caps.has(d.capability), `${d.type}: ${d.capability}`);
        assert.ok(studioSrc.includes(`'${d.type}'`), `${d.type} is handled in desktop/studio`);
        assert.ok(actionsMod.isClientAction(d.type), `${d.type} registered as a client action`);
        assert.ok(!types.has(d.type), `${d.type} once`);
        types.add(d.type);
        for (const t of d.templates || []) assert.ok(d.fields.some((f) => f.name === t), `${d.type}: template field ${t} exists`);
    }
    assert.equal(types.size, 32);
    const devIndex = fs.readFileSync(path.join(root, 'core/stream-bot/devices/index.js'), 'utf8');
    assert.ok(devIndex.includes('...STUDIO_EXTRA_ACTIONS]) actionsMod.registerActionType'), 'devices/index.js registers them');
});

test('good steps pass and keep only their own fields', () => {
    const r = check([
        { type: 'obs.media', source: 'Intro', state: 'restart' },
        { type: 'obs.media_file', source: 'Pic', folder: 'Stream files', file: 'clips\\{args.clip}.png' },
        { type: 'obs.transform', source: 'Cam', rotation: '90', flip: 'horizontal', evil: 'x' },
        { type: 'obs.color', source: 'BG', color: '#FF0000' },
        { type: 'obs.raw', request: 'SetCurrentSceneTransition', data: '{"transitionName":"Fade"}' },
        { type: 'midi.send', device: 'loopMIDI Port', kind: 'cc', channel: 2, number: 7, value: 100 },
        { type: 'midi.send', device: 'loopMIDI Port', kind: 'raw', raw: 'F0 7E 7F 06 01 F7' },
        { type: 'file.write', folder: 'Stream files', file: 'last-follower.txt', text: '{user}', mode: 'overwrite' },
        { type: 'file.read_line', folder: 'Stream files', file: 'quotes.txt', line: 'number', number: 3, textSource: 'Quote' },
        { type: 'vts.move', x: 0.5, seconds: 1 },
        { type: 'voicemod.toggle', what: 'mute_mic', state: 'on' },
        { type: 'wavelink.channel', channel: 'Music', level: 40 },
        { type: 'lumia.color', color: '#14640a', brightness: 50 },
        { type: 'tits.throw', item: 'Tomato', count: 500 },
        { type: 'obsbot.preset', preset: '2', series: 'tail' },
        { type: 'obsbot.tracking', mode: 'closeup', series: 'meet' },
    ]);
    assert.deepEqual(r.errors, []);
    assert.equal(r.value[2].evil, undefined);
    assert.equal(r.value[2].rotation, 90);
    assert.equal(r.value[3].color, '#ff0000');
    assert.equal(r.value[13].count, 100, 'counts are capped');
    assert.equal(r.value[14].preset, 2);
    assert.deepEqual([r.value[15].mode, r.value[15].series], ['closeup', 'meet'], '0.2.26: Meet cameras are a tracking choice');
    for (const v of r.value) assert.equal(typeof v.queueSeconds, 'number', `${v.type}: Studio actions queue like the others`);
});

test('bad steps are refused with plain reasons', () => {
    const bad = [
        [{ type: 'obs.media_file', source: 'Pic', folder: 'Stream files', file: 'C:\\Windows\\win.ini' }, /not a full path/],
        [{ type: 'obs.media_file', source: 'Pic', folder: 'Stream files', file: '..\\secret.png' }, /not a full path/],
        [{ type: 'file.write', folder: '', file: 'a.txt', text: 'x' }, /folders you allowed in Studio/],
        [{ type: 'obs.transform', source: 'Cam' }, /set a position/],
        [{ type: 'obs.transform', source: 'Cam', rotation: '999' }, /rotation is -360 to 360/],
        [{ type: 'obs.raw', request: 'getsomething' }, /request name/],
        [{ type: 'obs.raw', request: 'GetVersion', data: '[1,2]' }, /JSON object/],
        [{ type: 'obs.raw', request: 'GetVersion', data: '{bad' }, /must be JSON/],
        [{ type: 'midi.send', device: '', kind: 'note', number: 60 }, /MIDI output/],
        [{ type: 'midi.send', device: 'X', kind: 'note', number: 200 }, /0 to 127/],
        [{ type: 'midi.send', device: 'X', kind: 'pitch', value: 9000 }, /-8192 to 8191/],
        [{ type: 'midi.send', device: 'X', kind: 'raw', raw: 'hello' }, /hex/],
        [{ type: 'file.read_line', folder: 'F', file: 'a.txt', line: 'number', number: 0, textSource: 'T' }, /starts at 1/],
        [{ type: 'file.read_line', folder: 'F', file: 'a.txt' }, /OBS text source/],
        [{ type: 'vts.move', seconds: 1 }, /where to move/],
        [{ type: 'wavelink.mix', mix: 'Stream Mix' }, /mute, unmute/],
        [{ type: 'obs.color', source: 'BG', color: 'red' }, /pick the colour/],
        [{ type: 'obsbot.zoom', zoom: 101 }, /0 to 100/],
        [{ type: 'lumia.tts', text: ' ' }, /enter the text/],
    ];
    for (const [step, re] of bad) {
        const r = check([step]);
        assert.ok(!r.ok && r.errors.some((e) => re.test(e)), `${step.type}: ${r.errors.join(' | ')}`);
    }
});

test('Studio receives the rendered template fields and nothing else', async () => {
    const step = check([{ type: 'file.write', folder: 'Stream files', file: '{args.name}.txt', text: 'Thanks {user}', mode: 'line' }]).value[0];
    const params = await actionsMod.clientParams(step, async (t) => t.replace('{args.name}', 'followers').replace('{user}', 'Juniper'));
    assert.deepEqual(params, { folder: 'Stream files', file: 'followers.txt', text: 'Thanks Juniper', mode: 'line' });
    const vts = check([{ type: 'vts.hotkey', hotkey: '{arg1}' }]).value[0];
    assert.deepEqual(await actionsMod.clientParams(vts, async () => 'Wave'), { hotkey: 'Wave' });
});
