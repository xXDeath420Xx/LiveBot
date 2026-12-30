'use strict';
/* The small helpers main.js uses: the isPrivate cache, "live" with its third answer "unknown", and whether OBS runs on this PC. */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPrivateCheck } = require('../src/main/private-cache');
const { liveState, mayBeLive, outputsNow } = require('../src/main/live-state');
const { createObsRunning, programNames, PROGRAMS } = require('../src/main/obs-running');
const { prepareWords, containsPrivate } = require('../src/main/privacy-guard');

test('B6: the private check uses the current words, and rebuilds the prepared list only when they change', () => {
    let words = ['john smith'];
    let prepares = 0;
    const check = createPrivateCheck({
        getWords: () => words,
        prepareWords: (l) => { prepares += 1; return prepareWords(l); },
        containsPrivate,
    });
    assert.equal(check('hello John Smith there'), true);
    assert.equal(check('nothing here'), false);
    assert.equal(prepares, 1, 'prepared once for the same words');
    words = ['john smith', 'acme'];
    assert.equal(check('the Acme thing'), true, 'a new word applies to the very next transcript');
    assert.equal(prepares, 2);
    words = [];
    assert.equal(check('hello John Smith there'), false, 'a removed word stops applying');
    assert.equal(prepares, 3);
    words = undefined;
    assert.equal(check('John Smith'), false, 'no list is an empty list');
});

test('B6: the check reads the words on every call (an edit is never missed)', () => {
    let reads = 0;
    const check = createPrivateCheck({ getWords: () => { reads += 1; return ['x y']; }, prepareWords, containsPrivate });
    check('a'); check('b'); check('c');
    assert.equal(reads, 3);
});

test('live is OBS connected and streaming; recording alone is not live', () => {
    const of = (snap) => liveState({ snapshot: () => snap, obsRunning: () => { throw new Error('not asked while OBS is connected'); } });
    assert.equal(of({ connected: true, streaming: true }), 'live');
    assert.equal(of({ connected: true, streaming: false, recording: true }), 'not_live');
    assert.equal(of({ connected: true, streaming: null }), 'unknown', 'OBS has not said yet');
    assert.equal(of({ connected: true }), 'unknown');
});

test('without a connection: not live only when no OBS runs on this PC, else unknown', () => {
    const of = (running, host) => liveState({ snapshot: () => ({ connected: false, streaming: null }), host, obsRunning: () => running });
    assert.equal(of(false), 'not_live');
    assert.equal(of(true), 'unknown', 'OBS runs and does not answer: it may be streaming');
    assert.equal(of(null), 'unknown', 'Windows would not say');
    for (const host of ['127.0.0.1', 'localhost', ' LOCALHOST ', '::1', '']) assert.equal(of(false, host), 'not_live', JSON.stringify(host));
    assert.equal(of(false, '192.168.1.20'), 'unknown', 'OBS on another PC cannot be looked at');
});

test('nothing to go by is unknown, never not live', () => {
    const gone = () => { throw new Error('obs gone'); };
    assert.equal(liveState({ snapshot: gone, obsRunning: () => false }), 'unknown');
    assert.equal(liveState({ snapshot: () => ({ connected: false }), obsRunning: gone }), 'unknown');
    assert.equal(liveState({ snapshot: () => null, obsRunning: () => null }), 'unknown');
    assert.equal(liveState(), 'unknown');
    assert.deepEqual(['live', 'unknown', 'not_live', undefined].map(mayBeLive), [true, true, false, true]);
});

test('outputsNow: what OBS says, and null where it does not answer', async () => {
    const ask = (stream, record) => outputsNow(async (type) => { const v = type === 'GetStreamStatus' ? stream : record; if (v === 'fails') throw new Error('timed out'); return v === 'empty' ? {} : { outputActive: v }; });
    assert.deepEqual(await ask(false, false), { streaming: false, recording: false, live: false });
    assert.deepEqual(await ask(true, false), { streaming: true, recording: false, live: true });
    assert.deepEqual(await ask('fails', true), { streaming: null, recording: true, live: true });
    assert.deepEqual(await ask('fails', false), { streaming: null, recording: false, live: null });
    assert.deepEqual(await ask(false, 'empty'), { streaming: false, recording: null, live: null });
});

const turn = () => new Promise((r) => setImmediate(r));

test('whether OBS runs: its mutex says yes at once; without it the list decides, by program name whatever the case', async () => {
    let mutex = true, names = ['explorer.exe'], changes = 0;
    const o = createObsRunning({ held: () => mutex, list: async () => names, everyMs: 5, onChange: () => { changes++; } });
    assert.equal(o.running(), true, 'no list needed');
    mutex = false;
    assert.equal(o.running(), null, 'nothing read yet');
    o.watch(true);
    try {
        const reads = async (list, want) => { names = list; for (let i = 0; i < 200 && o.running() !== want; i++) await new Promise((r) => setTimeout(r, 5)); assert.equal(o.running(), want, list.join()); };
        await reads(['explorer.exe', 'obs-browser-page.exe'], false);   // a helper of OBS is not OBS
        assert.equal(changes, 1, 'not known, then no');
        for (const p of PROGRAMS) { await reads(['explorer.exe', p.toUpperCase()], true); await reads(['explorer.exe'], false); }
        assert.equal(changes, 1 + PROGRAMS.length * 2, 'told only when the answer changes');
        assert.ok(PROGRAMS.includes('certifried-studio.exe'), 'the CertiFried Studio app is OBS too');
    } finally { o.watch(false); }
    assert.equal(o.running(), null, 'connected again: the old answer is forgotten');
});

test('whether OBS runs: null while Windows gives no list, logged once; a list that ends after the connection is back is dropped', async () => {
    const warns = []; let calls = 0;
    const o = createObsRunning({ held: () => { throw new Error('no kernel32'); }, list: async () => { calls++; throw new Error('no list'); }, everyMs: 5, logger: { warn: (m) => warns.push(m) } });
    o.watch(true);
    for (let i = 0; i < 200 && calls < 3; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(o.running(), null);
    assert.equal(warns.length, 1);
    o.watch(false);
    let done; let changes = 0;
    const late = createObsRunning({ held: () => false, list: () => new Promise((r) => { done = r; }), onChange: () => { changes++; } });
    late.watch(true); late.watch(true);
    late.watch(false);
    done(['obs64.exe']);
    await turn(); await turn();
    assert.deepEqual([late.running(), changes], [null, 0]);
});

test('Windows\' own list holds this program, and reading it does not hold up the main thread', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
    let beats = 0;
    const beat = setInterval(() => { beats++; }, 1);
    const t = Date.now();
    const names = await programNames();
    clearInterval(beat);
    if (Date.now() - t > 200) assert.ok(beats > 5, `${beats} turns while Windows made the list`);
    assert.ok(names.has(path.basename(process.execPath).toLowerCase()), `${names.size} programs, this one not among them`);
    assert.ok(names.size > 5);
    assert.ok(![...names].some((n) => !n || /[\0]/.test(n)), 'clean names');
});
