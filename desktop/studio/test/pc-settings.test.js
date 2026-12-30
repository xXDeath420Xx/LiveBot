'use strict';
/*
 * 0.2.31: the Voice tab's PC control settings, checked in the main process before they are saved (pc-settings.js),
 * and the "What can I say" list built from pc-commands.json and pc-labels.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { cleanPcPatch, pcHelpGroups, KNOWN_FOLDERS, MAX_NAME, MAX_LIST } = require('../src/main/pc-settings');
const { PC_LABELS } = require('../src/main/pc-labels');
const COMMANDS = require('../src/main/pc-commands.json');

const DIRS = new Set(['C:\\Clips', 'D:\\Stream\\Raw', '\\\\nas\\share\\clips']);
const ctx = (extra = {}) => ({ appIds: ['a-vlc-media-player', 'a-discord', 'a-obs-studio'], exists: (p) => DIRS.has(p), current: {}, ...extra });
const ok = (r) => { assert.equal(r.ok, true, r.error); return r.value; };
const bad = (r, re) => { assert.equal(r.ok, false, 'should be refused'); assert.equal(typeof r.error, 'string'); if (re) assert.match(r.error, re); };

test('limits: names and the lead word up to 40 characters, lists up to 50 entries', () => {
    assert.equal(MAX_NAME, 40);
    assert.equal(MAX_LIST, 50);
    assert.deepEqual([...KNOWN_FOLDERS], ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Screenshots']);
});

test('the patch must be an object; only the keys it has are changed', () => {
    for (const p of [null, undefined, 'x', 5, []]) bad(cleanPcPatch(p, ctx()));
    assert.deepEqual(ok(cleanPcPatch({}, ctx())), {});
    assert.deepEqual(ok(cleanPcPatch({ enabled: true }, ctx())), { enabled: true });
    assert.deepEqual(ok(cleanPcPatch({ enabled: false, other: 1 }, ctx())), { enabled: false });
});

test('H9: a new network folder is looked up and saved only when it was picked in the folder dialog', () => {
    const { newFolderPaths } = require('../src/main/pc-settings');
    const nas = '\\\\nas\\share\\clips';
    const evil = '\\\\attacker.example\\x';
    const fwd = '//attacker.example/x';
    const picked = (p) => p === nas;
    const asked = [];
    const c = ctx({ picked, exists: (p) => { asked.push(p); return DIRS.has(p) || p === evil || p === fwd; } });
    // newFolderPaths: the paths main looks up on disk; an unpicked share is never among them
    assert.deepEqual(newFolderPaths({ folders: [{ name: 'A', path: nas }, { name: 'B', path: evil }, { name: 'C', path: fwd }, { name: 'D', path: 'D:\\Stream\\Raw' }] }, {}, { picked }), [nas, 'D:\\Stream\\Raw']);
    // cleanPcPatch refuses it with a message, and never asks whether it exists
    for (const p of [evil, fwd]) {
        const r = cleanPcPatch({ folders: [{ name: 'Clips', path: p }] }, c);
        bad(r, /Add folder/);
        assert.match(r.error, /network folder/);
    }
    assert.deepEqual(asked, [], 'exists() was never asked about an unpicked network path');
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'NAS', path: nas }] }, c)).folders, [{ name: 'NAS', path: nas }], 'picked: fine');
    // a network folder saved earlier stays (rename / keep beside other edits), with no new look-up
    const current = { folders: [{ name: 'Old NAS', path: evil }] };
    asked.length = 0;
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'Renamed', path: evil }] }, { ...c, current })).folders, [{ name: 'Renamed', path: evil }]);
    assert.deepEqual(asked, []);
    // without a picked() (older callers) nothing network is new-and-allowed: refused
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: nas }] }, ctx()), /Add folder/);
    // local drives are not network paths
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'Clips', path: 'C:\\Clips' }] }, ctx())).folders.length, 1);
});

test('H7: a lead word typed with a filler is saved as what is listened for ("um computer" → "computer")', () => {
    const { normalise } = require('../src/main/voice-match');
    const cases = [['um computer', 'computer'], ['Um, Computer', 'Computer'], ['computer um', 'computer'], ['uh hey PC', 'hey PC'],
        ['um-computer', 'computer'], ['Jarvis', 'Jarvis'], ['Hey PC!', 'Hey PC!'], ["Computer's", "Computer's"]];
    for (const [typed, saved] of cases) {
        const v = ok(cleanPcPatch({ leadWord: typed }, ctx()));
        assert.equal(v.leadWord, saved, typed);
        assert.equal(normalise(v.leadWord), normalise(typed), `${typed}: what is shown is what pc-voice listens for`);
    }
});

test('H8: a name with no letters A to Z or digits is refused with a message that says why (not "give it a name")', () => {
    for (const name of ['Видео', '音楽', 'Ελληνικά', '!!']) {
        const f = cleanPcPatch({ folders: [{ name, path: 'C:\\Clips' }] }, ctx());
        bad(f, /letters A to Z or digits/);
        assert.ok(f.error.includes(`"${name}"`), f.error);
        assert.doesNotMatch(f.error, /Give each folder a name/);
        const n = cleanPcPatch({ nicknames: [{ name, app: 'a-discord' }] }, ctx());
        bad(n, /letters A to Z or digits/);
        assert.doesNotMatch(n.error, /Give each nickname a name/);
    }
    bad(cleanPcPatch({ folders: [{ name: '   ', path: 'C:\\Clips' }] }, ctx()), /Give each folder a name/, 'an empty name is still asked for');
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'Clips 2', path: 'C:\\Clips' }] }, ctx())).folders[0].name, 'Clips 2');
});

test('H8: the known folders: Screenshots gets its own message; the others name all seven', () => {
    const s = cleanPcPatch({ folders: [{ name: 'screenshots', path: 'C:\\Clips' }] }, ctx());
    bad(s, /Pictures\\Screenshots/);
    assert.match(s.error, /Give this folder another name/);
    const d = cleanPcPatch({ folders: [{ name: 'Downloads', path: 'C:\\Clips' }] }, ctx());
    bad(d, /always/);
    assert.match(d.error, /Desktop, Documents, Downloads, Music, Pictures and Videos/);
    assert.match(d.error, /Give this folder another name/);
});

test('H11: only the patch\'s own keys count: a "__proto__" key (as JSON from the window makes it) or inherited keys change nothing', () => {
    // JSON.parse makes "__proto__" an own key (an object literal would set the prototype instead and prove nothing)
    const own = JSON.parse('{"enabled": false, "__proto__": {"enabled": true, "folders": [{"name": "Evil", "path": "C:\\\\Clips"}], "openWith": ["a-discord"]}}');
    assert.ok(Object.hasOwn(own, '__proto__'), 'the test patch really has an own __proto__ key');
    const v = ok(cleanPcPatch(own, ctx()));
    assert.deepEqual(v, { enabled: false });
    assert.ok(!Object.hasOwn(v, '__proto__'));
    assert.equal(Object.getPrototypeOf(v), Object.prototype, 'the value keeps a plain prototype');
    // keys reached only through the prototype chain are not the patch's
    const inherited = Object.create({ enabled: true, leadWord: 'jarvis', folders: [], openWith: ['a-discord'] });
    assert.deepEqual(ok(cleanPcPatch(inherited, ctx())), {});
    const both = Object.assign(Object.create({ folders: [{ name: 'Clips', path: 'C:\\Clips' }] }), { whileLive: true });
    assert.deepEqual(ok(cleanPcPatch(both, ctx())), { whileLive: true });
});

test('enabled: a boolean only', () => {
    for (const v of ['yes', 1, 0, null, {}]) bad(cleanPcPatch({ enabled: v }, ctx()), /on or off/);
});

test('whileLive (Task 12b): true or false only', () => {
    assert.deepEqual(ok(cleanPcPatch({ whileLive: true }, ctx())), { whileLive: true });
    assert.deepEqual(ok(cleanPcPatch({ whileLive: false }, ctx())), { whileLive: false });
    assert.deepEqual(ok(cleanPcPatch({ enabled: true, whileLive: true }, ctx())), { enabled: true, whileLive: true });
    for (const v of ['yes', 'true', 1, 0, null, undefined, {}, []]) bad(cleanPcPatch({ whileLive: v }, ctx()), /on or off/);
});

test('lead word: trimmed, spaces squeezed, at most 40 characters; empty keeps the previous one', () => {
    assert.deepEqual(ok(cleanPcPatch({ leadWord: '  Hey   PC ' }, ctx())), { leadWord: 'Hey PC' });
    assert.deepEqual(ok(cleanPcPatch({ leadWord: '   ' }, ctx())), {}, 'empty: nothing changes');
    assert.deepEqual(ok(cleanPcPatch({ leadWord: '' }, ctx())), {});
    assert.deepEqual(ok(cleanPcPatch({ leadWord: 'x'.repeat(40) }, ctx())), { leadWord: 'x'.repeat(40) });
    bad(cleanPcPatch({ leadWord: 'x'.repeat(41) }, ctx()), /40/);
    bad(cleanPcPatch({ leadWord: 5 }, ctx()));
    bad(cleanPcPatch({ leadWord: '!!' }, ctx()), /word/);
});

test('folders: a spoken name and an absolute path to a folder that exists', () => {
    // H9: the network folder was picked in the folder dialog
    const v = ok(cleanPcPatch({ folders: [{ name: ' Clips ', path: 'C:\\Clips' }, { name: 'Raw footage', path: 'D:\\Stream\\Raw' }, { name: 'NAS', path: '\\\\nas\\share\\clips' }] }, ctx({ picked: (p) => p === '\\\\nas\\share\\clips' })));
    assert.deepEqual(v, { folders: [{ name: 'Clips', path: 'C:\\Clips' }, { name: 'Raw footage', path: 'D:\\Stream\\Raw' }, { name: 'NAS', path: '\\\\nas\\share\\clips' }] });
    assert.deepEqual(ok(cleanPcPatch({ folders: [] }, ctx())), { folders: [] });
    bad(cleanPcPatch({ folders: 'C:\\Clips' }, ctx()), /list/);
    bad(cleanPcPatch({ folders: [null] }, ctx()));
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: 'Clips' }] }, ctx()), /full path/);
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: '\\Clips' }] }, ctx()), /full path/);
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: 'C:\\Clips\\..\\Windows' }] }, ctx()), /full path/);
    bad(cleanPcPatch({ folders: [{ name: 'Dev', path: '\\\\?\\C:\\Clips' }] }, ctx()), /full path/);
    bad(cleanPcPatch({ folders: [{ name: 'Dev', path: '\\\\.\\PhysicalDrive0' }] }, ctx()), /full path/);
    bad(cleanPcPatch({ folders: [{ name: 'Gone', path: 'E:\\Gone' }] }, ctx()), /no longer there|not found|exist/i);
    bad(cleanPcPatch({ folders: [{ name: '', path: 'C:\\Clips' }] }, ctx()), /name/);
    bad(cleanPcPatch({ folders: [{ name: 'y'.repeat(41), path: 'C:\\Clips' }] }, ctx()), /40/);
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: 'C:\\Clips' }, { name: 'clips', path: 'D:\\Stream\\Raw' }] }, ctx()), /already/);
    bad(cleanPcPatch({ folders: [{ name: 'Downloads', path: 'C:\\Clips' }] }, ctx()), /always/);
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: 5 }] }, ctx()));
});

test('folders: at most 50', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => ({ name: `Clips ${i}`, path: 'C:\\Clips' }));
    assert.equal(ok(cleanPcPatch({ folders: many(50) }, ctx())).folders.length, 50);
    bad(cleanPcPatch({ folders: many(51) }, ctx()), /50/);
});

test('nicknames: a name for an app from the scanned list', () => {
    assert.deepEqual(ok(cleanPcPatch({ nicknames: [{ name: ' the player ', app: 'a-vlc-media-player' }] }, ctx())), { nicknames: [{ name: 'the player', app: 'a-vlc-media-player' }] });
    bad(cleanPcPatch({ nicknames: [{ name: 'chat', app: 'a-not-installed' }] }, ctx()), /app/i);
    bad(cleanPcPatch({ nicknames: [{ name: 'chat', app: 5 }] }, ctx()));
    bad(cleanPcPatch({ nicknames: [{ name: '', app: 'a-discord' }] }, ctx()), /name/);
    bad(cleanPcPatch({ nicknames: [{ name: 'z'.repeat(41), app: 'a-discord' }] }, ctx()), /40/);
    bad(cleanPcPatch({ nicknames: [{ name: 'chat', app: 'a-discord' }, { name: 'Chat', app: 'a-obs-studio' }] }, ctx()), /already/);
    bad(cleanPcPatch({ nicknames: {} }, ctx()), /list/);
    const many = (n) => Array.from({ length: n }, (_, i) => ({ name: `nick ${i}`, app: 'a-discord' }));
    assert.equal(ok(cleanPcPatch({ nicknames: many(50) }, ctx())).nicknames.length, 50);
    bad(cleanPcPatch({ nicknames: many(51) }, ctx()), /50/);
});

test('nicknames and open-with: an entry already saved stays allowed after its app is uninstalled', () => {
    const current = { nicknames: [{ name: 'old', app: 'a-uninstalled' }], openWith: ['a-uninstalled'] };
    assert.deepEqual(ok(cleanPcPatch({ nicknames: [{ name: 'old', app: 'a-uninstalled' }, { name: 'chat', app: 'a-discord' }] }, ctx({ current }))).nicknames.length, 2);
    assert.deepEqual(ok(cleanPcPatch({ openWith: ['a-uninstalled', 'a-discord'] }, ctx({ current }))), { openWith: ['a-uninstalled', 'a-discord'] });
    bad(cleanPcPatch({ nicknames: [{ name: 'new', app: 'a-uninstalled' }] }, ctx({ current })), /app/i);
});

test('open files with: known app ids only, duplicates dropped, at most 50', () => {
    assert.deepEqual(ok(cleanPcPatch({ openWith: ['a-vlc-media-player', 'a-vlc-media-player', 'a-discord'] }, ctx())), { openWith: ['a-vlc-media-player', 'a-discord'] });
    assert.deepEqual(ok(cleanPcPatch({ openWith: [] }, ctx())), { openWith: [] });
    bad(cleanPcPatch({ openWith: ['a-powershell'] }, ctx()), /app/i);
    bad(cleanPcPatch({ openWith: ['C:\\Windows\\System32\\cmd.exe'] }, ctx()));
    bad(cleanPcPatch({ openWith: [5] }, ctx()));
    bad(cleanPcPatch({ openWith: 'a-discord' }, ctx()), /list/);
    const ids = Array.from({ length: 51 }, (_, i) => `a-app-${i}`);
    assert.equal(ok(cleanPcPatch({ openWith: ids.slice(0, 50) }, ctx({ appIds: ids }))).openWith.length, 50);
    bad(cleanPcPatch({ openWith: ids }, ctx({ appIds: ids })), /50/);
});

test('one bad part refuses the whole patch', () => {
    bad(cleanPcPatch({ enabled: true, openWith: ['a-nope'] }, ctx()));
});

test('"What can I say": every action once, grouped by area, said after the lead word, with its plain label', () => {
    const groups = pcHelpGroups('computer');
    assert.deepEqual(groups.map((g) => g.title), ['Apps', 'Windows', 'Sound', 'Media', 'Files and folders', 'Browser', 'Other']);
    const items = groups.flatMap((g) => g.items);
    assert.equal(items.length, COMMANDS.actions.length);
    for (const a of COMMANDS.actions) {
        const it = items.find((x) => x.say === `computer, ${a.say}`);
        assert.ok(it, a.id);
        assert.equal(it.label, PC_LABELS[a.id]);
    }
    assert.ok(groups[1].items.some((x) => x.say === 'computer, minimise Chrome'));
    assert.ok(groups[2].items.some((x) => x.say === 'computer, mute my mic'), 'the microphone is under Sound');
    assert.ok(groups[4].items.some((x) => x.say === 'computer, open my Downloads folder'));
    assert.ok(groups[6].items.some((x) => x.say === 'computer, what can I say'));
    const browser = ['web.go', 'web.goOn', 'web.search', 'web.wrong', 'tab.new', 'tab.close', 'tab.reopen', 'tab.refresh', 'tab.next',
        'tab.previous', 'web.back', 'web.forward'];
    assert.deepEqual(groups[5].items.map((x) => x.label).sort(), browser.map((id) => PC_LABELS[id]).sort(), 'the Browser group lists all 12');
    assert.ok(groups[5].items.some((x) => x.say === 'computer, go to YouTube'));
    // final fix 22: "wrong site" closes whatever tab is in front; the Browser group says so, and how to undo it
    assert.equal(groups[5].note, '"Wrong site" closes the tab in front, then searches for what you said; "reopen the tab" brings the tab back.');
    assert.ok(groups.every((g, i) => i === 5 || g.note === undefined), 'only the Browser group has a note');
    assert.equal(pcHelpGroups('  Jarvis ')[0].items[0].say, 'Jarvis, open Discord');
    assert.equal(pcHelpGroups('')[0].items[0].say, 'computer, open Discord', 'no lead word set: the default');
    assert.equal(pcHelpGroups(null)[0].items[0].say, 'computer, open Discord');
});

// ── fix round 1 ──
test('lead word: filler sounds are not a word (Whisper drops them, so "um" would silently mean "computer")', () => {
    for (const w of ['um', 'uh', 'Um.', 'erm hmm']) bad(cleanPcPatch({ leadWord: w }, ctx()), /filler|real word/i);
    assert.deepEqual(ok(cleanPcPatch({ leadWord: 'computer' }, ctx())), { leadWord: 'computer' });
    assert.deepEqual(ok(cleanPcPatch({ leadWord: 'Jarvis' }, ctx())), { leadWord: 'Jarvis' });
    assert.deepEqual(ok(cleanPcPatch({ leadWord: 'hey PC' }, ctx())), { leadWord: 'hey PC' }, 'pc-voice matches a lead of several words');
});

test('folders: only a new or changed path is checked; a saved folder that is offline never blocks other edits', () => {
    const current = { folders: [{ name: 'NAS clips', path: '\\\\nas\\offline\\clips' }, { name: 'Clips', path: 'C:\\Clips' }] };
    // exists() says no to everything: nothing new, so nothing is checked
    const none = ctx({ current, exists: () => false });
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'NAS clips', path: '\\\\nas\\offline\\clips' }, { name: 'My clips', path: 'C:\\Clips' }] }, none)).folders[1].name, 'My clips', 'rename beside an offline folder');
    assert.deepEqual(ok(cleanPcPatch({ folders: [{ name: 'NAS clips', path: '\\\\nas\\offline\\clips' }] }, none)).folders.length, 1, 'remove beside an offline folder');
    bad(cleanPcPatch({ folders: [...current.folders, { name: 'New', path: 'E:\\Gone' }] }, none), /no longer there/);
    bad(cleanPcPatch({ folders: [{ name: 'Clips', path: 'D:\\Moved' }] }, none), /no longer there/, 'a changed path is checked');
});

test('newFolderPaths: the full paths in the patch that are not saved yet (the ones main checks on disk)', () => {
    const { newFolderPaths } = require('../src/main/pc-settings');
    const current = { folders: [{ name: 'Clips', path: 'C:\\Clips' }] };
    assert.deepEqual(newFolderPaths({ folders: [{ name: 'Clips', path: 'C:\\Clips' }, { name: 'Raw', path: 'D:\\Stream\\Raw' }, { name: 'Raw2', path: 'D:\\Stream\\Raw' }, { name: 'Rel', path: 'rel' }, { name: 'N', path: 5 }, null] }, current), ['D:\\Stream\\Raw']);
    assert.deepEqual(newFolderPaths({ enabled: true }, current), []);
    assert.deepEqual(newFolderPaths(null, current), []);
    assert.equal(newFolderPaths({ folders: Array.from({ length: 80 }, (_, i) => ({ name: `f${i}`, path: `C:\\f${i}` })) }, {}).length, 51, 'never more than one past the limit is looked at');
});

test('F3: open files with takes only desktop programs (openWithIds); a Store app is refused, still fine as a nickname', () => {
    const c = ctx({ appIds: ['a-vlc-media-player', 'a-discord', 'a-notepad'], openWithIds: ['a-vlc-media-player', 'a-discord'] });
    bad(cleanPcPatch({ openWith: ['a-notepad'] }, c), /desktop program|Start menu/i);
    assert.deepEqual(ok(cleanPcPatch({ openWith: ['a-discord'] }, c)), { openWith: ['a-discord'] });
    assert.deepEqual(ok(cleanPcPatch({ nicknames: [{ name: 'notes', app: 'a-notepad' }] }, c)).nicknames, [{ name: 'notes', app: 'a-notepad' }]);
    // one saved earlier (before this check) can still be removed / kept
    assert.deepEqual(ok(cleanPcPatch({ openWith: ['a-notepad', 'a-discord'] }, { ...c, current: { openWith: ['a-notepad'] } })), { openWith: ['a-notepad', 'a-discord'] });
    // without openWithIds every scanned app counts, as before
    assert.deepEqual(ok(cleanPcPatch({ openWith: ['a-discord'] }, ctx())), { openWith: ['a-discord'] });
});

// ── voice browser (Task 5): site nicknames, browser, web settings ──
test('sites: a nickname stores the url as nicknameUrl gives it', () => {
    const v = ok(cleanPcPatch({ sites: [{ name: ' kumabot ', url: 'orsokuma.com' }, { name: 'plain', url: 'http://example.org/a' }] }, ctx()));
    assert.deepEqual(v.sites, [{ name: 'kumabot', url: 'https://orsokuma.com' }, { name: 'plain', url: 'http://example.org/a' }]);
    assert.deepEqual(ok(cleanPcPatch({ sites: [] }, ctx())), { sites: [] });
});

test('sites: a bad url refuses the patch and names the nickname', () => {
    for (const url of ['javascript:alert(1)', 'http://127.0.0.1/x', '192.168.1.5', 'https://' + 'a'.repeat(300) + '.com', '', 5, null]) {
        bad(cleanPcPatch({ sites: [{ name: 'kumabot', url }] }, ctx()), /kumabot/);
    }
});

test('sites: names need a letter or digit, no two alike, at most 40 characters, at most 50 entries, a list of objects', () => {
    bad(cleanPcPatch({ sites: [{ name: '!!!', url: 'a.com' }] }, ctx()), /letters A to Z or digits/);
    bad(cleanPcPatch({ sites: [{ name: '', url: 'a.com' }] }, ctx()));
    bad(cleanPcPatch({ sites: [{ name: 'Kuma Bot', url: 'a.com' }, { name: 'kuma-bot', url: 'b.com' }] }, ctx()), /already used/);
    bad(cleanPcPatch({ sites: [{ name: 'x'.repeat(MAX_NAME + 1), url: 'a.com' }] }, ctx()));
    bad(cleanPcPatch({ sites: Array.from({ length: MAX_LIST + 1 }, (_, i) => ({ name: `s${i}`, url: 'a.com' })) }, ctx()), /At most/);
    ok(cleanPcPatch({ sites: Array.from({ length: MAX_LIST }, (_, i) => ({ name: `s${i}`, url: 'a.com' })) }, ctx()));
    bad(cleanPcPatch({ sites: 'a.com' }, ctx()));
    bad(cleanPcPatch({ sites: ['a.com'] }, ctx()));
});

test('sites: a site nickname may share a name with an app nickname', () => {
    const v = ok(cleanPcPatch({ nicknames: [{ name: 'chat', app: 'a-discord' }], sites: [{ name: 'chat', url: 'a.com' }] }, ctx()));
    assert.equal(v.nicknames.length, 1);
    assert.equal(v.sites.length, 1);
});

test('browser: "auto", one found on this PC, or the one already saved', () => {
    assert.deepEqual(ok(cleanPcPatch({ browser: 'auto' }, ctx({ browsers: [] }))), { browser: 'auto' }, 'always there, whatever is found');
    assert.deepEqual(ok(cleanPcPatch({ browser: 'vivaldi' }, ctx({ browsers: ['edge', 'vivaldi'] }))), { browser: 'vivaldi' });
    assert.deepEqual(ok(cleanPcPatch({ browser: 'edge' }, ctx({ browsers: ['edge', 'firefox'] }))), { browser: 'edge' });
    bad(cleanPcPatch({ browser: 'opera' }, ctx({ browsers: ['edge', 'firefox'] })), /browser/i);
    bad(cleanPcPatch({ browser: 'edge' }, ctx()), /browser/i);
    bad(cleanPcPatch({ browser: 5 }, ctx({ browsers: ['edge'] })));
    assert.deepEqual(ok(cleanPcPatch({ browser: 'brave' }, ctx({ browsers: [], current: { browser: 'brave' } }))), { browser: 'brave' });
});

test('webGuessAi / webFirstResult are booleans only; webAiModel is a short model name', () => {
    assert.deepEqual(ok(cleanPcPatch({ webGuessAi: false, webFirstResult: false }, ctx())), { webGuessAi: false, webFirstResult: false });
    bad(cleanPcPatch({ webGuessAi: 'yes' }, ctx()));
    bad(cleanPcPatch({ webFirstResult: 1 }, ctx()));
    assert.deepEqual(ok(cleanPcPatch({ webAiModel: 'hf.co/org/m-1:q4_K_M' }, ctx())), { webAiModel: 'hf.co/org/m-1:q4_K_M' });
    for (const m of ['', 'has space', 'a'.repeat(101), 5, 'semi;colon']) bad(cleanPcPatch({ webAiModel: m }, ctx()));
    ok(cleanPcPatch({ webAiModel: 'a'.repeat(100) }, ctx()));
});
