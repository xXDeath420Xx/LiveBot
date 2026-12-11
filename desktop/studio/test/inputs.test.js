'use strict';
/* 0.2.15: the input helper client, MIDI (W3.1), game controllers and mouse buttons (W3.2), and the shared uiohook. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createInputHelper } = require('../src/main/input-helper');
const { parseMidi, encodeMidi, parseRaw, noteName, createMidi } = require('../src/main/midi');
const { createGamepad } = require('../src/main/gamepad');
const { createMouse, validMouseMatch } = require('../src/main/mouse');
const { createUio } = require('../src/main/uio');

/** A fake input-helper.exe: answers requests with `reply(msg)` and lets the test push events. */
function fakeSpawn(reply) {
    const procs = [];
    const spawnImpl = () => {
        const p = new EventEmitter();
        p.stdin = new PassThrough();
        p.stdout = new PassThrough();
        p.received = [];
        p.kill = () => { p.emit('exit', 0); };
        let buf = '';
        p.stdin.on('data', (d) => {
            buf += String(d);
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
                p.received.push(m);
                const r = reply(m);
                if (r !== undefined) p.stdout.write(`${JSON.stringify({ id: m.id, ...r })}\n`);
            }
        });
        p.push = (o) => p.stdout.write(`${JSON.stringify(o)}\n`);
        setImmediate(() => p.push({ type: 'ready' }));
        procs.push(p);
        return p;
    };
    return { spawnImpl, procs };
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// The built Windows binaries (*.exe, *.dll) are kept out of git, so GitHub's runner checks out a
// tree without them. There these checks skip; on a machine that builds Studio they still run.
const SOURCE_ONLY = !!process.env.GITHUB_ACTIONS;

test('midi: parse every channel message, note on with velocity 0 is off', () => {
    assert.deepEqual(parseMidi([0x90, 60, 100]), { kind: 'note_on', channel: 1, number: 60, value: 100 });
    assert.deepEqual(parseMidi([0x93, 60, 0]), { kind: 'note_off', channel: 4, number: 60, value: 0 });
    assert.deepEqual(parseMidi([0x80, 61, 40]), { kind: 'note_off', channel: 1, number: 61, value: 40 });
    assert.deepEqual(parseMidi([0xbf, 7, 127]), { kind: 'cc', channel: 16, number: 7, value: 127 });
    assert.deepEqual(parseMidi([0xc0, 5, 0]), { kind: 'program', channel: 1, number: 5, value: 5 });
    assert.deepEqual(parseMidi([0xe0, 0, 64]), { kind: 'pitch', channel: 1, number: 0, value: 0 });
    assert.deepEqual(parseMidi([0xe0, 0x7f, 0x7f]).value, 8191);
    assert.equal(parseMidi([0xa0, 60, 20]).kind, 'aftertouch');
    assert.equal(parseMidi([0xd0, 20, 0]).kind, 'pressure');
    assert.equal(parseMidi([0xf8, 0, 0]), null);
    assert.equal(parseMidi([0x40]), null);
    assert.equal(noteName(60), 'C4');
    assert.equal(noteName(61), 'C#4');
});

test('midi: encode note, cc, program, pitch and raw bytes; bad values refused', () => {
    assert.deepEqual(encodeMidi({ kind: 'note_on', channel: 2, number: 60, value: 90 }), [0x91, 60, 90]);
    assert.deepEqual(encodeMidi({ kind: 'note', number: 62 }), [0x90, 62, 100]);
    assert.deepEqual(encodeMidi({ kind: 'note_off', channel: 16, number: 1 }), [0x8f, 1, 0]);
    assert.deepEqual(encodeMidi({ kind: 'cc', number: 7, value: 0 }), [0xb0, 7, 0]);
    assert.deepEqual(encodeMidi({ kind: 'program', number: 9 }), [0xc0, 9]);
    assert.deepEqual(encodeMidi({ kind: 'pitch', value: 0 }), [0xe0, 0, 64]);
    assert.deepEqual(encodeMidi({ kind: 'pitch', value: -8192 }), [0xe0, 0, 0]);
    assert.deepEqual(encodeMidi({ kind: 'raw', raw: '90 3C 7F' }), [0x90, 0x3c, 0x7f]);
    assert.deepEqual(parseRaw('F0 7E 7F 06 01 F7'), [0xf0, 0x7e, 0x7f, 0x06, 0x01, 0xf7]);
    for (const bad of [{ kind: 'note', number: 128 }, { kind: 'cc', number: 1, value: 200 }, { kind: 'note', channel: 0, number: 1 }, { kind: 'zap' },
        { kind: 'raw', raw: 'F0 01' }, { kind: 'raw', raw: '3C 7F' }, { kind: 'raw', raw: 'zz' }, { kind: 'raw', raw: 'F0 80 F7' }, { kind: 'raw', raw: '90 3C 7F 01' }]) {
        assert.throws(() => encodeMidi(bad), { code: 'bad_params' }, JSON.stringify(bad));
    }
});

test('input helper: starts only while needed, answers requests, passes events, restarts with backoff', async () => {
    const { spawnImpl, procs } = fakeSpawn((m) => (m.op === 'midi.list' ? { ok: true, inputs: [{ index: 0, name: 'Pad' }], outputs: [] } : m.op === 'bad' ? { ok: false, error: 'not_found', message: 'nope' } : { ok: true }));
    const timers = [];
    const h = createInputHelper({ helperPath: 'x.exe', exists: () => true, spawnImpl, setTimer: (fn, ms) => { if (ms >= 5000) return setTimeout(fn, ms); timers.push(ms); return setTimeout(fn, 1); }, clearTimer: clearTimeout });
    await assert.rejects(h.request('midi.list'), { code: 'off' });
    assert.equal(procs.length, 0, 'nothing started while nobody needs it');
    h.acquire('midi');
    const r = await h.request('midi.list');
    assert.equal(r.inputs[0].name, 'Pad');
    await assert.rejects(h.request('bad'), { code: 'not_found' });
    const seen = [];
    h.on('midi', (m) => seen.push(m));
    procs[0].push({ type: 'midi', device: 'Pad', bytes: [144, 60, 1] });
    await tick();
    assert.equal(seen.length, 1);
    procs[0].emit('exit', 1);
    await tick(30);
    assert.equal(procs.length, 2, 'restarted after it stopped');
    procs[1].emit('exit', 1);
    await tick(30);
    assert.deepEqual(timers.slice(0, 2), [2000, 2000], 'a helper that started properly resets the wait');
    const waits = [];
    const broken = createInputHelper({ helperPath: 'x.exe', exists: () => true, spawnImpl: () => { throw new Error('cannot start'); },
        setTimer: (fn, ms) => { waits.push(ms); return waits.length < 6 ? setTimeout(fn, 1) : null; }, clearTimer: clearTimeout });
    broken.acquire('midi');
    for (let i = 0; i < 200 && waits.length < 6; i++) await tick(10);   // chained timers: wait for them, not a fixed time (a 1 ms timer can take ~15 ms on Windows)
    assert.deepEqual(waits.slice(0, 6), [2000, 4000, 8000, 16000, 32000, 60000], 'a helper that cannot start waits longer each time, up to 60 s');
    broken.close();
    h.release('midi');
    assert.equal(h.status().running, false);
    const missing = createInputHelper({ helperPath: 'gone.exe', exists: () => false, spawnImpl });
    missing.acquire('midi');
    await assert.rejects(missing.request('midi.list'), { code: 'helper_missing' });
});

test('midi: opens the chosen inputs, passes messages on, sends with note-off, rate-limited, off refuses', async () => {
    const { spawnImpl, procs } = fakeSpawn((m) => {
        if (m.op === 'midi.open') return { ok: true, opened: m.names.filter((n) => n !== 'Gone'), missing: m.names.filter((n) => n === 'Gone') };
        if (m.op === 'midi.list') return { ok: true, inputs: [{ index: 0, name: 'nanoKONTROL' }], outputs: [{ index: 0, name: 'loopMIDI' }] };
        return { ok: true };
    });
    const helper = createInputHelper({ helperPath: 'x.exe', exists: () => true, spawnImpl });
    const settings = { enabled: false, inputs: ['nanoKONTROL', 'Gone'] };
    const got = [];
    const later = [];
    const midi = createMidi({ helper, getSettings: () => settings, onMessage: (m) => got.push(m), setTimer: (fn, ms) => later.push([fn, ms]) });
    await assert.rejects(midi.send({ device: 'loopMIDI', kind: 'note', number: 60 }), { code: 'midi_off' });
    settings.enabled = true;
    const st = await midi.configure();
    assert.deepEqual(st.open, ['nanoKONTROL']);
    assert.deepEqual(st.missing, ['Gone']);
    assert.deepEqual((await midi.list()).outputs, [{ name: 'loopMIDI' }]);
    procs[0].push({ type: 'midi', device: 'nanoKONTROL', bytes: [0xb0, 16, 99] });
    await tick();
    assert.equal(got[0].kind, 'cc');
    assert.equal(got[0].value, 99);
    assert.equal(midi.recent().length, 1);
    await midi.send({ device: 'loopMIDI', kind: 'note', number: 64, value: 80, durationMs: 300 });
    const sent = procs[0].received.filter((m) => m.op === 'midi.send');
    assert.deepEqual(sent[0].bytes, [0x90, 64, 80]);
    assert.equal(later[0][1], 300);
    later[0][0]();
    await tick();
    assert.deepEqual(procs[0].received.filter((m) => m.op === 'midi.send')[1].bytes, [0x80, 64, 0]);
    await assert.rejects(midi.send({ device: '', kind: 'cc', number: 1 }), { code: 'bad_params' });
    let rate = null;
    for (let i = 0; i < 120 && !rate; i++) await midi.send({ device: 'loopMIDI', kind: 'cc', number: 1, value: 1 }).catch((e) => { rate = e; });
    assert.equal(rate?.code, 'rate');
    settings.enabled = false;
    await midi.configure();
    assert.equal(midi.status().enabled, false);
    procs[0].push({ type: 'midi', device: 'nanoKONTROL', bytes: [0x90, 1, 1] });
    await tick();
    assert.equal(got.length, 1, 'nothing passed on while off');
});

test('gamepad: watches only while on; presses passed on, odd names dropped', async () => {
    const { spawnImpl, procs } = fakeSpawn((m) => (m.op === 'pad.list' ? { ok: true, pads: [{ id: 'xinput:0', name: 'Xbox controller 1' }] } : { ok: true }));
    const helper = createInputHelper({ helperPath: 'x.exe', exists: () => true, spawnImpl });
    const settings = { enabled: true };
    const got = [];
    const pad = createGamepad({ helper, getSettings: () => settings, onControl: (c) => got.push(c) });
    await pad.configure();
    assert.ok(procs[0].received.some((m) => m.op === 'pad.watch' && m.on === true));
    assert.deepEqual(await pad.list(), [{ id: 'xinput:0', name: 'Xbox controller 1' }]);
    procs[0].push({ type: 'pad', pad: 'xinput:0', name: 'Xbox controller 1', control: 'A', down: true });
    procs[0].push({ type: 'pad', pad: 'xinput:0', control: 'A', down: false });
    procs[0].push({ type: 'pad', pad: 'evil', control: 'A', down: true });
    procs[0].push({ type: 'pad', pad: 'joy:1', control: '<b>', down: true });
    await tick();
    assert.deepEqual(got.map((g) => [g.control, g.down]), [['A', true], ['A', false]]);
    assert.equal(pad.recent().length, 1, 'only presses are listed');
    settings.enabled = false;
    await pad.configure();
    assert.ok(procs[0].received.some((m) => m.op === 'pad.watch' && m.on === false));
});

test('mouse: left and right need a modifier; listens through the shared hook only while on', () => {
    assert.equal(validMouseMatch({ button: 'left' }).ok, false);
    assert.equal(validMouseMatch({ button: 'right', mods: [] }).ok, false);
    assert.deepEqual(validMouseMatch({ button: 'left', mods: ['shift', 'ctrl', 'bogus'] }).value, { button: 'left', mods: ['ctrl', 'shift'] });
    assert.equal(validMouseMatch({ button: 'back' }).ok, true);
    assert.equal(validMouseMatch({ button: 'wheel' }).ok, false);

    const hook = new EventEmitter();
    let started = 0; let stopped = 0;
    hook.start = () => { started++; }; hook.stop = () => { stopped++; };
    const uio = createUio({ load: () => ({ uIOhook: hook, UiohookKey: {} }) });
    const settings = { enabled: true };
    const clicks = [];
    const mouse = createMouse({ uio, getSettings: () => settings, onClick: (c) => clicks.push(c) });
    mouse.configure();
    assert.equal(started, 1);
    hook.emit('mousedown', { button: 4, x: 100, y: 200 });
    hook.emit('mousedown', { button: 1, ctrlKey: true });
    hook.emit('mousedown', { button: 9 });
    assert.deepEqual(clicks.map((c) => [c.button, c.mods]), [['back', []], ['left', ['ctrl']]]);
    assert.equal('x' in clicks[0], false, 'the pointer position is not kept');
    // push to talk shares the hook: stopping the mouse must not stop it
    uio.acquire('ptt');
    settings.enabled = false;
    mouse.configure();
    assert.equal(stopped, 0);
    assert.deepEqual(uio.users(), ['ptt']);
    uio.release('ptt');
    assert.equal(stopped, 1);
    hook.emit('mousedown', { button: 4 });
    assert.equal(clicks.length, 2);
});

test('input helper source: winmm and xinput only, no network or file writes, built and unpacked', () => {
    const root = path.join(__dirname, '..');
    const src = fs.readFileSync(path.join(root, 'src', 'input', 'input-helper.cs'), 'utf8');
    assert.doesNotMatch(src, /System\.Net|HttpClient|WebClient|Socket|File\.Write|StreamWriter|Process\.Start/);
    for (const dll of src.match(/DllImport\("([^"]+)"/g)) assert.match(dll, /winmm\.dll|xinput1_4\.dll/);
    if (!SOURCE_ONLY) assert.ok(fs.existsSync(path.join(root, 'src', 'input', 'input-helper.exe')), 'the helper is built');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    assert.ok(pkg.build.asarUnpack.includes('src/input/**/*'));
});
