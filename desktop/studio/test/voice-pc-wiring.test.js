'use strict';
/*
 * 0.2.31: PC voice commands wired into Studio. main.js and the renderers need Electron, so the wiring is checked by reading
 * the source (as the 0.2.12 test in voice-whisper.test.js does); the feedback tones run audio.js in a sandbox with a fake
 * Web Audio.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

/** The text of the first `name({ ... })` call after `from`, up to its matching closing parenthesis. */
function callText(src, name, from = 0) {
    const at = src.indexOf(`${name}(`, from);
    assert.ok(at >= 0, `${name}( not found`);
    let depth = 0;
    for (let i = at + name.length; i < src.length; i++) {
        if (src[i] === '(') depth++;
        else if (src[i] === ')' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`${name}( is not closed`);
}

/** The source of a function declared at the top level of a file (main.js), from `function name(` to its closing `}`. */
function topFn(src, name) {
    const s = src.replace(/\r\n/g, '\n');
    const m = new RegExp(`\\n(?:async )?function ${name}\\(`).exec(s);
    assert.ok(m, `function ${name} not found`);
    const end = s.indexOf('\n}\n', m.index + 1);
    assert.ok(end > m.index, `function ${name} is not closed`);
    return s.slice(m.index + 1, end + 2);
}

/** The source of functions declared inside app.js's main block (4 spaces in), in the order given. */
function appFns(...names) {
    const js = read('src', 'renderer', 'app.js').replace(/\r\n/g, '\n');
    return names.map((name) => {
        const m = new RegExp(`\\n    (?:async )?function ${name}\\(`).exec(js);
        assert.ok(m, `${name} found in app.js`);
        const end = js.indexOf('\n    }\n', m.index + 1);
        return js.slice(m.index + 1, end + 6);
    }).join('\n');
}

test('settings: PC control is off by default, lead word "computer", no folders, nicknames or approved programs', () => {
    const { DEFAULTS } = require('../src/main/config');
    assert.deepEqual(DEFAULTS.voice.pc, { enabled: false, leadWord: 'computer', folders: [], nicknames: [], openWith: [], whileLive: false, sites: [], browser: 'auto', webGuessAi: true, webAiModel: 'qwen2.5:7b', webFirstResult: true });
});

test('main.js: only the Whisper engine gets PC control', () => {
    const main = read('src', 'main', 'main.js');
    const whisper = callText(main, 'createWhisperVoice', main.indexOf('whisperVoice = createWhisperVoice'));
    assert.match(whisper, /\bpc: pcVoice\b/);
    assert.match(whisper, /\bpcWords: \(\) => \(pcLists \? pcLists\.promptWords\(\) : \[\]\)/, 'H3: no PC helpers, no PC words');
    const windows = callText(main, 'createVoice', main.indexOf('windowsVoice = createVoice'));
    assert.doesNotMatch(windows, /\bpc\b|pcWords|pcVoice/, 'System.Speech gets no PC control');
    for (const name of ['createWin32', 'createPcAudio', 'createPcLists', 'createPcFiles', 'createPcRun', 'createPcVoice']) assert.match(main, new RegExp(`\\b${name}\\(`), name);
    assert.match(callText(main, 'createPcAudio'), /\blogger: log\b/, 'D3: why the volume helper did not start goes to the local log');
    const pv = callText(main, 'createPcVoice');
    assert.match(pv, /isStreamWhole: \(t, o\) => isStreamWhole\(t, whisperVoice\.commandList\(\), config\.get\(\)\.voice, \{ isEnabled: automationOn, coolingDown: \(c\) => whisperVoice\.coolingDown\(c\), minScore: o\?\.minScore \}\)/,
        'the tie rule uses the live stream commands, only those that would fire (E2), with pc-voice\'s minScore (R43)');
    assert.match(pv, /onFeedback: /);
    assert.match(pv, /foreground: \(\) => pcWin32\.foreground\(\)/, 'C1: "this window" is pinned when the command is understood');
    assert.match(pv, /parse\b/);
    const pr = callText(main, 'createPcRun');
    assert.match(pr, /getOpenWith: \(\) => config\.get\(\)\.voice\.pc\?\.openWith \|\| \[\]/, 'files open only in programs the streamer approved');
    assert.match(pr, /onHelp: /);
    // voice browser (Task 6): the resolver and the browser, and the live rule
    assert.match(pr, /\bweb: webParts\.web\b/);
    assert.match(pr, /\bbrowser: webParts\.browser\b/);
    assert.match(pr, /isLiveLocked: \(\) => isLive\(\) && config\.get\(\)\.voice\.pc\?\.whileLive === true/, 'live with PC control kept on: only nicknames and known sites');
    assert.match(pr, /launch: appLaunch\.launch/);
    const pl = callText(main, 'createPcLists');
    assert.match(pl, /readShortcut: \(p\) => shell\.readShortcutLink\(p\)/);
    assert.match(pl, /getSettings: \(\) => config\.get\(\)\.voice/);
    assert.match(main, /createPcFiles\(\{ getFolders: \(\) => pcLists\.folders\(\), logger: log \}\)/, 'I5: the cached folders, not a whole lists(); E3: a local log');
    const set = main.slice(main.indexOf("handle('voice:pc-set'"), main.indexOf("handle('voice:pc-pick-folder'"));
    assert.match(set, /refreshPcFolders\(\)/, 'I5: a settings change refreshes the folder cache (behaviour: see the voice:pc-set test)');
    assert.match(topFn(main, 'refreshPcApps'), /if \(config\.get\(\)\.voice\.pc\?\.enabled\) refreshPcFolders\(\);/,
        'refreshPcApps refreshes the folders while PC control is on (behaviour: the H2/H4 test)');
    assert.match(main, /function refreshPcFolders\(\) \{\s+Promise\.resolve\(pcLists\?\.refreshFolders\?\.\(\)\)\.then\(\(\) => pcFiles\?\.warm\?\.\(\)\)\.catch\(\(\) => \{\}\);/,
        'E7: after each folder refresh pc-files checks the folders once in the background');
});

test('main.js: the Start menu is scanned after startup and every 10 minutes, never during it, only while PC control can hear', () => {
    const main = read('src', 'main', 'main.js');
    assert.match(main, /setTimeout\(\(\) => \{ if \(pcListening\(\)\) firstPcApps\(\); \}, 5000\)\.unref\?\.\(\)/, 'H15: the first scan, 5 s after startup');
    assert.match(main, /setInterval\(\(\) => \{ if \(\(!pcAppsReady \|\| pcAppsRetryAt\) && pcListening\(\)\) firstPcApps\(\); else refreshPcApps\(\{ timed: true \}\); \}, 10 \* 60 \* 1000\)\.unref\?\.\(\)/,
        'H2: the timed rescan (gated inside refreshPcApps: see the H2/H4 test)');
    const fn = topFn(main, 'refreshPcApps');
    assert.match(fn, /pcLists\.refreshApps\(\)/);
    assert.match(fn, /catch/);
});

test('main.js: the volume helper stops when Studio quits', () => {
    const main = read('src', 'main', 'main.js');
    const quit = main.slice(main.indexOf("app.on('will-quit'"));
    assert.match(quit.slice(0, quit.indexOf('});')), /pcAudio\?\.stop\(\)/);
});

test('E4: main.js stops the volume helper when PC control is switched off', () => {
    const main = read('src', 'main', 'main.js');
    const set = main.slice(main.indexOf("handle('voice:pc-set'"), main.indexOf("handle('voice:pc-pick-folder'"));
    const block = set.slice(set.indexOf('if (!pcOn && cur.enabled) {'), set.indexOf('pushState();'));
    assert.match(block, /pcAudio\?\.stop\(\)/, 'voice:pc-set stops pcAudio only when it goes from on to off (as saved; behaviour: the voice:pc-set test)');
    assert.ok(set.indexOf('pcAudio?.stop()') > set.indexOf('config.update({ voice: { pc: r.value } })'), 'after the setting is saved');
});

test('main.js: PC lines go to the server only as summaries, never teach a command, and show as one activity line', () => {
    const main = read('src', 'main', 'main.js');
    const onLog = main.slice(main.indexOf('function onVoiceLog'), main.indexOf('async function sendVoiceLog'));
    assert.match(onLog, /if \(!SERVER_OUTCOME\[e\.outcome\]\) return;/);
    assert.match(onLog, /voiceOutbox\.push\(voiceSummary\(e, config\.get\(\)\.voice\)\)/, 'only the summary is queued for the server');
    assert.match(onLog, /const line = pcActivity\(e\);\s*if \(line\) addActivity\(line\);/);
    const learn = main.slice(main.indexOf('async function learnFromLog'), main.indexOf('function clearVoiceLog'));
    assert.match(learn, /isPcLine\(e\)/, 'a PC command is never sent to CertiFried as an alias or a negative');
    const neg = main.slice(main.indexOf('function voiceNegatives'), main.indexOf('const LEARN_ACTIONS'));
    assert.match(neg, /isPcLine\(e\)/);
    assert.match(main, /require\('\.\/pc-labels'\)/);
});

test('feedback: main sends pc-feedback to the hidden audio window with the sound output device', () => {
    const main = read('src', 'main', 'main.js');
    const fn = main.slice(main.indexOf('function pcFeedback'), main.indexOf('function pcFeedback') + 600);
    // Task 2.10: with the saved device's label (the app's bridge finds the device by name when the id is unknown)
    assert.match(fn, /audioWindow\.webContents\.send\('audio:pc-feedback', \{ kind, \.\.\.soundSink\(\) \}\)/);
    const sink = main.slice(main.indexOf('function soundSink'), main.indexOf('function soundSink') + 400);
    assert.match(sink, /sinkId/);
    assert.match(sink, /sinkLabel/);
    assert.match(fn, /PC_FEEDBACK\.has\(kind\)/);
    const pre = read('src', 'preload', 'audio-preload.js');
    assert.match(pre, /onPcFeedback: \(fn\) => ipcRenderer\.on\('audio:pc-feedback', \(_e, req\) => fn\(req\)\)/);
    assert.match(read('src', 'renderer', 'audio.js'), /bridge\.onPcFeedback\(/, "audio.js handles 'pc-feedback'");
});

// ── the tones, played by audio.js against a fake Web Audio ──
function fakeAudio() {
    const made = { contexts: [], oscillators: [], sinks: [], resumed: 0, suspended: 0 };
    class Param {
        constructor() { this.events = []; this.value = 0; }
        setValueAtTime(v, t) { this.events.push(['set', v, t]); }
        linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); }
    }
    class Ctx {
        constructor() { this.currentTime = 10; this.state = 'running'; this.destination = { dest: true }; made.contexts.push(this); }
        async setSinkId(id) { made.sinks.push(id); }
        async resume() { made.resumed++; this.state = 'running'; }
        async suspend() { made.suspended++; this.state = 'suspended'; }
        createOscillator() {
            const o = { type: null, frequency: new Param(), connected: null, startAt: null, stopAt: null,
                connect(n) { this.connected = n; return n; }, disconnect() {}, start(t) { this.startAt = t; }, stop(t) { this.stopAt = t; } };
            made.oscillators.push(o);
            return o;
        }
        createGain() { return { gain: new Param(), connected: null, connect(n) { this.connected = n; return n; }, disconnect() {} }; }
    }
    return { made, Ctx };
}

async function runAudio({ timers } = {}) {
    const { made, Ctx } = fakeAudio();
    const handlers = {};
    const bridge = new Proxy({}, { get: (_t, k) => (fn) => { handlers[k] = fn; } });
    const t = timers || { setTimeout, clearTimeout };
    const ctx = vm.createContext({ window: { audioBridge: bridge }, navigator: { mediaDevices: { addEventListener() {} } }, AudioContext: Ctx,
        Audio: class {}, setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, setInterval, clearInterval, Date, Math, Number, Promise, Map, Set, Object });
    vm.runInContext(read('src', 'renderer', 'audio.js'), ctx);
    assert.equal(typeof handlers.onPcFeedback, 'function');
    return { made, play: async (req) => { await handlers.onPcFeedback(req); } };
}

/** Timers that only run when the test says so. */
function handTimers() {
    const list = [];
    return {
        list,
        setTimeout: (fn, ms) => { const h = { fn, ms, cleared: false }; list.push(h); return h; },
        clearTimeout: (h) => { if (h) h.cleared = true; },
        live: () => list.filter((h) => !h.cleared && !h.ran),
        fire: (h) => { h.ran = true; h.fn(); },
    };
}

// H1: every tone starts 10 ms after the context's current time (a start AT currentTime can already be in the past
// when the audio thread renders it, and the first samples then jump in with a click)
const LEAD = 0.01;
/** t - base in seconds, to the millisecond (never -0) */
const rel = (t, base) => { const v = +(t - base).toFixed(3); return v === 0 ? 0 : v; };
const blips = (made, from = 0) => made.oscillators.slice(from).map((o) => ({ hz: o.frequency.value, start: rel(o.startAt, 10 + LEAD), ms: Math.round((o.stopAt - o.startAt) * 1000), type: o.type }));

test('feedback tones: done one 120 ms 880 Hz blip, confirm two 660 Hz blips 80 ms apart, refused one 200 ms 220 Hz', async () => {
    const { made, play } = await runAudio();
    await play({ kind: 'done', sinkId: 'default' });
    assert.deepEqual(blips(made), [{ hz: 880, start: 0, ms: 120, type: 'sine' }]);
    await play({ kind: 'confirm', sinkId: 'default' });
    assert.deepEqual(blips(made, 1), [{ hz: 660, start: 0, ms: 120, type: 'sine' }, { hz: 660, start: 0.2, ms: 120, type: 'sine' }]);
    await play({ kind: 'refused', sinkId: 'default' });
    assert.deepEqual(blips(made, 3), [{ hz: 220, start: 0, ms: 200, type: 'sine' }]);
    assert.equal(made.contexts.length, 1, 'one AudioContext for every tone');
    await play({ kind: 'oops' });
    await play(null);
    assert.equal(made.oscillators.length, 4, 'an unknown kind plays nothing');
});

test('H1: a tone starts 10 ms after now, silent until then, with the 5 ms fade in', async () => {
    const { made, play } = await runAudio();
    await play({ kind: 'done', sinkId: 'default' });
    const o = made.oscillators[0];
    assert.equal(rel(o.startAt, 10), LEAD, 'the oscillator starts at now + 10 ms');
    const g = o.connected.gain.events.map(([k, v, t]) => [k, v, rel(t, 10)]);
    assert.deepEqual(g[0], ['set', 0, 0], 'the gain is held at 0 from now');
    assert.deepEqual(g[1], ['set', 0, LEAD], 'and still 0 when the oscillator starts');
    assert.deepEqual(g[2], ['ramp', 0.3, +(LEAD + 0.005).toFixed(3)]);
});

test('H1: the quiet timer: a second tone cancels the first tone\'s timer; a suspend under way is finished, then the context resumed', async () => {
    const timers = handTimers();
    const { made, play } = await runAudio({ timers });
    // two tones asked at once: only one quiet timer may stay (the later one); none may suspend over the second tone
    await Promise.all([play({ kind: 'done', sinkId: 'default' }), play({ kind: 'refused', sinkId: 'default' })]);
    assert.equal(timers.live().length, 1, 'one quiet timer, not one per tone');
    // the quiet timer fires: the context suspends; a tone asked while the suspend is still running plays on a running context
    const ctx = made.contexts[0];
    let finishSuspend;
    ctx.suspend = () => new Promise((res) => { finishSuspend = () => { made.suspended++; ctx.state = 'suspended'; res(); }; });
    timers.fire(timers.live()[0]);
    const late = play({ kind: 'done', sinkId: 'default' });
    await new Promise((r) => setImmediate(r));
    finishSuspend();
    await late;
    assert.equal(ctx.state, 'running', 'resumed after the suspend that was under way');
    assert.equal(made.suspended, 1);
    assert.equal(timers.live().length, 1, 'and a new quiet timer for the late tone');
});

test('feedback tones: 30 % gain with 5 ms linear fades, on the sound output device', async () => {
    const { made, play } = await runAudio();
    await play({ kind: 'refused', sinkId: 'dev-123' });
    const g = made.oscillators[0].connected.gain.events;
    assert.deepEqual(g.map(([k, v, t]) => [k, v, rel(t, 10 + LEAD)]), [['set', 0, -LEAD], ['set', 0, 0], ['ramp', 0.3, 0.005], ['set', 0.3, 0.195], ['ramp', 0, 0.2]]);
    assert.equal(made.oscillators[0].connected.connected, made.contexts[0].destination);
    assert.deepEqual(made.sinks, ['dev-123']);
    await play({ kind: 'done', sinkId: 'dev-123' });
    assert.deepEqual(made.sinks, ['dev-123'], 'the device is set once, not per tone');
    await play({ kind: 'done', sinkId: 'default' });
    assert.deepEqual(made.sinks, ['dev-123', ''], "'default' is the Windows default output ('')");
});

// ── Task 12: the Voice tab's "Control this PC by voice" section ──
test('Voice tab: the PC control section, its lists and the notes', () => {
    const html = read('src', 'renderer', 'index.html');
    const tab = html.slice(html.indexOf('id="tab-voice"'), html.indexOf('<!-- OBS setup -->'));
    assert.match(tab, /<label class="check"><input type="checkbox" id="pc-enabled"> Control this PC by voice<\/label>/);
    assert.match(tab, /Say the lead word first, for example "computer, minimise Chrome"\./);
    assert.match(tab, /<input id="pc-lead" maxlength="40"[^>]* value="computer"/);
    for (const id of ['pc-folders', 'pc-nicknames', 'pc-openwith']) assert.match(tab, new RegExp(`<table class="table" id="${id}">`), id);
    assert.match(tab, /<button class="btn" type="button" id="pc-folder-add">Add folder<\/button>/);
    assert.match(tab, /<select id="pc-nick-app">/);
    assert.match(tab, /<input id="pc-nick-name" maxlength="40"/);
    assert.match(tab, /<select id="pc-open-app">/);
    assert.match(tab, /Desktop, Documents, Downloads, Music, Pictures and Videos are always there/);
    assert.match(tab, /PowerShell, Python, Office/);
    assert.match(tab, /<button class="btn" type="button" id="pc-help-open">What can I say<\/button>/);
    assert.match(tab, /id="pc-help"[^>]* hidden/);
    assert.match(tab, /<p class="msg warn" id="pc-paused" role="status" hidden>PC voice control is paused while Studio uses Windows speech recognition\.<\/p>/);
    assert.match(tab, /id="pc-collisions"/);
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');
});

test('Voice tab: app.js calls the three PC channels and opens the list when main asks', () => {
    const js = read('src', 'renderer', 'app.js');
    for (const c of ['voice:pc-set', 'voice:pc-pick-folder', 'voice:pc-help']) assert.match(js, new RegExp(`call\\('${c}'`), c);
    assert.match(js, /api\.on\('voice-pc-help', /);
    assert.match(js, /These stream commands also sound like PC commands, or start with the lead word; the stream command wins: /);
    const pre = read('src', 'preload', 'preload.js');
    for (const c of ['voice:pc-set', 'voice:pc-pick-folder', 'voice:pc-help']) assert.ok(pre.includes(`'${c}'`), c);
    const pushes = pre.slice(pre.indexOf('const PUSHES'), pre.indexOf(']);', pre.indexOf('const PUSHES')));
    assert.ok(pushes.includes("'voice-pc-help'"), 'the help push is allowed through the bridge');
});

test('Voice tab: main.js registers the PC handlers and checks every change before saving it', () => {
    const main = read('src', 'main', 'main.js');
    for (const c of ['voice:pc-set', 'voice:pc-pick-folder', 'voice:pc-help']) assert.match(main, new RegExp(`handle\\('${c}', `), c);
    const set = main.slice(main.indexOf("handle('voice:pc-set'"), main.indexOf("handle('voice:pc-pick-folder'"));
    assert.match(set, /cleanPcPatch\(/);
    assert.match(set, /if \(!r\.ok\) throw new Error\(r\.error\)/);
    assert.match(set, /config\.update\(\{ voice: \{ pc: r\.value \} \}\)/);
    assert.doesNotMatch(set, /reportState\(\)/, 'PC settings (folder paths, app names) are not reported to CertiFried');
    const pick = main.slice(main.indexOf("handle('voice:pc-pick-folder'"), main.indexOf("handle('voice:pc-help'"));
    assert.match(pick, /dialog\.showOpenDialog\(mainWindow, \{[^}]*properties: \['openDirectory'\]/);
    assert.match(pick, /path\.basename\(/);
    const help = main.slice(main.indexOf("handle('voice:pc-help'"), main.indexOf("handle('voice:pc-help'") + 1200);
    assert.match(help, /pcHelpGroups\(/);
    assert.match(help, /pcCollisions\(phrases, lists, v\.pc\?\.leadWord\)/, 'I3: stream phrases that start with the lead word are listed too');
    assert.match(main, /collisions: pcCollisions \} = require\(.\.\/pc-match.\)/);
    assert.match(help, /paused: voice === windowsVoice/);
    const apps = topFn(main, 'pcAppList');
    assert.match(apps, /pcLists\.apps\(\)/, 'final fix 6: the apps alone, no window read');
    assert.doesNotMatch(apps, /pcLists\.lists\(\)/);
    assert.match(apps, /await firstPcApps\(\)/, 'H15: the checks wait for the first scan (R35: also while PC control is off)');
});

test('Voice tab: outcome labels for private and PC lines, and "Last heard" never shows words that were not kept', () => {
    const js = read('src', 'renderer', 'app.js');
    const ot = js.slice(js.indexOf('const OUTCOME_TEXT'), js.indexOf('};', js.indexOf('const OUTCOME_TEXT')));
    const want = { private: 'Not logged (private word)', 'pc-done': 'PC command: done', 'pc-refused': 'PC command: refused', 'pc-confirm': 'PC command: waiting for confirm',
        'pc-cancelled': 'PC command: cancelled', 'pc-lead': 'Listening for a PC command', 'pc-held': 'Waiting for the rest of the command' };
    for (const [k, v] of Object.entries(want)) assert.ok(ot.includes(`'${k}': '${v}'`) || ot.includes(`${k}: '${v}'`), k);
    const last = js.slice(js.indexOf('function lastHeardText'), js.indexOf('function lastHeardText') + 1200);
    assert.match(last, /last\.outcome === 'private'/);
    assert.match(last, /isPc\(last\.outcome\)/);
    assert.doesNotMatch(last, /\$\{last\.text \|\| last\.phrase\}/, 'no "null" or "undefined" in quotes');
    const html = read('src', 'renderer', 'index.html');
    for (const v of ['private', 'pc-done', 'pc-refused', 'pc-confirm']) assert.match(html, new RegExp(`<option value="${v}">`), v);
    const main = read('src', 'main', 'main.js');
    const view = main.slice(main.indexOf('function voiceView'), main.indexOf('function voiceView') + 2000);
    assert.match(view, /pcLabels: PC_LABELS/);
    assert.match(read('src', 'main', 'voice-whisper.js'), /lastHeard = \{[^}]*action: entry\.action \?\? null/);
});

test('final fix 5 + 19: a browser line in the Voice tab log shows the address opened and its step, a refusal its own words', () => {
    const js = read('src', 'renderer', 'app.js').replace(/\r\n/g, '\n');
    const ot = js.slice(js.indexOf('const OUTCOME_TEXT'), js.indexOf('};', js.indexOf('const OUTCOME_TEXT')) + 2);
    const S = { voice: { pcLabels: require('../src/main/pc-labels').PC_LABELS } };
    // eslint-disable-next-line no-new-func
    const outcomeText = new Function('S', `${ot}
        const isPc = (o) => typeof o === 'string' && o.startsWith('pc-');
        const secs = (ms) => String(ms);
        ${appFns('pcLabelText', 'webStepText', 'outcomeText')}
        return outcomeText;`)(S);
    assert.equal(outcomeText({ outcome: 'pc-done', action: 'web.go', result: 'ok', step: 3, url: 'https://certifriedmultitool.com' }),
        'PC command: done (go to a website, opened https://certifriedmultitool.com, step 3: its .com exists)');
    assert.equal(outcomeText({ outcome: 'pc-done', action: 'web.search', result: 'ok', step: 6, url: 'https://www.google.com/search?q=bread' }),
        'PC command: done (search Google, opened https://www.google.com/search?q=bread, step 6: a Google search)');
    assert.equal(outcomeText({ outcome: 'pc-refused', action: 'web.go', result: 'not_allowed', error: 'Only your nicknames and known sites open while live' }),
        'PC command: refused (go to a website, Only your nicknames and known sites open while live)', 'the words, not "not allowed"');
    assert.equal(outcomeText({ outcome: 'pc-refused', action: 'tab.close', result: 'refused', error: 'Let go of the keys and try again' }),
        'PC command: refused (close a tab, Let go of the keys and try again)');
    assert.equal(outcomeText({ outcome: 'pc-refused', action: 'tab.close', result: 'refused' }), 'PC command: refused (close a tab, refused)', 'no text: the code');
    // other PC lines are as before: the code, never the error text (it may hold a file name) and no address
    assert.equal(outcomeText({ outcome: 'pc-refused', action: 'file.move', result: 'busy', error: 'C:\\x\\clip.mp4 is in use' }), 'PC command: refused (move files, busy)');
    assert.equal(outcomeText({ outcome: 'pc-done', action: 'window.minimise', result: 'ok', url: 'https://x.com' }), 'PC command: done (minimise a window)');
});

// ── Task 12 fix round 1 ──
test('Voice tab: the Paused pill and note follow the live engine only', () => {
    const js = read('src', 'renderer', 'app.js');
    const fn = js.slice(js.indexOf('function renderPc('), js.indexOf('function renderPc(') + 600);
    const line = fn.split('\n').find((l) => /const paused =/.test(l));
    assert.ok(line, 'renderPc decides paused');
    assert.match(line, /v\.engine === 'windows'/);
    assert.doesNotMatch(line, /pcHelp/, 'a stale help answer never keeps it paused');
});

test('Voice tab: folder paths are checked off the main thread, and only new ones', () => {
    const main = read('src', 'main', 'main.js');
    const set = main.slice(main.indexOf("handle('voice:pc-set'"), main.indexOf("handle('voice:pc-pick-folder'"));
    assert.doesNotMatch(set, /statSync|existsSync/);
    assert.match(set, /newFolderPaths\(p, cur, \{ picked \}\)/, 'H9: an unpicked network path is never looked up');
    assert.match(set, /fs\.promises\.stat\(/);
});

test('Voice tab: folder edits read the list when they run, one save at a time', () => {
    const js = read('src', 'renderer', 'app.js');
    const fn = js.slice(js.indexOf('function renderPc('), js.indexOf('async function openPcHelp'));
    const rows = fn.slice(fn.indexOf("$('pc-folders').tBodies[0]"), fn.indexOf("$('pc-folders').hidden"));
    assert.doesNotMatch(rows, /\bfolders\.filter\(|\bfolders\.map\(\(x/, 'no snapshot of the list from the render that drew the row');
    assert.doesNotMatch(rows, /j === i|j !== i/, 'rows are found by path, not by their place in an old list');
    assert.match(rows, /pcSet\(\(\) => \(\{ folders: pcList\('folders'\)\.map\(/);
    assert.match(rows, /pcSet\(\(\) => \(\{ folders: pcList\('folders'\)\.filter\(/);
    const set = js.slice(js.indexOf('function pcSet('), js.indexOf('function pcSet(') + 900);
    assert.match(set, /pcQueue/, 'saves run one after another');
    assert.match(set, /typeof patch === 'function' \? patch\(\) : patch/);
    assert.match(set, /S\.voice\.settings\.pc = r\.pc/, 'the saved list is used by the next save at once');
});

// ── Task 12b: PC voice control pauses while streaming unless the streamer opts in ──
test('12b settings: whileLive is off by default', () => {
    const { DEFAULTS } = require('../src/main/config');
    assert.equal(DEFAULTS.voice.pc.whileLive, false);
});

test('12b main.js: the PC controller is told when Studio is live (OBS streaming)', () => {
    const main = read('src', 'main', 'main.js');
    const pv = callText(main, 'createPcVoice');
    assert.match(pv, /\bisLive: \(\) => isLive\(\)/);
    assert.match(main, /function liveNow\(\) \{\s*return live\.liveState\(\{ snapshot: \(\) => obs\?\.snapshot\?\.\(\), host: config\?\.get\?\.\(\)\.obs\?\.host, obsRunning: obsRunning\.running \}\);/, 'the live state comes from the tested helper');
    assert.match(main, /function isLive\(\) \{\s*return live\.mayBeLive\(liveNow\(\)\);/, 'and "unknown" counts as live');
    assert.match(main, /obs\.on\('state', \(\) => \{ try \{ pcVoice\?\.paused\?\.\(\);/, 'an OBS state change samples the pause (B2)');
    const help = main.slice(main.indexOf("handle('voice:pc-help'"), main.indexOf("handle('voice:pc-help'") + 1200);
    assert.ok(!/pausedWhileLive/.test(help), 'B3: the renderer works the live pause out itself from the OBS snapshot');
});

test('12b Voice tab: the opt-in under the PC switch, the warning line and the paused note', () => {
    const html = read('src', 'renderer', 'index.html');
    const tab = html.slice(html.indexOf('id="tab-voice"'), html.indexOf('<!-- OBS setup -->'));
    const sw = tab.indexOf('id="pc-enabled"');
    const opt = tab.indexOf('id="pc-while-live"');
    assert.ok(sw >= 0 && opt > sw, 'the opt-in comes after the PC switch');
    assert.match(tab, /<label class="check"><input type="checkbox" id="pc-while-live"> Keep PC voice control on while streaming<\/label>/);
    assert.ok(tab.includes("While you stream, viewers' text-to-speech can be heard by your mic and could say a PC command. Off by default."));
    assert.ok(tab.includes("PC voice control is paused while you're streaming."));
    assert.doesNotMatch(html, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emoji');
});

test('12b app.js: the opt-in saves whileLive through voice:pc-set; paused-for-stream follows OBS streaming', () => {
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /\$\('pc-while-live'\)\.addEventListener\('change', /);
    const h = js.slice(js.indexOf("$('pc-while-live').addEventListener"), js.indexOf("$('pc-while-live').addEventListener") + 600);
    assert.match(h, /pcSet\(\{ whileLive: /);
    const fn = js.slice(js.indexOf('function renderPc('), js.indexOf('async function openPcHelp'));
    assert.match(fn, /S\.live\b/, 'the live state main.js worked out (behaviour: live-unknown.test.js)');
    assert.match(fn, /pc\.whileLive/);
    assert.match(fn, /\$\('pc-live-paused'\)\.hidden = /);
});

// ── cleanup F3: the "Open files with" picker never offers a Store app ──

test('F3: main marks Store apps for the Voice tab and lets only desktop programs into openWith; app.js leaves them out of that picker', () => {
    const main = read('src', 'main', 'main.js');
    assert.match(main, /const pcAppView = \(a\) => \(\{ id: a\.id, name: a\.name, store: a\.store === true, squirrel: a\.squirrel === true \}\);/, 'the Store and Squirrel flags reach the Voice tab');
    const apps = main.slice(main.indexOf('async function pcAppList'), main.indexOf('async function pcAppList') + 800);
    assert.match(apps, /return apps\.map\(pcAppView\);/);
    const help = main.slice(main.indexOf("handle('voice:pc-help'"), main.indexOf("handle('voice:pc-help'") + 1200);
    assert.match(help, /apps: \(lists\?\.apps \|\| \[\]\)\.map\(pcAppView\)/, 'H10: what is known, at once (behaviour: the H10 test)');
    assert.doesNotMatch(help, /map\(\(a\) => \(\{ id: a\.id, name: a\.name \}\)\)/, 'no list without the flag');
    const set = main.slice(main.indexOf("handle('voice:pc-set'"), main.indexOf("handle('voice:pc-pick-folder'"));
    assert.match(set, /openWithIds = scanned\.filter\(\(a\) => !a\.store && !a\.squirrel\)/, 'F3 / H17');
    assert.match(set, /cleanPcPatch\(p, \{ appIds, openWithIds,/);
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /fillApps\('pc-open-app', true, true\)/, 'the Open files with picker: desktop programs only');
    assert.match(js, /fillApps\('pc-nick-app', true\)/, 'nicknames: every app, Store apps too');
});

// app.js is one browser script (DOM, the preload bridge): it cannot be loaded in node as a whole, so its own fillApps
// source is cut out and run against a small fake <select> (fix round 1: behaviour, not source text).
function loadFillApps(pcApps, pcAppsPending = false) {
    const js = read('src', 'renderer', 'app.js').replace(/\r\n/g, '\n');
    const start = js.indexOf('    function fillApps(');
    const end = js.indexOf('\n    }\n', start);
    assert.ok(start > 0 && end > start, 'fillApps found in app.js');
    const src = js.slice(start, end + 6);
    const sel = { value: '', options: [], replaceChildren(...o) { this.options = o; } };
    const el = (tag, attrs) => ({ tag, ...attrs });
    // eslint-disable-next-line no-new-func
    const fillApps = new Function('$', 'el', 'pcApps', 'pcAppsPending', `${src}\nreturn fillApps;`)(() => sel, el, pcApps, pcAppsPending);
    return { fillApps, sel };
}

test('F3: fillApps (the real renderer code) leaves Store apps out of the Open files with picker only', () => {
    const apps = [{ id: 'a-vlc', name: 'VLC', store: false }, { id: 'a-notepad', name: 'Notepad', store: true }, { id: 'a-discord', name: 'Discord', store: false }];
    const open = loadFillApps(apps);
    open.fillApps('pc-open-app', true, true);
    assert.deepEqual(open.sel.options.map((o) => o.value), ['', 'a-discord', 'a-vlc'], 'desktop programs only, A to Z');
    assert.equal(open.sel.options[0].text, 'Pick an app');
    const nick = loadFillApps(apps);
    nick.fillApps('pc-nick-app', true);
    assert.deepEqual(nick.sel.options.map((o) => o.value), ['', 'a-discord', 'a-notepad', 'a-vlc'], 'nicknames: Store apps too');
    const none = loadFillApps([{ id: 'a-notepad', name: 'Notepad', store: true }]);
    none.fillApps('pc-open-app', true, true);
    assert.deepEqual(none.sel.options.map((o) => o.text), ['No desktop programs found in the Start menu']);
    // a Store app picked earlier gets no option in the desktop-only picker
    const kept = loadFillApps(apps);
    kept.sel.value = 'a-notepad';
    kept.fillApps('pc-open-app', true, true);
    assert.ok(!kept.sel.options.some((o) => o.value === 'a-notepad'));
});

/**
 * The real voice:pc-set handler from main.js, run with stand-ins for what it uses (config, the folder refresh, the
 * Start-menu refresh, the volume helper). The saved settings merge the way config.update merges them.
 */
/** The function given to handle('<channel>', ...) in main.js, as source. */
function handlerSrc(channel) {
    const main = read('src', 'main', 'main.js');
    const text = callText(main, 'handle', main.indexOf(`handle('${channel}'`));
    return text.slice(text.indexOf(',') + 1, -1).trim();
}

function pcSetHandler(start, { apps = [], picked = new Set() } = {}) {
    const fnSrc = handlerSrc('voice:pc-set');
    const state = { pc: { enabled: false, leadWord: 'computer', folders: [], nicknames: [], openWith: [], whileLive: false, ...start } };
    const calls = { folders: 0, apps: 0, again: 0, forget: 0, stop: 0, push: 0, stat: [] };
    const deps = {
        config: { get: () => ({ voice: { pc: state.pc } }), update: (u) => { state.pc = { ...state.pc, ...u.voice.pc }; } },
        pcAppList: async () => apps,
        newFolderPaths: require('../src/main/pc-settings').newFolderPaths,
        cleanPcPatch: require('../src/main/pc-settings').cleanPcPatch,
        pcPickedFolders: picked,
        fs: { promises: { stat: async (f) => { calls.stat.push(f); return { isDirectory: () => true }; } } },
        refreshPcFolders: () => { calls.folders += 1; },
        firstPcApps: (o) => { calls.apps += 1; if (o?.again) calls.again += 1; return Promise.resolve(); },
        forgetPcApps: () => { calls.forget += 1; },
        pcAudio: { stop: () => { calls.stop += 1; } },
        log: { warn() {} },
        pushState: () => { calls.push += 1; },
    };
    const names = Object.keys(deps);
    // eslint-disable-next-line no-new-func
    const fn = new Function(...names, `return (${fnSrc});`)(...names.map((n) => deps[n]));
    return { fn, state, calls, deps };
}

test('voice:pc-set: a folders-only patch refreshes the folder cache while PC control is on (E fix 3), not while it is off', async () => {
    const folder = { name: 'Clips', path: 'C:\\Games\\Clips' };
    const on = pcSetHandler({ enabled: true });
    await on.fn({ folders: [folder] });
    assert.deepEqual(on.state.pc.folders, [folder]);
    assert.equal(on.calls.folders, 1, 'added folder: refreshed');
    await on.fn({ folders: [{ ...folder, name: 'Highlights' }] });
    await on.fn({ folders: [] });
    assert.equal(on.calls.folders, 3, 'renamed and removed: refreshed each time');
    assert.equal(on.calls.apps, 0);
    await on.fn({ leadWord: 'jarvis' });
    assert.equal(on.calls.folders, 4, 'any save while on keeps the cache in step');

    const off = pcSetHandler({ enabled: false });
    await off.fn({ folders: [folder] });
    assert.equal(off.calls.folders, 0, 'PC control off: no folder checks');
    assert.equal(off.calls.apps, 0);

    const turningOn = pcSetHandler({ enabled: false });
    await turningOn.fn({ enabled: true });
    assert.equal(turningOn.calls.again, 1, 'H15: switching on starts a fresh first scan (which refreshes the folders)');
    assert.equal(turningOn.calls.folders, 0);

    const turningOff = pcSetHandler({ enabled: true });
    await turningOff.fn({ enabled: false });
    assert.equal(turningOff.calls.stop, 1, 'the volume helper stops');
    assert.equal(turningOff.calls.forget, 1, 'H15: the first scan is forgotten: switching on again waits for a new one');
    assert.equal(turningOff.calls.folders + turningOff.calls.apps, 0);
});

test('H15/H10: switching PC control on starts the first scan but never waits for it', async () => {
    const x = pcSetHandler({ enabled: false });
    let started = 0;
    const never = new Promise(() => {});
    const src = handlerSrc('voice:pc-set');
    // the same handler, with a first scan that never ends: the answer still comes
    const fn = new Function('config', 'pcAppList', 'newFolderPaths', 'cleanPcPatch', 'pcPickedFolders', 'fs', 'refreshPcFolders', 'firstPcApps', 'forgetPcApps', 'pcAudio', 'log', 'pushState',
        `return (${src});`)(x.deps.config, async () => [], require('../src/main/pc-settings').newFolderPaths, require('../src/main/pc-settings').cleanPcPatch, new Set(), x.deps.fs,
        () => {}, () => { started += 1; return never; }, () => {}, { stop() {} }, { warn() {} }, () => {});
    const r = await Promise.race([fn({ enabled: true }), new Promise((res) => setTimeout(() => res('waited'), 200))]);
    assert.notEqual(r, 'waited', 'answered without waiting for the scan');
    assert.equal(r.pc.enabled, true);
    assert.equal(started, 1);
});

test('H9: voice:pc-set looks up a new network folder only when it was picked in the folder dialog', async () => {
    const nas = '\\\\nas\\share\\clips';
    const evil = '\\\\attacker.example\\x';
    const picked = new Set();
    // the real voice:pc-pick-folder handler records what the dialog gave
    const pickSrc = handlerSrc('voice:pc-pick-folder');
    let answer = nas;
    const pick = new Function('dialog', 'mainWindow', 'path', 'pcPickedFolders', 'PC_PICKED_MAX', `return (${pickSrc});`)(
        { showOpenDialog: async () => ({ canceled: false, filePaths: [answer] }) }, {}, require('node:path'), picked, 20);
    assert.deepEqual(await pick(), { name: 'clips', path: nas });
    assert.ok(picked.has(nas));
    const x = pcSetHandler({ enabled: true }, { picked });
    await x.fn({ folders: [{ name: 'NAS', path: nas }] });
    assert.deepEqual(x.state.pc.folders, [{ name: 'NAS', path: nas }], 'picked: looked up and saved');
    assert.deepEqual(x.calls.stat, [nas]);
    await assert.rejects(x.fn({ folders: [{ name: 'NAS', path: nas }, { name: 'Evil', path: evil }] }), /network folder/);
    assert.deepEqual(x.calls.stat, [nas], 'the unpicked share was never looked up (no connection to that computer)');
    assert.deepEqual(x.state.pc.folders, [{ name: 'NAS', path: nas }], 'nothing saved');
    // the dialog remembers only its last PC_PICKED_MAX answers
    for (let i = 0; i < 25; i++) { answer = `D:\\f${i}`; await pick(); }
    assert.equal(picked.size, 20);
    assert.ok(!picked.has(nas));
});

test('H17: voice:pc-set lets no Squirrel (Update.exe) app and no Store app into Open files with', async () => {
    const apps = [{ id: 'a-vlc', name: 'VLC', store: false, squirrel: false }, { id: 'a-discord', name: 'Discord', store: false, squirrel: true },
        { id: 'a-notepad', name: 'Notepad', store: true, squirrel: false }];
    const x = pcSetHandler({ enabled: true }, { apps });
    await x.fn({ openWith: ['a-vlc'] });
    assert.deepEqual(x.state.pc.openWith, ['a-vlc']);
    await assert.rejects(x.fn({ openWith: ['a-vlc', 'a-discord'] }), /desktop programs/);
    await assert.rejects(x.fn({ openWith: ['a-notepad'] }), /desktop programs/);
    assert.deepEqual(x.state.pc.openWith, ['a-vlc']);
    // nicknames may still name them
    await x.fn({ nicknames: [{ name: 'chat', app: 'a-discord' }, { name: 'notes', app: 'a-notepad' }] });
    assert.equal(x.state.pc.nicknames.length, 2);
});

// ── cleanup H: the Start-menu scan (H2, H4 = R28, H15), the Voice tab's help answer (H10), the PC helpers (H3) ──

/**
 * main.js's PC scan functions (pcListening, refreshPcApps, firstPcApps, forgetPcApps, pcAppsWait, refreshPcFolders), cut
 * out and run against stand-ins. world: what they read (settings, engines, paused); calls: what they did.
 */
function pcScan(world = {}) {
    const main = read('src', 'main', 'main.js');
    const w = { pc: { enabled: true }, voiceOn: true, mic: 'on', engine: 'whisper', paused: false, scan: () => Promise.resolve(), apps: [{ id: 'a-x' }], clock: 1000, ...world };
    const calls = { refreshApps: 0, folders: 0, warm: 0, sent: [], warns: [] };
    const whisperVoice = { whisper: true };
    const windowsVoice = { windows: true };
    const deps = {
        config: { get: () => ({ voice: { enabled: w.voiceOn, pc: w.pc } }) },
        log: { warn: (m, meta) => calls.warns.push([m, meta]) },
        send: (ch, payload) => calls.sent.push([ch, payload]),
        // final fix 6: lists() reads the windows (user32): the scan bookkeeping must count with stats() instead
        lists: { refreshApps: () => { calls.refreshApps += 1; return w.scan(); }, refreshFolders: async () => { calls.folders += 1; },
            lists: () => { calls.lists = (calls.lists || 0) + 1; throw new Error('lists() reads every window: not for a count'); },
            stats: () => ({ apps: w.apps.length, lastScan: 0 }), apps: () => w.apps },
        Date: { now: () => w.clock },
        files: { warm: () => { calls.warm += 1; } },
        pcVoiceObj: { paused: () => { if (w.paused === 'throw') throw new Error('x'); return w.paused; } },
        whisperVoice, windowsVoice, w,
    };
    const src = ['pcListening', 'voiceFileInput', 'refreshPcApps', 'firstPcApps', 'forgetPcApps', 'startPcAppsIfListening', 'pcAppsWait', 'refreshPcFolders'].map((n) => topFn(main, n)).join('\n');
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(deps), `
        let pcLists = lists, pcFiles = files, pcVoice = pcVoiceObj, pcAppsFailed = false;
        const PC_APPS_WAIT_MS = 4000;
        const PC_APPS_RETRY_MS = 15000;
        const PC_APPS_RETRY_MAX_MS = 5 * 60 * 1000;
        let pcAppsFirst = null, pcAppsReady = false, pcAppsRetryAt = 0, pcAppsRetryMs = PC_APPS_RETRY_MS;
        const micStateNow = () => w.mic;
        let filePlay = w.filePlay ?? null;
        const process = { env: w.env || {} };
        const voiceNow = () => (w.engine === 'whisper' ? whisperVoice : windowsVoice);
        ${src.replace(/voice !== whisperVoice/g, 'voiceNow() !== whisperVoice').replace(/micState !== 'on'/g, "micStateNow() !== 'on'")}
        return { pcListening, refreshPcApps, firstPcApps, forgetPcApps, startPcAppsIfListening, pcAppsWait,
            ready: () => pcAppsReady, first: () => pcAppsFirst, retryAt: () => pcAppsRetryAt, drop: () => { pcLists = null; pcVoice = null; } };`)(...Object.values(deps));
    return { ...api, calls, w };
}
const tick = () => new Promise((r) => setImmediate(r));

test('H2/H4 (R28): the timed Start-menu rescan runs only while PC control can hear a command', async () => {
    const cases = [
        [{}, true, 'on, voice on, Whisper, not paused'],
        [{ pc: { enabled: false } }, false, 'PC control off'],
        [{ voiceOn: false }, false, 'voice commands off'],
        [{ mic: 'off' }, false, 'the microphone is off (fix round 1)'],
        [{ mic: 'error' }, false, 'the microphone is lost (fix round 1)'],
        [{ engine: 'windows' }, false, 'Windows speech (PC control paused)'],
        [{ paused: true }, false, 'paused for the stream'],
        [{ paused: 'throw' }, false, 'cannot tell: not scanned'],
    ];
    for (const [world, scans, what] of cases) {
        const x = pcScan(world);
        assert.equal(await x.refreshPcApps({ timed: true }), scans, what);
        assert.equal(x.calls.refreshApps, scans ? 1 : 0, what);
        assert.equal(x.pcListening(), scans, what);
    }
    const none = pcScan();
    none.drop();
    assert.equal(await none.refreshPcApps({ timed: true }), false, 'no PC helpers (H3): nothing');
    assert.equal(await none.refreshPcApps(), false);
});

test('R35: a scan the streamer caused runs while PC control is off, without checking folders', async () => {
    const x = pcScan({ pc: { enabled: false }, voiceOn: false });
    assert.equal(await x.refreshPcApps(), true);
    assert.equal(x.calls.refreshApps, 1);
    await tick();
    assert.equal(x.calls.folders, 0, 'the folder cache is not checked while PC control is off');
    const on = pcScan();
    await on.refreshPcApps();
    await tick();
    assert.equal(on.calls.folders, 1, 'while on: the folders too');
});

test('refreshPcApps never rejects: a failing scan is logged once, and the next good one clears it', async () => {
    let fail = true;
    const x = pcScan({ scan: () => (fail ? Promise.reject(new Error('no start menu')) : Promise.resolve()) });
    assert.equal(await x.refreshPcApps(), false);
    assert.equal(await x.refreshPcApps(), false);
    assert.equal(x.calls.warns.length, 1, 'logged once');
    fail = false;
    assert.equal(await x.refreshPcApps(), true);
    fail = true;
    await x.refreshPcApps();
    assert.equal(x.calls.warns.length, 2, 'logged again after a good scan');
    const thrower = pcScan({ scan: () => { throw new Error('sync'); } });
    assert.equal(await thrower.refreshPcApps(), false);
});

test('H15: a PC command waits for the first scan (once), at most the wait; the Voice tab is told when it ends', async () => {
    let finish;
    const x = pcScan({ scan: () => new Promise((res) => { finish = res; }) });
    let waited = false;
    const w = x.pcAppsWait(1000).then(() => { waited = true; });
    await tick();
    assert.equal(waited, false, 'waits while the first scan runs');
    assert.equal(x.calls.refreshApps, 1, 'started by the wait');
    const w2 = x.pcAppsWait(1000);
    assert.equal(x.calls.refreshApps, 1, 'one first scan, joined');
    finish();
    await w; await w2;
    assert.equal(x.ready(), true);
    assert.deepEqual(x.calls.sent, [['voice-pc-apps', {}]], 'the Voice tab is told');
    await x.pcAppsWait(1000);
    assert.equal(x.calls.refreshApps, 1, 'after it: no more waiting, no new scan');
    // switching on again: a new first scan
    x.firstPcApps({ again: true });
    assert.equal(x.ready(), false);
    assert.equal(x.calls.refreshApps, 2);
    finish();
    await x.first();
    assert.equal(x.ready(), true);
    // switched off while a first scan runs: its end does not mark a later one ready
    x.firstPcApps({ again: true });
    const old = x.first();
    x.forgetPcApps();
    finish();
    await old;
    assert.equal(x.ready(), false, 'a forgotten scan does not count');
});

test('H15: the wait is bounded (a scan that hangs never holds a PC command longer than the wait); a failed scan counts as ended', async () => {
    const hang = pcScan({ scan: () => new Promise(() => {}) });
    const t0 = Date.now();
    await hang.pcAppsWait(50);
    assert.ok(Date.now() - t0 < 1000, 'gave up after the wait');
    assert.equal(hang.ready(), false);
    const bad = pcScan({ scan: () => Promise.reject(new Error('x')) });
    await bad.pcAppsWait(1000);
    assert.equal(bad.ready(), true);
});

test('H10: voice:pc-help answers at once with what is known, starts the first scan, and says it is still looking', async () => {
    const src = handlerSrc('voice:pc-help');
    let started = 0;
    const make = (ready, apps, retryAt = 0) => new Function('config', 'pcAppsReady', 'pcAppsRetryAt', 'firstPcApps', 'pcLists', 'pcHelpGroups', 'pcCollisions', 'voice', 'windowsVoice', 'pcAppView', `return (${src});`)(
        { get: () => ({ voice: { commands: [{ text: 'Discord please' }], pc: { leadWord: 'computer' } } }) }, ready, retryAt,
        () => { started += 1; return new Promise(() => {}); },
        { lists: () => ({ apps, windows: [], folders: [], monitors: [], programs: [] }) },
        require('../src/main/pc-settings').pcHelpGroups, require('../src/main/pc-match').collisions, {}, {},
        (a) => ({ id: a.id, name: a.name, store: a.store === true, squirrel: a.squirrel === true }));
    const early = await Promise.race([make(false, [])(), new Promise((res) => setTimeout(() => res('waited'), 200))]);
    assert.notEqual(early, 'waited', 'never waits for the scan');
    assert.equal(early.appsPending, true);
    assert.deepEqual(early.apps, []);
    assert.equal(started, 1, 'the first scan is started (R35)');
    const later = await make(true, [{ id: 'a-discord', name: 'Discord', words: ['discord'], squirrel: true }])();
    assert.equal(later.appsPending, false);
    assert.equal(started, 1, 'no new scan once it has ended');
    assert.deepEqual(later.apps, [{ id: 'a-discord', name: 'Discord', store: false, squirrel: true }]);
});

test('H3: a PC helper that fails to start leaves PC control out and never stops stream voice commands', async () => {
    const main = read('src', 'main', 'main.js');
    const src = topFn(main, 'createPcHelpers');
    const run = (breakAt, webBreak = false) => {
        const made = [];
        const errors = [];
        const mk = (name, value) => () => { made.push(name); if (name === breakAt) throw new Error(`${name} failed`); return value; };
        const stopped = [];
        const runArgs = [];
        const vmArgs = [];
        const webArgs = [];
        const state = { live: false, whileLive: false };
        const webParts = { web: { resolve: () => null }, browser: { open: () => null } };
        const deps = {
            createWin32: mk('win32', { foreground: () => null }),
            createPcAudio: mk('audio', { stop: () => stopped.push('audio'), app: async (...a) => ['app', ...a], mic: async (...a) => ['mic', ...a] }),
            // L1 (R49): volume.master* go through pc-vm-master (Voicemeeter strip or Windows), app and mic straight to pc-audio
            createVmMaster: (o) => { vmArgs.push(o); return mk('vmMaster', { master: async (...a) => ['vm', ...a] })(); },
            voicemeeter: { session: async () => null },
            createPcLists: mk('lists', { lists: () => ({}), folders: () => [] }),
            createPcFiles: mk('files', {}),
            createWebHelpers: (o) => { webArgs.push(o); if (webBreak) throw new Error('web failed'); return webParts; },
            createPcRun: (o) => { runArgs.push(o); return mk('run', { run: async () => ({ ok: true }) })(); },
            createPcVoice: mk('voice', { consider: async () => null }),
            app: { getPath: () => 'C:\\x' }, shell: {}, appLaunch: {}, path: require('node:path'), process: { env: {} },
            config: { get: () => ({ voice: { pc: { whileLive: state.whileLive } } }) }, log: { error: (m, meta) => errors.push([m, meta]) },
            send() {}, parsePcCommand() {}, isStreamWhole() {}, whisperVoice: null, pcFeedback() {}, isLive: () => state.live, pcAppsWait: async () => {},
        };
        // eslint-disable-next-line no-new-func
        const f = new Function(...Object.keys(deps), `let pcAudio = null, pcLists = null, pcFiles = null, pcVoice = null, webHelpers = null, webRegistry = 'made by createWebHelpers';
            ${src}
            const ok = createPcHelpers({ automationOn: () => true });
            return { ok, pcAudio, pcLists, pcFiles, pcVoice, webHelpers, webRegistry };`);
        return { ...f(...Object.values(deps)), errors, stopped, made, runArgs, vmArgs, deps, webArgs, webParts, state };
    };
    const good = run(null);
    assert.equal(good.ok, true);
    assert.equal(good.webHelpers, good.webParts, 'the browser parts are kept for the Voice tab');
    assert.ok(good.pcVoice && good.pcLists && good.pcAudio && good.pcFiles);
    // L1 (R49): pc-vm-master gets the same pc-audio and reads voicemeeter when a command runs (it is made later at startup)
    assert.equal(good.vmArgs[0].audio, good.pcAudio);
    assert.equal(good.vmArgs[0].voicemeeter(), good.deps.voicemeeter);
    const audio = good.runArgs[0].audio;
    assert.deepEqual(await audio.master('set', 30), ['vm', 'set', 30]);
    assert.deepEqual(await audio.master('up'), ['vm', 'up', undefined]);
    assert.deepEqual(await audio.app('spotify.exe', 'mute'), ['app', 'spotify.exe', 'mute']);
    assert.deepEqual(await audio.mic('mute'), ['mic', 'mute']);
    // voice browser: the runner gets the resolver and the browser; the live rule is isLive() with whileLive on
    assert.equal(good.runArgs[0].web, good.webParts.web);
    assert.equal(good.runArgs[0].browser, good.webParts.browser);
    assert.equal(good.webArgs[0].win32, good.runArgs[0].win32);
    const locked = good.runArgs[0].isLiveLocked;
    assert.equal(locked(), false, 'not live');
    good.state.live = true;
    assert.equal(locked(), false, 'live, whileLive off: pc-voice pauses every command before a run, so this rule does not lock');
    good.state.whileLive = true;
    assert.equal(locked(), true, 'live with PC control kept on: locked');
    good.state.live = false;
    assert.equal(locked(), false);
    // a failure in the browser parts leaves only the browser commands out, never the rest of PC control
    const noWeb = run(null, true);
    assert.equal(noWeb.ok, true);
    assert.ok(noWeb.pcVoice);
    assert.equal(noWeb.runArgs[0].web, null);
    assert.equal(noWeb.runArgs[0].browser, null);
    for (const at of ['win32', 'audio', 'vmMaster', 'lists', 'files', 'run', 'voice']) {
        const r = run(at);
        assert.equal(r.ok, false, at);
        assert.deepEqual([r.pcAudio, r.pcLists, r.pcFiles, r.pcVoice], [null, null, null, null], `${at}: nothing half-made is kept`);
        // final fix 21: the browser parts made before the failure are not kept either
        assert.deepEqual([r.webHelpers, r.webRegistry], [null, null], `${at}: no browser parts kept`);
        assert.equal(r.errors.length, 1, `${at}: logged`);
        assert.match(r.errors[0][0], /stream voice commands carry on/);
        if (r.made.includes('audio') && at !== 'audio') assert.deepEqual(r.stopped, ['audio'], `${at}: the volume helper made before it is stopped`);
    }
    // startup: the helpers are made before Whisper, which gets pc: pcVoice (null after a failure) and no PC words then
    const start = main.indexOf('createPcHelpers({ automationOn });');
    assert.ok(start > 0 && start < main.indexOf('whisperVoice = createWhisperVoice('), 'made before the Whisper voice');
});

test('Review Focus 5: createWebHelpers gives the resolver a live lock that fails closed, a DNS lookup that maps to true/false, and the right browser choice', async () => {
    const main = read('src', 'main', 'main.js');
    const src = topFn(main, 'createWebHelpers');
    const build = (cfg) => {
        const cap = {};
        const state = { live: false, cfg };
        const deps = {
            webRegistry: null,
            createRegistryReader: (o) => { cap.reg = o; return { refresh: async () => {}, read: (e) => `read:${e}` }; },
            createWebResolver: (o) => { cap.resolver = o; return { resolve() {} }; },
            createWebBrowser: (o) => { cap.browser = o; return { found() {} }; },
            createDefaultBrowser: () => () => 'C:\\Default\\firefox.exe',
            execFile: () => {},
            // final fix 18: a Resolver (c-ares, no libuv thread) with a short timeout; A then AAAA
            dns: { promises: { Resolver: class {
                constructor(o) { cap.dnsOptions = o; cap.resolvers = (cap.resolvers || 0) + 1; }
                async resolve4(h) { (cap.asked ||= []).push(['A', h]); if (h === 'example.com') return ['1.2.3.4']; if (h === 'empty.example') return []; throw new Error('ENOTFOUND'); }
                async resolve6(h) { (cap.asked ||= []).push(['AAAA', h]); if (h === 'v6only.example') return ['::1']; throw new Error('ENODATA'); }
            }, lookup: async () => { throw new Error('dns.promises.lookup must not be used'); } } },
            config: { get: () => { if (state.cfg === 'throw') throw new Error('config'); return { voice: { pc: state.cfg } }; } },
            isLive: () => state.live, log: {}, process: { env: {} }, appLaunch: { launch: () => 'launched' },
        };
        // eslint-disable-next-line no-new-func
        const f = new Function(...Object.keys(deps), `${src}\nreturn createWebHelpers({ win32: 'W' });`);
        f(...Object.values(deps));
        return { cap, state, deps };
    };
    const { cap, state } = build({ whileLive: false });
    for (const [live, whileLive, want] of [[false, false, false], [false, true, false], [true, false, false], [true, true, true]]) {
        state.live = live; state.cfg = { whileLive };
        assert.equal(cap.resolver.isLiveLocked(), want, `live ${live}, whileLive ${whileLive}`);
    }
    state.live = true; state.cfg = { whileLive: 'true' };
    assert.equal(cap.resolver.isLiveLocked(), false, 'only exactly true keeps PC control on while live');
    state.cfg = 'throw';
    assert.equal(cap.resolver.isLiveLocked(), true, 'config unreadable: locked');
    assert.equal(await cap.resolver.lookup('example.com'), true);
    assert.equal(await cap.resolver.lookup('nope.invalid'), false);
    assert.equal(await cap.resolver.lookup('v6only.example'), true, 'AAAA alone is enough');
    assert.equal(await cap.resolver.lookup('empty.example'), false, 'no address at all is a miss');
    assert.deepEqual(cap.dnsOptions, { timeout: 1500, tries: 1 });
    // residual (a): a Resolver per lookup, so DNS servers changed since startup (VPN, WAN failover) are used
    const before = cap.resolvers;
    await cap.resolver.lookup('example.com');
    await cap.resolver.lookup('example.com');
    assert.equal(cap.resolvers - before, 2, 'two lookups, two Resolvers');
    assert.deepEqual(cap.asked.slice(0, 1), [['A', 'example.com']], 'A first; AAAA only when A has nothing');
    assert.ok(!cap.asked.some(([t, h]) => t === 'AAAA' && h === 'example.com'));
    state.live = false;
    for (const pick of ['auto', 'firefox', 'operagx', undefined]) {
        state.cfg = { browser: pick };
        assert.equal(cap.browser.getChoice(), pick, 'as saved; web-browser.js checks it (its own tests)');
    }
    assert.equal(cap.browser.getDefault(), 'C:\\Default\\firefox.exe', 'Windows is asked for the default browser');
    assert.equal(cap.browser.launch(), 'launched', 'the Studio App starts the browser');
    assert.equal(cap.browser.win32, 'W');
    assert.equal(cap.browser.readRegistry('firefox.exe'), 'read:firefox.exe');
});

test('H15: PC commands read the lists after the first scan (getLists waits, bounded)', () => {
    const pv = callText(read('src', 'main', 'main.js'), 'createPcVoice');
    assert.match(pv, /getLists: async \(\) => \{ await pcAppsWait\(\); return pcLists\.lists\(\); \}/);
});

// ── cleanup H: the Voice tab's own code (app.js), cut out and run against stand-ins ──

/**
 * app.js's pcSet, pcFolderName, addPcFolder and savePcLead with a fake main (call), a fake page and S.voice.settings.pc.
 * main(channel, body) answers a call; msgs collects setMsg.
 */
function pcTab({ main, pc = {}, setMsg } = {}) {
    const S = { voice: { settings: { pc: { enabled: true, leadWord: 'computer', folders: [], ...pc } } } };
    const msgs = [];
    const calls = [];
    const deps = {
        S, msgs, calls,
        call: async (ch, body) => { calls.push([ch, body]); return main(ch, body, S); },
        setMsg: setMsg || ((id, text, kind) => msgs.push([id, text, kind])),
        $: () => ({ hidden: true }),
        loadPc: () => {},
        KNOWN_FOLDER_NAMES: ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos', 'Screenshots'],
        nameKey: (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''),
    };
    const src = appFns('pcSet', 'pcFolderName', 'addPcFolder', 'savePcLead');
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(deps), `
        const pcSettings = () => (S && S.voice && S.voice.settings.pc) || {};
        const pcList = (k) => (Array.isArray(pcSettings()[k]) ? pcSettings()[k] : []);
        let pcQueue = Promise.resolve();
        ${src}
        return { pcSet, pcFolderName, addPcFolder, savePcLead };`)(...Object.values(deps));
    return { ...api, S, msgs, calls };
}
/** A fake main: voice:pc-set saves the patch (as config.update would) and answers the saved pc; a picker that answers pick. */
const fakeMain = ({ pick, refuse } = {}) => (ch, body, S) => {
    if (ch === 'voice:pc-pick-folder') return typeof pick === 'function' ? pick() : pick;
    if (ch === 'voice:pc-set') {
        if (refuse) throw new Error(refuse);
        const pc = { ...S.voice.settings.pc, ...body };
        if (typeof body.leadWord === 'string') pc.leadWord = body.leadWord.replace(/^(um|uh)\s+/i, '');   // main's H7 rule, roughly
        return { pc };
    }
    throw new Error(`unexpected ${ch}`);
};

test('H5: a save whose error message cannot be shown never stops the saves queued after it', async () => {
    let broken = true;
    const x = pcTab({ main: (ch, body, S) => { if (body.leadWord === 'bad') throw new Error('refused'); return { pc: { ...S.voice.settings.pc, ...body } }; },
        setMsg: () => { if (broken) throw new Error('page gone'); } });
    assert.equal(await x.pcSet({ leadWord: 'bad' }, 'pc-msg', 'x'), false);
    broken = false;
    assert.equal(await x.pcSet({ leadWord: 'jarvis' }, 'pc-msg', 'ok'), true, 'the next save still runs');
    assert.equal(x.S.voice.settings.pc.leadWord, 'jarvis');
    // an ok message that cannot be shown: the save still counts as saved, and the queue goes on
    broken = true;
    assert.equal(await x.pcSet({ leadWord: 'friday' }, 'pc-msg', 'ok'), true);
    broken = false;
    assert.equal(await x.pcSet({ leadWord: 'computer' }, 'pc-msg', 'ok'), true);
    assert.deepEqual(x.calls.map(([, b]) => b.leadWord), ['bad', 'jarvis', 'friday', 'computer']);
});

test('H6: Add folder checks for the same folder when its save runs, not only when it was clicked', async () => {
    const path = 'D:\\Clips';
    const x = pcTab({ main: fakeMain({ pick: { name: 'Clips', path } }) });
    // two adds of the same folder, the second clicked before the first is saved
    const [a, b] = await Promise.all([x.addPcFolder(), x.addPcFolder()]);
    assert.deepEqual([a, b], [true, false]);
    assert.deepEqual(x.S.voice.settings.pc.folders, [{ name: 'Clips', path }], 'added once');
    assert.equal(x.calls.filter(([ch]) => ch === 'voice:pc-set').length, 1, 'the second add saved nothing');
    assert.deepEqual(x.msgs.at(-1), ['pc-folders-msg', 'That folder is already there as "Clips".', '']);
    // a folder already there when clicked: no save at all
    assert.equal(await x.addPcFolder(), false);
    assert.equal(x.calls.filter(([ch]) => ch === 'voice:pc-set').length, 1);
    // case does not make it another folder
    const y = pcTab({ main: fakeMain({ pick: { name: 'clips', path: 'd:\\clips' } }), pc: { folders: [{ name: 'Clips', path }] } });
    assert.equal(await y.addPcFolder(), false);
});

test('H8: a picked folder gets a name that can be said, and the message says when it was renamed and why', async () => {
    const x = pcTab({ main: fakeMain({}) });
    assert.deepEqual(x.pcFolderName('Clips', []), { name: 'Clips', sayable: true });
    assert.deepEqual(x.pcFolderName('Clips', [{ name: 'Clips' }]), { name: 'Clips 2', sayable: true });
    assert.deepEqual(x.pcFolderName('Downloads', []), { name: 'Downloads 2', sayable: true }, 'a known folder keeps its name');
    assert.deepEqual(x.pcFolderName('Видео', []), { name: 'Folder', sayable: false });
    assert.deepEqual(x.pcFolderName('音楽', [{ name: 'Folder' }]), { name: 'Folder 2', sayable: false });
    const y = pcTab({ main: fakeMain({ pick: { name: 'Видео', path: 'D:\\Видео' } }) });
    assert.equal(await y.addPcFolder(), true);
    assert.deepEqual(y.S.voice.settings.pc.folders, [{ name: 'Folder', path: 'D:\\Видео' }]);
    const [id, text, kind] = y.msgs.at(-1);
    assert.equal(id, 'pc-folders-msg'); assert.equal(kind, 'ok');
    assert.match(text, /^Added as "Folder": "Видео" has no letters A to Z or digits/);
    assert.match(text, /Type the name you will say for it\./);
    const z = pcTab({ main: fakeMain({ pick: { name: 'Clips', path: 'D:\\Clips' } }) });
    await z.addPcFolder();
    assert.equal(z.msgs.at(-1)[1], 'Added. Say it as "Clips", or type another name for it.');
});

test('H7: the lead word field and message show the lead word as saved (what is listened for), not as typed', async () => {
    const x = pcTab({ main: fakeMain({}) });
    const input = { value: '  um   computer ' };
    assert.equal(await x.savePcLead(input), true);
    assert.equal(x.calls.at(-1)[1].leadWord, 'um computer', 'sent squeezed');
    assert.equal(input.value, 'computer', 'the field shows what is used');
    assert.equal(x.msgs.at(-1)[1], 'Say "computer" first, for example "computer, minimise Chrome".');
    const empty = { value: '   ' };
    assert.equal(await x.savePcLead(empty), false);
    assert.equal(empty.value, 'computer');
    const no = pcTab({ main: fakeMain({ refuse: 'Use a real word' }), pc: { leadWord: 'jarvis' } });
    const bad = { value: 'um' };
    assert.equal(await no.savePcLead(bad), false);
    assert.equal(bad.value, 'jarvis', 'refused: back to the saved one');
});

test('H10/H17: the Open files with picker leaves out Squirrel apps too, and says when apps are still being looked for', () => {
    const apps = [{ id: 'a-vlc', name: 'VLC' }, { id: 'a-discord', name: 'Discord', squirrel: true }, { id: 'a-notepad', name: 'Notepad', store: true }];
    const open = loadFillApps(apps);
    open.fillApps('pc-open-app', true, true);
    assert.deepEqual(open.sel.options.map((o) => o.value), ['', 'a-vlc'], 'no Store app, no Squirrel (Update.exe) app');
    const nick = loadFillApps(apps);
    nick.fillApps('pc-nick-app', true);
    assert.deepEqual(nick.sel.options.map((o) => o.value), ['', 'a-discord', 'a-notepad', 'a-vlc'], 'nicknames: all of them');
    const pending = loadFillApps([], true);
    pending.fillApps('pc-open-app', true, true);
    assert.deepEqual(pending.sel.options.map((o) => o.text), ['Looking for apps in the Start menu...']);
    const done = loadFillApps([], false);
    done.fillApps('pc-nick-app', true);
    assert.deepEqual(done.sel.options.map((o) => o.text), ['No apps found in the Start menu']);
});

test('H10: the Voice tab asks again when main says the first Start-menu scan has ended', () => {
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /api\.on\('voice-pc-apps', \(\) => \{ if \(pcSettings\(\)\.enabled \|\| !\$\('pc-help'\)\.hidden \|\| pcAppsPending\) loadPc\(\); \}\);/);
    assert.match(js, /pcAppsPending = pcHelp\.appsPending === true;/);
    const pre = read('src', 'preload', 'preload.js');
    const pushes = pre.slice(pre.indexOf('const PUSHES'), pre.indexOf(']);', pre.indexOf('const PUSHES')));
    assert.ok(pushes.includes("'voice-pc-apps'"), 'the push is allowed through the bridge');
    assert.match(read('src', 'main', 'main.js'), /send\('voice-pc-apps', \{\}\)/);
});

test('last notes (2): with the test-only voice file input (CF_STUDIO_VOICE_FILE, playing) PC control can hear with the microphone closed', () => {
    const file = { CF_STUDIO_VOICE_FILE: 'C:\\t\\say.wav' };
    assert.equal(pcScan({ mic: 'off', env: file, filePlay: {} }).pcListening(), true, 'the file is the input');
    assert.equal(pcScan({ mic: 'off', env: file, filePlay: null }).pcListening(), false, 'not playing (voice commands off)');
    assert.equal(pcScan({ mic: 'off', env: {}, filePlay: {} }).pcListening(), false, 'no file input: the microphone counts');
    assert.equal(pcScan({ mic: 'on', env: {} }).pcListening(), true);
    assert.equal(pcScan({ mic: 'off', env: file, filePlay: {}, voiceOn: false }).pcListening(), false, 'voice commands off');
    const main = read('src', 'main', 'main.js');
    assert.match(main, /function voiceFileInput\(\) \{ return !!process\.env\.CF_STUDIO_VOICE_FILE && !!filePlay; \}/);
    assert.match(main, /isListening: \(\) => pcListening\(\),/);
});

test('final fix 6: the first scan\'s bookkeeping counts the apps with stats(), never lists() (no user32, no window read)', async () => {
    const x = pcScan({ apps: [] });
    await x.firstPcApps();
    assert.equal(x.calls.lists, undefined, 'lists() never called');
    assert.equal(x.retryAt(), 1000 + 15000, 'no apps: retried later, as before');
    const y = pcScan();
    await y.firstPcApps();
    assert.equal(y.retryAt(), 0);
    assert.equal(y.calls.lists, undefined);
    const main = read('src', 'main', 'main.js');
    assert.doesNotMatch(topFn(main, 'firstPcApps'), /\.lists\(\)/);
});

test('H fix 3: a first scan that failed or found no apps is run again when asked, after a short wait (no toggle needed)', async () => {
    let fail = true;
    const x = pcScan({ scan: () => (fail ? Promise.reject(new Error('no start menu')) : Promise.resolve()) });
    await x.firstPcApps();
    assert.equal(x.ready(), true, 'a failed scan counts as ended (nothing waits on it)');
    assert.equal(x.retryAt(), 1000 + 15000);
    fail = false;
    await x.firstPcApps();
    assert.equal(x.calls.refreshApps, 1, 'not again within 15 s');
    x.w.clock += 15000;
    await x.firstPcApps();
    assert.equal(x.calls.refreshApps, 2, 'asked again after the wait: a new scan');
    assert.equal(x.retryAt(), 0, 'it worked: no more rescans');
    await x.firstPcApps();
    assert.equal(x.calls.refreshApps, 2);
    assert.equal(x.calls.sent.length, 2, 'the Voice tab is told after each');
    // a scan that worked but found no apps at all counts as failed too
    const empty = pcScan({ apps: [] });
    await empty.firstPcApps();
    assert.ok(empty.retryAt() > 0);
    empty.w.apps = [{ id: 'a-x' }];
    empty.w.clock += 15000;
    await empty.firstPcApps();
    assert.equal(empty.calls.refreshApps, 2);
    assert.equal(empty.retryAt(), 0);
    // switching off forgets the retry too
    const off = pcScan({ apps: [] });
    await off.firstPcApps();
    off.forgetPcApps();
    assert.equal(off.retryAt(), 0);
});

test('H fix 3: voice:pc-help and pcAppList ask again while the first scan is due for a retry', () => {
    const main = read('src', 'main', 'main.js');
    assert.match(topFn(main, 'pcAppList'), /if \(!apps\.length \|\| !pcAppsReady \|\| pcAppsRetryAt\) \{\s+await firstPcApps\(\);/);
    assert.match(handlerSrc('voice:pc-help'), /if \(!pcAppsReady \|\| pcAppsRetryAt\) firstPcApps\(\);/);
});

test('H fix 5: the newest tone arms the quiet timer even when it could not be played', async () => {
    const timers = handTimers();
    const { made, play } = await runAudio({ timers });
    await play({ kind: 'done', sinkId: 'default' });
    assert.equal(timers.live().length, 1);
    const ctx = made.contexts[0];
    ctx.createOscillator = () => { throw new Error('audio device gone'); };
    await play({ kind: 'refused', sinkId: 'default' });           // cancels the first timer, then fails
    assert.equal(timers.live().length, 1, 'a quiet timer is still armed');
    timers.fire(timers.live()[0]);
    await new Promise((r) => setImmediate(r));
    assert.equal(made.suspended, 1, 'the context is suspended when it is quiet');
});

test('H fix 5: an older tone scheduled after the newest one re-arms the quiet timer to cover it', async () => {
    const timers = handTimers();
    const { made, play } = await runAudio({ timers });
    await play({ kind: 'done', sinkId: 'default' });               // the context exists
    const ctx = made.contexts[0];
    let letOldGo;
    ctx.setSinkId = (id) => new Promise((res) => { letOldGo = () => { made.sinks.push(id); res(); }; });
    const old = play({ kind: 'confirm', sinkId: 'dev-slow' });    // waits on its device
    await play({ kind: 'done', sinkId: 'default' });               // newer, done first: arms the timer
    const armed = timers.live();
    assert.equal(armed.length, 1);
    letOldGo();
    await old;
    assert.equal(timers.live().length, 1, 'still one timer');
    assert.notEqual(timers.live()[0], armed[0], 'armed again after the older tone was scheduled');
});

// ── batch H fix round 2 ──

test('H fix round 2: the retry after a failed first scan waits longer each time (15 s doubling, at most 5 min), and starts over after a good one', async () => {
    let fail = true;
    const x = pcScan({ scan: () => (fail ? Promise.reject(new Error('no start menu')) : Promise.resolve()) });
    const waits = [];
    for (let i = 0; i < 7; i++) {
        const before = x.w.clock;
        await x.firstPcApps();
        waits.push(x.retryAt() - before);
        x.w.clock = x.retryAt();
    }
    assert.deepEqual(waits, [15000, 30000, 60000, 120000, 240000, 300000, 300000]);
    fail = false;
    await x.firstPcApps();
    assert.equal(x.retryAt(), 0, 'a good scan: no retry');
    // the next failure (after switching off and on) starts at 15 s again
    fail = true;
    x.firstPcApps({ again: true });
    await x.first();
    assert.equal(x.retryAt() - x.w.clock, 15000);
});

test('H fix round 2: the first scan starts when the microphone opens and PC control can hear (not only on the first command)', async () => {
    const x = pcScan({ mic: 'off' });
    x.startPcAppsIfListening();
    assert.equal(x.calls.refreshApps, 0, 'microphone off: nothing');
    x.w.mic = 'on';
    x.startPcAppsIfListening();
    assert.equal(x.calls.refreshApps, 1, 'microphone on: the first scan');
    x.startPcAppsIfListening();
    assert.equal(x.calls.refreshApps, 1, 'once');
    await x.first();
    x.startPcAppsIfListening();
    assert.equal(x.calls.refreshApps, 1, 'not again after it ended');
    const main = read('src', 'main', 'main.js');
    const mic = callText(main, 'ipcMain.on', main.indexOf("ipcMain.on('voice:mic'"));
    assert.match(mic, /if \(micState === 'on'\) \{ try \{ startPcAppsIfListening\(\); \}/, 'the voice:mic handler asks when the microphone is on');
    assert.match(main, /obs\.on\('state', \(\) => \{ try \{ pcVoice\?\.paused\?\.\(\); startPcAppsIfListening\(\);/);
});

test('H fix round 2: docks:add when Studio cannot tell whether OBS runs: refused with the honest message, nothing written', async () => {
    const os = require('node:os');
    const { addDocks } = require('../src/main/obs-docks');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-hdock-'));
    const ini = '[BasicWindow]\nExtraBrowserDocks=[]\n';
    fs.writeFileSync(path.join(dir, 'user.ini'), ini);
    const src = handlerSrc('docks:add');
    const activity = [];
    const fn = new Function('prepareDocks', 'addDocks', 'obsDir', 'DOCKS', 'isObsRunning', 'log', 'addActivity', 'path', `return (${src});`)(
        async () => ({ chat: 'https://certifriedmultitool.com/stream/bot/dock/chat?k=1' }), addDocks, () => dir, [{ title: 'Chat', key: 'chat' }],
        () => null, { info() {} }, (a) => activity.push(a), path);
    await assert.rejects(fn(), (e) => e.code === 'obs_unknown' && /^Studio could not check whether OBS is running, so it changed nothing/.test(e.message));
    assert.deepEqual(fs.readdirSync(dir), ['user.ini'], 'no backup, nothing written');
    assert.equal(fs.readFileSync(path.join(dir, 'user.ini'), 'utf8'), ini);
    assert.deepEqual(activity, []);
    fs.rmSync(dir, { recursive: true, force: true });
});

// ── Task 7 (voice browser): website nicknames, browser, AI guess and first-result settings ──
test('Voice tab: website nicknames, browser, AI guess and first-result controls exist', () => {
    const html = read('src', 'renderer', 'index.html');
    const tab = html.slice(html.indexOf('id="tab-voice"'), html.indexOf('<!-- OBS setup -->'));
    assert.match(tab, /<table class="table" id="pc-sites">/);
    for (const id of ['pc-sites-empty', 'pc-site-fold', 'pc-sites-msg', 'pc-site-form', 'pc-site-name', 'pc-site-url', 'pc-browser', 'pc-web-ai', 'pc-web-ai-model', 'pc-web-first', 'pc-web-msg']) {
        assert.match(tab, new RegExp(`id="${id}"`), id);
    }
    assert.match(tab, /<select id="pc-browser">/);
    assert.match(tab, /<input type="checkbox" id="pc-web-ai"> Let the local AI guess website addresses/);
    assert.match(tab, /<input type="checkbox" id="pc-web-first"> Jump to the first search result when nothing else matches/);
    assert.ok(tab.indexOf('id="pc-open-fold"') < tab.indexOf('id="pc-site-fold"'), 'after "Open files with"');
    assert.doesNotMatch(tab, /\bnew Studio\b|\bold (Studio|App)\b/i);
});

test('Voice tab: app.js saves sites like nicknames, and the browser, AI and first-result settings through pcSet', () => {
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /pcSet\(\(\) => \(\{ sites: \[\.\.\.pcList\('sites'\), \{ name, url \}\] \}\), 'pc-sites-msg'/, 'add');
    assert.match(js, /pcSet\(\(\) => \(\{ sites: pcList\('sites'\)\.filter\(/, 'remove');
    assert.match(js, /\$\('pc-sites'\)\.tBodies\[0\]\.replaceChildren\(/);
    assert.match(js, /\$\('pc-sites-empty'\)\.hidden/);
    assert.match(js, /\$\('pc-site-fold'\)\.querySelector\('summary'\)\.textContent = `Website nicknames \(\$\{sites\.length\}\)`/);
    assert.match(js, /pcSet\(\{ browser: /);
    assert.match(js, /pcSet\(\{ webGuessAi: /);
    assert.match(js, /pcSet\(\{ webAiModel: /);
    assert.match(js, /pcSet\(\{ webFirstResult: /);
    for (const c of ['voice:pc-browsers', 'voice:pc-ai-models']) assert.match(js, new RegExp(`call\\('${c}'`), c);
    assert.match(js, /\(not found\)/);
    assert.match(js, /\$\('pc-browser-none'\)\.hidden = /);
    // every browser web-browser.js knows has its name in the window, and "Automatic" is there
    const { BROWSERS } = require('../src/main/web-browser');
    const names = new Function(`return (${/const BROWSER_NAMES = (\{[^}]*\});/.exec(js)[1]});`)();   // eslint-disable-line no-new-func
    assert.deepEqual(names, { auto: 'Automatic', ...Object.fromEntries(Object.values(BROWSERS).map((b) => [b.id, b.name])) });
    for (const b of Object.values(BROWSERS)) assert.ok(read('src', 'renderer', 'index.html').includes(b.name), `${b.name} is named under the picker`);
    assert.match(js, /\$\('pc-web-ai-note'\)\.hidden = /);
    const tab = read('src', 'renderer', 'index.html');
    assert.match(tab, /id="pc-browser-none"[^>]*>No supported browser found</);
    assert.match(tab, /id="pc-web-ai-note"[^>]*>Ollama is not running</);
    const pre = read('src', 'preload', 'preload.js');
    for (const c of ['voice:pc-browsers', 'voice:pc-ai-models']) assert.ok(pre.includes(`'${c}'`), c);
    const main = read('src', 'main', 'main.js');
    for (const c of ['voice:pc-browsers', 'voice:pc-ai-models']) assert.match(main, new RegExp(`handle\\('${c}', `), c);
});

// ── final fix wave: the Voice tab's browser and model pickers ──
/** loadPcWeb + renderPcWeb from app.js with a fake page; call(channel) answers through main(channel). */
function pcWebTab({ main, pc = { browser: 'firefox', webGuessAi: true, webAiModel: 'qwen2.5:14b' } } = {}) {
    const els = new Map();
    const $ = (id) => {
        if (!els.has(id)) els.set(id, { id, value: '', hidden: false, disabled: false, checked: false, options: [], replaceChildren(...k) { this.options = k; } });
        return els.get(id);
    };
    const S = { voice: { settings: { pc } } };
    let renders = 0;
    const deps = {
        $, S, document: { activeElement: null },
        el: (tag, a) => ({ tag, ...a }),
        call: (ch) => main(ch),
        renderPc: () => { renders += 1; api.renderPcWeb(S.voice.settings.pc); },
        BROWSER_NAMES: { auto: 'Automatic', firefox: 'Firefox', chrome: 'Chrome', edge: 'Edge', brave: 'Brave' },
    };
    // eslint-disable-next-line no-new-func
    const api = new Function(...Object.keys(deps), `
        let pcBrowsers = null, pcAuto = null, pcModels = null, pcWebAt = 0, pcWebLoading = null;
        ${/\n( {4}const autoBrowserName = .*;)\n/.exec(read('src', 'renderer', 'app.js').replace(/\r\n/g, '\n'))[1]}
        ${appFns('loadPcWeb', 'renderPcWeb')}
        return { loadPcWeb, renderPcWeb, state: () => ({ pcBrowsers, pcModels }) };`)(...Object.values(deps));
    const texts = (id) => $(id).options.map((o) => o.text);
    return { ...api, $, texts, renders: () => renders };
}

test('final fix 12: a failed browser or model call is "not known yet", never "none found"', async () => {
    const x = pcWebTab({ main: async () => { throw new Error('ipc'); } });
    x.renderPcWeb({ browser: 'firefox', webAiModel: 'qwen2.5:14b' });
    assert.deepEqual(x.texts('pc-browser'), ['Automatic', 'Firefox'], 'before any answer: the saved browser, no "(not found)"');
    assert.deepEqual(x.texts('pc-web-ai-model'), ['qwen2.5:14b']);
    await x.loadPcWeb();
    assert.deepEqual(x.state(), { pcBrowsers: null, pcModels: null });
    assert.deepEqual(x.texts('pc-browser'), ['Automatic', 'Firefox']);
    assert.equal(x.$('pc-browser-gone').hidden, true);
    assert.equal(x.$('pc-browser-none').hidden, true, 'no "No supported browser found"');
    assert.equal(x.$('pc-web-ai-note').hidden, true, 'no "Ollama is not running"');
    assert.deepEqual(x.texts('pc-web-ai-model'), ['qwen2.5:14b']);
});

test('final fix 12: browsers are shown without waiting for the models (two calls, not one Promise.all)', async () => {
    let releaseModels;
    const x = pcWebTab({ main: (ch) => (ch === 'voice:pc-browsers'
        ? Promise.resolve({ browsers: [{ id: 'chrome', name: 'Chrome' }], auto: 'chrome' })
        : new Promise((res) => { releaseModels = () => res({ models: [] }); })) });
    const done = x.loadPcWeb();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(x.texts('pc-browser'), ['Automatic (Chrome)', 'Chrome', 'Firefox (not found)'], 'the answer counts: the saved one is not found');
    assert.deepEqual([x.$('pc-browser-gone').hidden, x.$('pc-browser-gone').textContent], [false, 'Firefox is not on this PC, so websites open in Chrome.']);
    assert.equal(x.$('pc-browser-none').hidden, true);
    assert.equal(x.$('pc-web-ai-note').hidden, true, 'models still unknown');
    releaseModels();
    await done;
    assert.equal(x.$('pc-web-ai-note').hidden, false, 'an answer of no models: Ollama is not running');
    const none = pcWebTab({ main: async (ch) => (ch === 'voice:pc-browsers' ? { browsers: [] } : { models: ['qwen2.5:7b'] }) });
    await none.loadPcWeb();
    assert.equal(none.$('pc-browser-none').hidden, false, 'an answer of no browsers: say so');
    assert.equal(none.$('pc-browser-gone').hidden, true, 'and no word about another one');
    assert.deepEqual(none.texts('pc-web-ai-model'), ['qwen2.5:14b', 'qwen2.5:7b']);
});

test('final fix 23: "now opens" names the address as saved, not as typed', () => {
    // eslint-disable-next-line no-new-func
    const siteSavedText = new Function(`${appFns('siteSavedText')}\nreturn siteSavedText;`)();
    assert.equal(siteSavedText({ pc: { sites: [{ name: 'other', url: 'https://x.com' }, { name: 'kumabot', url: 'https://orsokuma.com' }] } }, 'kumabot', 'orsokuma.com'),
        '"kumabot" now opens https://orsokuma.com.');
    assert.equal(siteSavedText({ pc: { sites: [{ name: 'Kuma Bot', url: 'https://orsokuma.com' }] } }, 'kuma  bot', 'orsokuma.com'),
        '"Kuma Bot" now opens https://orsokuma.com.', 'found however the name was cleaned');
    assert.equal(siteSavedText(null, 'kumabot', 'orsokuma.com'), '"kumabot" now opens orsokuma.com.', 'no reply: what was typed');
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /pcSet\(\(\) => \(\{ sites: \[\.\.\.pcList\('sites'\), \{ name, url \}\] \}\), 'pc-sites-msg', \(r\) => siteSavedText\(r, name, url\)\)/);
    assert.match(appFns('pcSet'), /okText\(r\)/, 'pcSet hands the reply to a message function');
});

test('final fix 6, 15, 22: the Voice tab names orsokuma.com for kumabot, warns about big models, and explains "wrong site"', () => {
    const html = read('src', 'renderer', 'index.html');
    const fold = html.slice(html.indexOf('id="pc-site-fold"'), html.indexOf('id="pc-sites-msg"'));
    assert.match(fold, /for example "kumabot" for orsokuma\.com/);
    assert.doesNotMatch(fold, /kumabot\.com/, 'kumabot.com is someone else\'s site');
    assert.match(fold, /id="pc-site-name"[^>]*placeholder="kumabot"/);
    assert.match(fold, /id="pc-site-url"[^>]*placeholder="orsokuma\.com"/);
    const web = html.slice(html.indexOf('id="pc-web"'), html.indexOf('id="pc-web-msg"'));
    assert.match(web, /may not answer within 4 seconds/);
    assert.doesNotMatch(html, /\bnew Studio\b|\bold(er)? (Studio|App)\b/i);
    const js = read('src', 'renderer', 'app.js');
    assert.match(js, /g\.note \? \[el\('tr', null, el\('td', \{ colspan: '2', class: 'quiet', text: g\.note \}\)\)\] : \[\]/, 'a group note is shown under it');
});

test('voice:pc-set passes the browsers found on this PC to cleanPcPatch', async () => {
    const x = pcSetHandler({ enabled: true, browser: 'firefox' });
    x.deps.webHelpers = { browser: { found: () => [{ id: 'firefox', name: 'Firefox' }, { id: 'chrome', name: 'Chrome' }] } };
    const fnSrc = handlerSrc('voice:pc-set');
    const names = Object.keys(x.deps);
    // eslint-disable-next-line no-new-func
    const fn = new Function(...names, `return (${fnSrc});`)(...names.map((n) => x.deps[n]));
    const ok = await fn({ browser: 'chrome' });
    assert.equal(ok.pc.browser, 'chrome');
    await assert.rejects(() => fn({ browser: 'brave' }), /Pick one of the browsers Studio found/);
    const sites = await fn({ sites: [{ name: 'kumabot', url: 'orsokuma.com' }] });
    assert.deepEqual(sites.pc.sites, [{ name: 'kumabot', url: 'https://orsokuma.com' }]);
});

test('voice:pc-browsers refreshes the registry and lists id and name; voice:pc-ai-models lists the models', async () => {
    const calls = [];
    const make = (channel, deps) => {
        const all = { log: { warn() {} }, ...deps };
        const names = Object.keys(all);
        // eslint-disable-next-line no-new-func
        return new Function(...names, `return (${handlerSrc(channel)});`)(...names.map((n) => all[n]));
    };
    const browsers = make('voice:pc-browsers', {
        webRegistry: { refresh: async () => { calls.push('refresh'); } },
        webHelpers: { browser: { auto: () => 'edge', found: () => { calls.push('found'); return [{ id: 'firefox', name: 'Firefox', exe: 'C:\\x.exe' }, { id: 'edge', name: 'Edge', exe: 'C:\\y.exe' }]; } } },
    });
    assert.deepEqual(await browsers(), { browsers: [{ id: 'firefox', name: 'Firefox' }, { id: 'edge', name: 'Edge' }], auto: 'edge' });
    assert.deepEqual(calls, ['refresh', 'found'], 'the registry is read again before found()');
    const none = make('voice:pc-browsers', { webRegistry: null, webHelpers: null });
    assert.deepEqual(await none(), { browsers: [], auto: null }, 'helpers failed to start: an empty list');
    const failing = make('voice:pc-browsers', { webRegistry: { refresh: async () => { throw new Error('reg'); } }, webHelpers: { browser: { auto: () => 'chrome', found: () => [{ id: 'chrome', name: 'Chrome' }] } } });
    assert.deepEqual(await failing(), { browsers: [{ id: 'chrome', name: 'Chrome' }], auto: 'chrome' });
    const models = make('voice:pc-ai-models', { webHelpers: { web: { aiModels: async () => ['qwen2.5:7b', 'llama3'] } } });
    assert.deepEqual(await models(), { models: ['qwen2.5:7b', 'llama3'] });
    assert.deepEqual(await make('voice:pc-ai-models', { webHelpers: null })(), { models: [] });
    assert.deepEqual(await make('voice:pc-ai-models', { webHelpers: { web: { aiModels: async () => { throw new Error('x'); } } } })(), { models: [] });
});
