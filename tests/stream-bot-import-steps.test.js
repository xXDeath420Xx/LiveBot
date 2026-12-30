import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { validateActions, mapSteps, countSteps } from '../core/stream-bot/actions.js';
import { convertSubActions } from '../core/stream-bot/import/streamerbot.js';
import { SB_STEPS, sbKeys, splitPath } from '../core/stream-bot/import/streamerbot-steps.js';
import { SB_SUBACTION_NAMES, sbStepLabel } from '../core/stream-bot/import/streamerbot-types.js';

/*
 * Import, SBOT-9: the Streamer.bot sub-actions that have a step of the same kind (core/stream-bot/import/streamerbot-steps.js), checked
 * against the real step definitions. The sub-actions below have the fields real import strings have; every name in them is made up.
 * Triggers and Firebot: tests/stream-bot-import-links.test.js. No database, no network.
 */
const code = (name) => Number(Object.keys(SB_SUBACTION_NAMES).find((k) => SB_SUBACTION_NAMES[k] === name));
const sub = (name, fields = {}) => ({ id: 'x', index: 0, enabled: true, weight: 0, type: code(name), ...fields });
const NO_ID = '00000000-0000-0000-0000-000000000000';
const ctx = () => ({
    args: new Map(), globals: new Set(['deaths']),
    timers: new Map([['t1', { id: 't1', name: 'Socials' }]]), queues: new Map([['q1', { id: 'q1', name: 'Alerts' }]]),
    commands: new Map([['c1', { id: 'c1', name: '!dance' }]]), rewards: new Map([['r1', { id: 'r1', title: 'Hydrate' }]]), actions: new Map([['a1', { id: 'a1', name: 'Confetti' }]]),
});
/** Convert, and check that every step passes the editor's own check (a step that points at another automation gets a stand-in). */
function convert(...subs) {
    const c = convertSubActions(subs.map((s, index) => ({ ...s, index })), ctx());
    const checked = validateActions(mapSteps(c.actions, ({ _link, ...s }) => (_link ? { ...s, ...(s.type === 'command.state' ? { command: '!dance' } : { automationId: 1 }) } : s)), {});
    if (c.actions.length) assert.deepEqual(checked.errors, [], `${JSON.stringify(subs[0]).slice(0, 80)}: a step the editor would refuse`);
    return c;
}
const one = (name, fields) => { const c = convert(sub(name, fields)); assert.equal(c.actions.length, 1, `${name} gives one step (${JSON.stringify(c.gaps)})`); return c.actions[0]; };
const left = (name, fields) => { const c = convert(sub(name, fields)); assert.equal(c.actions.length, 0, `${name} gives no step`); assert.equal(c.gaps.length, 1, `${name} is reported`); return c.gaps[0]; };

test('every name in the step table is one of Streamer.bot\'s', () => {
    const known = new Set(Object.values(SB_SUBACTION_NAMES));
    assert.deepEqual(Object.keys(SB_STEPS).filter((n) => !known.has(n)), []);
});

test('basics: sound, wait, keys, log, chat, reply, speech, queues, timers', () => {
    const c = convert(sub('PlaySound', { soundFile: 'C:\\Sounds\\airhorn.mp3', volume: 0.5, finishBeforeContinuing: true, soundName: '' }));
    assert.deepEqual(c.actions, [{ type: 'sound.play', sound: 'airhorn', volume: 50, mode: 'overlap' }]);
    assert.deepEqual(c.media, [{ path: 'C:\\Sounds\\airhorn.mp3', kind: 'sound' }], 'the file is listed so it can be uploaded');
    assert.match(c.notes.join(' '), /add a Wait step/);
    assert.equal(left('PlaySound', { soundFile: 'C:\\Sounds\\%pick%.mp3', volume: 1 }).gap, 'unknown.effect');
    assert.deepEqual(one('DelayAction', { value: '1500', maxValue: '0', random: false }), { type: 'delay', seconds: 1.5 }, 'milliseconds, as text');
    const wait = convert(sub('DelayAction', { value: '1000', maxValue: '3000', random: true }));
    assert.deepEqual(wait.actions, [{ type: 'delay', seconds: 2 }]);
    assert.match(wait.notes.join(' '), /random wait of 1 to 3 seconds/);
    assert.deepEqual(convert(sub('DelayAction', { value: '0' })).actions, [], 'no wait is no step');
    assert.deepEqual(one('KeyboardPress', { key: 'F9', modifiers: 3 }), { type: 'studio.hotkey', keys: 'Ctrl+Alt+F9' });
    assert.equal(left('KeyboardPress', { key: 'MediaPlayPause', modifiers: 0 }).gap, 'unknown.effect');
    assert.deepEqual(one('LogEntry', { logLevel: 3, message: 'odd' }), { type: 'log', text: 'odd', level: 'warn' });
    assert.deepEqual(one('KickSendMessage', { text: 'Hi %user%', useBot: true }), { type: 'chat.send', platform: 'kick', text: 'Hi {user.name}' });
    assert.deepEqual(one('ReplyToMessage', { text: 'Yes %user%', replyId: '%msgId%' }), { type: 'chat.reply', text: 'Yes {user.name}' });
    assert.deepEqual(one('SpeakerBotSpeak', { alias: 'Brian', message: '%user% says %rawInput%', badWordFilter: true }), { type: 'tts.say', text: '{user.name} says {args}', voice: '', dropCommand: 'yes' });
    assert.deepEqual(one('SpeakerBotStopSpeaking', {}), { type: 'tts.control', action: 'skip' });
    assert.deepEqual(one('SetTimerState', { timerId: 't1', state: 2 }), { type: 'timer.state', timer: 'Socials', state: 'toggle' });
    assert.equal(left('SetTimerState', { timerId: 'gone', state: 0 }).gap, 'unknown.effect');
    assert.deepEqual(convert(sub('SetActionQueuePauseState', { actionQueueId: 'q1', state: 0, clear: true })).actions, [{ type: 'queue.pause', queue: 'Alerts' }, { type: 'queue.clear', queue: 'Alerts' }]);
    assert.equal(left('RunExecutable', { fileName: 'C:\\tool.exe' }).gap, 'program.run', 'a program is never taken from an import');
});

test('a file name keeps its folder; Studio opens it only in a folder the streamer allows', () => {
    const c = convert(sub('WriteToFile', { file: 'D:\\Stream files\\deaths.txt', text: 'Deaths: ~deaths~', append: false }));
    assert.deepEqual(c.actions, [{ type: 'file.write', folder: 'Stream files', file: 'deaths.txt', text: 'Deaths: {sdb:get:deaths}', mode: 'overwrite' }]);
    assert.match(c.notes.join(' '), /Allow the folder in CertiFried Studio first .*"Stream files"/);
    assert.deepEqual(splitPath('C:\\airhorn.mp3'), { folder: '', file: 'airhorn.mp3', stem: 'airhorn' }, 'a drive is no folder');
    assert.equal(left('WriteToFile', { file: 'C:\\deaths.txt', text: 'x' }).gap, 'unknown.effect');
});

test('key names: letters, digits, function keys, numpad and modifiers; anything else is not guessed', () => {
    assert.equal(sbKeys('a', 0), 'A');
    assert.equal(sbKeys('D5', 1), 'Alt+5');
    assert.equal(sbKeys('NumPad7', 2), 'Ctrl+Num7');
    assert.equal(sbKeys('Return', 8), 'Win+Enter');
    assert.equal(sbKeys('F13', 6), 'Ctrl+Shift+F13');
    assert.equal(sbKeys('F25', 0), null);
    assert.equal(sbKeys(65, 0), null);
    assert.equal(sbKeys('A', 99), null);
});

test('moderation: the viewer behind the event or a named one, never somebody by accident', () => {
    assert.deepEqual(one('TwitchTimeoutUser', { userLogin: '%user%', duration: '30', reason: 'spam' }), { type: 'mod.timeout', platform: 'twitch', who: 'event', viewer: '', seconds: 30, reason: 'spam' });
    assert.deepEqual(one('TwitchBanUser', { userLogin: '%targetUser%', reason: '' }), { type: 'mod.ban', platform: 'twitch', who: 'named', viewer: '{arg1}', reason: '' });
    assert.deepEqual(one('KickUnbanUser', { userLogin: 'maplefan' }), { type: 'mod.unban', platform: 'kick', who: 'named', viewer: 'maplefan' });
    assert.equal(left('TwitchBanUser', { userLogin: '', reason: 'x' }).gap, 'mod.timeout', 'nobody named: not read as "whoever is there"');
    assert.deepEqual(one('TwitchAddVip', { userLogin: '%user%' }), { type: 'mod.vip', platform: 'twitch', who: 'event', viewer: '', change: 'add' });
    // In a real export "Start game" had slow mode status 0 with 5 seconds, "End game" status 1 with 0.
    assert.deepEqual(one('SlowMode', { status: 0, duration: 5 }), { type: 'mod.chat_mode', platform: 'twitch', mode: 'slow', state: 'on', value: 5 });
    assert.deepEqual(one('SlowMode', { status: 1, duration: 0 }), { type: 'mod.chat_mode', platform: 'twitch', mode: 'slow', state: 'off' });
    assert.deepEqual(one('EmoteOnly', { status: 0 }), { type: 'mod.chat_mode', platform: 'twitch', mode: 'emote', state: 'on' });
    assert.deepEqual(one('TwitchAddUserToGroup', { userLogin: '%user%', groupName: 'Regulars' }), { type: 'group.add', group: 'Regulars', who: 'event', viewer: '' });
});

test('the stream: raid, marker, polls, predictions, tags, titles, ads', () => {
    assert.deepEqual(one('TwitchStartRaid', { userLogin: '%rawInput%' }), { type: 'stream.raid', target: '{args}' });
    assert.deepEqual(one('CreateStreamMarker', { description: 'boss' }), { type: 'stream.marker', description: 'boss' });
    const poll = convert(sub('TwitchCreatePoll', { title: 'Next?', duration: 60, channelPointsPerVote: 100, choices: ['Maze', 'Pond'] }));
    assert.deepEqual(poll.actions, [{ type: 'stream.poll', title: 'Next?', choices: 'Maze\nPond', duration: 60 }]);
    assert.match(poll.notes.join(' '), /votes for channel points were not kept/);
    assert.deepEqual(one('TwitchCreatePrediction', { title: 'Win?', predictionWindow: 5, outcomes: ['Yes', 'No'] }), { type: 'stream.prediction', title: 'Win?', outcomes: 'Yes\nNo', window: 30 }, 'Twitch\'s shortest is 30 seconds');
    assert.deepEqual(one('TwitchResolveLastPredictionByTitle', { outcomeTitle: '%rawInput%' }), { type: 'stream.prediction_end', action: 'resolve', winner: '{args}' });
    assert.equal(left('TwitchResolveLastPrediction', { winningIndex: 0 }).gap, 'unknown.effect', 'a number is not a title');
    assert.deepEqual(one('SetChannelTags', { tags: ['English', 'Cozy'] }), { type: 'stream.tags', mode: 'set', tags: 'English, Cozy' });
    assert.deepEqual(one('KickSetChannelTitle', { title: 'Late night' }), { type: 'stream.title', platform: 'kick', title: 'Late night' });
    assert.deepEqual(one('YouTubeSetTitle', { title: 'Late night' }), { type: 'youtube.title', title: 'Late night', description: '' });
    assert.deepEqual(one('TwitchSnoozeAd', {}), { type: 'stream.ad_snooze' });
});

test('channel points: by the reward\'s title when the file has it, one change each', () => {
    assert.deepEqual(one('RewardSetEnabledState', { rewardId: 'r1', state: 1 }), { type: 'reward.update', platform: 'twitch', reward: 'Hydrate', enabled: 'no', paused: 'keep' });
    assert.deepEqual(one('RewardSetCost', { rewardId: 'other-id', cost: 500, operator: 0 }), { type: 'reward.update', platform: 'twitch', reward: 'other-id', enabled: 'keep', paused: 'keep', cost: '500' });
    assert.equal(left('RewardSetCost', { rewardId: 'r1', cost: 500, operator: 1 }).gap, 'unknown.effect', 'adding to the cost has no match');
    assert.equal(left('RewardSetEnabledState', { rewardId: 'r1', state: 2 }).gap, 'unknown.effect', 'no toggle here');
    assert.deepEqual(one('RedemptionStatus', { status: 1 }), { type: 'redemption.update', result: 'refund' });
});

test('OBS: media, recording, flip and rotate; Streamlabs Desktop steps are the same steps', () => {
    for (const [name, state] of [['ObsRecording', 0], ['SlobsRecording', 0]]) {
        const c = convert(sub(name, { state }));
        assert.deepEqual(c.actions, [{ type: 'obs.record', state: 'start' }]);
        assert.match(c.notes.join(' '), /before turning it on/, 'held for a look at the switchover');
    }
    assert.deepEqual(convert(sub('SlobsSourceMuteState', { sceneName: 'Main', sourceName: 'Mic', state: 1 })).actions, [{ type: 'obs.mute', input: 'Mic', state: 'unmute' }]);
    assert.deepEqual(one('ObsSetMediaState', { sceneName: 'Main', sourceName: 'Intro', state: 2 }), { type: 'obs.media', source: 'Intro', state: 'restart' });
    assert.deepEqual(one('ObsFlipSource', { sceneName: 'Main', sourceName: 'Cam', flipMode: 1 }), { type: 'obs.transform', scene: 'Main', source: 'Cam', flip: 'vertical' });
    assert.equal(one('ObsRotateSource', { sceneName: 'Main', sourceName: 'Cam', degrees: 90, additive: false }).rotation, 90);
    assert.equal(left('ObsRotateSource', { sceneName: 'Main', sourceName: 'Cam', degrees: 90, additive: true }).gap, 'obs.transform');
    assert.deepEqual(one('ObsSetColorSourceColor', { sourceName: 'Tint', color: '#FF112233', random: false }), { type: 'obs.color', source: 'Tint', color: '#112233' });
    assert.deepEqual(one('ObsRaw', { raw: '{"requestType":"SetCurrentSceneTransition","requestData":{"transitionName":"Fade"}}' }), { type: 'obs.raw', request: 'SetCurrentSceneTransition', data: '{"transitionName":"Fade"}' });
    assert.equal(left('ObsRaw', { raw: 'not json' }).gap, 'unknown.effect');
});

test('apps on the PC: Voicemod, VTube Studio, Wave Link, MIDI, T.I.T.S., Lumia Stream', () => {
    assert.deepEqual(one('VoiceModSelectVoice', { voiceId: 'x', voiceName: 'Robot' }), { type: 'voicemod.voice', voice: 'Robot' });
    assert.deepEqual(one('VoiceModSetVoiceChangerState', { state: 0 }), { type: 'voicemod.toggle', what: 'voice_changer', state: 'on' });
    assert.deepEqual(one('VTubeStudioTriggerHotkey', { hotkeyName: 'Wave' }), { type: 'vts.hotkey', hotkey: 'Wave' });
    assert.equal(one('VTubeStudioMoveModel', { seconds: 1, relative: true, posX: 0.5, posY: 0 }).seconds, 1);
    assert.deepEqual(one('ElgatoWaveLinkMuteMicrophone', { microphoneName: 'Wave:3', state: 0 }), { type: 'wavelink.channel', channel: 'Wave:3', mix: '', state: 'mute' });
    assert.deepEqual(one('MidiOutControlChange', { device: 'Pad', channel: 2, controller: 20, value: 127 }), { type: 'midi.send', device: 'Pad', kind: 'cc', channel: 2, number: 20, value: 127 });
    assert.deepEqual(one('ThrowingSystemThrowItem', { itemName: 'Tomato', delay: 0.1, amount: 10 }), { type: 'tits.throw', item: 'Tomato', count: 10, delay: 0.1 });
    assert.deepEqual(one('LumiaStreamSetToDefault', {}), { type: 'lumia.default' });
    assert.deepEqual(one('LumiaStreamSendCommand', { command: 'party' }), { type: 'lumia.command', command: 'party' });
});

test('values: arguments and globals set by one step are read by the next ones', () => {
    const c = convert(
        sub('SetArgument', { variableName: 'My Name', value: '%user%', autoType: false }),
        sub('GlobalSet', { destination: 0, variableName: 'deaths', persisted: true, source: 1, value: '1', autoType: true }),
        sub('GlobalGet', { source: 0, variableName: 'deaths', persisted: true, destinationVariable: 'total', defaultValue: '0' }),
        sub('GetRandomNumber', { randomType: 0, min: '1', max: '6' }),
        sub('Message', { text: '%total% deaths, ~deaths~ in all, %randomNumber% rolled, ~hello~', useBot: true }),
    );
    assert.deepEqual(c.actions, [
        { type: 'args.set', name: 'my_name', value: '{user.name}' },
        { type: 'variable.increment', scope: 'channel', key: 'deaths', by: 1 },
        { type: 'args.set', name: 'randomnumber', value: '{random:1-6}' },
        { type: 'chat.send', platform: 'twitch', text: '{sdb:get:deaths} deaths, {sdb:get:deaths} in all, {args.randomnumber} rolled, ~hello~' },
    ], 'a ~word~ that is no global stays as written');
    assert.deepEqual(c.vars, []);
    // Files from before Streamer.bot 1.0 use other numbers for the same field, and have no autoType.
    assert.equal(left('GlobalSet', { destination: 0, variableName: 'deaths', persisted: true, source: 1, value: '1' }).gap, 'variable.argument');
    assert.deepEqual(one('GlobalSet', { destination: 1, variableName: 'pet', persisted: true, source: 0, value: 'cat', autoType: true }), { type: 'variable.set', scope: 'user', key: 'pet', value: 'cat' });
    assert.deepEqual(one('FetchUrl', { url: 'https://example.com/a?u=%rawInputEscaped%', variableName: 'joke', headers: {}, parseAsJson: false }), { type: 'args.set', name: 'joke', value: '{api:https://example.com/a?u={query}}' });
    assert.equal(left('FetchUrl', { url: 'https://example.com/a', variableName: 'joke', parseAsJson: true }).gap, 'web.request');
});

test('if/else and switch: the two lists and the cases, with a check on what the variable holds', () => {
    const c = convert(sub('LogicIf', { input: '%rawInput%', operation: 7, value: 'yes', autoType: false, subActions: [
        { type: 99901, random: false, subActions: [sub('Message', { text: 'Right', useBot: true })] },
        { type: 99902, random: false, subActions: [sub('Message', { text: 'Wrong', useBot: true })] }] }));
    assert.deepEqual(c.actions, [
        { type: 'args.set', name: 'check', value: '{args}' },
        { type: 'if', check: { type: 'metadata', path: 'args.check', op: 'eq', value: 'yes' }, then: [{ type: 'chat.send', platform: 'twitch', text: 'Right' }], else: [{ type: 'chat.send', platform: 'twitch', text: 'Wrong' }] },
    ]);
    const missing = convert(sub('LogicIf', { input: 'targetUser', operation: 6, value: '', subActions: [{ type: 99901, subActions: [sub('Break')] }, { type: 99902, subActions: [] }] }));
    assert.deepEqual(missing.actions[1].check, { type: 'metadata', path: 'args.check', op: 'eq', value: '' }, '"does not exist" is an empty value');
    assert.deepEqual(missing.actions[1].then, [{ type: 'flow.break', what: 'run' }]);
    // A regular expression, a comparison with another variable, an unknown variable, and the old form that runs actions: not guessed.
    for (const f of [{ input: '%rawInput%', operation: 3, value: '^a+$' }, { input: '%rawInput%', operation: 0, value: '%user%' }, { input: '%whatIsThis%', operation: 0, value: 'x' }]) {
        assert.equal(left('LogicIf', { ...f, subActions: [{ type: 99901, subActions: [sub('Break')] }] }).gap, 'flow.conditional');
    }
    assert.equal(left('LogicIf', { variableName: 'x', operation: 0, value: 'a', actionId: 'a1', elseActionId: NO_ID }).gap, 'flow.conditional');
    const sw = convert(sub('LogicSwitch', { input: '%input0%', subActions: [
        { type: 99903, values: ['maze', 'pond'], caseSensitive: false, subActions: [sub('Message', { text: 'Go', useBot: true })] },
        { type: 99904, subActions: [sub('Message', { text: 'Pick one', useBot: true })] }] }));
    assert.equal(sw.actions[0].type, 'switch');
    assert.deepEqual([sw.actions[0].value, sw.actions[0].cases[0].match, sw.actions[0].otherwise[0].text], ['{arg1}', 'maze|pond', 'Pick one']);
});

test('steps with no match go by their own name', () => {
    assert.equal(sbStepLabel(code('ToastNotification')), 'Toast notification');
    assert.equal(sbStepLabel(code('SlobsGetCurrentScene')), 'Streamlabs Desktop get current scene');
    assert.equal(sbStepLabel(123456), 'step type 123456');
    assert.equal(left('ToastNotification', { title: 'x' }).what, 'Toast notification');
});

test('mapSteps reaches steps inside random, if, repeat and switch, and leaves out what it gives nothing for', () => {
    const list = [{ type: 'random', branches: [{ weight: 1, actions: [{ type: 'log', text: 'a' }] }] }, { type: 'if', then: [{ type: 'log', text: 'b' }], else: [{ type: 'log', text: 'x' }] },
        { type: 'loop', do: [{ type: 'log', text: 'c' }] }, { type: 'switch', cases: [{ match: '1', actions: [{ type: 'log', text: 'd' }] }], otherwise: [{ type: 'log', text: 'x' }] }];
    const seen = [];
    const out = mapSteps(list, (s) => { if (s.type === 'log') seen.push(s.text); return s.text === 'x' ? null : { ...s, seen: true }; });
    assert.deepEqual(seen, ['a', 'b', 'x', 'c', 'd', 'x']);
    assert.equal(countSteps(out), 8);
    assert.equal(list[1].else.length, 1, 'the list it was given is not changed');
});
