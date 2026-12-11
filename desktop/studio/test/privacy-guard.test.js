'use strict';
/*
 * Studio 0.2.30: the privacy guard (src/main/privacy-guard.js) with a fake OBS and a fake text reader, the long-lived
 * reader itself (ocr.js createOcrWorker) with a fake PowerShell, and its Tools tab wiring (tools.js, the renderer).
 * The fake OBS "screenshot" carries the text the fake reader returns, so a test decides what each check sees.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
// cleanup F1: Windows PowerShell is started by its full path inside %SystemRoot% (a fixed one off Windows)
if (!process.env.SystemRoot) process.env.SystemRoot = 'C:\\Windows';
const PS_EXE = require('../src/main/win-paths').powershellPath();
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createPrivacyGuard, cleanPrivacy, normalise, prepareWords, containsPrivate, CLEAN_CHECKS } = require('../src/main/privacy-guard');
const { createOcrWorker, OCR_WORKER_SCRIPT } = require('../src/main/ocr');
const { createTools } = require('../src/main/tools');

const SOURCE = 'Video Capture Device';
const WORDS = ['John Smith', 'john.smith@example.com', 'xXSecretTagXx'];
const PRIVATE_BITS = ['john', 'smith', 'example.com', 'secrettag'];
const SHOWS_EMAIL = 'Xbox profile\nAccount\nj o h n.smith@\nexample.com';
const CLEAN = 'Fortnite\nVictory Royale';

function fakeObs() {
    const state = {
        program: 'IN-GAME', stream: true, record: false,
        scenes: {
            'IN-GAME': [{ id: 1, source: 'Game HUD', enabled: true }, { id: 4, source: SOURCE, enabled: true }, { id: 6, source: 'Nested', enabled: true }],
            Nested: [{ id: 2, source: 'Other cam', enabled: true }],
            'Just Chatting': [{ id: 3, source: SOURCE, enabled: true }, { id: 5, source: 'Webcam', enabled: true }],
            'Hidden by me': [{ id: 7, source: SOURCE, enabled: false }],
            BRB: [{ id: 1, source: 'BRB Text', enabled: true }],
        },
        screen: { [SOURCE]: CLEAN, 'Other cam': CLEAN },
    };
    const calls = [];
    const find = (scene, id) => (state.scenes[scene] || []).find((it) => it.id === id);
    const obs = {
        connected: true, state, calls,
        async call(type, d = {}) {
            calls.push({ type, d });
            if (!obs.connected) throw Object.assign(new Error('OBS is not connected'), { code: 'obs_not_connected' });
            switch (type) {
                case 'GetStreamStatus': return { outputActive: state.stream };
                case 'GetRecordStatus': return { outputActive: state.record };
                case 'GetSceneList': return { currentProgramSceneName: state.program, scenes: Object.keys(state.scenes).map((sceneName) => ({ sceneName })) };
                case 'GetSceneItemList': case 'GetGroupSceneItemList': {
                    const s = state.scenes[d.sceneName];
                    if (!s) throw Object.assign(new Error('No scene was found.'), { code: 'obs_600' });
                    return { sceneItems: s.map((it) => ({ sceneItemId: it.id, sourceName: it.source, sceneItemEnabled: it.enabled, isGroup: !!it.isGroup })) };
                }
                case 'SetSceneItemEnabled': { const it = find(d.sceneName, d.sceneItemId); if (!it) throw new Error('No scene item was found.'); it.enabled = d.sceneItemEnabled; return {}; }
                case 'GetSourceScreenshot': {
                    assert.equal(d.imageFormat, 'png');
                    assert.equal(d.imageWidth, 1280);
                    return { imageData: `data:image/png;base64,${Buffer.from(state.screen[d.sourceName] ?? CLEAN).toString('base64')}` };
                }
                default: throw new Error(`fake OBS has no ${type}`);
            }
        },
    };
    return obs;
}
function fakeReader() {
    const r = { reads: 0, stops: 0, running: false };
    r.recognize = async (b64) => { r.reads++; r.running = true; return Buffer.from(b64, 'base64').toString('utf8'); };
    r.stop = () => { r.stops++; r.running = false; };
    r.stats = () => ({ running: r.running, spawns: 1 });
    return r;
}
function harness(settings = {}) {
    const obs = fakeObs();
    const ocr = fakeReader();
    let s = { enabled: true, words: [...WORDS], sources: [SOURCE], everySec: 3, hidden: [], ...settings };
    const logs = [];
    const activity = [];
    const logger = { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), debug: (...a) => logs.push(a), error: (...a) => logs.push(a) };
    const guard = createPrivacyGuard({
        obs, ocr, logger, onActivity: (e) => activity.push(e), getSettings: () => s,
        saveHidden: (hidden) => { s = { ...s, hidden }; },
    });
    return { obs, ocr, guard, logs, activity, set: (p) => { s = { ...s, ...p }; }, settings: () => s };
}
const shots = (obs) => obs.calls.filter((c) => c.type === 'GetSourceScreenshot').length;
const enabledOf = (obs, scene, id) => obs.state.scenes[scene].find((it) => it.id === id).enabled;

test('normalising: capitals, spaces, dots and line breaks do not hide a word; unrelated text does not match', () => {
    const words = prepareWords(WORDS);
    assert.equal(containsPrivate(SHOWS_EMAIL, words), true, 'an email split by spaces and a line break');
    assert.equal(containsPrivate('Signed in as JOHN\nSMITH', words), true);
    assert.equal(containsPrivate('gamertag: xx secret tag xx', words), true);
    assert.equal(containsPrivate('J0HN.SM1TH@EXAMPLE.C0M', words), true, '0 and o, 1 and i read alike');
    assert.equal(containsPrivate(CLEAN, words), false);
    assert.equal(containsPrivate('Johnny Smithers', prepareWords(['john.smith@example.com'])), false);
    assert.equal(containsPrivate('anything', []), false);
    assert.deepEqual(normalise(' A.b \n C '), { spaced: 'a.b c', compact: 'abc' });
});

test('settings: off by default, words checked without repeating them, 2 to 60 seconds, enabling needs words and a source', () => {
    assert.deepEqual(cleanPrivacy({}).value, { enabled: false, words: [], sources: [], everySec: 3 });
    assert.equal(cleanPrivacy({ enabled: true, words: [], sources: [SOURCE] }).ok, false);
    assert.equal(cleanPrivacy({ enabled: true, words: ['John'], sources: [] }).ok, false);
    const short = cleanPrivacy({ words: ['j.o'] });
    assert.equal(short.ok, false);
    assert.doesNotMatch(short.error, /j\.o/, 'the error never repeats the word');
    assert.equal(cleanPrivacy({ words: ['x'.repeat(101)] }).ok, false);
    assert.equal(cleanPrivacy({ everySec: 1 }).ok, false);
    assert.equal(cleanPrivacy({ everySec: 61 }).ok, false);
    assert.deepEqual(cleanPrivacy({ enabled: true, words: [' John  Smith ', 'john smith', ''], sources: [SOURCE, SOURCE, ' '], everySec: '2' }).value,
        { enabled: true, words: ['John Smith'], sources: [SOURCE], everySec: 2 });
});

test('no checks while the guard is off, while nothing is live, or while the source is not on the program output', async () => {
    const h = harness({ enabled: false });
    await h.guard.tick();
    assert.equal(h.obs.calls.length, 0, 'off: OBS is not even asked');
    assert.equal(h.ocr.reads, 0);
    h.set({ enabled: true });
    h.obs.state.stream = false;
    await h.guard.tick();
    assert.equal(shots(h.obs), 0, 'not streaming or recording: no pictures');
    assert.ok(h.ocr.stops >= 1, 'the reader is stopped while nothing is live');
    h.obs.state.record = true;
    h.obs.state.program = 'BRB';
    await h.guard.tick();
    assert.equal(shots(h.obs), 0, 'recording, but the watched source is not on the program output');
    h.obs.state.program = 'IN-GAME';
    await h.guard.tick();
    assert.equal(shots(h.obs), 1, 'recording and showing: checked');
    // Visible only through a nested scene still counts.
    h.set({ sources: ['Other cam'] });
    await h.guard.tick();
    assert.equal(h.obs.calls.filter((c) => c.type === 'GetSourceScreenshot' && c.d.sourceName === 'Other cam').length, 1);
});

test('a match hides every visible item of the source in every scene; 3 clean checks in a row show exactly those again', async () => {
    const h = harness();
    await h.guard.tick();
    assert.equal(h.guard.status().hidden.length, 0, 'clean: nothing hidden');
    h.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), false, 'hidden in the program scene');
    assert.equal(enabledOf(h.obs, 'Just Chatting', 3), false, 'and in the other scene where it was showing');
    assert.equal(enabledOf(h.obs, 'Just Chatting', 5), true, 'other sources untouched');
    assert.deepEqual(h.guard.status().hidden, [{ scene: 'IN-GAME', source: SOURCE }, { scene: 'Just Chatting', source: SOURCE }]);
    assert.deepEqual(h.settings().hidden.map((x) => [x.scene, x.id]), [['IN-GAME', 4], ['Just Chatting', 3]], 'remembered for a restart');
    assert.equal(h.activity.length, 1);
    assert.match(h.activity[0].title, /Privacy guard hid Video Capture Device/);
    // Still private: stays hidden, and checks go on although the item is hidden.
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), false);
    // Clean twice: still hidden; the third clean check in a row shows exactly those items again.
    h.obs.state.screen[SOURCE] = CLEAN;
    for (let i = 1; i < CLEAN_CHECKS; i++) { await h.guard.tick(); assert.equal(enabledOf(h.obs, 'IN-GAME', 4), false, `clean check ${i}: still hidden`); }
    // A private picture in between starts the count again.
    h.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await h.guard.tick();
    h.obs.state.screen[SOURCE] = CLEAN;
    for (let i = 1; i < CLEAN_CHECKS; i++) await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), false, 'the count started again after the match');
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), true);
    assert.equal(enabledOf(h.obs, 'Just Chatting', 3), true);
    assert.equal(enabledOf(h.obs, 'Hidden by me', 7), false, 'an item the streamer hid is never shown');
    assert.deepEqual(h.guard.status().hidden, []);
    assert.deepEqual(h.settings().hidden, []);
    assert.match(h.activity.at(-1).title, /Video Capture Device is showing again/);
    assert.ok(h.obs.calls.filter((c) => c.type === 'SetSceneItemEnabled').every((c) => !(c.d.sceneName === 'Hidden by me')));
});

test('never shows an item it did not hide: an item that now holds another source stays as it is', async () => {
    const h = harness();
    h.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await h.guard.tick();
    // The streamer deletes the hidden item in Just Chatting and another source takes its id there (disabled).
    h.obs.state.scenes['Just Chatting'] = [{ id: 3, source: 'Webcam 2', enabled: false }, { id: 5, source: 'Webcam', enabled: true }];
    h.obs.state.screen[SOURCE] = CLEAN;
    for (let i = 0; i < CLEAN_CHECKS; i++) await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), true);
    assert.equal(enabledOf(h.obs, 'Just Chatting', 3), false, 'Webcam 2 was never hidden by the guard, so it is not shown');
});

test('streaming stops, or the guard is turned off, while something is hidden: those items are shown again', async () => {
    const h = harness();
    h.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), false);
    h.obs.state.stream = false;
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), true);
    assert.equal(enabledOf(h.obs, 'Just Chatting', 3), true);
    assert.equal(h.ocr.running, false, 'the reader stops when nothing is live');

    const g = harness();
    g.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await g.guard.tick();
    g.set({ enabled: false });
    g.guard.apply();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(enabledOf(g.obs, 'IN-GAME', 4), true, 'turned off: shown again');
    assert.equal(g.guard.status().hidden.length, 0);
    assert.equal(g.ocr.running, false);
    g.guard.stop();
});

test('after a Studio restart: items hidden last time are shown again once nothing is live; OBS gone meanwhile keeps them remembered', async () => {
    const h = harness({ hidden: [{ scene: 'IN-GAME', id: 4, source: SOURCE, group: false }] });
    h.obs.state.scenes['IN-GAME'][1].enabled = false;
    h.obs.state.stream = false;
    h.obs.connected = false;
    await h.guard.tick();
    assert.equal(h.guard.status().hidden.length, 1, 'OBS not connected: still remembered');
    h.obs.connected = true;
    await h.guard.tick();
    assert.equal(enabledOf(h.obs, 'IN-GAME', 4), true);
    assert.deepEqual(h.settings().hidden, []);
});

test('the words and the text read never reach a log, an activity line or the status', async () => {
    const h = harness();
    h.obs.state.screen[SOURCE] = SHOWS_EMAIL;
    await h.guard.tick();
    h.obs.state.screen[SOURCE] = CLEAN;
    for (let i = 0; i < CLEAN_CHECKS; i++) await h.guard.tick();
    // A reader failure is logged too, with its code only.
    h.ocr.recognize = async () => { throw Object.assign(new Error(`could not read ${SHOWS_EMAIL}`), { code: 'weird' }); };
    await h.guard.tick();
    const everything = JSON.stringify({ logs: h.logs, activity: h.activity, status: h.guard.status() }).toLowerCase();
    assert.ok(h.logs.some((l) => /matched: source hidden/.test(l[0]) && l[1].source === SOURCE), 'a match is logged with the source name');
    for (const bit of PRIVATE_BITS) assert.ok(!everything.includes(bit), `"${bit}" is not in the logs, activity or status`);
    assert.ok(!everything.includes('xbox profile'), 'the text read is not either');
});

test('the long-lived reader: one PowerShell for many pictures, started again only when it died, stopped on request', async () => {
    const children = [];
    const fakeSpawn = (file, args, opts) => {
        assert.equal(file, PS_EXE);
        assert.equal(opts.shell, false);
        assert.equal(Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le'), OCR_WORKER_SCRIPT);
        const c = new EventEmitter();
        c.stdout = new EventEmitter(); c.stderr = new EventEmitter();
        c.stdin = new EventEmitter();
        c.stdin.write = (line) => {
            const [id, b64] = line.trim().split(' ');
            setImmediate(() => c.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, ok: true, text: Buffer.from(b64, 'base64').toString('utf8').toUpperCase() })}\r\n`)));
            return true;
        };
        c.stdin.end = () => {};
        c.kill = () => { c.killed = true; setImmediate(() => c.emit('exit', 1)); };
        children.push(c);
        setImmediate(() => c.stdout.emit('data', Buffer.from('{"ready":true}\r\n')));
        return c;
    };
    const w = createOcrWorker({ spawnImpl: fakeSpawn });
    const b = (s) => Buffer.from(s).toString('base64');
    assert.equal(await w.recognize(b('one')), 'ONE');
    const [x, y] = await Promise.all([w.recognize(b('two')), w.recognize(`data:image/png;base64,${b('three')}`)]);
    assert.deepEqual([x, y], ['TWO', 'THREE']);
    assert.deepEqual(w.stats(), { running: true, spawns: 1 }, 'reused');
    children[0].emit('exit', 1);   // it died
    assert.equal(w.stats().running, false);
    assert.equal(await w.recognize(b('four')), 'FOUR');
    assert.equal(w.stats().spawns, 2, 'started again on the next read');
    w.stop();
    assert.equal(children[1].killed, true);
    assert.equal(w.stats().running, false);
    await assert.rejects(w.recognize('not base64!'), { code: 'failed' });
    // No text recognition language on this PC.
    const none = createOcrWorker({ spawnImpl: () => {
        const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = new EventEmitter(); c.stdin.write = () => true; c.stdin.end = () => {}; c.kill = () => {};
        setImmediate(() => c.stdout.emit('data', Buffer.from('{"ready":false,"error":"no_language"}\n')));
        return c;
    } });
    await assert.rejects(none.recognize(b('x')), { code: 'no_language' });
    none.stop();
});

test('Tools tab: privacy settings saved and checked, the words only through their own call, never in view()', async () => {
    let s = { tools: { prompts: false, apps: false, ocr: false, loupedeck: false, localPort: 0, printers: { enabled: false, devices: [] }, captions: { enabled: false, size: 34, color: '#ffffff', background: 0.72, align: 'center' }, translate: { enabled: false, model: '', target: 'English', port: 11434 }, privacy: { enabled: false, words: [], sources: [SOURCE], everySec: 3, hidden: [] } } };
    const merge = (a, b) => { const o = { ...a }; for (const [k, v] of Object.entries(b)) o[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v; return o; };
    const config = { get: () => JSON.parse(JSON.stringify(s)), update: (p) => { s = merge(s, p); return s; } };
    const obs = fakeObs();
    obs.state.stream = false;
    const ocr = fakeReader();
    const tools = createTools({ config, obs, privacyOcr: ocr });
    const ipc = {};
    tools.ipc((name, fn) => { ipc[name] = fn; });
    assert.equal(tools.view().privacy.enabled, false);
    await assert.rejects(ipc['tools:settings']({ privacy: { enabled: true } }), /at least one private word/);
    await ipc['tools:settings']({ privacy: { words: WORDS } });
    await ipc['tools:settings']({ privacy: { enabled: true, everySec: 2 } });
    assert.deepEqual(s.tools.privacy, { enabled: true, words: WORDS, sources: [SOURCE], everySec: 2, hidden: [] }, 'hidden is never written by the tab');
    assert.deepEqual((await ipc['tools:privacyWords']()).words, WORDS);
    const view = JSON.stringify(tools.view()).toLowerCase();
    for (const bit of PRIVATE_BITS) assert.ok(!view.includes(bit), `"${bit}" is not in the window state`);
    assert.equal(tools.view().privacy.wordCount, 3);
    tools.close();
    assert.equal(ocr.running, false);
    // The renderer: text only, and the words never come from the state push.
    const root = path.join(__dirname, '..', 'src', 'renderer');
    const ui = fs.readFileSync(path.join(root, 'tools.js'), 'utf8');
    assert.doesNotMatch(ui, /innerHTML|insertAdjacentHTML|outerHTML/);
    assert.match(ui, /tools:privacyWords/);
    assert.doesNotMatch(ui, /P\.words|T\.privacy\.words/);
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    for (const id of ['tl-pg', 'tl-pg-sources', 'tl-pg-every', 'tl-pg-words', 'tl-pg-save', 'tl-pg-hidden', 'vod-loop', 'vod-echo']) assert.match(html, new RegExp(`id="${id}"`));
});
