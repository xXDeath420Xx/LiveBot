'use strict';
/*
 * Cleanup L1 (Ruling R49): the PC voice commands' master volume through the Voicemeeter input strip the Windows default
 * playback device feeds (src/main/pc-vm-master.js). Voicemeeter is src/main/voicemeeter.js over fakeVoicemeeterBinding and
 * the Windows side is a fake pc-audio: nothing here loads the real DLL or changes the PC's real volume.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createVoicemeeter, fakeVoicemeeterBinding } = require('../src/main/voicemeeter');
const { createVmMaster, percentToGain, gainToPercent, virtualInputOf } = require('../src/main/pc-vm-master');

const VM_INPUT = { name: 'Voicemeeter Input', iface: '2- VB-Audio Voicemeeter VAIO' };
const VM_AUX = { name: 'Voicemeeter AUX Input', iface: '2- VB-Audio Voicemeeter VAIO' };
const VM_VAIO3 = { name: 'Voicemeeter VAIO3 Input', iface: '2- VB-Audio Voicemeeter VAIO' };
const SPEAKERS = { name: 'Speakers', iface: 'Realtek USB Audio' };

function fakeAudio({ device = VM_INPUT, volume = 100 } = {}) {
    const calls = [];
    const mixer = { volume, muted: false };
    return {
        calls,
        mixer,
        defaultPlayback: async () => { calls.push(['defaultPlayback']); if (device instanceof Error) throw device; return device; },
        master: async (op, v) => {
            calls.push(op === 'set' ? ['master', op, v] : ['master', op]);
            if (op === 'set') mixer.volume = v;
            else if (op === 'up') mixer.volume = Math.min(100, mixer.volume + 10);
            else if (op === 'down') mixer.volume = Math.max(0, mixer.volume - 10);
            else if (op === 'mute') mixer.muted = true;
            else if (op === 'unmute') mixer.muted = false;
            return { volume: mixer.volume, muted: mixer.muted };
        },
    };
}

/** Voicemeeter (turned off in Studio, as on the owner's PC) over a fake; loads counts the DLL loads. */
function setup({ type = 'potato', running = true, enabled = false, device = VM_INPUT, gain = 0, binding = null, installed = true, writeSettleMs } = {}) {
    const b = binding || fakeVoicemeeterBinding(null, { type, running, labels: { 'Strip[5]': 'Desktop Audio', 'Strip[6]': 'Discord', 'Strip[7]': 'Spotify' } });
    const virtual1 = { basic: 2, banana: 3, potato: 5 }[type];
    if (b.state) b.state.params[`Strip[${virtual1}].Gain`] = gain;
    const x = { loads: 0, binding: b };
    x.vm = createVoicemeeter({ enabled, documentsDir: null, writeSettleMs, locate: async () => (installed ? 'C:\\VB\\VoicemeeterRemote64.dll' : null), loadBinding: () => { x.loads++; return b; } });
    x.audio = fakeAudio({ device });
    x.master = createVmMaster({ audio: x.audio, voicemeeter: () => x.vm, sleep: async () => {} });
    return x;
}
const params = (b) => ({ ...b.state.params });
/** Every param that differs between two snapshots. */
const changed = (before, after) => Object.keys(after).filter((k) => before[k] !== after[k]);

test('R49 mapping: N% → max(-60, 40·log10(N/100)) dB, and back', () => {
    assert.equal(percentToGain(100), 0);
    assert.equal(percentToGain(50), -12);
    assert.equal(percentToGain(30), -20.9);
    assert.equal(percentToGain(40), -15.9);
    assert.equal(percentToGain(0), -60);
    assert.equal(percentToGain(1), -60, '40·log10(0.01) = -80, held at -60');
    assert.equal(gainToPercent(0), 100);
    assert.equal(gainToPercent(-20.9), 30);
    assert.equal(gainToPercent(-15.9), 40);
    assert.equal(gainToPercent(-12), 50);
    assert.equal(gainToPercent(-60), 0);
    assert.equal(gainToPercent(6), 100, 'above 0 dB reads as 100');
    for (let n = 4; n <= 100; n++) assert.equal(gainToPercent(percentToGain(n)), n, `round trip ${n}`);
});

test('R49: which Voicemeeter virtual input a playback device is (by its name, from the VB-Audio driver)', () => {
    assert.equal(virtualInputOf(VM_INPUT), 1);
    assert.equal(virtualInputOf(VM_AUX), 2);
    assert.equal(virtualInputOf(VM_VAIO3), 3);
    assert.equal(virtualInputOf({ name: 'Voicemeeter AUX Input', iface: 'VB-Audio Voicemeeter AUX VAIO' }), 2, 'older driver');
    assert.equal(virtualInputOf({ name: 'Voicemeeter In 4', iface: '2- VB-Audio Voicemeeter VAIO' }), null, 'a hardware strip insert is not a virtual input');
    assert.equal(virtualInputOf({ name: 'Voicemeeter Input', iface: 'Realtek USB Audio' }), null, 'not the VB-Audio driver');
    assert.equal(virtualInputOf(SPEAKERS), null);
    assert.equal(virtualInputOf({ name: 'CABLE Input', iface: 'VB-Audio Virtual Cable' }), null);
    assert.equal(virtualInputOf(null), null);
    assert.equal(virtualInputOf({}), null);
});

test('set 30 → the default device\'s strip (Potato V1 = strip 5) to -20.9 dB; nothing else changes; the integration stays off', async () => {
    const x = setup();
    const before = params(x.binding);
    assert.deepEqual(await x.master.master('set', 30), { volume: 30, muted: false, via: 'voicemeeter', strip: 5, gain: -20.9 });
    assert.deepEqual(changed(before, params(x.binding)), ['Strip[5].Gain'], 'never another strip or bus');
    assert.equal(Math.round(x.binding.state.params['Strip[5].Gain'] * 10) / 10, -20.9);
    assert.deepEqual(x.audio.calls, [['defaultPlayback']], 'the Windows volume is not touched');
    assert.equal(x.binding.state.loggedIn, false, 'logged out again');
    assert.deepEqual(x.vm.status(), { enabled: false, loaded: false, loggedIn: false, dllPath: 'C:\\VB\\VoicemeeterRemote64.dll' });
    assert.equal(x.binding.state.running, true);
});

test('up from -20.9 dB → 40% → -15.9 dB; down goes back to 30%; read from the strip each time', async () => {
    const x = setup({ gain: -20.9 });
    const before = params(x.binding);
    assert.deepEqual(await x.master.master('up'), { volume: 40, muted: false, via: 'voicemeeter', strip: 5, gain: -15.9 });
    assert.deepEqual(await x.master.master('down'), { volume: 30, muted: false, via: 'voicemeeter', strip: 5, gain: -20.9 });
    assert.deepEqual(changed(before, params(x.binding)).filter((k) => k !== 'Strip[5].Gain'), []);
    const top = setup({ gain: 0 });
    assert.deepEqual(await top.master.master('up'), { volume: 100, muted: false, via: 'voicemeeter', strip: 5, gain: 0 }, 'held at 100');
    const low = setup({ gain: -52 });
    assert.deepEqual(await low.master.master('down'), { volume: 0, muted: false, via: 'voicemeeter', strip: 5, gain: -60 }, '5% - 10 stops at 0 = -60 dB');
});

test('a strip above 0 dB: up never lowers it; down steps from 100%', async () => {
    const x = setup({ gain: 6 });
    assert.deepEqual(await x.master.master('up'), { volume: 100, muted: false, via: 'voicemeeter', strip: 5, gain: 6 });
    assert.equal(x.binding.state.calls.length, 0, 'nothing set');
    assert.deepEqual(await x.master.master('down'), { volume: 90, muted: false, via: 'voicemeeter', strip: 5, gain: -1.8 });
});

test('mute and unmute → Strip.Mute of that strip only; get reads it', async () => {
    const x = setup({ gain: -12 });
    const before = params(x.binding);
    assert.deepEqual(await x.master.master('mute'), { volume: 50, muted: true, via: 'voicemeeter', strip: 5, gain: -12 });
    assert.deepEqual(changed(before, params(x.binding)), ['Strip[5].Mute']);
    assert.deepEqual(await x.master.master('get'), { volume: 50, muted: true, via: 'voicemeeter', strip: 5, gain: -12 });
    assert.deepEqual(await x.master.master('unmute'), { volume: 50, muted: false, via: 'voicemeeter', strip: 5, gain: -12 });
    assert.deepEqual(changed(before, params(x.binding)), []);
    assert.deepEqual(x.audio.calls.filter((c) => c[0] === 'master'), []);
});

test('AUX and VAIO3 go to the second and third virtual strip; a virtual input the running type lacks uses Windows', async () => {
    const aux = setup({ device: VM_AUX });
    assert.equal((await aux.master.master('set', 50)).strip, 6);
    assert.equal(aux.binding.state.params['Strip[6].Gain'], -12);
    const vaio3 = setup({ device: VM_VAIO3 });
    assert.equal((await vaio3.master.master('mute')).strip, 7);
    const banana = setup({ type: 'banana', device: VM_AUX });
    assert.equal((await banana.master.master('set', 50)).strip, 4, 'Banana: AUX is strip 4');
    const noVaio3 = setup({ type: 'banana', device: VM_VAIO3 });
    const before = params(noVaio3.binding);
    assert.deepEqual(await noVaio3.master.master('set', 50), { volume: 50, muted: false, via: 'windows' });
    assert.deepEqual(changed(before, params(noVaio3.binding)), []);
    assert.deepEqual(noVaio3.audio.calls, [['defaultPlayback'], ['master', 'set', 50]]);
    assert.equal(noVaio3.binding.state.loggedIn, false);
});

test('Voicemeeter not running or not installed → the Windows path as before; Voicemeeter is never started', async () => {
    const x = setup({ running: false });
    assert.deepEqual(await x.master.master('set', 30), { volume: 30, muted: false, via: 'windows' });
    assert.deepEqual(x.audio.calls, [['defaultPlayback'], ['master', 'set', 30]]);
    assert.equal(x.binding.state.running, false, 'not started');
    assert.equal(x.binding.state.loggedIn, false);
    assert.deepEqual(x.binding.state.calls, []);
    const y = setup({ installed: false });
    assert.deepEqual(await y.master.master('up'), { volume: 100, muted: false, via: 'windows' });
    assert.equal(y.loads, 0);
});

test('a default device that is not a Voicemeeter input → the Windows path; Voicemeeter is not even loaded', async () => {
    const x = setup({ device: SPEAKERS });
    assert.deepEqual(await x.master.master('set', 30), { volume: 30, muted: false, via: 'windows' });
    assert.deepEqual(await x.master.master('mute'), { volume: 30, muted: true, via: 'windows' });
    assert.equal(x.loads, 0);
    assert.deepEqual(x.audio.calls, [['defaultPlayback'], ['master', 'set', 30], ['defaultPlayback'], ['master', 'mute']]);
    // no default device, or no Voicemeeter module: Windows too (it answers for itself)
    const y = setup({ device: null });
    assert.equal((await y.master.master('up')).via, 'windows');
    assert.equal(y.loads, 0);
    const audio = fakeAudio();
    const none = createVmMaster({ audio, voicemeeter: () => null, sleep: async () => {} });
    assert.equal((await none.master('set', 20)).via, 'windows');
});

test('bad values are bad_params before anything is read or changed', async () => {
    const x = setup();
    for (const [op, v] of [['set', 140], ['set', -1], ['set', 2.5], ['set', undefined], ['louder', undefined]]) {
        await assert.rejects(x.master.master(op, v), { code: 'bad_params' }, `${op} ${v}`);
    }
    assert.deepEqual(x.audio.calls, []);
    assert.equal(x.loads, 0);
});

test('the read-back is what is reported: a strip that takes the change late is waited for; one that never takes it is failed', async () => {
    // a binding whose gain shows the new value only after a few reads (Voicemeeter applies it on its next cycle)
    const slow = fakeVoicemeeterBinding(null, { type: 'potato' });
    const setFloat = slow.setFloat;
    let lag = 0;
    let pending = null;
    slow.setFloat = (name, value) => { if (name.endsWith('.Gain')) { pending = { name, value }; lag = 3; return 0; } return setFloat(name, value); };
    const getFloat = slow.getFloat;
    slow.getFloat = (name) => {
        if (pending && name === pending.name && --lag <= 0) { setFloat(pending.name, pending.value); pending = null; }
        return getFloat(name);
    };
    let sleeps = 0;
    // writeSettleMs 0: voicemeeter.js's own wait for a fresh write (Task 2.14) is off, so this checks pc-vm-master's read-back
    const x = setup({ binding: slow, writeSettleMs: 0 });
    x.master = createVmMaster({ audio: x.audio, voicemeeter: () => x.vm, sleep: async () => { sleeps++; } });
    assert.deepEqual(await x.master.master('set', 30), { volume: 30, muted: false, via: 'voicemeeter', strip: 5, gain: -20.9 });
    assert.ok(sleeps >= 1, 'waited for the strip');
    // a strip that never takes it: failed (no Windows fallback: the Windows volume would be put back anyway)
    const deaf = fakeVoicemeeterBinding(null, { type: 'potato' });
    deaf.setFloat = () => 0;
    const y = setup({ binding: deaf, writeSettleMs: 0 });
    await assert.rejects(y.master.master('set', 30), (e) => e.code === 'failed' && /Voicemeeter/.test(e.message));
    assert.deepEqual(y.audio.calls, [['defaultPlayback']]);
    assert.equal(deaf.state.loggedIn, false, 'logged out after the failure too');
});

test('a Voicemeeter error other than not running is failed, never a silent Windows change', async () => {
    const b = fakeVoicemeeterBinding(null, { type: 'potato' });
    b.login = () => -1;
    const x = setup({ binding: b });
    await assert.rejects(x.master.master('set', 30), { code: 'failed' });
    assert.deepEqual(x.audio.calls, [['defaultPlayback']]);
});

test('with the integration turned on it uses the same login and leaves it logged in', async () => {
    const x = setup({ enabled: true });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(await x.master.master('set', 50), { volume: 50, muted: false, via: 'voicemeeter', strip: 5, gain: -12 });
    assert.equal(x.binding.state.loggedIn, true);
    assert.equal(x.vm.status().enabled, true);
});

test('fix 5: the device read failing (helper down) is failed at once, without asking the failing helper again', async () => {
    const x = setup({ device: Object.assign(new Error('The Windows audio helper stopped'), { code: 'failed' }) });
    await assert.rejects(x.master.master('up'), { code: 'failed' });
    assert.deepEqual(x.audio.calls, [['defaultPlayback']], 'no Windows master call');
    assert.equal(x.loads, 0);
});

test('fix 4: a Voicemeeter DLL that is there but will not load is failed, never the Windows path', async () => {
    const audio = fakeAudio();
    const vm = createVoicemeeter({ documentsDir: null, locate: async () => 'C:\\VB\\VoicemeeterRemote64.dll', loadBinding: () => { throw new Error('bad image'); } });
    const m = createVmMaster({ audio, voicemeeter: () => vm, sleep: async () => {} });
    await assert.rejects(m.master('set', 30), { code: 'failed' });
    assert.deepEqual(audio.calls, [['defaultPlayback']]);
});

test('fix 1: calls are serialized: "up, up" said together is two steps, never two reads of the same gain', async () => {
    const x = setup({ gain: -20.9 });
    const [a, b] = await Promise.all([x.master.master('up'), x.master.master('up')]);
    assert.equal(a.volume, 40);
    assert.equal(b.volume, 50);
    assert.equal(b.gain, -12);
    // a failure does not stop the next call
    const y = setup();
    const [bad, good] = await Promise.allSettled([y.master.master('set', 140), y.master.master('set', 50)]);
    assert.equal(bad.status, 'rejected');
    assert.equal(good.value.gain, -12);
});

test('2.14: with the DLL\'s lagging copy (current only once IsParametersDirty answers 0), up then down is back at the start', async () => {
    const b = fakeVoicemeeterBinding(null, { type: 'potato', lagged: true, pushOnPoll: true });
    const x = setup({ binding: b, gain: -20.9 });
    b.external('Strip[5].Gain', -20.9);
    assert.equal((await x.master.master('up')).gain, -15.9);
    assert.equal((await x.master.master('down')).gain, -20.9);
    assert.equal((await x.master.master('get')).volume, 30);
});
