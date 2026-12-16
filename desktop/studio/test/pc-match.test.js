'use strict';
/*
 * PC voice commands (0.2.31): the command list (src/main/pc-commands.json) and the matcher (src/main/pc-match.js).
 * Pure text in, intent out: nothing here touches a window, a volume or a file.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, normaliseNumbers, collisions, isCommandStart } = require('../src/main/pc-match');
const COMMANDS = require('../src/main/pc-commands.json');

// Ids as the real lists make them (app a-<slug>, folder f-<slug>, monitor m-<index>); windows get readable ids here.
// The back Chrome window is listed first on purpose: the top of the z-order must win, not the list order.
const LISTS = {
    apps: [
        { id: 'a-google-chrome', name: 'Google Chrome', words: ['google chrome', 'chrome'] },
        { id: 'a-discord', name: 'Discord', words: ['discord'] },
        { id: 'a-spotify', name: 'Spotify', words: ['spotify'] },
        { id: 'a-visual-studio-code', name: 'Visual Studio Code', words: ['visual studio code', 'vs code'] },
    ],
    windows: [
        { id: 'w-chrome-back', title: 'Docs - Google Chrome', process: 'chrome.exe', words: ['chrome', 'google chrome'], z: 3 },
        { id: 'w-discord', title: 'Discord', process: 'discord.exe', words: ['discord'], z: 1 },
        { id: 'w-chrome-top', title: 'Twitch - Google Chrome', process: 'chrome.exe', words: ['chrome', 'google chrome'], z: 0 },
        { id: 'w-spotify', title: 'Spotify Premium', process: 'spotify.exe', words: ['spotify'], z: 2 },
    ],
    folders: [
        { id: 'f-downloads', name: 'Downloads', words: ['downloads'] },
        { id: 'f-videos', name: 'Videos', words: ['videos'] },
        { id: 'f-clips', name: 'Clips', words: ['clips'] },
    ],
    monitors: [
        { id: 'm-0', name: 'Left screen', words: ['left'] },
        { id: 'm-1', name: 'Right screen', words: ['right'] },
    ],
    programs: [
        { process: 'spotify.exe', words: ['spotify'] },
        { process: 'discord.exe', words: ['discord'] },
        { process: 'chrome.exe', words: ['chrome', 'google chrome'] },
    ],
};

const P = (t) => parse(normaliseNumbers(t), LISTS);

const ACTION_IDS = ['app.open', 'app.close', 'app.focus', 'window.focus', 'window.minimise', 'window.maximise', 'window.restore', 'window.snap',
    'window.half', 'window.full', 'window.monitor', 'window.showDesktop', 'window.close', 'volume.masterSet', 'volume.masterUp',
    'volume.masterDown', 'volume.masterMute', 'volume.masterUnmute', 'volume.appSet', 'volume.appUp', 'volume.appDown',
    'volume.appMute', 'volume.appUnmute', 'mic.mute', 'mic.unmute', 'media.playPause', 'media.next', 'media.previous',
    'folder.open', 'file.openIn', 'file.move', 'file.copy', 'pc.undo', 'pc.help', 'studio.show'];
const CONFIRM = new Set(['app.close', 'window.close', 'file.move', 'file.copy']);
const SLOTS = new Set(['app', 'window', 'program', 'folder', 'monitor', 'number', 'kind', 'filename', 'side']);

test('apps, windows and volume', () => {
    assert.deepEqual(P('minimise Chrome'), { action: 'window.minimise', safety: 'safe', targets: { window: 'w-chrome-top' } });
    assert.deepEqual(P('minimize chrome').targets, { window: 'w-chrome-top' }, 'US spelling; the top Chrome window');
    assert.equal(P('open VS Code').action, 'app.open');
    assert.deepEqual(P('set Spotify volume to forty'), { action: 'volume.appSet', safety: 'safe', targets: { program: 'spotify.exe', number: 40 } });
    assert.deepEqual(P('set the volume to fifty percent').targets, { number: 50 });
    assert.equal(P('set Spotify to 140'), null, 'out of range is refused, not clamped');
    assert.equal(P('snap this to the left').targets.side, 'left');
    assert.equal(P('close Discord').safety, 'confirm');
});

test('files and folders', () => {
    assert.deepEqual(P('move the newest clip to my Clips folder').targets, { kind: 'clip', select: 'newest', to: 'f-clips' });
    assert.deepEqual(P('move notes from Downloads to Clips').targets, { select: 'named', filename: 'notes', from: 'f-downloads', to: 'f-clips' });
    assert.equal(P('open my Downloads folder').action, 'folder.open');
    assert.equal(P('move the newest clip to').incomplete, true);
});

test('not a command', () => {
    assert.equal(P('is being really slow today'), null);
    assert.equal(P('open Photoshop'), null, 'an app that is not on the list is never guessed');
    assert.equal(P(''), null);
    assert.equal(P('minimise Chrome right now please'), null, 'the whole transcript must fit one pattern');
});

test('every action id has at least one pattern and a say example, and the say example parses to it', () => {
    for (const a of require('../src/main/pc-commands.json').actions) {
        assert.ok(a.patterns.length >= 1, a.id); assert.ok(a.say, a.id);
        assert.equal(P(a.say)?.action, a.id, `"${a.say}" → ${a.id}`);   // fixture LISTS must contain every name used in say examples
    }
});

test('collisions: a stream phrase that is also a PC command is listed', () => {
    assert.deepEqual(collisions(['Mute Discord', 'Pokeycheck'], LISTS), ['Mute Discord']);
});

test('I3: collisions also lists stream phrases that start with the lead word (the stream command wins)', () => {
    const phrases = ['Computer lights on', 'Computer, red alert', 'Computer.', 'My computer is slow', 'Computers rock', 'Pokeycheck', 'Mute Discord'];
    assert.deepEqual(collisions(phrases, LISTS), ['Computer lights on', 'Computer, red alert', 'Computer.', 'Mute Discord']);
    assert.deepEqual(collisions(phrases, LISTS, 'computer'), ['Computer lights on', 'Computer, red alert', 'Computer.', 'Mute Discord']);
    assert.deepEqual(collisions(['Jarvis lights on', 'Computer lights on'], LISTS, 'Jarvis'), ['Jarvis lights on']);
});

test('the command list: exactly the planned action ids, safety classes, known slots, every pattern starts with a word', () => {
    assert.equal(COMMANDS.version, 1);
    assert.deepEqual(COMMANDS.actions.map((a) => a.id).sort(), [...ACTION_IDS].sort());
    for (const a of COMMANDS.actions) {
        assert.equal(a.safety, CONFIRM.has(a.id) ? 'confirm' : 'safe', a.id);
        for (const p of a.patterns) {
            assert.match(p, /^[a-z']/i, `"${p}" starts with a literal word`);
            for (const m of p.matchAll(/\{([^}]*)\}/g)) assert.ok(SLOTS.has(m[1]), `"${p}": unknown slot {${m[1]}}`);
        }
    }
});

test('number words: words or digits, "percent" dropped, "fourty" accepted', () => {
    assert.equal(normaliseNumbers('forty'), '40');
    assert.equal(normaliseNumbers('Fifty percent'), '50');
    assert.equal(normaliseNumbers('a hundred'), '100');
    assert.equal(normaliseNumbers('fourty'), '40');
    assert.equal(normaliseNumbers('twenty-five per cent'), '25');
    assert.equal(normaliseNumbers('forty five'), '45');
    assert.equal(normaliseNumbers('one hundred and ten'), '110');
    assert.equal(normaliseNumbers('set it to 30%'), 'set it to 30');
    assert.equal(normaliseNumbers('Minimise Chrome.'), 'minimise chrome', 'other words just normalised');
    assert.equal(normaliseNumbers('play a song'), 'play a song', '"a" is only a number before "hundred"');
});

test('numbers: 0–100 integers only, never clamped (Review Focus 5)', () => {
    assert.deepEqual(P('set volume to fourty').targets, { number: 40 });
    assert.deepEqual(P('set the volume to a hundred').targets, { number: 100 });
    assert.deepEqual(P('set the volume to zero').targets, { number: 0 });
    assert.equal(P('set the volume to 101'), null);
    assert.equal(P('set the volume to one hundred and ten'), null);
    assert.deepEqual(parse('Set Spotify volume to forty.', LISTS).targets, { program: 'spotify.exe', number: 40 }, 'parse normalises numbers itself');
});

test('a negative number is refused, not flipped to a positive one (Review Focus 5)', () => {
    assert.equal(P('set the volume to -10'), null);
    assert.equal(P('set Spotify to −5'), null, 'Unicode minus');
    assert.equal(P('set the volume to minus ten'), null);
    assert.equal(P('set the volume to negative ten'), null);
    assert.equal(normaliseNumbers('-10'), 'minus 10');
    assert.deepEqual(P('set the volume to forty-five').targets, { number: 45 }, 'a hyphenated number word is still one number');
    assert.equal(normaliseNumbers('fourty-five percent'), '45');
});

test('two windows of the same app: the top of the z-order wins (Review Focus 3)', () => {
    assert.deepEqual(P('maximise google chrome').targets, { window: 'w-chrome-top' });
    const lists = { ...LISTS, windows: LISTS.windows.map((w) => (w.id === 'w-chrome-back' ? { ...w, z: 0 } : w.id === 'w-chrome-top' ? { ...w, z: 5 } : w)) };
    assert.deepEqual(parse('minimise chrome', lists).targets, { window: 'w-chrome-back' });
});

test('"this", "this window" and "it" mean the foreground window', () => {
    assert.deepEqual(P('minimise this').targets, { window: 'foreground' });
    assert.deepEqual(P('minimise it').targets, { window: 'foreground' });
    assert.deepEqual(P('close this window'), { action: 'window.close', safety: 'confirm', targets: { window: 'foreground' } });
    assert.deepEqual(P('close the Chrome window').targets, { window: 'w-chrome-top' });
});

test('ambiguous: two different apps (or two windows of different apps) within 0.05', () => {
    const lists = { ...LISTS, apps: [...LISTS.apps,
        { id: 'a-notepad', name: 'Notepad', words: ['notepad'] },
        { id: 'a-notepad-', name: 'Notepad++', words: ['notepad'] }] };
    assert.deepEqual(parse('open notepad', lists), { ambiguous: ['Notepad', 'Notepad++'] });
    const dupes = { ...LISTS, apps: [...LISTS.apps,
        { id: 'a-obs-studio', name: 'OBS Studio', words: ['obs studio', 'obs'] },
        { id: 'a-obs-studio', name: 'OBS Studio', words: ['obs studio', 'obs'] }] };
    assert.equal(parse('open OBS', dupes).action, 'app.open', 'the same app listed twice (two Start menus) is not ambiguous');
    const wins = { ...LISTS, windows: [...LISTS.windows, { id: 'w-x', title: 'Chrome Remote', process: 'remoting_host.exe', words: ['chrome'], z: 4 }] };
    assert.deepEqual(parse('minimise chrome', wins), { ambiguous: ['chrome.exe', 'remoting_host.exe'] });
});

test('slot values: near spellings pass at 0.8, everything else is refused', () => {
    assert.equal(P('open Spotfy').action, 'app.open', 'one letter off');
    assert.deepEqual(P('mute Spotify').targets, { program: 'spotify.exe' });
    assert.equal(P('open Spot'), null);
    assert.equal(P('open vscode').action, 'app.open', 'words run together');
});

test('the rest of the slots: kinds, today, monitors, open in, copy', () => {
    assert.deepEqual(P("move today's screenshots to Videos"), { action: 'file.move', safety: 'confirm', targets: { kind: 'screenshot', select: 'today', to: 'f-videos' } });
    assert.deepEqual(P('copy the newest video from Downloads to the Clips folder').targets, { kind: 'clip', select: 'newest', from: 'f-downloads', to: 'f-clips' });
    assert.deepEqual(P('open notes from Downloads in VS Code').targets, { select: 'named', filename: 'notes', from: 'f-downloads', app: 'a-visual-studio-code' });
    assert.deepEqual(P('move Chrome to the right screen'), { action: 'window.monitor', safety: 'safe', targets: { window: 'w-chrome-top', monitor: 'm-1' } });
    assert.deepEqual(P('put Spotify on the right side').targets, { window: 'w-spotify', side: 'right' });
    assert.deepEqual(P('open the Downloads folder').targets, { folder: 'f-downloads' });
    assert.deepEqual(P('turn the volume up'), { action: 'volume.masterUp', safety: 'safe', targets: {} });
});

test('incomplete: the start of a pattern that stops before a slot or a word', () => {
    assert.deepEqual(P('minimise'), { incomplete: true });
    assert.deepEqual(P('set Spotify to'), { incomplete: true });
    assert.deepEqual(P('move notes from'), { incomplete: true });
    assert.deepEqual(P('move the newest clip to my'), { incomplete: true }, 'a pause after "my"');
    assert.equal(P('move notes'), null, 'a free file name at the end is not a held start');
    assert.deepEqual(P('play'), { action: 'media.playPause', safety: 'safe', targets: {} }, 'a whole match beats a longer pattern it starts');
});

test('isCommandStart: the first word is the first word of some pattern', () => {
    assert.equal(isCommandStart('minimise chrome'), true);
    assert.equal(isCommandStart('Minimize Chrome.'), true);
    assert.equal(isCommandStart('Set the volume to the moon'), true);
    assert.equal(isCommandStart('is lagging'), false);
    assert.equal(isCommandStart('s being slow'), false);
    assert.equal(isCommandStart(''), false);
});

// ── cleanup wave, batch A ──
test('A1: a name that contains a number word still matches ("one note" / OneNote)', () => {
    const lists = { ...LISTS, apps: [...LISTS.apps,
        { id: 'a-onenote', name: 'OneNote', words: ['onenote'] },
        { id: 'a-one-drive', name: 'One Drive', words: ['one drive'] },
        { id: 'a-forza', name: 'Forza Horizon 5', words: ['forza horizon five'] }] };
    assert.deepEqual(parse('open one note', lists).targets, { app: 'a-onenote' });
    assert.deepEqual(parse('open onenote', lists).targets, { app: 'a-onenote' });
    assert.deepEqual(parse('open one drive', lists).targets, { app: 'a-one-drive' });
    assert.deepEqual(parse('open onedrive', lists).targets, { app: 'a-one-drive' }, 'spoken as one word against a spaced name');
    assert.deepEqual(parse('open forza horizon five', lists).targets, { app: 'a-forza' }, 'a number in the name still matches either way');
    assert.deepEqual(parse('open forza horizon 5', lists).targets, { app: 'a-forza' });
    assert.equal(parse('open one tab', lists), null, 'near-misses are still refused');
});

test('A2: the same name in two lists (an app and a folder) is reported as ambiguous, the within-list shape', () => {
    const lists = { ...LISTS, apps: [...LISTS.apps, { id: 'a-downloads', name: 'Downloads', words: ['downloads'] }] };
    assert.deepEqual(parse('open downloads', lists), { ambiguous: ['Downloads', 'Downloads'] });
    assert.deepEqual(parse('go to downloads', lists), { ambiguous: ['Downloads', 'Downloads'] });
    assert.deepEqual(parse('open the downloads folder', lists).targets, { folder: 'f-downloads' }, 'saying "folder" names the list');
    assert.deepEqual(parse('open chrome', lists).targets, { app: 'a-google-chrome' }, 'other names are unaffected');
    assert.deepEqual(parse('open videos', lists).targets, { folder: 'f-videos' }, 'a folder alone still opens');
    const nope = { ...LISTS, apps: [...LISTS.apps, { id: 'a-dl', name: 'Download Manager', words: ['download manager'] }] };
    assert.deepEqual(parse('open downloads', nope).targets, { folder: 'f-downloads' }, 'clearly different names are not ambiguous');
    // "close chrome" is an app and a window by design: the app wins, as before
    assert.equal(parse('close chrome', LISTS).action, 'app.close');
    assert.equal(parse('close the chrome window', LISTS).action, 'window.close');
});

test('A3: collisions() counts a stream phrase that parses as {ambiguous}', () => {
    const lists = { ...LISTS, apps: [...LISTS.apps, { id: 'a-downloads', name: 'Downloads', words: ['downloads'] },
        { id: 'a-notepad', name: 'Notepad', words: ['notepad'] }, { id: 'a-notepad-', name: 'Notepad++', words: ['notepad'] }] };
    assert.deepEqual(collisions(['Open Notepad', 'open downloads', 'Pokeycheck'], lists), ['Open Notepad', 'open downloads']);
    assert.deepEqual(collisions(['Open Notepad'], LISTS), [], 'not a collision when the name is not on this PC');
});

test('A4: a dash, an en/em dash or a spaced minus before a number is still a negative number (refused like "-10")', () => {
    for (const s of ['–10', '—10', '- 10', '– 10', '— 10', '‒10', '-ten', '– ten']) {
        assert.equal(P(`set the volume to ${s}`), null, `set the volume to ${s}`);
        assert.equal(P(`set Spotify to ${s}`), null, `set Spotify to ${s}`);
        assert.equal(P(`volume ${s}`), null, `volume ${s}`);
    }
    assert.equal(P('set the volume to minus 10'), null);
    assert.equal(normaliseNumbers('–10'), 'minus 10');
    assert.equal(normaliseNumbers('— 10'), 'minus 10');
    assert.equal(normaliseNumbers('- 10'), 'minus 10');
    assert.deepEqual(P('set the volume to forty-five').targets, { number: 45 });
    assert.deepEqual(P('set the volume to 45').targets, { number: 45 });
    // a spaced dash inside an app's own name is not a sign (entries are never read as signs)
    const lists = { ...LISTS, apps: [{ id: 'a-fo4', name: 'Fallout - 4', words: ['fallout - 4'] }] };
    assert.deepEqual(parse('open fallout 4', lists).targets, { app: 'a-fo4' });
});

// ── cleanup A5: a heard word that is an Object.prototype key is never a kind, a number or a spelling ──

test('A5: "constructor", "__proto__" and other Object.prototype keys are not kinds, numbers or spellings (own-key lookup only)', () => {
    const PROTO = ['constructor', '__proto__', 'tostring', 'hasownproperty', 'valueof', 'isprototypeof', '__definegetter__'];
    for (const w of PROTO) {
        assert.doesNotMatch(normaliseNumbers(`move the newest ${w} to videos`), /\d|function|native/, `${w}: not a number word`);
        // straight into parse (no normaliseNumbers in between): the {kind} slot itself must refuse it
        assert.equal(parse(`move the newest ${w} to videos`, LISTS), null, `${w}: not a kind`);
        const c = parse(`copy the newest ${w} from downloads to clips`, LISTS);   // may read as a {filename}, never as a kind
        assert.ok(c === null || (c.targets.kind === undefined && c.targets.select === 'named'), `${w}: ${JSON.stringify(c)}`);
        assert.equal(P(`move the newest ${w} to Videos`), null, w);
    }
    assert.equal(parse('constructor chrome', LISTS), null, 'not a spelling of an action word');
    assert.deepEqual(P('move the newest clip to Videos').targets, { kind: 'clip', select: 'newest', to: 'f-videos' }, 'real kinds unchanged');
    assert.deepEqual(P('set the volume to forty five').targets, { number: 45 }, 'real number words unchanged');
    assert.equal(P('minimize chrome').action, 'window.minimise', 'real spellings unchanged');
});

// ── cleanup K2: ruling R44, File Explorer folder windows named by their folder (folderWords, from pc-lists) ──

const FOLDER_WINDOWS = [
    { id: 'w-studio-test', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 4 },
    { id: 'w-music', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['music'], z: 5 },
];
const withWindows = (extra) => ({ ...LISTS, windows: [...LISTS.windows, ...extra] });

test('K2 (R44): "close the studio test window" closes that folder window (confirm-class); others by folder name too', () => {
    const lists = withWindows(FOLDER_WINDOWS);
    assert.deepEqual(parse(normaliseNumbers('close the studio test window'), lists),
        { action: 'window.close', safety: 'confirm', targets: { window: 'w-studio-test' } });
    assert.deepEqual(parse('minimise the music window', lists).targets, { window: 'w-music' });
    assert.deepEqual(parse('maximise studio test', lists).targets, { window: 'w-studio-test' });
    assert.equal(parse('close the studio test window', LISTS), null, 'not open: no match');
});

test('K2 (R44): two folder windows with the same folder name are ambiguous (never the top one picked)', () => {
    const lists = withWindows([...FOLDER_WINDOWS, { id: 'w-studio-test-2', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 6 }]);
    assert.deepEqual(parse('close the studio test window', lists), { ambiguous: ['explorer.exe', 'explorer.exe'] });
    assert.deepEqual(parse('minimise studio test', lists), { ambiguous: ['explorer.exe', 'explorer.exe'] });
});

test('K2 (R44): "explorer" still names the top folder window (windows of one program); a folder named like an app is ambiguous', () => {
    const lists = withWindows(FOLDER_WINDOWS);
    assert.deepEqual(parse('close the explorer window', lists).targets, { window: 'w-studio-test' }, 'the top of the z-order, as before');
    const chromeFolder = withWindows([{ id: 'w-f-chrome', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['chrome'], z: 7 }]);
    assert.deepEqual(parse('minimise chrome', chromeFolder), { ambiguous: ['chrome.exe', 'explorer.exe'] }, 'refused, never the wrong window');
    assert.deepEqual(parse('minimise chrome', LISTS).targets, { window: 'w-chrome-top' }, 'unchanged without it');
    // the closer folder name wins when the other is not within 0.05 ('clip' is 0.8 like 'clips')
    const near = withWindows([{ id: 'w-a', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['clip'], z: 8 },
        { id: 'w-b', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['clips'], z: 9 }]);
    assert.deepEqual(parse('close the clips window', near).targets, { window: 'w-b' }, 'the exact name, not the top window');
});

// ── cleanup K5: ruling R48, window.focus ("switch to the <window> window") ──

test('K5 (R48): "switch to the studio test window" focuses that folder window (safe); "switch to spotify" is still app.focus', () => {
    const lists = withWindows(FOLDER_WINDOWS);
    for (const say of ['switch to the studio test window', 'go to the studio test window', 'focus the studio test window',
        'bring up the studio test window', 'show the studio test window', 'switch to studio test window']) {
        assert.deepEqual(parse(say, lists), { action: 'window.focus', safety: 'safe', targets: { window: 'w-studio-test' } }, say);
    }
    assert.deepEqual(parse('show the music window', lists).targets, { window: 'w-music' });
    assert.deepEqual(parse('switch to spotify', lists), { action: 'app.focus', safety: 'safe', targets: { app: 'a-spotify' } });
    assert.deepEqual(parse('switch to studio test', lists), { incomplete: true }, 'no "window" word: a held start, never window.focus');
    assert.equal(parse('switch to studio test', LISTS), null, 'no such window open: no match at all');
    assert.equal(parse('switch to the studio test window', LISTS), null, 'not open: no match');
});

test('K5 (R48): two windows of one name are ambiguous for window.focus', () => {
    const lists = withWindows([...FOLDER_WINDOWS, { id: 'w-studio-test-2', title: 'x', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 6 }]);
    assert.deepEqual(parse('switch to the studio test window', lists), { ambiguous: ['explorer.exe', 'explorer.exe'] });
});

test('K5 (R48): window.focus adds no new command start', () => {
    for (const w of ['switch', 'go', 'focus', 'bring', 'show']) assert.equal(isCommandStart(`${w} the studio test window`), true, w);
    const firsts = (acts) => new Set(acts.flatMap((a) => a.patterns.map((p) => p.split(/\s+/)[0].toLowerCase())));
    assert.deepEqual([...firsts(COMMANDS.actions)].sort(),
        [...firsts(COMMANDS.actions.filter((a) => a.id !== 'window.focus'))].sort(), 'the same first words without the window.focus patterns');
});

test('K5 (R48): the window.focus patterns collide with no app pattern and no owner-shaped stream phrase', () => {
    const lists = withWindows(FOLDER_WINDOWS);
    const focus = COMMANDS.actions.find((a) => a.id === 'window.focus');
    assert.ok(focus.patterns.length >= 5);
    for (const p of focus.patterns) assert.match(p, /\bwindow\b/, `"${p}" contains the literal word window`);
    const owner = ['Turn the game down', 'Time for a Break', 'Switch to GTA', 'Show me the game', 'Go to the next scene', 'Bring up the chat',
        'Focus on the stream', 'Switch to the BRB scene', 'Red alert'];
    assert.deepEqual(collisions(owner, lists, 'computer').filter((p) => !/^computer/i.test(p)), [], 'none of the owner-shaped phrases parse as a PC command');
    const phrases = focus.patterns.map((p) => p.replace('{window}', 'Studio Test'));
    assert.deepEqual(collisions(phrases, lists), phrases, 'sanity: the focus phrases themselves do collide');
    for (const app of COMMANDS.actions.find((a) => a.id === 'app.focus').patterns) {
        const probe = app.replace('{app}', 'window');
        assert.notEqual(parse(probe, lists)?.action, 'window.focus', `"${probe}" stays an app/none command`);
    }
});

test('K2 (R44): folder words are window words only: never an app, a program or a folder target', () => {
    const lists = withWindows(FOLDER_WINDOWS);
    assert.equal(parse('mute studio test', lists), null, 'no program is named by a folder window');
    assert.equal(parse('open studio test', lists), null, 'no app is named by a folder window');
});

test('studio.show: opening the Studio shows its window and never opens an app', () => {
    for (const t of ['open the studio', 'open studio', 'show the studio', 'start the studio', 'launch the studio']) {
        assert.deepEqual(P(t), { action: 'studio.show', safety: 'safe', targets: {} }, t);
    }
    // a Start-menu app called Studio One still opens as an app
    const lists = { ...LISTS, apps: [...LISTS.apps, { id: 'a-studio-one', name: 'Studio One', words: ['studio one'] }] };
    assert.equal(parse('open studio one', lists).action, 'app.open');
    assert.deepEqual(parse('open studio one', lists).targets, { app: 'a-studio-one' });
    // a whole-pattern match on the fixed action beats an {app} slot, even when an app named Studio is listed
    const named = { ...LISTS, apps: [...LISTS.apps, { id: 'a-studio', name: 'Studio', words: ['studio'] }] };
    assert.equal(parse('open the studio', named).action, 'studio.show');
    assert.equal(parse('open studio', named).action, 'studio.show');
});
