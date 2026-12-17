'use strict';
/*
 * PC voice commands (0.2.31): the controller (src/main/pc-voice.js) between the speech stretches and the PC actions.
 * The lead word, "computer" alone, joining a paused command, asking first and the confirm words, the tie rule with the
 * stream phrases. A fake run(), a fake clock and the real matcher (pc-match.js) with a fixture list: nothing here
 * touches a window, a volume or a file.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPcVoice, PC_JOIN_MS, PC_CONFIRM_MS, PC_LEAD_WINDOW_MS, PC_LEAD_STREAM_MIN } = require('../src/main/pc-voice');
const { parse } = require('../src/main/pc-match');

// The same kind of lists as test/pc-match.test.js (ids as the real lists make them; windows get readable ids).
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

/**
 * setupPc({ enabled, isStreamWhole, leadWord, lists, run, foreground, isLive }) → { pc, say(text, { startAt, endAt }), runs, runArgs, sounds, tick(ms), clock() }
 * runArgs: what run() got after the intent, per run ([] for a safe action, [{ confirmed: true }] after a confirm word).
 * startAt / endAt default to the fake clock; say() does not move the clock, tick() does.
 */
function setupPc({ enabled = true, isStreamWhole = () => false, leadWord, lists = LISTS, run, foreground = () => 'w-chrome-top', isLive, precheck } = {}) {
    let clock = 0;
    const runs = [];
    const runArgs = [];
    const sounds = [];
    const settings = { pc: { enabled, ...(leadWord !== undefined ? { leadWord } : {}) } };
    const pc = createPcVoice({
        getSettings: () => settings,
        getLists: () => lists,
        parse,
        run: async (intent, ...more) => { runs.push(intent); runArgs.push(more); return run ? run(intent) : { ok: true }; },
        isStreamWhole,
        onFeedback: (kind) => sounds.push(kind),
        foreground: () => foreground(),
        now: () => clock,
        logger: null,
        ...(isLive ? { isLive } : {}),
        ...(precheck ? { precheck } : {}),
    });
    return {
        pc, runs, runArgs, sounds, settings,
        say: (text, { startAt = clock, endAt = clock } = {}) => pc.consider({ text, startAt, endAt }),
        tick: (ms) => { clock += ms; },
        clock: () => clock,
    };
}

test('the constants', () => {
    assert.equal(PC_JOIN_MS, 1500);
    assert.equal(PC_CONFIRM_MS, 6000);
    assert.equal(PC_LEAD_WINDOW_MS, 6000);
    assert.equal(PC_LEAD_STREAM_MIN, 0.95, 'R43: the stream phrase needs a near-exact match after the lead word');
});

test('lead word first, then the command runs; chatter with the word does nothing', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.equal(x.runs.at(-1).action, 'window.minimise');
    assert.equal(await x.say('Minimise Chrome.'), null, 'no lead word: not a PC command');
    const r = await x.say('My computer is lagging so bad.');
    assert.ok(r === null || r.outcome === 'noise'); assert.deepEqual(x.sounds, ['done'], 'no sound for chatter');
    // ruling R5: "Computer's" normalises to "computers", which is not the lead word
    const r2 = await x.say("Computer's being slow.");
    assert.ok(r2 === null || r2.outcome === 'noise'); assert.deepEqual(x.sounds, ['done'], 'no sound for chatter');
    assert.equal(x.runs.length, 1);
});

test('"computer" alone opens a window; a pause mid-command is joined', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead');
    x.tick(2000); assert.equal((await x.say('Open Discord.')).outcome, 'pc-done');
    assert.equal((await x.say('Computer, move the newest clip to', { endAt: 0 })).outcome, 'pc-held');
    assert.equal((await x.say('my Clips folder.', { startAt: 1200 })).outcome, 'pc-confirm');
});

test('confirm words: only "confirm" / "do it"; "yeah" never; 6 s window; cancel', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm'); assert.equal(x.runs.length, 0);
    assert.equal(await x.say('Yeah.'), null, '"yeah" is ordinary speech'); assert.equal(x.runs.length, 0);
    assert.equal((await x.say('Do it.')).outcome, 'pc-done'); assert.equal(x.runs.at(-1).action, 'app.close');
    await x.say('Computer, close Discord.'); assert.equal((await x.say('Cancel.')).outcome, 'pc-cancelled');
    await x.say('Computer, close Discord.'); x.tick(6001); assert.equal(await x.say('Confirm.'), null, 'too late');
    assert.equal(x.runs.length, 1);
});

test('the runner is told a confirm was given only for a confirmed run; safe actions run as before', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.deepEqual(x.runArgs.at(-1), [], 'a safe action: run(intent) alone');
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.equal(x.runs.at(-1).action, 'app.close');
    assert.deepEqual(x.runArgs.at(-1), [{ confirmed: true }]);
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('Computer, do it.')).outcome, 'pc-done');
    assert.deepEqual(x.runArgs.at(-1), [{ confirmed: true }]);
    assert.equal((await x.say('Computer, open Discord.')).outcome, 'pc-done');
    assert.deepEqual(x.runArgs.at(-1), []);
    assert.deepEqual(x.runArgs, [[], [{ confirmed: true }], [{ confirmed: true }], []]);
});

test('a whole stream phrase after the lead word goes to the stream path', async () => {
    const x = setupPc({ isStreamWhole: (t) => /^pokeycheck$/i.test(t.replace(/\W/g, '')) });
    assert.equal(await x.say('Computer, pokeycheck.'), null);
});

test('switched off: everything is null', async () => {
    const x = setupPc({ enabled: false });
    for (const t of ['Computer, minimise Chrome.', 'Computer.', 'Confirm.']) assert.equal(await x.say(t), null);
    assert.equal(x.runs.length, 0); assert.deepEqual(x.sounds, []);
});

// ── beyond the brief's examples ──

test('switching off drops a pending confirm', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    x.settings.pc.enabled = false;
    assert.equal(await x.say('Confirm.'), null);
    x.settings.pc.enabled = true;
    assert.equal(await x.say('Confirm.'), null, 'the old confirm is gone');
    assert.equal(x.pc.pending(), null);
    assert.equal(x.runs.length, 0);
});

test('the sounds: confirm when asking, done after it ran; "confirm" and "no cancel" also work', async () => {
    const x = setupPc();
    const ask = await x.say('Computer, close Discord.');
    assert.equal(ask.action, 'app.close'); assert.equal(ask.safety, 'confirm');
    assert.equal(x.pc.pending().action, 'app.close');
    assert.deepEqual(x.sounds, ['confirm']);
    x.tick(6000);
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done', 'still inside 6 s');
    assert.deepEqual(x.sounds, ['confirm', 'done']);
    assert.equal(x.pc.pending(), null);
    assert.equal(await x.say('Confirm.'), null, 'one confirm runs it once');
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('No, cancel.')).outcome, 'pc-cancelled');
    assert.equal(x.runs.length, 1);
    assert.equal(x.pc.pending(), null);
});

test('"yes", "yeah do it" and "do it now" never confirm', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    for (const t of ['Yes.', 'Yes!', 'Yeah, do it.', 'Do it now.', 'Okay.', 'Confirmed.']) assert.equal(await x.say(t), null, t);
    assert.equal(x.runs.length, 0);
    assert.equal((await x.say('Do it.')).outcome, 'pc-done', 'still waiting for the real word');
});

test('"computer, confirm" while asking: the lead word is only the address', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('Computer, do it.')).outcome, 'pc-done');
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('Computer, cancel.')).outcome, 'pc-cancelled');
    assert.equal(x.runs.length, 1);
});

test('a new command replaces a pending confirm', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.equal(await x.say('Confirm.'), null, 'the close was dropped');
    assert.deepEqual(x.runs.map((r) => r.action), ['window.minimise']);
});

test('confirm words with nothing pending are ordinary speech', async () => {
    const x = setupPc();
    for (const t of ['Confirm.', 'Do it.', 'Cancel.', 'No, cancel.']) assert.equal(await x.say(t), null, t);
    assert.deepEqual(x.sounds, []);
});

test('an attempt that fits nothing is refused with a sound; chatter after the lead word is noise without one', async () => {
    const x = setupPc();
    const r = await x.say('Computer, open Photoshop.');
    assert.equal(r.outcome, 'pc-refused'); assert.deepEqual(x.sounds, ['refused']);
    const n = await x.say('Computer, is being really slow today.');
    assert.equal(n.outcome, 'noise'); assert.deepEqual(x.sounds, ['refused'], 'no sound for noise');
    assert.equal(x.runs.length, 0);
});

test('a negative number keeps its sign through the lead word (refused, not set to 10)', async () => {
    const x = setupPc();
    const r = await x.say('Computer, set the volume to -10.');
    assert.equal(r.outcome, 'pc-refused');
    assert.equal(x.runs.length, 0);
    assert.equal((await x.say('Computer, set the volume to 10.')).outcome, 'pc-done');
    assert.deepEqual(x.runs.at(-1).targets, { number: 10 });
});

test('two entries that fit as well → refused, nothing runs', async () => {
    const lists = { ...LISTS, apps: [...LISTS.apps, { id: 'a-steam', name: 'Steam', words: ['steam'] }, { id: 'a-steam-beta', name: 'Steam Beta', words: ['steam'] }] };
    const x = setupPc({ lists });
    const r = await x.say('Computer, open Steam.');
    assert.equal(r.outcome, 'pc-refused'); assert.equal(r.result, 'ambiguous');
    assert.deepEqual(x.sounds, ['refused']); assert.equal(x.runs.length, 0);
});

test('run says no or throws → refused with the code, never an exception', async () => {
    let mode = 'no';
    const x = setupPc({ run: () => { if (mode === 'throw') throw Object.assign(new Error('boom'), { code: 'E_BOOM' }); return { ok: false, code: 'not-foreground', error: 'Windows refused the focus change' }; } });
    const r = await x.say('Computer, minimise Chrome.');
    assert.equal(r.outcome, 'pc-refused'); assert.equal(r.action, 'window.minimise');
    assert.equal(r.result, 'not-foreground'); assert.equal(r.error, 'Windows refused the focus change');
    mode = 'throw';
    const t = await x.say('Computer, minimise Chrome.');
    assert.equal(t.outcome, 'pc-refused'); assert.equal(t.result, 'E_BOOM'); assert.equal(t.error, 'boom');
    assert.deepEqual(x.sounds, ['refused', 'refused']);
    // a rejected promise too
    const y = createPcVoice({ getSettings: () => ({ pc: { enabled: true } }), getLists: () => LISTS, parse, run: () => Promise.reject(new Error('gone')),
        isStreamWhole: () => false, onFeedback: () => { throw new Error('no speakers'); }, now: () => 0 });
    const z = await y.consider({ text: 'Computer, minimise Chrome.', startAt: 0, endAt: 0 });
    assert.equal(z.outcome, 'pc-refused'); assert.equal(z.error, 'gone');
});

test('the lead-word window lasts 6 s from the end of "computer" and is used once', async () => {
    const x = setupPc();
    await x.say('Computer.', { endAt: 0 });
    x.tick(6001);
    assert.equal(await x.say('Open Discord.'), null, 'too late');
    await x.say('Computer.');
    assert.equal((await x.say('Open Discord.')).outcome, 'pc-done');
    assert.equal(await x.say('Open Discord.'), null, 'the window is used up');
    await x.say('Computer.');
    const n = await x.say('Nice one.');
    assert.ok(n === null || n.outcome === 'noise');
    assert.equal(await x.say('Open Discord.'), null, 'chatter also used the window up');
    assert.deepEqual(x.sounds, ['done']);
});

test('a held command joins only within 1.5 s, and is dropped otherwise', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, move the newest clip to', { startAt: 0, endAt: 1000 })).outcome, 'pc-held');
    assert.deepEqual(x.sounds, [], 'no sound while holding');
    assert.equal(await x.say('my Clips folder.', { startAt: 2501, endAt: 3500 }), null, 'too late: judged on its own');
    assert.equal(await x.say('my Clips folder.', { startAt: 3600, endAt: 4000 }), null, 'the held words are gone');
    assert.equal((await x.say('Computer, move the newest clip to', { startAt: 5000, endAt: 6000 })).outcome, 'pc-held');
    const r = await x.say('my Clips folder.', { startAt: 6000 + PC_JOIN_MS, endAt: 8000 });
    assert.equal(r.outcome, 'pc-confirm'); assert.equal(r.action, 'file.move');
    assert.equal(x.runs.length, 0);
});

test('a new lead-word stretch replaces a held one', async () => {
    const x = setupPc();
    await x.say('Computer, move the newest clip to', { endAt: 0 });
    assert.equal((await x.say('Computer, open Discord.', { startAt: 500 })).outcome, 'pc-done');
    assert.equal(x.runs.at(-1).action, 'app.open');
});

test('the lead word is a setting, and it must be the first word', async () => {
    const x = setupPc({ leadWord: 'Jarvis' });
    assert.equal((await x.say('Jarvis, open Discord.')).outcome, 'pc-done');
    assert.equal(await x.say('Computer, open Discord.'), null);
    assert.equal(await x.say('Hey Jarvis, open Discord.'), null, 'no word before it');
    const y = setupPc();
    assert.equal((await y.say('Um, computer, open Discord.')).outcome, 'pc-done', 'filler words do not count');
    assert.equal((await y.say('Computer,open Discord')).outcome, 'pc-done', 'no space after the comma');
    assert.equal((await y.say('COMPUTER OPEN DISCORD')).outcome, 'pc-done');
});

test('results keep window titles and file names out of everything but heard', async () => {
    const x = setupPc();
    const r = await x.say('Computer, minimise Chrome.');
    assert.equal(r.heard, 'Computer, minimise Chrome.');
    assert.deepEqual(Object.keys(r).sort(), ['action', 'heard', 'outcome', 'result', 'safety']);
    const ask = await x.say('Computer, move notes from Downloads to Clips.');
    assert.equal(ask.outcome, 'pc-confirm');
    assert.ok(!JSON.stringify({ ...ask, heard: null }).includes('notes'), 'the file name is only in heard');
    assert.ok(!JSON.stringify(x.pc.pending()).includes('notes'));
});

test('reset() forgets the confirm, the held words and the window', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    x.pc.reset();
    assert.equal(await x.say('Confirm.'), null);
    await x.say('Computer.');
    x.pc.reset();
    assert.equal(await x.say('Open Discord.'), null);
    await x.say('Computer, move the newest clip to');
    x.pc.reset();
    assert.equal(await x.say('my Clips folder.'), null);
    assert.equal(x.runs.length, 0);
});

// ── final review C1: "this window" is the window in front when the command was said ──

test('C1: "close this" then an alt-tab then "confirm" closes the window that was in front when it was said', async () => {
    let fg = 'w-discord';
    const x = setupPc({ foreground: () => fg });
    const ask = await x.say('Computer, close this.');
    assert.equal(ask.outcome, 'pc-confirm');
    assert.equal(ask.action, 'window.close');
    fg = 'w-spotify';                                    // the streamer alt-tabs to the game
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.equal(x.runs.length, 1);
    assert.deepEqual(x.runs[0].targets, { window: 'w-discord' }, 'the window in front when "close this" was said');
    assert.deepEqual(x.runArgs[0], [{ confirmed: true }]);
});

test('C1: a safe "minimise this" acts on the window in front when it was said, never the word foreground', async () => {
    let calls = 0;
    const x = setupPc({ foreground: () => { calls += 1; return 'w-spotify'; } });
    assert.equal((await x.say('Computer, minimise this.')).outcome, 'pc-done');
    assert.deepEqual(x.runs.at(-1).targets, { window: 'w-spotify' });
    assert.equal(calls, 1);
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.equal(calls, 1, 'not read for a named window');
});

test('C1: no foreground window (or it cannot be read) → refused, nothing runs', async () => {
    for (const foreground of [() => null, () => '', () => { throw new Error('no user32'); }]) {
        const x = setupPc({ foreground });
        const r = await x.say('Computer, close this window.');
        assert.equal(r.outcome, 'pc-refused');
        assert.equal(r.result, 'not_running');
        assert.equal(x.pc.pending(), null, 'nothing is held for confirm');
        assert.equal(await x.say('Confirm.'), null);
        assert.equal(x.runs.length, 0);
        assert.deepEqual(x.sounds, ['refused']);
    }
});

// ── final review I3: a stream phrase that starts with the lead word stays the stream command's ──

test('I3: "Computer lights on" and "Computer, red alert" (stream phrases) go to the stream path, not PC noise', async () => {
    const { isStreamWhole, normaliseCommand } = require('../src/main/voice-whisper');
    const stream = ['Computer lights on', 'Computer red alert', 'Pokeycheck'].map((text) => normaliseCommand({ text }));
    const seen = [];
    const x = setupPc({ isStreamWhole: (t) => { seen.push(t); return isStreamWhole(t, stream, { matchThreshold: 0.8 }); } });
    assert.equal(await x.say('Computer lights on.'), null);
    assert.equal(await x.say('Computer, red alert!'), null);
    assert.ok(seen.includes('Computer lights on.'), 'the whole transcript is compared');
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done', 'PC commands still work');
    assert.equal(await x.say('Computer, pokeycheck.'), null, 'a stream phrase after the lead word still goes to the stream path');
    assert.deepEqual(x.sounds, ['done']);
    assert.equal(x.runs.length, 1);
});

test('I3: chatter without the lead word is not compared with the stream phrases by the PC path', async () => {
    let asked = 0;
    const x = setupPc({ isStreamWhole: () => { asked += 1; return false; } });
    assert.equal(await x.say('Nice shot.'), null);
    assert.equal(asked, 0);
});

// ── final review I4: ruling R11 (amended): the lead word alone keeps a pending confirm ──

test('I4: "Computer, close Discord." "Computer." "Confirm." runs the close, confirmed', async () => {
    const x = setupPc();
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead', 'the lead word alone still opens the window');
    assert.equal(x.pc.pending().action, 'app.close', 'the confirm is still being asked');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.equal(x.runs.length, 1);
    assert.equal(x.runs[0].action, 'app.close');
    assert.deepEqual(x.runArgs[0], [{ confirmed: true }]);
    assert.deepEqual(x.sounds, ['confirm', 'done']);
});

test('I4: the lead word WITH a new command still replaces the pending confirm', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    await x.say('Computer.');
    assert.equal((await x.say('Computer, open Spotify.')).outcome, 'pc-done');
    assert.equal(x.pc.pending(), null);
    assert.equal(await x.say('Confirm.'), null, 'the close was dropped');
    assert.deepEqual(x.runs.map((r) => r.action), ['app.open']);
    // the same when the new command follows the lead word alone, inside its window
    const y = setupPc();
    await y.say('Computer, close Discord.');
    await y.say('Computer.');
    assert.equal((await y.say('Open Spotify.')).outcome, 'pc-done');
    assert.equal(y.pc.pending(), null);
    assert.equal(await y.say('Confirm.'), null);
    // chatter in the window keeps it
    const z = setupPc();
    await z.say('Computer, close Discord.');
    await z.say('Computer.');
    const n = await z.say('Nice one.');
    assert.ok(n === null || n.outcome === 'noise');
    assert.equal((await z.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(z.runs.map((r) => r.action), ['app.close']);
});

// ── Task 12b: paused while streaming (owner's decision 2026-12-10), unless voice.pc.whileLive ──

function setupLive({ live = true, whileLive } = {}) {
    const state = { live };
    const x = setupPc({ isLive: () => state.live });
    if (whileLive !== undefined) x.settings.pc.whileLive = whileLive;
    return { ...x, state };
}

test('live and not opted in: every stretch goes to the stream path, nothing runs, no sound', async () => {
    const x = setupLive({ live: true });
    assert.equal(x.pc.paused(), true);
    for (const t of ['Computer, minimise Chrome.', 'Computer.', 'minimise Chrome.', 'Computer, close Discord.', 'Confirm.', 'Cancel.']) assert.equal(await x.say(t), null, t);
    assert.equal(x.runs.length, 0); assert.deepEqual(x.sounds, []); assert.equal(x.pc.pending(), null);
    x.settings.pc.whileLive = false;
    assert.equal(await x.say('Computer, minimise Chrome.'), null, 'whileLive false is the same as unset');
    assert.equal(x.runs.length, 0);
});

test('a confirm asked before going live is not run by "Confirm." while live, nor after', async () => {
    const x = setupLive({ live: false });
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    x.state.live = true;
    assert.equal(x.pc.pending(), null, 'nothing is waiting while paused');
    assert.equal(await x.say('Confirm.'), null);
    assert.equal(await x.say('Computer, confirm.'), null);
    x.state.live = false;
    assert.equal(await x.say('Confirm.'), null, 'the old confirm was dropped');
    assert.equal(x.runs.length, 0); assert.deepEqual(x.sounds, ['confirm']);
});

test('the lead-word window and a held start are dropped when the stream starts', async () => {
    const x = setupLive({ live: false });
    assert.equal((await x.say('Computer.', { startAt: 0, endAt: 500 })).outcome, 'pc-lead');
    x.state.live = true;
    assert.equal(await x.say('minimise Chrome.', { startAt: 1000, endAt: 1500 }), null);
    x.state.live = false;
    assert.equal(await x.say('minimise Chrome.', { startAt: 2000, endAt: 2500 }), null, 'the window is gone');
    assert.equal((await x.say('Computer, move the newest clip to', { startAt: 3000, endAt: 3500 })).outcome, 'pc-held');
    x.state.live = true;
    assert.equal(await x.say('my Clips folder.', { startAt: 3600, endAt: 4000 }), null);
    x.state.live = false;
    assert.equal(await x.say('my Clips folder.', { startAt: 4100, endAt: 4500 }), null, 'the held start is gone');
    assert.equal(x.runs.length, 0); assert.deepEqual(x.sounds, []);
});

test('opted in (whileLive): runs as normal while live', async () => {
    const x = setupLive({ live: true, whileLive: true });
    assert.equal(x.pc.paused(), false);
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.equal(x.runs.length, 2);
});

test('not live: runs as normal; isLive is read on every stretch; no isLive given = never live', async () => {
    const x = setupLive({ live: false });
    assert.equal(x.pc.paused(), false);
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    x.state.live = true;
    assert.equal(await x.say('Computer, minimise Chrome.'), null);
    x.state.live = false;
    assert.equal((await x.say('Computer, minimise Chrome.')).outcome, 'pc-done');
    assert.equal(x.runs.length, 2);
    const y = setupPc();
    assert.equal(y.pc.paused(), false);
    assert.equal((await y.say('Computer, minimise Chrome.')).outcome, 'pc-done');
});

test('paused() is false while PC control is off; an isLive that throws counts as live', async () => {
    const off = setupLive({ live: true });
    off.settings.pc.enabled = false;
    assert.equal(off.pc.paused(), false, 'off is off, not paused');
    const x = setupPc({ isLive: () => { throw new Error('obs gone'); } });
    assert.equal(x.pc.paused(), true);
    assert.equal(await x.say('Computer, minimise Chrome.'), null);
    assert.equal(x.runs.length, 0);
});

// ── cleanup wave B ──

test('B1: a getSettings that throws forgets the pending confirm, the held start and the window', async () => {
    let boom = false;
    const runs = [];
    const settings = { pc: { enabled: true } };
    const pc = createPcVoice({
        getSettings: () => { if (boom) throw new Error('config busy'); return settings; },
        getLists: () => LISTS, parse, run: async (i) => { runs.push(i); return { ok: true }; }, now: () => 0,
    });
    assert.equal((await pc.consider({ text: 'Computer, close Discord.', startAt: 0, endAt: 0 })).outcome, 'pc-confirm');
    assert.equal((await pc.consider({ text: 'Computer, move the newest clip to', startAt: 0, endAt: 0 })).outcome, 'pc-held');
    boom = true;
    assert.equal(await pc.consider({ text: 'anything', startAt: 0, endAt: 0 }), null);
    boom = false;
    assert.equal(pc.pending(), null, 'the confirm is gone');
    assert.equal(await pc.consider({ text: 'Confirm.', startAt: 0, endAt: 0 }), null);
    assert.equal(runs.length, 0);
});

test('H13: paused() with a getSettings that throws counts as paused and forgets what was pending (as consider() does)', async () => {
    let boom = false;
    const runs = [];
    const settings = { pc: { enabled: true } };
    const pc = createPcVoice({
        getSettings: () => { if (boom) throw new Error('config busy'); return settings; },
        getLists: () => LISTS, parse, run: async (i) => { runs.push(i); return { ok: true }; }, now: () => 0,
    });
    assert.equal((await pc.consider({ text: 'Computer, close Discord.', startAt: 0, endAt: 0 })).outcome, 'pc-confirm');
    boom = true;
    assert.equal(pc.paused(), true, 'settings that cannot be read: paused (the prompt leaves the PC words out)');
    boom = false;
    assert.equal(pc.pending(), null, 'the confirm is gone');
    assert.equal(await pc.consider({ text: 'Confirm.', startAt: 0, endAt: 0 }), null);
    assert.equal(runs.length, 0);
    // the lead-word window and a held start too
    await pc.consider({ text: 'Computer.', startAt: 0, endAt: 0 });
    boom = true; pc.paused(); boom = false;
    assert.equal(await pc.consider({ text: 'minimise Chrome.', startAt: 100, endAt: 100 }), null, 'the lead window is gone');
    assert.equal((await pc.consider({ text: 'Computer, move the newest clip to', startAt: 200, endAt: 200 })).outcome, 'pc-held');
    boom = true; pc.paused(); boom = false;
    assert.equal(await pc.consider({ text: 'my Clips folder.', startAt: 300, endAt: 300 }), null, 'the held start is gone');
    assert.equal(runs.length, 0);
    // readable again and not live: not paused, and commands run as before
    assert.equal(pc.paused(), false);
    assert.equal((await pc.consider({ text: 'Computer, minimise Chrome.', startAt: 400, endAt: 400 })).outcome, 'pc-done');
});

test('H15: getLists may answer with a promise (main waits briefly for the first Start-menu scan); asked only on the PC path', async () => {
    let asked = 0;
    let release;
    const gate = new Promise((res) => { release = res; });
    const runs = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }),
        getLists: async () => { asked += 1; await gate; return LISTS; },
        parse, run: async (i) => { runs.push(i); return { ok: true }; }, now: () => 0,
    });
    assert.equal(await pc.consider({ text: 'Pokeycheck.', startAt: 0, endAt: 0 }), null);
    assert.equal(asked, 0, 'speech that is not for the PC never waits for the lists');
    const p = pc.consider({ text: 'Computer, minimise Chrome.', startAt: 0, endAt: 0 });
    await new Promise((r) => setImmediate(r));
    assert.equal(runs.length, 0, 'waits for the lists');
    release();
    assert.equal((await p).outcome, 'pc-done');
    assert.equal(runs[0].action, 'window.minimise');
});

test('B2: a stream that starts and ends in total silence still drops the confirm and the lead window', async () => {
    const x = setupLive({ live: false });
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    x.state.live = true;
    assert.equal(x.pc.paused(), true);          // anything that looks (the prompt, the help, an OBS state change) sees it
    x.state.live = false;                        // the stream ended inside the 6 s, no speech in between
    assert.equal(x.pc.pending(), null);
    assert.equal(await x.say('Confirm.'), null);
    assert.equal(x.runs.length, 0);
    await x.say('Computer.', { startAt: 0, endAt: 0 });
    x.state.live = true; x.pc.paused(); x.state.live = false;
    assert.equal(await x.say('Open Discord.', { startAt: 100, endAt: 100 }), null, 'the lead window is gone');
    // opted in: never paused, so nothing is dropped
    const y = setupLive({ live: false, whileLive: true });
    await y.say('Computer, close Discord.');
    y.state.live = true; y.pc.paused(); y.state.live = false;
    assert.equal((await y.say('Confirm.')).outcome, 'pc-done');
});

test('B4: cancel plays no sound; "Computer." alone keeps the confirm but does not extend its 6 s', async () => {
    const x = setupPc();
    await x.say('Computer, close Discord.');
    assert.equal((await x.say('No cancel.')).outcome, 'pc-cancelled');
    assert.deepEqual(x.sounds, ['confirm'], 'only the ask made a sound');
    await x.say('Computer, close Discord.');
    x.tick(4000);
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead');
    x.tick(2500);                                   // 6.5 s after the ask
    const late = await x.say('Confirm.');
    assert.ok(late === null || late.outcome === 'noise', 'the lead word did not renew the confirm');
    assert.equal(x.runs.length, 0);
});

test('B4: the lead-word window is still open 6000 ms after the end of "computer" and closed at 6001', async () => {
    const x = setupPc();
    await x.say('Computer.', { startAt: 0, endAt: 1000 });
    assert.equal((await x.say('Open Discord.', { startAt: 7000, endAt: 7500 })).outcome, 'pc-done', 'starts 6000 ms after the end');
    await x.say('Computer.', { startAt: 8000, endAt: 9000 });
    assert.equal(await x.say('Open Discord.', { startAt: 15001, endAt: 15500 }), null, '6001 ms after the end');
});

// ── batch H fix round 1 ──

/** A PC controller whose getLists waits until release() (main.js H15: the first Start-menu scan), with a hand clock. */
function setupSlowLists({ isStreamWhole } = {}) {
    let clock = 0;
    let gate = null;
    let release = () => {};
    const slow = () => { gate = new Promise((res) => { release = () => res(LISTS); }); };
    slow();
    const runs = [];
    const sounds = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }),
        getLists: () => gate || LISTS,
        parse, run: async (i, o) => { runs.push([i.action, !!o?.confirmed]); return { ok: true }; },
        onFeedback: (k) => sounds.push(k), now: () => clock,
        ...(isStreamWhole ? { isStreamWhole } : {}),
    });
    return {
        pc, runs, sounds,
        say: (text, at = clock) => pc.consider({ text, startAt: at, endAt: at }),
        tick: (ms) => { clock += ms; },
        release: async (ms) => { clock += ms; release(); gate = null; await tick(); },
        slow,
    };
}
const tick = () => new Promise((r) => setImmediate(r));

test('H fix 1: a confirm asked after a slow first scan gets its full 6 s from when it was asked', async () => {
    const x = setupSlowLists();
    const asked = x.say('Computer, close Discord.');
    await x.release(3500);                                  // the first scan took 3.5 s
    assert.equal((await asked).outcome, 'pc-confirm');
    x.tick(5000);                                            // 5 s after the confirm sound (8.5 s after speaking)
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done', 'still inside its 6 s');
    assert.deepEqual(x.runs, [['app.close', true]]);
    // and it still runs out 6 s after the ask
    const y = setupSlowLists();
    const p = y.say('Computer, close Discord.');
    await y.release(3500);
    await p;
    y.tick(6001);
    assert.equal(await y.say('Confirm.'), null);
    assert.deepEqual(y.runs, []);
});

test('H fix 1: "Confirm." said while the first scan is still running waits for it, then runs the close', async () => {
    const x = setupSlowLists();
    const asked = x.say('Computer, close Discord.');
    await tick();
    x.tick(1000);
    const confirmed = x.say('Confirm.');                     // said during the wait
    await x.release(1500);
    assert.equal((await asked).outcome, 'pc-confirm');
    assert.equal((await confirmed).outcome, 'pc-done');
    assert.deepEqual(x.runs, [['app.close', true]]);
    assert.deepEqual(x.sounds, ['confirm', 'done']);
});

test('H fix 1: the rest of a held start said during (or just after) a slow first scan still joins it', async () => {
    const x = setupSlowLists();
    const held = x.say('Computer, move the newest clip to');
    await tick();
    x.tick(800);
    const rest = x.say('my Clips folder.');                  // during the wait
    await x.release(2700);
    assert.equal((await held).outcome, 'pc-held');
    assert.equal((await rest).outcome, 'pc-confirm');
    // just after a long wait: the join window counts from when the start was held
    const y = setupSlowLists();
    const h = y.say('Computer, move the newest clip to');
    await y.release(4000);
    assert.equal((await h).outcome, 'pc-held');
    y.tick(1000);
    assert.equal((await y.say('my Clips folder.')).outcome, 'pc-confirm');
});

test('H fix 1: stream speech never waits for the first scan', async () => {
    const x = setupSlowLists();
    const asked = x.say('Computer, close Discord.');
    await tick();
    x.tick(3000);
    assert.equal(await Promise.race([x.say('Pokeycheck.'), new Promise((r) => setTimeout(() => r('waited'), 100))]), null, 'answered at once');
    await x.release(0);
    await asked;
});

test('H fix 6: paused() logs an unreadable settings warning once per streak, not on every call', () => {
    let boom = true;
    const warns = [];
    const pc = createPcVoice({
        getSettings: () => { if (boom) throw new Error('config busy'); return { pc: { enabled: true } }; },
        getLists: () => LISTS, parse, run: async () => ({ ok: true }), now: () => 0,
        logger: { warn: (m) => warns.push(m), info() {} },
    });
    for (let i = 0; i < 5; i++) assert.equal(pc.paused(), true);
    assert.equal(warns.length, 1);
    boom = false;
    assert.equal(pc.paused(), false);
    boom = true;
    pc.paused(); pc.paused();
    assert.equal(warns.length, 2, 'a new streak is logged again');
});

test('H fix 1: during a slow first scan "this window" is the one in front when it was said; switched off meanwhile: nothing runs', async () => {
    let front = 'w-discord';
    let release;
    let enabled = true;
    const runs = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled } }),
        getLists: () => new Promise((res) => { release = () => res(LISTS); }),
        parse, run: async (i) => { runs.push(i); return { ok: true }; }, foreground: () => front, now: () => 0,
    });
    const p = pc.consider({ text: 'Computer, minimise this window.', startAt: 0, endAt: 0 });
    await tick();
    front = 'w-spotify';                                     // alt-tab while the scan runs
    release();
    assert.equal((await p).outcome, 'pc-done');
    assert.equal(runs[0].targets.window, 'w-discord');
    const q = pc.consider({ text: 'Computer, minimise Chrome.', startAt: 0, endAt: 0 });
    await tick();
    enabled = false;
    release();
    assert.equal(await q, null);
    assert.equal(runs.length, 1);
});

// ── batch H fix round 2 ──
const STREAM = new Set(['computer lights on', 'lights on', 'pokeycheck']);
const streamWhole = (t) => STREAM.has(require('../src/main/voice-match').normalise(t));
const quick = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('waited'), 100))]);

test('H fix round 2: "Computer, <stream phrase>" said during the first-scan wait goes to the stream path at once', async () => {
    const x = setupSlowLists({ isStreamWhole: streamWhole });
    const asked = x.say('Computer, close Discord.');
    await tick();
    x.tick(500);
    assert.equal(await quick(x.say('Computer, lights on.')), null, 'not held back by the PC judgement');
    await x.release(2000);
    assert.equal((await asked).outcome, 'pc-confirm', 'the PC judgement is untouched');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
});

test('H fix round 2: a stream phrase said within 1.5 s of a held start (still being judged) goes to the stream path at once', async () => {
    const x = setupSlowLists({ isStreamWhole: streamWhole });
    const held = x.say('Computer, move the newest clip to');
    await tick();
    x.tick(500);
    assert.equal(await quick(x.say('Pokeycheck.')), null);
    await x.release(1000);
    assert.equal((await held).outcome, 'pc-held');
    assert.equal((await x.say('my Clips folder.')).outcome, 'pc-confirm', 'the held start is still there for its rest');
});

test('H fix round 2: R11, "Computer." alone said during the wait keeps the confirm decided by it', async () => {
    const x = setupSlowLists();
    const asked = x.say('Computer, close Discord.');
    await tick();
    x.tick(500);
    const lead = x.say('Computer.');
    await x.release(1000);
    assert.equal((await asked).outcome, 'pc-confirm');
    assert.equal((await lead).outcome, 'pc-lead');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs, [['app.close', true]]);
});

test('J fix round 2 (H leftover): a turned-off or cooling-down stream phrase said with the lead word during the first-scan wait waits, then takes the PC path', async () => {
    const { isStreamWhole, normaliseCommand } = require('../src/main/voice-whisper');
    const stream = [normaliseCommand({ text: 'Computer, minimise Chrome', automationId: 5 })];
    for (const [why, opts] of [['turned off', { isEnabled: () => false }], ['cooling down', { coolingDown: () => true }]]) {
        const x = setupSlowLists({ isStreamWhole: (t) => isStreamWhole(t, stream, { matchThreshold: 0.8 }, opts) });
        assert.equal(isStreamWhole('Computer, minimise Chrome.', stream, { matchThreshold: 0.8 }), true, 'a stream phrase when it would fire');
        const asked = x.say('Computer, close Discord.');
        await tick();
        x.tick(500);
        const said = x.say('Computer, minimise Chrome.');
        assert.equal(await quick(said), 'waited', `${why}: not the stream's, so it waits for the PC judgement before it`);
        await x.release(1000);
        assert.equal((await asked).outcome, 'pc-confirm');
        assert.equal((await said).outcome, 'pc-done', `${why}: the PC path`);
        assert.deepEqual(x.runs, [['window.minimise', false]]);
    }
});

test('H fix round 2: "could not tell whether Studio is live" is logged once per streak', () => {
    let boom = true;
    const warns = [];
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }), isLive: () => { if (boom) throw new Error('obs gone'); return false; },
        getLists: () => LISTS, parse, run: async () => ({ ok: true }), now: () => 0, logger: { warn: (m) => warns.push(m), info() {} },
    });
    for (let i = 0; i < 4; i++) assert.equal(pc.paused(), true);
    assert.equal(warns.filter((m) => /could not tell whether Studio is live/.test(m)).length, 1);
    boom = false;
    assert.equal(pc.paused(), false);
    boom = true;
    pc.paused(); pc.paused();
    assert.equal(warns.filter((m) => /could not tell whether Studio is live/.test(m)).length, 2);
});

// ── final fix wave ──
/** setupSlowLists with the final-fix dependencies (streamFires, isListening) and the call counts. */
function setupFinal({ isStreamWhole, streamFires, listening = () => true, onSound = () => {}, peekLists = null } = {}) {
    let clock = 0;
    let release = () => {};
    let gate = new Promise((res) => { release = () => res(LISTS); });
    const runs = [];
    const sounds = [];
    const asked = { fires: [] };
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }),
        getLists: () => gate || LISTS,
        parse, run: async (i, o) => { runs.push([i.action, !!o?.confirmed]); return { ok: true }; },
        onFeedback: (k) => { sounds.push(k); onSound(k); }, now: () => clock,
        isListening: () => listening(),
        ...(peekLists ? { peekLists } : {}),
        ...(isStreamWhole ? { isStreamWhole } : {}),
        ...(streamFires ? { streamFires: (t) => { asked.fires.push(t); return streamFires(t); } } : {}),
    });
    return {
        pc, runs, sounds, asked,
        say: (text, at = clock) => pc.consider({ text, startAt: at, endAt: at }),
        tick: (ms) => { clock += ms; },
        release: async (ms) => { clock += ms; release(); gate = null; await tick(); },
    };
}

test('final fix 1: a lead-word command waiting for the first scan never runs after voice commands or the microphone went off', async () => {
    for (const what of ['the command itself', '"confirm" said during the wait']) {
        let on = true;
        // "confirm" case: the mic goes off the moment the close is asked (the confirm sound), before "Confirm." is decided
        const x = setupFinal({ listening: () => on, onSound: (k) => { if (what !== 'the command itself' && k === 'confirm') on = false; } });
        if (what === 'the command itself') {
            const p = x.say('Computer, minimise Chrome.');
            await tick();
            on = false;                                     // the mic (or voice commands) turned off while it waits
            await x.release(1000);
            assert.equal(await p, null, what);
        } else {
            const p = x.say('Computer, close Discord.');
            await tick();
            x.tick(500);
            const c = x.say('Confirm.');
            await x.release(1000);
            assert.equal((await p).outcome, 'pc-confirm');
            assert.equal(await c, null, `${what}: the confirm waited, then PC control could no longer hear`);
            on = true;
            assert.equal(await x.say('Confirm.'), null, 'and the confirm that was asked is gone');
        }
        assert.deepEqual(x.runs, [], what);
    }
    // not listening from the start: nothing, and a throw counts as not listening
    const y = setupFinal({ listening: () => false });
    assert.equal(await y.say('Computer, minimise Chrome.'), null);
    const z = setupFinal({ listening: () => { throw new Error('x'); } });
    assert.equal(await z.say('Computer, minimise Chrome.'), null);
    assert.deepEqual([...y.runs, ...z.runs], []);
});

test('final fix 4: stream speech that would fire ("ok red alert now") said just after a PC command waiting for the first scan does not wait', async () => {
    const fires = (t) => /red alert/i.test(t);
    // the lists as they are before the scan: "close Discord" is a whole command, it cannot leave a held start
    const x = setupFinal({ streamFires: fires, peekLists: () => LISTS });
    const p = x.say('Computer, close Discord.');
    await tick();
    x.tick(500);                                            // within PC_JOIN_MS of the stretch being judged
    assert.equal(await quick(x.say('Ok red alert now.')), null, 'the stream path, at once');
    assert.deepEqual(x.asked.fires, ['Ok red alert now.']);
    // other speech in that window still waits for the judgement (it may be the rest of a held start)
    const other = x.say('my Clips folder.');
    assert.equal(await quick(other), 'waited');
    // a lead-word stretch is never given away by a contained match (the tie rule stays "whole phrase"), nor "confirm"
    const lead = x.say('Computer, red alert the window.');
    const conf = x.say('Confirm.');
    assert.equal(await quick(lead), 'waited');
    assert.deepEqual(x.asked.fires, ['Ok red alert now.', 'my Clips folder.'], 'asked only for speech without the lead word, not the confirm words');
    await x.release(1000);
    assert.equal((await p).outcome, 'pc-confirm');
    await other; await lead; await conf;
    // a throwing streamFires counts as no: the speech waits as before
    const y = setupFinal({ streamFires: () => { throw new Error('x'); }, peekLists: () => LISTS });
    const q = y.say('Computer, close Discord.');
    await tick();
    assert.equal(await quick(y.say('Ok red alert now.')), 'waited');
    await y.release(10);
    await q;
});

test('final fix 5: an isStreamWhole that throws is "not a stream phrase": the PC command runs, never a refusal', async () => {
    const x = setupPc({ isStreamWhole: () => { throw new Error('matcher broke'); } });
    const r = await x.say('Computer, minimise Chrome.');
    assert.equal(r.outcome, 'pc-done');
    assert.deepEqual(x.sounds, ['done']);
});

test('final fix: production-shaped: getLists always asynchronous (as main.js wires it): confirm, cancel and "this window" end to end', async () => {
    let clock = 0;
    const runs = [];
    const sounds = [];
    let front = 'w-discord';
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true, leadWord: 'computer' } }),
        // main.js: async () => { await pcAppsWait(); return pcLists.lists(); } with the first scan already done
        getLists: async () => { await Promise.resolve(); return LISTS; },
        parse,
        run: async (i, o) => { runs.push([i.action, i.targets?.window ?? i.targets?.app ?? null, !!o?.confirmed]); return { ok: true }; },
        isStreamWhole: () => false, streamFires: () => false, isListening: () => true,
        onFeedback: (k) => sounds.push(k), foreground: () => front, now: () => clock,
    });
    const say = (text) => pc.consider({ text, startAt: clock, endAt: clock });
    assert.equal((await say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.deepEqual(pc.pending() && pc.pending().action, 'app.close');
    clock += 3000;
    assert.equal((await say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(runs, [['app.close', 'a-discord', true]]);
    // cancel
    assert.equal((await say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal((await say('Cancel.')).outcome, 'pc-cancelled');
    clock += 1000;
    assert.equal(await say('Confirm.'), null, 'nothing left to confirm');
    // "this window" is the one in front when it was said, even after an alt-tab before "confirm"
    assert.equal((await say('Computer, close this window.')).outcome, 'pc-confirm');
    front = 'w-chrome-top';
    assert.equal((await say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(runs.at(-1), ['window.close', 'w-discord', true]);
    // the confirm runs out 6 s after it was asked
    assert.equal((await say('Computer, close Discord.')).outcome, 'pc-confirm');
    clock += 6001;
    assert.equal(await say('Confirm.'), null);
    assert.equal(runs.length, 2);
    assert.deepEqual(sounds, ['confirm', 'done', 'confirm', 'confirm', 'done', 'confirm']);
});

test('follow-up: onClaim is called once PC control has decided to run an action, before run() starts (safe and confirmed); never otherwise', async () => {
    const events = [];
    let finish = null;
    const pc = createPcVoice({
        getSettings: () => ({ pc: { enabled: true } }),
        getLists: async () => LISTS,
        parse,
        // the action takes "10 s": it ends only when the test says so
        run: (i) => { events.push(`run ${i.action}`); return new Promise((res) => { finish = () => res({ ok: true }); }); },
        onFeedback: (k) => events.push(`sound ${k}`), now: () => 0,
    });
    const say = (text) => pc.consider({ text, startAt: 0, endAt: 0, onClaim: () => events.push(`claim ${text}`) });
    let settled = false;
    const p = say('Computer, minimise Chrome.').then((r) => { settled = true; return r; });
    for (let i = 0; i < 20 && !finish; i++) await tick();
    assert.deepEqual(events, ['claim Computer, minimise Chrome.', 'run window.minimise'], 'claimed first, then the action starts');
    assert.equal(settled, false, 'consider() itself waits for the action');
    finish();
    assert.equal((await p).outcome, 'pc-done');
    // a confirm-class command: asking is no claim; "confirm" claims before the close runs
    events.length = 0; finish = null;
    assert.equal((await say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.deepEqual(events, ['sound confirm']);
    const c = say('Confirm.');
    for (let i = 0; i < 20 && !finish; i++) await tick();
    assert.deepEqual(events, ['sound confirm', 'claim Confirm.', 'run app.close']);
    finish();
    assert.equal((await c).outcome, 'pc-done');
    // noise, a held start, null: no claim
    events.length = 0;
    await say('Computer, banana.');
    await say('Computer, move the newest clip to');
    await say('Pokeycheck.');
    assert.ok(!events.some((e) => e.startsWith('claim')), JSON.stringify(events));
    // a throwing onClaim never stops the action
    finish = null;
    const q = pc.consider({ text: 'Computer, minimise Chrome.', startAt: 0, endAt: 0, onClaim: () => { throw new Error('x'); } });
    for (let i = 0; i < 20 && !finish; i++) await tick();
    finish();
    assert.equal((await q).outcome, 'pc-done');
});

test('last notes (1): during the first-scan wait, the rest of a held start ("... the red alert folder") is never given to the stream by a contained match', async () => {
    const fires = (t) => /red alert/i.test(t);
    const run = async (scan) => {
        const x = setupFinal({ streamFires: fires, peekLists: () => LISTS });
        if (!scan) await x.release(0);                       // no scan pending: the behaviour to keep
        const start = x.say('Computer, move the newest clip to');
        await tick();
        x.tick(800);
        const rest = x.say('the red alert folder.');
        if (scan) {
            assert.equal(await quick(rest), 'waited', 'it may be the rest of the start being judged: it waits');
            await x.release(1000);
        }
        return { start: (await start).outcome, rest: (await rest)?.outcome ?? null, asked: x.asked.fires.length, runs: x.runs };
    };
    const without = await run(false);
    const during = await run(true);
    assert.equal(without.start, 'pc-held');
    assert.notEqual(without.rest, null, 'joined to the start and judged by PC control (not the stream path)');
    assert.deepEqual({ ...during, asked: 0 }, { ...without, asked: 0 }, 'the same outcome as without a scan');
    assert.equal(during.asked, 0, 'streamFires never asked for it');
    // peekLists unknown (null or a throw): it may hold, so it waits too
    for (const peek of [() => null, () => { throw new Error('x'); }]) {
        const y = setupFinal({ streamFires: fires, peekLists: peek });
        const p = y.say('Computer, close Discord.');
        await tick();
        assert.equal(await quick(y.say('Ok red alert now.')), 'waited');
        assert.equal(y.asked.fires.length, 0);
        await y.release(10);
        await p;
    }
});

test('last notes (1): the lead-word window opened during the first-scan wait: a stretch inside it is judged by PC control as without a wait', async () => {
    const fires = (t) => /red alert/i.test(t);
    const run = async (scan) => {
        const x = setupFinal({ streamFires: fires, peekLists: () => LISTS });
        if (!scan) await x.release(0);
        const first = x.say('Computer, close Discord.');
        await tick();
        x.tick(300);
        const lead = x.say('Computer.');                     // said during the wait: it waits, then opens the window
        if (scan) await x.release(1000);
        const a = (await first).outcome;
        const b = (await lead).outcome;
        x.tick(2000);                                        // inside the lead-word window, outside PC_JOIN_MS
        const c = await x.say('Ok red alert now.');
        return { a, b, c: c?.outcome ?? null, asked: x.asked.fires.length };
    };
    const without = await run(false);
    const during = await run(true);
    assert.deepEqual(without.b, 'pc-lead');
    assert.notEqual(without.c, null, 'inside the lead-word window: judged by PC control');
    assert.deepEqual(during, without, 'the same as without a scan; streamFires not asked');
    assert.equal(during.asked, 0);
});

// ── cleanup K1: ruling R43, the tie rule after the lead word when the rest starts a PC command ──

/** The real tie rule (voice-whisper isStreamWhole, threshold 0.8) over these stream phrases, with pc-voice's minScore. */
function realStream(phrases, seen = []) {
    const { isStreamWhole, normaliseCommand } = require('../src/main/voice-whisper');
    const cmds = phrases.map((text) => normaliseCommand({ text }));
    return (t, o) => { seen.push([t, o?.minScore ?? null]); return isStreamWhole(t, cmds, { matchThreshold: 0.8 }, { minScore: o?.minScore }); };
}

test('K1 (R43): "computer, turn the volume down" with the stream phrase "Turn the game down" turns the PC volume down', async () => {
    const { isStreamWhole, normaliseCommand } = require('../src/main/voice-whisper');
    assert.equal(isStreamWhole('turn the volume down', [normaliseCommand({ text: 'Turn the game down' })], { matchThreshold: 0.8 }), true,
        'the live-test case: a loose whole-phrase match at the normal threshold');
    const x = setupPc({ isStreamWhole: realStream(['Turn the game down']) });
    const r = await x.say('Computer, turn the volume down.');
    assert.equal(r?.outcome, 'pc-done');
    assert.equal(x.runs.at(-1).action, 'volume.masterDown');
    // the same said inside the lead-word window ("Computer." then the command: live test row 126)
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead');
    x.tick(1000);
    assert.equal((await x.say('Turn the volume down.')).outcome, 'pc-done');
    assert.equal(x.runs.length, 2);
});

test('K1 (R43): a misheard "computer, switch to notat" is refused by PC control, never given to "Switch to GTA"', async () => {
    const x = setupPc({ isStreamWhole: realStream(['Switch to GTA']) });
    const r = await x.say('Computer, Switch to Notat.');
    assert.notEqual(r, null, 'not handed to the stream path');
    assert.equal(r.outcome, 'pc-refused');
    assert.equal(r.result, 'no-match');
    assert.deepEqual(x.sounds, ['refused']);
    assert.equal(x.runs.length, 0);
});

test('K1 (R43): a near-exact stream phrase after the lead word still goes to the stream path, also when it starts a PC command', async () => {
    const x = setupPc({ isStreamWhole: realStream(['Mute my microphone', 'Computer lights on', 'Computer turn the music down']) });
    assert.equal(await x.say('Computer, mute my microphone.'), null, '"mute" starts a PC command, but the phrase is exact');
    assert.equal(await x.say('Computer lights on.'), null, 'a stream phrase that itself starts with the lead word');
    assert.equal(await x.say('Computer, turn the music down.'), null, 'one whose rest starts a PC command, said exactly');
    assert.equal(x.runs.length, 0);
    assert.deepEqual(x.sounds, []);
});

test('K1 (R43): a rest that starts no PC command keeps the normal threshold ("computer, party mode")', async () => {
    const seen = [];
    const x = setupPc({ isStreamWhole: realStream(['Party mode'], seen) });
    assert.equal(await x.say('Computer, party mode.'), null);
    assert.equal(await x.say('Computer, party mood.'), null, 'a loose match (under 0.95) still is the stream phrase');
    assert.ok(seen.length > 0 && seen.every(([, min]) => min === null), JSON.stringify(seen));
    assert.equal(x.runs.length, 0);
});

test('K1 (R43): the boundary: a stream match of exactly PC_LEAD_STREAM_MIN takes the stretch, just under it does not', async () => {
    for (const [score, stream] of [[0.95, true], [0.949, false], [0.94, false], [1, true]]) {
        const asked = [];
        const x = setupPc({ isStreamWhole: (t, o) => { asked.push(o?.minScore ?? null); return score >= (o?.minScore ?? 0.8); } });
        const r = await x.say('Computer, minimise Chrome.');
        if (stream) assert.equal(r, null, `score ${score}: the stream's`);
        else assert.equal(r?.outcome, 'pc-done', `score ${score}: the PC's`);
        assert.ok(asked.length > 0 && asked.every((m) => m === PC_LEAD_STREAM_MIN), JSON.stringify(asked));
    }
});

test('K1 (R43): the joined rest of a held start uses the strict rule too (it continues a lead-word command)', async () => {
    const x = setupPc({ isStreamWhole: (t, o) => (o?.minScore ? false : /clips/i.test(t)) });
    assert.equal((await x.say('Computer, move the newest clip to', { endAt: 0 })).outcome, 'pc-held');
    assert.equal((await x.say('my Clips folder.', { startAt: 1000 })).outcome, 'pc-confirm', 'a loose stream match never takes it');
});

test('K1 (R43): during the first-scan wait, a lead-word stretch whose rest starts a PC command is not handed to the stream on a loose match', async () => {
    const stream = realStream(['Turn the game down', 'Mute my microphone', 'Computer turn the music down']);
    const x = setupSlowLists({ isStreamWhole: stream });
    const first = x.say('Computer, close Discord.');
    await tick();
    x.tick(500);
    const loose = x.say('Computer, turn the volume down.');
    assert.equal(await quick(loose), 'waited', 'a loose match: it waits for the PC judgement before it');
    assert.equal(await quick(x.say('Computer, turn the music down.')), null, 'a near-exact whole phrase goes to the stream path at once');
    assert.equal(await quick(x.say('Computer, mute my microphone.')), null, 'R46: a near-exact phrase after the lead word goes at once too');
    await x.release(1000);
    assert.equal((await first).outcome, 'pc-confirm');
    assert.equal((await loose).outcome, 'pc-done', 'then PC control runs it');
    assert.deepEqual(x.runs, [['volume.masterDown', false]]);
});

// ── cleanup K2: ruling R44 through the controller ──

test('K2 (R44): "Computer, close the studio test window." asks first (confirm-class), then closes that folder window; two such windows: refused', async () => {
    const folder = (id, z) => ({ id, title: 'studio test - File Explorer', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z });
    const x = setupPc({ lists: { ...LISTS, windows: [...LISTS.windows, folder('w-studio-test', 4)] } });
    const r = await x.say('Computer, close the studio test window.');
    assert.equal(r.outcome, 'pc-confirm');
    assert.equal(r.safety, 'confirm');
    assert.equal(x.runs.length, 0, 'nothing closed before "confirm"');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs.at(-1), { action: 'window.close', safety: 'confirm', targets: { window: 'w-studio-test' } });
    assert.deepEqual(x.runArgs.at(-1), [{ confirmed: true }]);
    const y = setupPc({ lists: { ...LISTS, windows: [...LISTS.windows, folder('w-a', 4), folder('w-b', 5)] } });
    const amb = await y.say('Computer, close the studio test window.');
    assert.equal(amb.outcome, 'pc-refused');
    assert.equal(amb.result, 'ambiguous');
    assert.ok(!JSON.stringify(amb).includes('explorer.exe'), 'the result carries no window or program names');
    assert.equal(y.runs.length, 0);
});

// ── cleanup K fix round 1: ruling R46, a lead-word stretch that goes to the stream touches no PC state ──

test('R46: "Computer, <stream phrase>" (the rest is the phrase) keeps a pending confirm, a held start and the lead-word window', async () => {
    const x = setupPc({ isStreamWhole: realStream(['Mute my microphone', 'Red alert']) });
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal(await x.say('Computer, mute my microphone.'), null, 'near-exact rest that starts a PC command: the stream path');
    assert.equal(await x.say('Computer, red alert.'), null, 'a rest that starts no PC command: the normal threshold');
    assert.equal(x.pc.pending()?.action, 'app.close', 'the confirm is still being asked');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs, [{ action: 'app.close', safety: 'confirm', targets: { app: 'a-discord' } }]);
    assert.deepEqual(x.runArgs, [[{ confirmed: true }]]);
    // a held start survives it
    assert.equal((await x.say('Computer, move the newest clip to', { endAt: 0 })).outcome, 'pc-held');
    assert.equal(await x.say('Computer, red alert.', { startAt: 200, endAt: 300 }), null);
    assert.equal((await x.say('my Clips folder.', { startAt: 600 })).outcome, 'pc-confirm', 'joined to the start held before');
    assert.equal((await x.say('Cancel.')).outcome, 'pc-cancelled');
    // the lead-word window survives it too
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead');
    assert.equal(await x.say('Computer, red alert.'), null);
    x.tick(1000);
    assert.equal((await x.say('Open Discord.')).outcome, 'pc-done', 'still inside the window opened before');
});

test('R46: during the first-scan wait, "Computer, <stream phrase>" goes to the stream at once and the confirm decided by the wait survives', async () => {
    const x = setupSlowLists({ isStreamWhole: realStream(['Mute my microphone', 'Red alert']) });
    const asked = x.say('Computer, close Discord.');
    await tick();
    x.tick(500);
    assert.equal(await quick(x.say('Computer, red alert.')), null, 'rest-only match at the normal threshold: no wait');
    assert.equal(await quick(x.say('Computer, mute my microphone.')), null);
    await x.release(1000);
    assert.equal((await asked).outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs, [['app.close', true]]);
});

test('K fix round 1 (minor 1): when the judgement being made only MAY hold, a loose stream phrase without the lead word is not held back', async () => {
    // 'Party mood' is a loose (0.8-0.95) match of 'Party mode'
    const x = setupSlowLists({ isStreamWhole: realStream(['Party mode']) });
    const start = x.say('Computer, move the newest clip to');       // may hold (peekLists unknown)
    await tick();
    x.tick(500);
    assert.equal(await quick(x.say('Party mood.')), null, 'checked at the normal threshold before the wait');
    await x.release(1000);
    assert.equal((await start).outcome, 'pc-held');
    // once a start is actually held, its rest uses the strict rule (as without a wait)
    const y = setupPc({ isStreamWhole: realStream(['Party mode']) });
    assert.equal((await y.say('Computer, move the newest clip to', { endAt: 0 })).outcome, 'pc-held');
    assert.notEqual(await y.say('Party mood.', { startAt: 500 }), null, 'joined to the held start: not the stream\'s on a loose match');
});

// -- cleanup K4: ruling R47, "Computer closed ..." is "Computer, close ..." --

test('K4 (R47): "Computer closed the studio test window." asks first (window.close), then the confirm runs it', async () => {
    const folder = { id: 'w-studio-test', title: 'studio test - File Explorer', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 4 };
    const x = setupPc({ lists: { ...LISTS, windows: [...LISTS.windows, folder] } });
    const r = await x.say('Computer closed the studio test window.');
    assert.equal(r.outcome, 'pc-confirm');
    assert.equal(r.safety, 'confirm');
    assert.equal(x.runs.length, 0, 'nothing closed before "confirm"');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs.at(-1), { action: 'window.close', safety: 'confirm', targets: { window: 'w-studio-test' } });
    assert.deepEqual(x.runArgs.at(-1), [{ confirmed: true }]);
});

test('K4 (R47): only the first word after the lead word; "closed" without the lead word, or later, is unchanged', async () => {
    const folder = { id: 'w-studio-test', title: 'studio test - File Explorer', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 4 };
    const x = setupPc({ lists: { ...LISTS, windows: [...LISTS.windows, folder] } });
    assert.equal(await x.say('Closed the studio test window.'), null, 'no lead word: not PC speech');
    const r = await x.say('Computer, the door closed.');
    assert.equal(r?.outcome, 'noise', 'closed is not the first word: no close');
    assert.equal(x.runs.length, 0);
});

test('K4 fix round 1: the stream side compares the words as heard: "Computer, closed captions on." fires the stream phrase "Closed captions on"', async () => {
    const x = setupPc({ isStreamWhole: realStream(['Closed captions on']) });
    assert.equal(await x.say('Computer, closed captions on.'), null, 'raw "closed captions on" scores 1.0: the stream path');
    assert.equal(x.runs.length, 0);
});

test('K4 fix round 1: a loose "closed ..." stream phrase is still held to 0.95 (strict, as for "close ...")', async () => {
    const x = setupPc({ isStreamWhole: realStream(['Closed captions off']) });
    const r = await x.say('Computer, closed captions on.');
    assert.notEqual(r, null, 'not taken by the stream path');
    assert.equal(x.runs.length, 0);
});

test('K4 fix round 1: the lead-word window reads a first-word "closed" as "close" too (PC side); the stream side stays raw', async () => {
    const folder = { id: 'w-studio-test', title: 'studio test - File Explorer', process: 'explorer.exe', words: ['explorer'], folderWords: ['studio test'], z: 4 };
    const x = setupPc({ lists: { ...LISTS, windows: [...LISTS.windows, folder] } });
    assert.equal((await x.say('Computer.')).outcome, 'pc-lead');
    const r = await x.say('Closed the studio test window.');
    assert.equal(r.outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runs.at(-1), { action: 'window.close', safety: 'confirm', targets: { window: 'w-studio-test' } });
    const y = setupPc({ isStreamWhole: realStream(['Closed captions on']) });
    assert.equal((await y.say('Computer.')).outcome, 'pc-lead');
    assert.equal(await y.say('Closed captions on.'), null, 'in the window, the stream phrase still fires on the raw words');
});

test('2.14: a close the runner would refuse as protected is refused before "confirm" is asked; others are asked as before', async () => {
    const asked = [];
    const x = setupPc({ precheck: (intent) => { asked.push(intent); return intent.targets?.app === 'a-discord' ? { ok: false, code: 'protected', error: 'Studio never closes that program' } : null; } });
    const r = await x.say('Computer, close Discord.');
    assert.deepEqual(r, { outcome: 'pc-refused', heard: 'Computer, close Discord.', action: 'app.close', safety: 'confirm', result: 'protected', error: 'Studio never closes that program' });
    assert.equal(x.pc.pending(), null, 'nothing held for "confirm"');
    assert.deepEqual(x.sounds, ['refused'], 'the refused sound, never the confirm one');
    assert.equal(await x.say('Confirm.'), null, '"confirm" then is ordinary speech');
    assert.equal(x.runs.length, 0, 'nothing ran');
    assert.equal(asked.length, 1);
    // a close the precheck does not refuse is asked for as before, and runs after "confirm"
    assert.equal((await x.say('Computer, close Spotify.')).outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
    assert.deepEqual(x.runArgs.at(-1), [{ confirmed: true }]);
    // safe actions are never prechecked
    await x.say('Computer, minimise Chrome.');
    assert.equal(asked.length, 2);
});

test('2.14: a precheck that throws asks for "confirm" as before (the run decides)', async () => {
    const x = setupPc({ precheck: () => { throw new Error('boom'); } });
    assert.equal((await x.say('Computer, close Discord.')).outcome, 'pc-confirm');
    assert.equal((await x.say('Confirm.')).outcome, 'pc-done');
});

test("final fix 5: a browser command's step and opened address go into its pc-done line; nothing else from the run", async () => {
    const x = setupPc({ run: (intent) => (intent.action === 'web.go'
        ? { ok: true, step: 3, url: 'https://certifriedmultitool.com', words: 'certified multi tool', title: 'Some window' }
        : { ok: true, moved: 2, via: 'vm' }) });
    const r = await x.say('Computer, go to certified multi tool.');
    assert.equal(r.outcome, 'pc-done');
    assert.equal(r.step, 3);
    assert.equal(r.url, 'https://certifriedmultitool.com');
    assert.equal(r.words, undefined);
    assert.equal(r.title, undefined);
    const other = await x.say('Computer, minimise Chrome.');
    assert.equal(other.outcome, 'pc-done');
    for (const k of ['step', 'url', 'moved', 'via']) assert.equal(other[k], undefined, k);
    // only a whole-number step and a string url are carried
    const odd = setupPc({ run: () => ({ ok: true, step: '3', url: 42 }) });
    const o = await odd.say('Computer, go to certified multi tool.');
    assert.equal(o.step, undefined);
    assert.equal(o.url, undefined);
});

