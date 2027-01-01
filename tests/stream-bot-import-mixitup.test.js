import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import './fixtures/stream-bot-steps.js';
import { classOf, isMixItUp, parseMixItUp, readRequirements, convertActions } from '../core/stream-bot/import/mixitup.js';
import { translateMixItUp, mixItUpNames } from '../core/stream-bot/import/variables.js';
import { convertEffects } from '../core/stream-bot/import/firebot.js';
import { LIMITS } from '../core/stream-bot/actions.js';
import { scanForSecrets } from '../core/stream-bot/import/secrets.js';
import { buildPlan } from '../core/stream-bot/import/mapper.js';
import { dedupeCommands } from '../core/stream-bot/import/dedupe.js';
import { reportOf, pageJson } from '../core/stream-bot/import/report.js';
import { readUpload, createPreviewCache, UPLOAD_MAX_BYTES, SOURCES } from '../core/stream-bot/import/index.js';
import { parseTypedList } from '../core/stream-bot/import/typed-list.js';
import { CATEGORIES } from '../core/stream-bot/import/catalog.js';
import { FAKE, makeZip, sbImportString, firebotFiles } from './fixtures/stream-bot-import.js';
import { openPage } from './fixtures/page-script.js';
import * as M from './fixtures/stream-bot-import-mixitup.js';

/*
 * Import from Mix It Up (core/stream-bot/import/mixitup.js): commands exported from its command editor (.miucommand).
 *
 * The fixtures (tests/fixtures/stream-bot-import-mixitup.js) were written from Mix It Up's public source models, not from a real
 * export: field names, "$type" strings and enum numbers follow its classes, and every name, id and text in them is invented.
 * No database, no network.
 */
const ctx = () => ({ channels: [{ platform: 'twitch', platformUserId: '900000001' }], channelBots: [{ id: 12, platform: 'twitch', channelId: '900000001' }], builtins: new Set(['so']) });
const parse = (...commands) => parseMixItUp({ commands: commands.map((obj, i) => ({ file: `command-${i + 1}.miucommand`, obj })) });
const one = (command) => { const b = parse(command); assert.equal(b.commands.length, 1, JSON.stringify(b.dropped)); return b.commands[0]; };
const planOf = (...commands) => buildPlan([parse(...commands)], ctx());
const itemOf = (command) => { const p = planOf(command); assert.equal(p.items.length, 1); return p.items[0]; };
const gapsOf = (c) => c.gaps.map((g) => [g.gap, g.what]);
const upload = (name, buffer) => readUpload({ name, buffer });
const refused = async (name, buffer, code) => { await assert.rejects(() => upload(name, buffer), (e) => { assert.equal(e.code, code, e.message); assert.doesNotMatch(e.message, /!/); return true; }); };

// ── the file ────────────────────────────────────────────────────────────────────────────────
test('a type name is read with or without its assembly, and a made-up one is nothing', () => {
    assert.equal(classOf('MixItUp.Base.Model.Actions.ChatActionModel, MixItUp.Base'), 'ChatActionModel');
    assert.equal(classOf('MixItUp.Base.Model.Actions.ChatActionModel, MixItUp.Base, Version=1.0, Culture=neutral, PublicKeyToken=null'), 'ChatActionModel');
    assert.equal(classOf('MixItUp.Base.Model.Actions.ChatActionModel'), 'ChatActionModel');
    assert.equal(classOf('  ChatActionModel  '), 'ChatActionModel');
    assert.equal(classOf('System.Collections.Generic.Dictionary`2[[System.String, System.Private.CoreLib],[System.Object, System.Private.CoreLib]], System.Private.CoreLib'), 'Dictionary');
    for (const bad of [null, undefined, '', 42, {}, 'a b c', '<script>', 'x'.repeat(5000), 'Outer+Inner, Lib']) assert.equal(classOf(bad), '', String(bad).slice(0, 20));
    assert.equal(isMixItUp(M.chatCommand()), true);
    assert.equal(isMixItUp({ ...M.chatCommand(), $type: undefined }), true, 'told by the type names of its actions');
    for (const not of [null, [], 'x', {}, { actions: [] }, { Actions: [], Triggers: [] }, { commands: [{ name: '!a', message: 'b', coolDown: 5 }] }, { $type: 'Some.Other.CommandModel, Lib' }]) assert.equal(isMixItUp(not), false, JSON.stringify(not));
});

test('a plain chat command becomes a channel command, with its aliases and cooldown', () => {
    const c = one(M.chatCommand({ triggers: ['hello', 'hi'], requirements: [M.role(100), M.cooldown(0, 30), M.settings(false)] }));
    assert.deepEqual([c.sourceId, c.name, c.triggers, c.regex, c.enabled, c.roles, c.cooldown], [M.guid(1), '!hello', ['!hello', '!hi'], false, true, [], { global: 30, user: 0 }]);
    assert.deepEqual(c.actions, [{ type: 'chat.send', platform: 'event', text: 'Hello {user.name}' }]);
    assert.deepEqual([c.gaps, c.notes, c.vars], [[], [], []]);
    const item = itemOf(M.chatCommand({ triggers: ['hello', 'hi'], requirements: [M.role(100), M.cooldown(0, 30), M.settings(false)] }));
    assert.equal(item.source, 'mixitup');
    assert.deepEqual([item.target.system, item.target.names, item.target.response, item.target.cooldown, item.target.modOnly], ['channel_command', ['hello', 'hi'], 'Hello {{username}}', 30, false]);
    const off = one(M.chatCommand({ enabled: false }));
    assert.equal(off.enabled, false, 'a command that was off in Mix It Up is known to have been off');
});

test('triggers: without the !, anywhere in a message, with a space, and none at all', () => {
    const bare = one(M.chatCommand({ triggers: ['hello'], bang: false }));
    assert.deepEqual([bare.name, bare.triggers, bare.regex], ['hello', ['hello'], false]);
    assert.equal(itemOf(M.chatCommand({ triggers: ['hello'], bang: false })).target.system, 'automation', 'a channel command needs the !');

    // Wildcards: Mix It Up looks for the trigger between spaces anywhere in the message and leaves the "!" out.
    const wild = one(M.chatCommand({ triggers: ['gg', 'good game?'], wildcards: true }));
    assert.deepEqual([wild.name, wild.regex, wild.triggers], ['gg', true, ['(?:\\s|^)(?:gg|good game\\?)(?:\\s|$)']]);
    const re = new RegExp(wild.triggers[0], 'i');
    for (const yes of ['gg', 'that was GG everyone', 'well, good game?']) assert.ok(re.test(yes), yes);
    for (const no of ['eggs', 'ggs', 'good game']) assert.ok(!re.test(no), no);
    assert.ok(wild.notes.some((n) => /anywhere in a message/.test(n)));
    assert.deepEqual(itemOf(M.chatCommand({ triggers: ['gg'], wildcards: true })).target.draft.trigger_config.match, { mode: 'regex', text: '(?:\\s|^)(?:gg)(?:\\s|$)', caseSensitive: false });

    const spaced = one(M.chatCommand({ triggers: ['so long', 'bye'] }));
    assert.deepEqual([spaced.name, spaced.regex, spaced.triggers], ['!so long', true, ['^(?:!so long|!bye)(?:\\s|$)']]);
    assert.ok(spaced.notes.some((n) => /space in it/.test(n)));

    const long = one(M.chatCommand({ triggers: Array.from({ length: 30 }, (_, i) => `a rather long trigger ${i}`), wildcards: true }));
    assert.ok(long.triggers[0].length <= 200);
    assert.match(long.notes.join(' | '), /\d+ of its triggers did not fit in the pattern and were left out/);

    const none = parse(M.chatCommand({ name: 'Silent', triggers: [] }));
    assert.deepEqual([none.commands.length, none.dropped.map((d) => [d.category, d.name, d.reason])], [0, [['commands', 'Silent', 'Not imported: it has no trigger, so nothing in chat would start it']]]);
    assert.deepEqual(one(M.chatCommand({ over: { Triggers: { $type: 'System.Collections.Generic.HashSet`1[[System.String, System.Private.CoreLib]], System.Private.CoreLib', $values: ['wrapped'] } } })).triggers, ['!wrapped'],
        'a list written with its type name is still a list');
});

// ── who may use it ──────────────────────────────────────────────────────────────────────────
test('a role is a lowest role: the roles above it are written out, and a role with no equal is never opened to everyone', () => {
    const who = (r) => { const c = one(M.chatCommand({ requirements: [r] })); return [c.roles, !!c.restricted, !!c.regulars]; };
    assert.deepEqual(who(M.role(0)), [[], false, false], 'Banned is the lowest role there is');
    assert.deepEqual(who(M.role(100)), [[], false, false]);
    assert.deepEqual(who(M.role(900)), [['broadcaster'], false, false]);
    assert.deepEqual(who(M.role(800)), [['moderator', 'broadcaster'], false, false]);
    assert.deepEqual(who(M.role(600)), [['subscriber', 'moderator', 'broadcaster'], false, false]);
    assert.deepEqual(who(M.role(500)), [['vip', 'subscriber', 'moderator', 'broadcaster'], false, false], 'Mix It Up ranks subscribers above VIPs');
    assert.deepEqual(who(M.role(300)), [['vip', 'subscriber', 'moderator', 'broadcaster'], true, false]);
    assert.deepEqual(who(M.role(850)), [['broadcaster'], true, false]);
    assert.deepEqual(who(M.role(400)), [['moderator', 'vip'], false, true], 'regulars go the way Nightbot\'s do');
    assert.deepEqual(who(M.role(12345)), [['broadcaster'], true, false], 'an unknown number is not everyone');
    assert.deepEqual(who(M.role('Moderator')), [['moderator', 'broadcaster'], false, false], 'a file saved with names reads the same');

    const follower = one(M.chatCommand({ requirements: [M.role(300)] }));
    assert.deepEqual(follower.notes, ['Mix It Up let followers and every role above them use it. CertiFried has no role for followers, so here it is for VIPs, subscribers, moderators and you']);
    assert.equal(follower.restrictedTo, 'followers');

    // Several roles picked: the viewer must have one of exactly those.
    const picked = one(M.chatCommand({ requirements: [M.role(100, { UserRoleList: [800, 500, 300] })] }));
    assert.deepEqual([picked.roles, picked.restrictedTo], [['moderator', 'vip'], 'followers']);
    assert.match(picked.notes[0], /^Mix It Up also let followers use it\. CertiFried has no role for them/);
    assert.deepEqual(one(M.chatCommand({ requirements: [M.role(100, { UserRoleList: [300] })] })).roles, ['broadcaster'], 'nothing readable left: only the streamer');
    assert.deepEqual(one(M.chatCommand({ requirements: [M.role(900, { UserRoleList: [100, 800] })] })).roles, [], 'a list with User in it is everyone');

    const tier = one(M.chatCommand({ requirements: [M.role(600, { SubscriberTier: 3, PatreonBenefitID: 'benefit-1', StreamingPlatform: 2 })] }));
    assert.deepEqual(tier.platforms, ['twitch']);
    assert.deepEqual(tier.notes, ['It needed a tier 3 subscription; here any subscriber may use it', 'Patreon supporters with a certain benefit could also use it; that was not kept']);
    assert.match(one(M.chatCommand({ requirements: [M.role(100, { StreamingPlatform: 4 })] })).notes[0], /one streaming platform \(number 4\) that CertiFried does not serve/);

    const mod = itemOf(M.chatCommand({ requirements: [M.role(800), M.cooldown(1, 20)] }));
    assert.deepEqual([mod.target.system, mod.target.modOnly, mod.target.cooldown], ['channel_command', true, 20]);
    const vip = itemOf(M.chatCommand({ requirements: [M.role(500), M.cooldown(1, 20), M.cooldown(0, 5)] }));
    assert.deepEqual(vip.target.draft.conditions, [{ type: 'role', roles: ['vip', 'subscriber', 'moderator', 'broadcaster'], mode: 'any' }, { type: 'cooldown', scope: 'global', seconds: 5 }, { type: 'cooldown', scope: 'user', seconds: 20 }]);
});

test('requirements that have no equal are said, one line each', () => {
    const r0 = [M.cooldown(2, 0, 'Sound effects'), M.price(50), M.price(10, 1), M.rank('Captain'), M.inventory(), M.threshold(3, 20), M.args(['Who', 'How Many'], false), M.settings(true),
        { ...M.price(5), CurrencyID: M.NO_ID }];
    const r = readRequirements({ Requirements: [...r0, { $type: 'MixItUp.Base.Model.Requirements.FutureThingRequirementModel, MixItUp.Base' }] });
    assert.deepEqual(r.cooldown, { global: 0, user: 0 });
    assert.deepEqual(r.notes, [
        'It shared the cooldown group "Sound effects" with other commands. How long that cooldown is, is kept in Mix It Up\'s settings and not in the file, so it has no cooldown here: add one before you turn it on',
        'It cost 50 of a Mix It Up currency each time; that price was not kept',
        'It needed at least 10 of a Mix It Up currency; that limit was not kept',
        'It needed a Mix It Up rank ("Captain"). CertiFried has no ranks, so that limit was not kept',
        'It needed an item from a Mix It Up inventory. CertiFried has no inventories, so that limit was not kept',
        'It only ran once 3 viewers had used it within 20 seconds; that was not kept, so here it runs every time',
        'Mix It Up checked the words typed after it (<Who> <How Many>) and refused the command when they did not fit; that check was not kept',
        'CertiFried has no future thing requirement, and what it asked for is not known, so here only you can use it: change the role condition before you turn it on',
    ]);
    assert.deepEqual(r.gaps.map((g) => g.gap), ['currency.cost', 'currency.cost']);
    assert.deepEqual([...r.restrictedTo], ['viewers with enough points', 'viewers of some ranks', 'viewers with an inventory item', 'a requirement CertiFried does not have']);
    assert.deepEqual([...r.roles], ['broadcaster'], 'a kind of requirement nobody knows is not read as no requirement');
    assert.deepEqual([...readRequirements({ Requirements: r0 }).roles], [], 'without it, every one was read and none is a role');
    assert.deepEqual([r.deleteMessage, r.args.size], [true, 0], 'arguments without names of their own give no $name');
    for (const none of [undefined, [], { Requirements: [] }]) assert.deepEqual([readRequirements(none).notes, [...readRequirements(none).roles]], [[], []]);

    const only = one(M.chatCommand({ over: { $type: 'MixItUp.Base.Model.Commands.UserOnlyChatCommandModel, MixItUp.Base', Type: 1000, UserID: M.guid(42) } }));
    assert.equal(only.restrictedTo, 'one named viewer');
    assert.deepEqual(only.roles, ['broadcaster'], 'a command for one viewer is not opened to every viewer');
    assert.match(only.notes[0], /so here only you can use it: change the role condition before you turn it on$/);
    const onlyRegular = one(M.chatCommand({ requirements: [M.role(400)], over: { $type: 'MixItUp.Base.Model.Commands.UserOnlyChatCommandModel, MixItUp.Base', Type: 1000 } }));
    assert.deepEqual([onlyRegular.roles, !!onlyRegular.regulars], [['broadcaster'], false]);
    const plan = itemOf(M.chatCommand({ over: { $type: 'MixItUp.Base.Model.Commands.UserOnlyChatCommandModel, MixItUp.Base', Type: 1000 } }));
    assert.equal(plan.target.broadcasterOnly ?? plan.target.draft?.conditions?.some((x) => x.type === 'role' && x.roles.join() === 'broadcaster'), true);
    assert.match(only.notes[0], /^In Mix It Up only one viewer could use it\. The file names that viewer by a Mix It Up number and not by name/);
});

// ── texts ───────────────────────────────────────────────────────────────────────────────────
test('special identifiers: the ones with an equal are changed, the rest stay as written and are named', () => {
    const t = (s, c) => translateMixItUp(s, c);
    assert.equal(t('$username $userdisplayname $allargs $message').text, '{user.name} {user.name} {args} {message}');
    assert.equal(t('$streamerusername is playing $streamgame ($streamgamename): $streamtitle, $streamviewercount watching').text, '{channel.name} is playing {stream.category} ({stream.category}): {stream.title}, {stream.viewers} watching');
    assert.equal(t('$arg1text $arg9text $randomnumber100 $randomnumber1:6').text, '{arg1} {arg9} {random:1-100} {random:1-6}');
    // Mix It Up swaps plain text without regard to case, so what follows an identifier is text.
    assert.equal(t('$UserName and $usernames, $USERNAME!').text, '{user.name} and {user.name}s, {user.name}!');
    assert.deepEqual(t('That is $5, or $ 5, or 5$, cheers $').unsupported, []);
    assert.equal(t('That is $5, or $ 5, or 5$, cheers $').text, 'That is $5, or $ 5, or 5$, cheers $');

    const target = t('Hug for $targetusername from $arg1username');
    assert.equal(target.text, 'Hug for {touser} from {arg1}');
    assert.deepEqual(target.changes.map((c) => c.split(':')[0]), ['Mix It Up\'s target became {touser}', '$arg1username became {arg1}']);
    assert.match(t('Live for $streamuptimetotal').changes[0], /^\$streamuptimetotal became \{stream\.uptime\}, which is not written the way Mix It Up wrote it/);

    const rest = t('$usersubmonths $userfollowage $date $time $argcount $arg12text $arg2:4text $randomnumber6:1 $quoterandom $topbitscheered $streamuptimehours $linebreak');
    assert.equal(rest.text, '$usersubmonths $userfollowage $date $time $argcount $arg12text $arg2:4text $randomnumber6:1 $quoterandom $topbitscheered $streamuptimehours $linebreak', 'nothing is changed or removed');
    assert.deepEqual(rest.unsupported, ['$usersubmonths', '$userfollowage', '$date', '$time', '$argcount', '$arg12text', '$arg2:4text', '$randomnumber6:1', '$quoterandom', '$topbitscheered', '$streamuptimehours', '$linebreak']);

    const own = t('You have $coins and $x');
    assert.deepEqual([own.text, own.unsupported], ['You have $coins and $x', []]);
    assert.deepEqual(own.changes, ['"$coins" was kept as written. If it was a counter, a currency or an identifier of your own in Mix It Up, it is not in the file']);

    const named = { counters: new Map([['deaths', 'deaths'], ['boss wins', 'boss_wins']]), args: new Map([['who', 1], ['howmany', 2]]) };
    assert.equal(t('$deaths deaths ($DeathsDisplay), $boss wins wins, $who gets $howmany', named).text, '{sdb:get:deaths} deaths ({sdb:get:deaths}), {sdb:get:boss_wins} wins, {arg1} gets {arg2}');
    for (const odd of [null, undefined, 42, '', '$', '$$$', '$'.repeat(3000), 'İ$username']) assert.equal(typeof t(odd).text, 'string');
});

// ── steps ───────────────────────────────────────────────────────────────────────────────────
test('steps with an equal here come over as steps', () => {
    const c = one(M.chatCommand({ n: 2, name: 'Big', triggers: ['big'], requirements: [M.role(800), M.args(['Who', 'How Many']), M.settings(true)], actions: [
        M.chat('Hi $who x $howmany, deaths $deaths'), M.chat('psst $arg1text', { IsWhisper: true }), M.chat('to them', { IsWhisper: true, WhisperUserName: '$arg1text' }), M.chat('/me waves'),
        M.wait('2.5'), M.wait('9000'), M.counter('Deaths', 0, '1'), M.counter('Deaths', 0, '-3'), M.counter('Deaths', 2, '10'), M.counter('Deaths', 1, null),
        M.random([M.chat('one'), M.chat('two'), M.group([M.chat('three'), M.wait('1')])]), M.group([M.chat('in group')]),
        M.sound('C:\\Sounds\\airhorn.mp3', { VolumeScale: 60 }), M.sound('https://sounds.example/ding.mp3'), M.sound(null, { ActionType: 1 }), M.speech('$username says $allargs'),
        M.moderation(0, { TargetUsername: '$arg1text', TimeoutAmount: '120', ModerationReason: 'spam' }), M.moderation(1), M.moderation(2), M.moderation(3, { TargetUsername: '$arg1text' }), M.moderation(4, { TargetUsername: '$arg1text' }),
        M.moderation(5, { TargetUsername: '$arg1text' }), M.moderation(6, { TargetUsername: '$arg1text' }),
        M.consumable(0), M.consumable(1, { Amount: '5' }), M.consumable(2, { Username: '$arg1text', Amount: '$arg2text' }), M.consumable(4),
    ] }));
    assert.deepEqual(c.actions, [
        { type: 'chat.delete' },
        { type: 'chat.send', platform: 'event', text: 'Hi {arg1} x {arg2}, deaths {sdb:get:deaths}' },
        { type: 'chat.whisper', to: '', message: 'psst {arg1}' },
        { type: 'chat.whisper', to: '{arg1}', message: 'to them' },
        { type: 'chat.send', platform: 'event', text: 'waves' },
        { type: 'delay', seconds: 2.5 },
        { type: 'delay', seconds: 600 },
        { type: 'variable.increment', scope: 'channel', key: 'deaths', by: 1 },
        { type: 'variable.increment', scope: 'channel', key: 'deaths', by: -3 },
        { type: 'variable.set', scope: 'channel', key: 'deaths', value: '10' },
        { type: 'variable.set', scope: 'channel', key: 'deaths', value: '0' },
        { type: 'random', branches: [{ weight: 1, actions: [{ type: 'chat.send', platform: 'event', text: 'one' }] }, { weight: 1, actions: [{ type: 'chat.send', platform: 'event', text: 'two' }] },
            { weight: 1, actions: [{ type: 'chat.send', platform: 'event', text: 'three' }, { type: 'delay', seconds: 1 }] }] },
        { type: 'chat.send', platform: 'event', text: 'in group' },
        { type: 'sound.play', sound: 'airhorn', volume: 60, mode: 'overlap' },
        { type: 'sound.play', sound: 'https://sounds.example/ding.mp3', volume: 100, mode: 'overlap' },
        { type: 'sound.stop' },
        { type: 'tts.say', text: '{user.name} says {args}', voice: '', dropCommand: 'yes' },
        { type: 'mod.timeout', platform: 'event', who: 'named', viewer: '{arg1}', seconds: 120, reason: 'spam' },
        { type: 'mod.purge', platform: 'event', who: 'event', viewer: '' },
        { type: 'chat.clear' },
        { type: 'mod.ban', platform: 'event', who: 'named', viewer: '{arg1}', reason: '' },
        { type: 'mod.unban', platform: 'event', who: 'named', viewer: '{arg1}' },
        { type: 'mod.moderator', platform: 'event', who: 'named', viewer: '{arg1}', change: 'add' },
        { type: 'mod.moderator', platform: 'event', who: 'named', viewer: '{arg1}', change: 'remove' },
        { type: 'points.add', who: 'event', viewer: '', amount: '10' },
        { type: 'points.remove', who: 'event', viewer: '', amount: '5' },
        { type: 'points.add', who: 'named', viewer: '{arg1}', amount: '{arg2}' },
        { type: 'points.remove', who: 'named', viewer: '{touser}', amount: '10' },
    ]);
    assert.deepEqual(c.gaps, []);
    assert.deepEqual(parse(M.chatCommand({ actions: [M.sound('C:\\Sounds\\airhorn.mp3')] })).media, [{ path: 'C:\\Sounds\\airhorn.mp3', kind: 'sound', usedBy: '!hello' }]);
    for (const said of [/^The counter "Deaths" became the channel value \{sdb:get:deaths\}\. Its number is kept in Mix It Up's settings and is not in the file/, /^A 9000-second wait was shortened to 600 seconds$/,
        /^Mix It Up deleted the chat message that ran it/, /^A Mix It Up currency change became a points step/, /^Mix It Up spoke this with a voice set in Mix It Up/]) assert.ok(c.notes.some((n) => said.test(n)), String(said));
    // The whole thing is a valid automation: mapper.js checks every step against the real step list.
    const item = itemOf(M.chatCommand({ actions: [M.chat('Hi'), M.wait('2'), M.counter('Deaths', 0, '1'), M.random([M.chat('one'), M.chat('two')]), M.sound('C:\\Sounds\\airhorn.mp3'), M.speech('hello'), M.moderation(2), M.consumable(0)] }));
    assert.deepEqual([item.status, item.target.system, item.target.draft.enabled, item.target.draft.actions.length], ['changed', 'automation', false, 8]);

    const asYou = one(M.chatCommand({ actions: [M.chat('!roll', { SendAsStreamer: true }), M.chat('Welcome in', { SendAsStreamer: true })] }));
    assert.deepEqual(asYou.actions.map((s) => [s.type, s.text]), [['stream.say', '!roll'], ['chat.send', 'Welcome in']]);
    assert.ok(asYou.notes.includes('Mix It Up sent a message from your own account; here CertiFried\'s bot sends it'));
    const open = one(M.chatCommand({ actions: [M.moderation(2)] }));
    assert.match(open.notes.join(' | '), /Anyone in chat could run this in Mix It Up, and here it really moderates your chat/);
});

test('every step without an equal is listed for its command, by what it was; nothing goes missing without a line', () => {
    const unknown = { $type: 'MixItUp.Base.Model.Actions.FutureThingActionModel, MixItUp.Base, Version=1.0, Culture=neutral, PublicKeyToken=null', Enabled: true };
    const command = M.chatCommand({ actions: [M.chat('It begins'),
        M.overlay(), M.program(), M.action('Discord'), M.action('Command', { ActionType: 0, CommandID: M.guid(9) }), M.action('Conditional'), M.action('Repeat', { Amount: '3' }), M.action('StreamingSoftware'), M.action('WebRequest'),
        M.action('Input'), unknown, { Name: 'no type', Type: 1, ChatText: 'I look like a chat step' }, { $type: 'MixItUp.Base.Model.Commands.ChatCommandModel, MixItUp.Base' },
        M.chat('/timeout somebody 60'), M.wait('$arg1text'), M.counter('Deaths', 0, '$arg1text'), M.counter('', 0, '1'), M.random([M.chat('a'), M.chat('b')], { Amount: '2' }),
        M.random(Array.from({ length: 11 }, (_, i) => M.chat(`choice ${i}`))), M.random([M.chat('kept'), M.overlay(), M.chat('off', { Enabled: false })], { PersistNoDuplicates: true }),
        M.sound('C:\\Sounds\\a.mp3|C:\\Sounds\\b.mp3'), M.sound('C:\\Sounds\\$arg1text.mp3'), M.sound(''), M.speech('   '),
        M.moderation(0, { TimeoutAmount: '$arg2text' }), M.moderation(7), M.moderation(9), M.moderation(99),
        M.consumable(3), M.consumable(5), M.consumable(6), M.consumable(7), M.consumable(2, { DeductFromUser: true }), M.consumable(0, { Amount: '' }), M.consumable(0, { CurrencyID: M.NO_ID, InventoryID: M.guid(5) }), M.consumable(0, { CurrencyID: M.NO_ID }),
        M.chat('I am off', { Enabled: false }), M.chat('   '), 'junk', null, 7, []] });
    const c = one(command);
    assert.deepEqual(c.actions, [{ type: 'chat.send', platform: 'event', text: 'It begins' }, { type: 'chat.send', platform: 'event', text: 'kept' }]);
    assert.deepEqual(gapsOf(c), [
        ['overlay.other', 'Overlay'], ['program.run', 'External Program'], ['discord.post', 'Discord'], ['command.other', 'Command'], ['flow.conditional', 'Conditional'], ['flow.conditional', 'Repeat'],
        ['step.unread', 'Streaming Software'], ['step.unread', 'Web Request'], ['step.unread', 'Input'], ['step.unread', 'Future Thing'], ['step.unread', 'A step whose kind is not in the file'], ['step.unread', 'Chat Command Model'],
        ['chat.slash', 'Chat'], ['step.unread', 'Wait (its time is worked out when it runs)'], ['variable.argument', 'Counter "Deaths" (not a whole number from -1000 to 1000)'],
        ['step.unread', 'Random (more than one pick at a time)'], ['step.unread', 'Random (more than 10 choices)'], ['overlay.other', 'Overlay'],
        ['sound.folder', 'Sound'], ['step.unread', 'Sound (its file is worked out when it runs)'], ['tts.speak', 'Text To Speech'],
        ['mod.timeout', 'Moderation (a time-out whose length is worked out when it runs)'], ['step.unread', 'Moderation (add moderation strike)'], ['step.unread', 'Moderation (enable chat)'], ['step.unread', 'Moderation'],
        ['currency.bulk', 'Consumables'], ['currency.bulk', 'Consumables'], ['currency.other', 'Currency (reset for all users)'], ['currency.other', 'Currency (reset for user)'], ['currency.other', 'Currency transfer between two viewers'],
        ['currency.change', 'Consumables'], ['currency.other', 'Inventory item change'], ['currency.other', 'Consumables'],
    ]);
    assert.deepEqual(c.notes, ['A counter step named no counter, so it was left out', '1 of its 2 random choices could not be brought over, so the others come up more often', 'A sound step had no file, so it was left out',
        'A turned-off Chat step was left out', 'A chat message with no text was left out']);

    const item = itemOf(command);
    assert.equal(item.status, 'skipped', 'a reply alone would say points changed when they did not');
    assert.match(item.why[0], /^Not brought over: /);
    const plain = itemOf(M.chatCommand({ actions: [M.chat('It begins'), M.overlay(), M.program(), M.action('StreamingSoftware'), unknown] }));
    assert.equal(plain.status, 'changed');
    assert.deepEqual(plain.why, [
        'Left out: Something shown on a Mix It Up overlay. Add the step "Show text on stream" or "Show an image or video on stream", or make a Custom widget on the Overlays page.',
        'Left out: Start a program on your PC. Add the program in CertiFried Studio (Settings, Programs it may run), then add the step "Run a program on your PC". A program is never taken from an import.',
        'Left out: Streaming Software, Future Thing (not read from Mix It Up). Look in the automation editor for a step that does the same and add it by hand. When there is none, leave it out.',
    ]);
    assert.deepEqual(reportOf(planOf(M.chatCommand({ actions: [M.chat('It begins'), M.overlay(), M.program(), M.action('StreamingSoftware'), unknown] }))).gaps.map((g) => [g.key, g.have, g.count]),
        [['step.unread', true, 2], ['overlay.other', true, 1], ['program.run', true, 1]]);

    const nothing = itemOf(M.chatCommand({ actions: [M.overlay(), M.action('StreamingSoftware')] }));
    assert.equal(nothing.status, 'skipped');
    assert.deepEqual(nothing.why, ['Nothing in it could be brought over: Something shown on a Mix It Up overlay. Add the step "Show text on stream" or "Show an image or video on stream", or make a Custom widget on the Overlays page.',
        'Nothing in it could be brought over: Streaming Software (not read from Mix It Up). Look in the automation editor for a step that does the same and add it by hand. When there is none, leave it out.']);
    assert.deepEqual(itemOf(M.chatCommand({ actions: [] })).why, ['It has no steps']);

    const scripted = itemOf(M.chatCommand({ actions: [M.chat('Running'), M.script()] }));
    assert.deepEqual([scripted.status, scripted.why[0]], ['skipped', 'Its work is done by a script, which CertiFried never runs; the steps around it would do nothing useful on their own']);
    const paid = itemOf(M.chatCommand({ actions: [M.chat('You got an item'), M.consumable(0, { CurrencyID: M.NO_ID, InventoryID: M.guid(5) })] }));
    assert.deepEqual([paid.status, paid.why.slice(0, 2)], ['skipped', ['Not brought over: A points transfer or reset, an inventory or a stream pass. CertiFried has one points currency for each channel, and no inventories or stream passes.',
        'Its chat reply alone would say something happened when it did not']]);
    const deep = one(M.chatCommand({ actions: [M.group([M.group([M.group([M.group([M.chat('too deep')])])])]), M.random([M.random([M.random([M.chat('x'), M.chat('y')]), M.chat('z')]), M.chat('w')])] }));
    assert.deepEqual(gapsOf(deep), [['step.unread', 'Group (inside too many other steps)'], ['step.unread', 'Random (inside too many other steps)']]);
});

test('a command that is not a chat command is listed as skipped with the reason', () => {
    const b = parse(M.otherCommand('EventCommandModel', 2, 11, 'New follower'), M.otherCommand('TimerCommandModel', 3, 12, 'Reminder'), M.otherCommand('ActionGroupCommandModel', 4, 13, 'Shared steps'),
        M.otherCommand('TwitchChannelPointsCommandModel', 7, 14, 'Hydrate'), { ...M.chatCommand({ n: 15, name: 'By number' }), $type: undefined, Type: 3 }, { ...M.chatCommand({ n: 16, name: 'No kind' }), $type: undefined, Type: undefined },
        M.chatCommand({ n: 17, name: 'Kept' }), { ...M.chatCommand({ n: 18, name: 'Chat by number', triggers: ['bynumber'] }), $type: undefined, Type: 1 });
    assert.deepEqual(b.commands.map((c) => c.name), ['!hello', '!bynumber']);
    assert.deepEqual(b.dropped.map((d) => [d.category, d.name, d.reason]), [
        ['automations', 'New follower', 'Not imported: it is a Mix It Up event command, and this import reads chat commands only'],
        ['timers', 'Reminder', 'Not imported: it is a Mix It Up timer command, and this import reads chat commands only'],
        ['automations', 'Shared steps', 'Not imported: it is a Mix It Up action group command, and this import reads chat commands only'],
        ['rewards', 'Hydrate', 'Not imported: it is a Mix It Up twitch channel points command, and this import reads chat commands only'],
        ['timers', 'By number', 'Not imported: it is a Mix It Up timer command, and this import reads chat commands only'],
        ['automations', 'No kind', 'Not imported: it is a Mix It Up command of a kind that is not in the file, and this import reads chat commands only'],
    ]);
    const plan = buildPlan([b], ctx());
    const skipped = plan.items.filter((i) => i.kind === 'dropped');
    assert.deepEqual(skipped.map((i) => [i.status, i.name, i.why.length]), [['skipped', 'New follower', 1], ['skipped', 'Reminder', 1], ['skipped', 'Shared steps', 1], ['skipped', 'Hydrate', 1], ['skipped', 'By number', 1], ['skipped', 'No kind', 1]]);
    assert.equal(new Set(plan.items.map((i) => `${i.kind}|${i.sourceId}`)).size, plan.items.length, 'every line has its own id');
    for (const junk of [undefined, null, {}, 'x', { commands: null }, { commands: 'x' }, { commands: [null, 'x', 7, [], { obj: null }, { obj: [] }, { obj: 'text' }] }]) assert.deepEqual(parseMixItUp(junk).commands, []);
    const nameless = parseMixItUp({ commands: [{ file: 'folder/My Command.miucommand', obj: { ...M.otherCommand('EventCommandModel', 2, 19, null), ID: undefined } }] });
    assert.deepEqual(nameless.dropped.map((d) => [d.name, d.detail]), [['My Command', 'name:My Command']]);
});

// ── the upload ──────────────────────────────────────────────────────────────────────────────
test('upload: one .miucommand file, and the files it must refuse', async () => {
    const r = await upload('hello.miucommand', M.fileOf(M.chatCommand()));
    assert.deepEqual([r.kind, r.bundle.source, r.bundle.format, r.bundle.commands.map((c) => c.name), r.skipped], ['mixitup-command', 'mixitup', 'miucommand', ['!hello'], []]);
    assert.ok(SOURCES.includes('mixitup'));
    const bom = await upload('hello.miucommand', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(M.chatCommand()))]));
    assert.equal(bom.bundle.commands.length, 1, 'a byte order mark and one-line JSON are both fine');
    assert.equal((await upload('export.json', M.fileOf(M.chatCommand()))).kind, 'mixitup-command', 'the name of the file does not decide');
    assert.deepEqual((await upload('both.json', Buffer.from(JSON.stringify([M.chatCommand(), M.chatCommand({ n: 2, triggers: ['bye'] })])))).bundle.commands.map((c) => c.name), ['!hello', '!bye']);

    await refused('hello.miucommand', Buffer.from('{ "$type": "MixItUp.Base.Model.Commands.ChatCommandModel, MixItUp.Base", "Name": '), 'bad_json');
    await refused('hello.miucommand', Buffer.from('{ "Name": "Hello", "Triggers": ["hello"] }'), 'unknown_miucommand');
    await refused('hello.miucommand', Buffer.from('[]'), 'unknown_miucommand');
    await refused('hello.miucommand', Buffer.from('this is not a command'), 'unknown_miucommand');
    await refused('hello.miucommand', Buffer.alloc(0), 'empty');
    await refused('hello.miucommand', Buffer.alloc(UPLOAD_MAX_BYTES + 1, 0x20), 'too_big');
    await refused('hello.miucommand', Buffer.from('MZ\u0090\u0000\u0003\u0000\u0000\u0000', 'latin1'), 'executable');
    await refused('settings.json', Buffer.from('{ "Name": "Hello", "Triggers": ["hello"] }'), 'unknown_json');
    await assert.rejects(() => upload('settings.json', Buffer.from('{ "Name": "Hello" }')), /a Mix It Up command/, 'the message names what it can read');

    // Big and deep files are read without trouble. One automation holds LIMITS.steps steps, so that many are read and the rest are counted.
    const many = M.chatCommand({ actions: Array.from({ length: 3000 }, (_, i) => M.chat(`Line ${i} for $username`)) });
    const big = (await upload('many.miucommand', M.fileOf(many))).bundle.commands[0];
    assert.equal(LIMITS.steps, 100);
    assert.deepEqual([big.actions.length, big.actions[99].text, big.notes], [100, 'Line 99 for {user.name}', ['Only its first 100 steps were read, choices included, because one automation holds no more. The steps after them were left out']]);
    assert.equal(buildPlan([parse(many)], ctx()).items[0].status, 'changed', 'and what was read is an automation that can be saved');
    let nested = M.chat('at the bottom');
    for (let i = 0; i < 200; i++) nested = M.group([nested]);
    const deep = (await upload('deep.miucommand', M.fileOf(M.chatCommand({ actions: [nested] })))).bundle.commands[0];
    assert.deepEqual([deep.actions, deep.gaps.map((g) => g.what)], [[], ['Group (inside too many other steps)']]);

    // The other bots are still told apart.
    const sb = await upload('actions.sb', Buffer.from(sbImportString({ data: { actions: [], commands: [] }, meta: { name: 'x' } })));
    assert.equal(sb.bundle.source, 'streamerbot');
});

test('upload: several files in one zip', async () => {
    const zip = makeZip([
        ['commands/hello.miucommand', M.fileOf(M.chatCommand())],
        ['commands/bye.miucommand', M.fileOf(M.chatCommand({ n: 2, name: 'Bye', triggers: ['bye'], actions: [M.chat('Bye $username'), M.overlay()] }))],
        ['commands/timer.miucommand', M.fileOf(M.otherCommand('TimerCommandModel', 3, 3, 'Reminder'))],
        ['commands/broken.miucommand', '{ "$type": '],
        ['commands/other.miucommand', '{ "hello": "there" }'],
        ['notes.txt', 'my commands'], ['tool.exe', 'MZ'],
    ]);
    const r = await upload('commands.zip', zip);
    assert.deepEqual([r.kind, r.bundle.source, r.bundle.commands.map((c) => c.name), r.bundle.dropped.map((d) => d.name)], ['mixitup-zip', 'mixitup', ['!bye', '!hello'], ['Reminder']]);
    assert.deepEqual(r.skipped.map((s) => [s.path, s.reason]).sort(), [['commands/broken.miucommand', 'not valid JSON (not read)'], ['commands/other.miucommand', 'not a Mix It Up command (not read)'],
        ['notes.txt', 'not a Mix It Up command file (not read)'], ['tool.exe', 'program or script (not read)']]);
    await refused('commands.zip', makeZip([['a.miucommand', '{}'], ['b.miucommand', 'nope']]), 'unknown_miucommand');
    await refused('stuff.zip', makeZip([['notes.txt', 'nothing here']]), 'unknown_zip');
    await assert.rejects(() => upload('stuff.zip', makeZip([['notes.txt', 'nothing here']])), /Mix It Up command \(\.miucommand\)/);
});

test('upload: one file after another adds up in the preview, and the same command twice is one', () => {
    const cache = createPreviewCache();
    const add = (command, fileName) => cache.add(7, { bundle: parse(command), fileName, kind: 'mixitup-command', skipped: [] });
    add(M.chatCommand(), 'hello.miucommand');
    add(M.chatCommand({ n: 2, name: 'Bye', triggers: ['bye'] }), 'bye.miucommand');
    add(M.otherCommand('TimerCommandModel', 3, 3, 'Reminder'), 'timer.miucommand');
    add(M.otherCommand('TimerCommandModel', 3, 3, 'Reminder'), 'timer.miucommand');
    const p = add(M.chatCommand({ actions: [M.chat('Hello again $username')] }), 'hello.miucommand');
    assert.deepEqual(p.bundles.mixitup.commands.map((c) => [c.name, c.actions[0].text]), [['!hello', 'Hello again {user.name}'], ['!bye', 'Hello {user.name}']]);
    assert.deepEqual(p.bundles.mixitup.dropped.map((d) => d.name), ['Reminder']);

    // The same !command from a typed list wins over Mix It Up's, as it does over every bot.
    const d = dedupeCommands([parseTypedList('!hello = Hi from the list'), p.bundles.mixitup], {});
    assert.deepEqual(d.duplicates.map((x) => [x.name, x.kept, x.others]), [['!hello', 'list', ['mixitup']]]);
});

test('a key or password in a file never reaches the preview', async () => {
    const r = await upload('leaky.miucommand', M.fileOf(M.chatCommand({ actions: [M.chat(`My key is ${FAKE.oauth}`), M.chat('Hello $username'), M.action('WebRequest', { Url: `https://api.example/hook?token=${FAKE.refresh}` })],
        over: { AccessToken: FAKE.oauth, ['Pass' + 'word']: FAKE.oauth } })));
    const text = JSON.stringify(r.bundle);
    for (const s of Object.values(FAKE)) assert.equal(text.includes(s), false, 'a fake secret survived');
    assert.deepEqual(scanForSecrets(r.bundle), []);
    assert.ok(r.bundle.stripped.fields >= 2 && r.bundle.stripped.values >= 1, JSON.stringify(r.bundle.stripped));
    const item = buildPlan([r.bundle], ctx()).items[0];
    assert.ok(item.why.includes('A chat message had no text and was left out. Something in this file looked like a key or password and was taken out, which may be why'), item.why.join(' | '));
});

// ── the page ────────────────────────────────────────────────────────────────────────────────
test('the Import page: where the file comes from, the file picker, and the preview', async () => {
    const plan = planOf(M.chatCommand(), M.chatCommand({ n: 2, name: 'Bye', triggers: ['bye'], actions: [M.chat('Bye $username'), M.overlay(), M.action('StreamingSoftware')] }), M.otherCommand('TimerCommandModel', 3, 3, 'Reminder'));
    const preview = { id: 'p1', files: { mixitup: { name: 'commands.zip', kind: 'mixitup-zip', skipped: [] } }, stripped: {}, duplicates: [], viewers: {}, report: reportOf(plan) };
    const page = await openPage({
        view: 'stream-bot/import', scripts: ['stream-bot-import.js'],
        locals: { active: 'import', pageTitle: 'Import', channels: [], history: [{ id: 3, sources: 'mixitup,firebot', fileNames: null, summary: {}, createdAt: '2026-12-01T10:00:00Z' }], rewards: [], categories: CATEGORIES, words: [], canRecreate: false,
            twitchTerms: { connected: false, scopeOk: false }, uploadMb: 20, publicLookup: { login: null, auto: false }, importData: pageJson({ preview, categories: CATEGORIES }) },
    });
    const help = page.$$('details.cf-expand').find((d) => d.querySelector('summary')?.textContent.trim() === 'Mix It Up');
    assert.ok(help, 'Which file to upload has a Mix It Up entry');
    assert.match(help.textContent, /\.miucommand/);
    assert.doesNotMatch(help.textContent, /!/, 'plain wording');
    assert.match(page.$('#sbi-file').getAttribute('accept'), /(^|,)\.miucommand(,|$)/);
    assert.equal(page.$('#sbi-file').hasAttribute('multiple'), false, 'one file at a time, as for every other bot');
    assert.match(page.html, /From Mix It Up and Firebot/, 'a past import says where it came from');
    assert.match(page.text('#sbi-files'), /Mix It Up: commands\.zip\s*Mix It Up commands \(zip\)/);
    assert.match(page.text('#sbi-group-as_is'), /!hello/);
    assert.match(page.text('#sbi-group-changed'), /!bye[\s\S]*Left out: Something shown on a Mix It Up overlay\.[\s\S]*Left out: Streaming Software \(not read from Mix It Up\)\./);
    assert.match(page.text('#sbi-group-skipped'), /Reminder[\s\S]*Not imported: it is a Mix It Up timer command, and this import reads chat commands only/);
    assert.match(page.text('#sbi-byhand'), /Mix It Up steps the import does not read/);
});

// ── files written to do harm, or badly ──────────────────────────────────────────────────────
test('a very long command costs no more than its length: the name table is made once, and the steps past the limit are only counted', () => {
    const counters = new Map(Array.from({ length: 4000 }, (_, i) => [`counter number ${i}`, `counter_number_${i}`]));
    const names = { counters, args: new Map([['who', 1]]) };
    assert.equal(mixItUpNames(names), mixItUpNames(names), 'one table for one command, however many texts it has');
    assert.equal(mixItUpNames({}), mixItUpNames({ counters: new Map() }), 'and one for every command without names of its own');
    assert.notEqual(mixItUpNames(names), mixItUpNames({}));
    // 4,000 texts full of "$", against 4,000 counter names. Each "$" walks one path of letters, so this is quick on any machine;
    // with a table rebuilt and searched for every text it took minutes. The bound is far above what it needs.
    const text = `${'$counter number 3999 and $counter number 7display, $who, $username, $nothing and $ '.repeat(20)}`;
    const t0 = Date.now();
    let last = null;
    for (let i = 0; i < 4000; i++) last = translateMixItUp(text, names);
    assert.ok(Date.now() - t0 < 20000, `4,000 texts took ${Date.now() - t0} ms`);
    assert.ok(last.text.startsWith('{sdb:get:counter_number_3999} and {sdb:get:counter_number_7}, {arg1}, {user.name}, $nothing and $ '));
    assert.equal(translateMixItUp('$counter number 39990', names).text, '{sdb:get:counter_number_3999}0', 'the longest name wins');

    // The review's file: 4,000 counter steps and 4,000 chat steps in one command.
    const heavy = M.chatCommand({ actions: [...Array.from({ length: 4000 }, (_, i) => M.counter(`Counter number ${i}`, 0, '1')), ...Array.from({ length: 4000 }, (_, i) => M.chat(`$counter number ${i} of $counter number ${3999 - i}`))] });
    const t1 = Date.now();
    const c = one(heavy);
    assert.ok(Date.now() - t1 < 20000, `the heavy command took ${Date.now() - t1} ms`);
    assert.equal(c.actions.length, LIMITS.steps);
    assert.ok(c.notes.includes('Only its first 100 steps were read, choices included, because one automation holds no more. The steps after them were left out'), c.notes.slice(-2).join(' | '));
    // The message that is deleted first is a step too, and choices count as steps: the automation is never over the limit.
    const full = itemOf(M.chatCommand({ requirements: [M.role(100), M.settings(true)], actions: Array.from({ length: 60 }, () => M.random([M.chat('a'), M.chat('b'), M.chat('c')])) }));
    assert.deepEqual([full.status, full.target.system], ['changed', 'automation']);
    assert.ok(full.why.includes('Only its first 100 steps were read, choices included, because one automation holds no more. The steps after them were left out'), full.why.join(' | '));
});

test('who may use a command is never widened by a requirement that cannot be read', () => {
    const typed = (kind, fields) => ({ $type: `MixItUp.Base.Model.Requirements.${kind}RequirementModel, MixItUp.Base`, ...fields });
    const rolesOf = (Requirements) => { const c = one(M.chatCommand({ over: { Requirements } })); return [c.roles, c.notes.filter((n) => /only you can use it/.test(n)).length]; };
    const YOU = [['broadcaster'], 1];
    // Truly no requirement: everyone.
    const bare = M.chatCommand();
    delete bare.Requirements;
    assert.deepEqual(one(bare).roles, []);
    assert.deepEqual(rolesOf({ Requirements: [] }), [[], 0]);
    assert.deepEqual(rolesOf([]), [[], 0]);
    // The list on its own, and a role without its type name, are read as what they are.
    assert.deepEqual(rolesOf([M.role(800), M.cooldown(0, 5)]), [['moderator', 'broadcaster'], 0]);
    assert.deepEqual(one(M.chatCommand({ over: { Requirements: [M.role(800), M.cooldown(0, 5)] } })).cooldown, { global: 5, user: 0 });
    assert.deepEqual(rolesOf({ Requirements: [{ ...M.role(800), $type: undefined }] }), [['moderator', 'broadcaster'], 0]);
    assert.deepEqual(rolesOf({ Requirements: [{ ...M.role(600), $type: 'Something.Else, Lib' }] }), [['subscriber', 'moderator', 'broadcaster'], 0]);
    // Everything else that is there and cannot be read: only the streamer, and it is said.
    for (const [label, bad] of Object.entries({
        'a role with no number': { Requirements: [typed('Role', { UserRoleList: [] })] },
        'a role of null': { Requirements: [{ ...M.role(800), UserRole: null }] },
        'a role of an empty text': { Requirements: [{ ...M.role(800), UserRole: '' }] },
        'a role that is an object': { Requirements: [{ ...M.role(800), UserRole: { value: 800 } }] },
        'a role the credential check took out': { Requirements: [{ ...M.role(800), UserRole: FAKE.oauth }] },
        'a role list that is no list': { Requirements: [{ ...M.role(800), UserRoleList: 'Moderator' }] },
        'a requirement with no type and no role': { Requirements: [M.role(800), { Something: true }] },
        'a typed requirement of a kind nobody knows, after a role that was read': { Requirements: [M.role(100), typed('FollowAge', { Days: 30 })] },
        'a typed requirement of a kind nobody knows, on its own': [typed('SomethingNew', {})],
        'a typed requirement of a known kind with a longer type name': { Requirements: [{ $type: 'MixItUp.Base.Model.Requirements.RoleV2RequirementModel, MixItUp.Base, Version=1.0, Culture=neutral', Level: 3 }] },
        'a requirement with no type, in a plain list': [{ Amount: 5 }],
        'a requirement that is null': { Requirements: [M.role(800), null] },
        'a requirement that is a text': { Requirements: ['Moderator'] },
        'a list in a list': { Requirements: [[M.role(800)]] },
        'a set with no list': {},
        'a set whose list is null': { Requirements: null },
        'a set whose list is a text': { Requirements: 'Moderator' },
        'a set that is null': null,
        'a set that is a text': 'Moderator',
        'a set that is a number': 7,
        'a set the credential check took out': FAKE.oauth,
    })) assert.deepEqual(rolesOf(bad), YOU, label);
    const mixed = one(M.chatCommand({ over: { Requirements: { Requirements: [M.role(400), { Something: true }] } } }));
    assert.deepEqual([mixed.roles, !!mixed.regulars, mixed.restricted], [['broadcaster'], false, true], 'not the regulars group either');
    const item = itemOf(M.chatCommand({ over: { Requirements: 'Moderator' } }));
    assert.ok(item.why.includes('One of its requirements could not be read, so here only you can use it: change the role condition before you turn it on'), item.why.join(' | '));
    assert.equal(item.target.system === 'channel_command' ? item.target.broadcasterOnly : item.target.draft.conditions.some((x) => x.type === 'role' && x.roles.join() === 'broadcaster'), true);
});

test('a group of hundreds of thousands of steps is read without an error (Mix It Up and Firebot)', () => {
    const lots = Array.from({ length: 200000 }, () => ({ $type: 'MixItUp.Base.Model.Actions.OverlayActionModel, MixItUp.Base', Enabled: true }));
    const c = one(M.chatCommand({ actions: [M.chat('first'), M.group(lots), M.random([M.group(lots), M.chat('x')])] }));
    assert.deepEqual(c.actions, [{ type: 'chat.send', platform: 'event', text: 'first' }]);
    assert.equal(c.gaps.length, 98, 'the steps inside the limit are listed one by one');
    assert.deepEqual(c.notes, ['Only its first 100 steps were read, choices included, because one automation holds no more. The steps after them were left out']);
    const direct = convertActions([M.group(lots)], {});
    assert.equal(direct.gaps.length, 99);
    // Firebot's lists have the same helper: 200,000 effects it has no match for, inside one "run effect list".
    const fb = convertEffects([{ type: 'firebot:run-effect-list', effectList: { list: Array.from({ length: 200000 }, () => ({ type: 'firebot:no-such-effect' })) } }], { counters: new Map() });
    assert.equal(fb.gaps.length, 200000);
});

test('a chat line that the chat connection would run as a command is never sent as a message', () => {
    const lines = ['/me /ban somebody', '/me   .timeout somebody 600', '.ban somebody', '/w somebody hello', '/delete 1234', '/block somebody', '/color red', '/pin', '/vips', '\\ban somebody', '  /unban somebody',
        '.5 seconds left', '/', '/me', '/me /me /mod somebody', '.me /ban somebody', '/clear everything', '/announce Hello'];
    const c = one(M.chatCommand({ actions: lines.map((l) => M.chat(l)) }));
    assert.deepEqual(c.actions, [], 'not one of them became a step');
    assert.deepEqual(c.gaps.map((g) => g.gap), lines.map(() => 'chat.slash'));
    const item = itemOf(M.chatCommand({ actions: [M.chat('Hello'), M.chat('/me /ban somebody')] }));
    assert.equal(JSON.stringify(item.target).includes('/ban'), false);
    assert.match(item.why.join(' | '), /Left out: /);
    // Lines that are messages stay messages.
    const fine = one(M.chatCommand({ actions: [M.chat('/me waves'), M.chat('...and then'), M.chat('Type /help in the game'), M.chat('https://maplehollow.example/links'), M.chat('/clear'), M.chat('.clear '), M.chat('/me /clear')] }));
    assert.deepEqual(fine.actions.map((s) => [s.type, s.text]), [['chat.send', 'waves'], ['chat.send', '...and then'], ['chat.send', 'Type /help in the game'], ['chat.send', 'https://maplehollow.example/links'],
        ['chat.clear', undefined], ['chat.clear', undefined], ['chat.clear', undefined]]);
    assert.deepEqual(fine.gaps, []);
});

test('a chat step with no text is said to be empty, not to have held a password', () => {
    const noText = (over) => { const a = M.chat('x', over); delete a.ChatText; return a; };
    const c = one(M.chatCommand({ actions: [M.chat('Hello'), noText(), { ...M.chat('x'), ChatText: null }] }));
    assert.deepEqual(c.actions, [{ type: 'chat.send', platform: 'event', text: 'Hello' }]);
    assert.deepEqual(c.notes, ['A chat message with no text was left out']);
    const item = itemOf(M.chatCommand({ actions: [noText()] }));
    assert.equal(item.status, 'skipped');
    assert.doesNotMatch(item.why.join(' | '), /key or password/);
    assert.match(item.why.join(' | '), /A chat message with no text was left out/);
});

test('a Mix It Up command inside a Firebot archive is listed, not dropped without a word', async () => {
    const zip = makeZip([...[...firebotFiles()].map(([k, v]) => [k, v]), ['extra/hello.miucommand', M.fileOf(M.chatCommand())]], { prefix: 'Main/' });
    const r = await upload('profile.zip', zip);
    assert.equal(r.kind, 'firebot-profile');
    assert.equal(r.bundle.source, 'firebot');
    assert.deepEqual(r.skipped.filter((x) => /miucommand/.test(x.path)), [{ path: 'Main/extra/hello.miucommand', reason: 'Mix It Up command: upload it on its own (not read)' }]);
    assert.equal(JSON.stringify(r.bundle).includes('Hello {user.name}'), false, 'and nothing of it is in the Firebot import');
});

test('the same command twice in one upload is one command, and the copy is listed', async () => {
    const first = M.chatCommand({ n: 5, name: 'Hello', triggers: ['hello'], actions: [M.chat('first')] });
    const second = M.chatCommand({ n: 5, name: 'Hello again', triggers: ['hello'], actions: [M.chat('second'), M.sound('C:\\Sounds\\ding.mp3')] });
    const noId = (text) => ({ ...M.chatCommand({ name: 'Nameless', triggers: ['nameless'], actions: [M.chat(text)] }), ID: M.NO_ID });
    const timer = M.otherCommand('TimerCommandModel', 3, 9, 'Reminder');
    const zip = makeZip([['a.miucommand', M.fileOf(first)], ['b.miucommand', M.fileOf(second)], ['c.miucommand', M.fileOf(noId('one'))], ['d.miucommand', M.fileOf(noId('two'))], ['e.miucommand', M.fileOf(noId('three'))],
        ['f.miucommand', M.fileOf(timer)], ['g.miucommand', M.fileOf(timer)]]);
    const b = (await upload('commands.zip', zip)).bundle;
    assert.deepEqual(b.commands.map((c) => [c.sourceId, c.actions[0].text]), [[M.guid(5), 'second'], ['name:Nameless', 'three']]);
    assert.deepEqual(b.media.map((m) => m.path), ['C:\\Sounds\\ding.mp3']);
    assert.deepEqual(b.dropped.map((d) => [d.category, d.name, d.reason.split(':')[0]]), [['commands', '!hello', 'Not imported twice'], ['commands', '!nameless', 'Not imported twice'], ['commands', '!nameless', 'Not imported twice'],
        ['timers', 'Reminder', 'Not imported']]);
    const plan = buildPlan([b], ctx());
    assert.equal(new Set(plan.items.map((i) => `${i.kind}|${i.sourceId}`)).size, plan.items.length, 'no two lines of the plan share an id');
    assert.equal(plan.items.filter((i) => i.kind === 'command').length, 2);
    // The same in one file that holds a list of commands.
    assert.equal((await upload('both.json', Buffer.from(JSON.stringify([first, second])))).bundle.commands.length, 1);
});
