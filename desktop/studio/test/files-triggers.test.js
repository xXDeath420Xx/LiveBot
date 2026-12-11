'use strict';
/* 0.2.15: files inside allowed folders only, the file and process watchers (W3.3), and the local trigger table. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateFolder, resolveInFolder, matchName, createFiles, createFileWatch } = require('../src/main/files');
const { validProcessName, parseTasklist, createProcessWatch } = require('../src/main/processes');
const { validateTrigger, describeTrigger, createTriggerRunner, watchedNames, fileWatches } = require('../src/main/triggers');

// Own private root: the folder under test sits one level down, so "..\\out.txt" lands inside the root, never in the shared temp folder.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-files-'));
const tmp = path.join(root, 'folder');
fs.mkdirSync(tmp);
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-outside-'));
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
const folders = [{ id: 'aaaaaaaaaaaa', name: 'Stream files', path: tmp }];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('folders: a real folder of your own, never a drive or a Windows folder', () => {
    assert.equal(validateFolder({ name: 'Stream files', path: tmp }).ok, true);
    assert.equal(validateFolder({ name: '', path: tmp }).ok, false);
    assert.equal(validateFolder({ name: 'x/y', path: tmp }).ok, false);
    assert.equal(validateFolder({ name: 'Drive', path: 'C:\\' }).ok, false);
    assert.equal(validateFolder({ name: 'Win', path: 'C:\\Windows\\Temp' }).ok, false);
    assert.equal(validateFolder({ name: 'Prog', path: 'C:\\Program Files\\OBS' }).ok, false);
    assert.equal(validateFolder({ name: 'Share', path: '\\\\server\\share' }).ok, false);
    assert.equal(validateFolder({ name: 'Rel', path: 'relative\\dir' }).ok, false);
    assert.equal(validateFolder({ name: 'Gone', path: path.join(tmp, 'nope') }).ok, false);
});

test('paths: nothing outside the folder, by .., a full path, a stream name or a junction', () => {
    assert.equal(resolveInFolder(folders, 'stream files', 'chat.log'), path.win32.join(tmp, 'chat.log'));
    assert.equal(resolveInFolder(folders, 'Stream files', 'logs/today.txt'), path.win32.join(tmp, 'logs', 'today.txt'));
    for (const bad of ['..\\x.txt', 'a\\..\\..\\x.txt', 'C:\\Windows\\win.ini', '\\x.txt', 'a.txt:secret', 'con?.txt', 'a.txt.', '', 'a\\\\b.txt']) {
        assert.throws(() => resolveInFolder(folders, 'Stream files', bad), { code: 'bad_params' }, bad);
    }
    assert.throws(() => resolveInFolder(folders, 'Elsewhere', 'a.txt'), { code: 'not_allowed' });
    const link = path.join(tmp, 'escape');
    let linked = false;
    try { fs.symlinkSync(outside, link, 'junction'); linked = true; } catch { /* junctions need NTFS */ }
    if (linked) assert.throws(() => resolveInFolder(folders, 'Stream files', 'escape\\loot.txt'), { code: 'bad_params' });
    assert.equal(matchName('*.log', 'chat.log'), true);
    assert.equal(matchName('*.log', 'sub\\chat.log'), false);
    assert.equal(matchName('sub\\*.txt', 'SUB\\a.TXT'), true);
    assert.equal(matchName('a?.txt', 'ab.txt'), true);
});

test('file.write and file.read_line: text files only, modes, limits, line choices', async () => {
    const files = createFiles({ getFolders: () => folders });
    await files.write({ folder: 'Stream files', file: 'notes\\list.txt', text: 'first', mode: 'overwrite' });
    await files.write({ folder: 'Stream files', file: 'notes\\list.txt', text: 'second', mode: 'line' });
    await files.write({ folder: 'Stream files', file: 'notes\\list.txt', text: 'third' });
    assert.equal(fs.readFileSync(path.join(tmp, 'notes', 'list.txt'), 'utf8'), 'first\r\nsecond\r\nthird\r\n');
    await files.write({ folder: 'Stream files', file: 'notes\\list.txt', text: '!', mode: 'append' });
    assert.match(fs.readFileSync(path.join(tmp, 'notes', 'list.txt'), 'utf8'), /third\r\n!$/);
    await assert.rejects(files.write({ folder: 'Stream files', file: 'run.bat', text: 'calc' }), { code: 'bad_params' });
    await assert.rejects(files.write({ folder: 'Stream files', file: 'big.txt', text: 'x'.repeat(100 * 1024 + 1) }), { code: 'bad_params' });
    await assert.rejects(files.write({ folder: 'Stream files', file: '..\\out.txt', text: 'x' }), { code: 'bad_params' });
    assert.equal(fs.existsSync(path.join(root, 'out.txt')), false);
    assert.deepEqual(await files.readLine({ folder: 'Stream files', file: 'notes\\list.txt', line: 'first' }), { text: 'first', lines: 4 });
    assert.equal((await files.readLine({ folder: 'Stream files', file: 'notes\\list.txt', line: 'last' })).text, '!');
    assert.equal((await files.readLine({ folder: 'Stream files', file: 'notes\\list.txt', line: 'number', number: 2 })).text, 'second');
    assert.ok(['first', 'second', 'third', '!'].includes((await files.readLine({ folder: 'Stream files', file: 'notes\\list.txt' })).text));
    await assert.rejects(files.readLine({ folder: 'Stream files', file: 'notes\\list.txt', line: 'number', number: 9 }), { code: 'not_found' });
    await assert.rejects(files.readLine({ folder: 'Stream files', file: 'missing.txt' }), { code: 'not_found' });
    let n = 0;
    const fast = createFiles({ getFolders: () => folders, now: () => 1000 });
    let rate = null;
    for (; n < 25 && !rate; n++) await fast.write({ folder: 'Stream files', file: 'r.txt', text: 'x' }).catch((e) => { rate = e; });
    assert.equal(rate?.code, 'rate');
});

test('file watcher: a change fires once; a followed log fires for new lines only', async () => {
    fs.writeFileSync(path.join(tmp, 'game.log'), 'old line 1\nold line 2\n');
    const events = [];
    const w = createFileWatch({ getFolders: () => folders, getWatches: () => [{ folder: 'Stream files', file: 'game.log', event: 'line' }, { folder: 'Stream files', file: '*.json', event: 'changed' }], onEvent: (e) => events.push(e) });
    w.refresh();
    await wait(100);
    fs.appendFileSync(path.join(tmp, 'game.log'), 'boss defeated\nhalf a li');
    await wait(700);
    fs.appendFileSync(path.join(tmp, 'game.log'), 'ne\n');
    fs.writeFileSync(path.join(tmp, 'state.json'), '{}');
    await wait(700);
    w.close();
    const lines = events.filter((e) => e.type === 'file.line').map((e) => e.line);
    assert.deepEqual(lines, ['boss defeated', 'half a line'], 'old lines never fire, a half line waits for its end');
    assert.ok(events.some((e) => e.type === 'file.changed' && e.file === 'state.json'));
    fs.writeFileSync(path.join(tmp, 'game.log'), 'new start\n');   // shrunk: from the top again
    const again = [];
    const w2 = createFileWatch({ getFolders: () => folders, getWatches: () => [{ folder: 'Stream files', file: 'game.log', event: 'line' }], onEvent: (e) => again.push(e) });
    w2.refresh();
    w2._tails.set(path.win32.join(tmp, 'game.log'), { offset: 9999 });
    fs.appendFileSync(path.join(tmp, 'game.log'), 'next\n');
    await wait(700);
    w2.close();
    assert.deepEqual(again.map((e) => e.line), ['new start', 'next']);
});

test('process watcher: names only, started and stopped edges after the first look, no polling without triggers', async () => {
    assert.equal(validProcessName('EldenRing.exe'), 'eldenring.exe');
    assert.equal(validProcessName('notepad'), null);
    assert.equal(validProcessName('..\\x.exe'), null);
    assert.deepEqual([...parseTasklist('"System Idle Process","0","Services","0","8 K"\r\n"obs64.exe","1234","Console","1","500,000 K"\r\n')], ['system idle process', 'obs64.exe']);
    let running = new Set(['obs64.exe']);
    let names = [];
    const timers = [];
    const events = [];
    let lists = 0;
    const pw = createProcessWatch({ getNames: () => names, onEvent: (e) => events.push(e), list: async () => { lists++; return running; }, setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} });
    pw.refresh();
    assert.equal(timers.length, 0, 'no triggers, no polling');
    names = ['EldenRing.exe'];
    pw.refresh();
    await timers.shift()();
    assert.equal(events.length, 0, 'the first look only records');
    running = new Set(['obs64.exe', 'eldenring.exe']);
    await timers.shift()();
    running = new Set(['obs64.exe']);
    await timers.shift()();
    assert.deepEqual(events, [{ type: 'process.started', name: 'eldenring.exe' }, { type: 'process.stopped', name: 'eldenring.exe' }]);
    names = [];
    await timers.shift()();
    assert.equal(timers.length, 0, 'stops polling when the last trigger goes');
    assert.equal(lists, 3);
});

test('triggers: each source validated, described, matched; cc on the rise; cooldown and overall cap', async () => {
    const act = { kind: 'automation', automationId: 5, automationName: 'Hype' };
    const bad = [
        { source: 'midi', match: { kind: 'zap' }, action: act },
        { source: 'gamepad', match: { control: '' }, action: act },
        { source: 'mouse', match: { button: 'left' }, action: act },
        { source: 'file', match: { folder: 'Stream files', file: '..\\x' }, action: act },
        { source: 'process', match: { name: 'notepad' }, action: act },
        { source: 'midi', match: { kind: 'note_on' }, action: { kind: 'action', type: 'system.run' } },
        { source: 'telepathy', match: {}, action: act },
    ];
    for (const t of bad) assert.equal(validateTrigger(t).ok, false, JSON.stringify(t));
    const v = (t) => { const r = validateTrigger(t); assert.ok(r.ok, r.error); return r.value; };
    const list = [
        v({ id: 'n', source: 'midi', match: { kind: 'note_on', number: 60, channel: 0 }, action: act, cooldownSec: 0 }),
        v({ id: 'c', source: 'midi', match: { kind: 'cc', number: 7, min: 100, device: 'Pad' }, action: act, cooldownSec: 0 }),
        v({ id: 'g', source: 'gamepad', match: { control: 'a', on: 'press' }, action: act }),
        v({ id: 'm', source: 'mouse', match: { button: 'left', mods: ['shift', 'ctrl'] }, action: act }),
        v({ id: 'f', source: 'file', match: { folder: 'Stream files', file: '*.log', event: 'line', contains: 'BOSS' }, action: act }),
        v({ id: 'p', source: 'process', match: { name: 'Game.exe', event: 'started' }, action: act }),
        v({ id: 'off', source: 'midi', match: { kind: 'note_on' }, action: act, enabled: false }),
    ];
    assert.equal(describeTrigger(list[0]), 'MIDI C4 (60) pressed');
    assert.equal(describeTrigger(list[1]), 'MIDI CC 7 at 100 or more, Pad');
    assert.equal(describeTrigger(list[4]), 'New line in Stream files\\*.log containing "BOSS"');
    assert.deepEqual(watchedNames(list), ['game.exe']);
    assert.deepEqual(fileWatches(list), [{ folder: 'Stream files', file: '*.log', event: 'line' }]);

    let t = 0;
    const ran = [];
    const runner = createTriggerRunner({ getList: () => list, now: () => t, run: (tr) => ran.push(tr.id) });
    const flush = () => new Promise((r) => setImmediate(r));
    runner.handle('midi', { kind: 'note_on', channel: 3, number: 60, value: 9, device: 'Any' });
    runner.handle('midi', { kind: 'note_off', channel: 3, number: 60, value: 0, device: 'Any' });
    for (const value of [10, 120, 127, 90, 101]) runner.handle('midi', { kind: 'cc', channel: 1, number: 7, value, device: 'pad' });
    runner.handle('midi', { kind: 'cc', channel: 1, number: 7, value: 127, device: 'Other' });
    runner.handle('gamepad', { pad: 'xinput:0', control: 'A', down: true });
    runner.handle('gamepad', { pad: 'xinput:0', control: 'A', down: false });
    runner.handle('mouse', { button: 'left', mods: ['ctrl', 'shift'] });
    runner.handle('mouse', { button: 'left', mods: ['ctrl'] });
    runner.handle('file', { type: 'file.line', folder: 'stream files', file: 'game.log', line: 'the boss is down' });
    runner.handle('file', { type: 'file.line', folder: 'stream files', file: 'game.log', line: 'nothing' });
    runner.handle('process', { type: 'process.started', name: 'game.exe' });
    runner.handle('process', { type: 'process.stopped', name: 'game.exe' });
    await flush();
    assert.deepEqual(ran, ['n', 'c', 'c', 'g', 'm', 'f', 'p'], 'the cc fired on each rise past 100, not while it stayed up');
    runner.handle('gamepad', { pad: 'xinput:0', control: 'A', down: true });
    await flush();
    assert.equal(ran.length, 7, 'cooldown of 1 s holds');
    t = 1500;
    runner.handle('gamepad', { pad: 'xinput:0', control: 'A', down: true });
    await flush();
    assert.equal(ran.length, 8);
    for (let i = 0; i < 40; i++) runner.handle('midi', { kind: 'note_on', channel: 1, number: 60, value: 1 });
    await flush();
    assert.equal(ran.length, 20, 'at most 20 runs in 10 seconds overall');
});
