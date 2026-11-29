import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldLookalikes, zalgoScore, stylisedShare, countEmotes, numberShare, isFakeRemoval, clipLinks, onlyAllowedClips, slugsToResolve } from '../services/certifried-bot/filter-addons.js';
import { evaluateMessage, cleanAutomodSettings, cleanAddons, runKickAutomod } from '../services/certifried-bot/kick-automod.js';
import { twitchDecision, scheduleSecondPurge } from '../services/certifried-bot/automod.js';
import { PUNISH_RULES, RULE_LABELS, createOffenceLog } from '../services/certifried-bot/filter-punish.js';

/*
 * Wave B filter add-ons (services/certifried-bot/filter-addons.js, kick-automod.js, automod.js): zalgo, emote count, look-alike
 * letters, own and approved clip links, number spam, /me, pretend moderator messages, fancy lettering, the double purge, and
 * !permit for trusted viewers. Pure or with fakes: no chat is sent, nothing is deleted or timed out anywhere real.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('look-alike letters fold to plain ones: leet, Cyrillic, fullwidth, maths and circled letters, accents, hidden spaces', () => {
    assert.equal(foldLookalikes('fr3e c0in'), 'free coin');
    assert.equal(foldLookalikes('ｆｒｅｅ'), 'free');
    assert.equal(foldLookalikes('frее'), 'free', 'Cyrillic е');
    assert.equal(foldLookalikes('𝐟𝐫𝐞𝐞'), 'free');
    assert.equal(foldLookalikes('ⓕⓡⓔⓔ'), 'free');
    assert.equal(foldLookalikes('fréé'), 'free');
    assert.equal(foldLookalikes('f​r​ee'), 'free');
});

test('banned words with "lookalikes" catch disguised spellings; without it they do not', () => {
    const base = { words: 'free followers, scam*' };
    assert.equal(evaluateMessage('get fr3e f0ll0wers now', base), null);
    assert.equal(evaluateMessage('get fr3e f0ll0wers now', { ...base, lookalikes: true })?.rule, 'words');
    assert.equal(evaluateMessage('ｓｃａｍｍｅｒ here', { ...base, lookalikes: true })?.rule, 'words');
    assert.equal(evaluateMessage('a classic stream', { words: 'ass', lookalikes: true }), null, 'still whole words');
});

test('zalgo: stacked marks over the limit are removed; ordinary accents are not', () => {
    const z = `he${'́̂̃̄̅'}llo`;
    assert.equal(zalgoScore(z), 5);
    assert.equal(zalgoScore('café'), 0);
    assert.equal(evaluateMessage(z, { zalgo: true, zalgo_marks: 3 })?.rule, 'zalgo');
    assert.equal(evaluateMessage('café crème', { zalgo: true }), null);
});

test('emote count: Twitch from the IRC positions, Kick from [emote:] tokens; over the limit is removed', () => {
    assert.equal(countEmotes({ twitchEmotes: { 25: ['0-4', '6-10'], 1902: ['12-16'] } }), 3);
    assert.equal(countEmotes({ text: 'hi [emote:37226:KEKW] [emote:1:x] [emote:2:y]', platform: 'kick' }), 3);
    assert.equal(evaluateMessage('Kappa Kappa Kappa', { emote_cap: true, emote_max: 2 }, { emotes: 3 })?.rule, 'emote_cap');
    assert.equal(evaluateMessage('Kappa Kappa', { emote_cap: true, emote_max: 2 }, { emotes: 2 }), null);
});

test('number spam, /me lines, pretend moderator messages and fancy lettering', () => {
    assert.ok(numberShare('555 0199 2233').share > 0.9);
    assert.equal(evaluateMessage('call 555 0199 2233 now', { numbers: true }), null, 'under 70% digits');
    assert.equal(evaluateMessage('5550199223344', { numbers: true })?.rule, 'numbers');
    assert.equal(evaluateMessage('20 20', { numbers: true }), null, 'too few digits');
    assert.equal(evaluateMessage('hello', { me: true }, { action: true })?.rule, 'me');
    assert.equal(evaluateMessage('hello', { me: true }, { action: false }), null);
    for (const t of ['<message deleted>', 'Message removed by a moderator', 'xX was timed out for 600 seconds', 'u have been permanently banned']) {
        assert.ok(isFakeRemoval(t), t);
        assert.equal(evaluateMessage(t, { fake_removal: true })?.rule, 'fake_removal', t);
    }
    assert.equal(isFakeRemoval('i deleted my message'), false);
    assert.ok(stylisedShare('𝐛𝐮𝐲 𝐟𝐨𝐥𝐥𝐨𝐰𝐬') > 0.9);
    assert.equal(evaluateMessage('𝐛𝐮𝐲 𝐟𝐨𝐥𝐥𝐨𝐰𝐬', { stylised: true })?.rule, 'stylised');
    assert.equal(evaluateMessage('plain words here', { stylised: true }), null);
});

test('clip links: own and approved channels pass the link filter; other links and other clips do not', () => {
    const own = 'https://www.twitch.tv/maplehollow_tv/clip/FunnyBraveOtter-abc123';
    assert.deepEqual(clipLinks(own).map((c) => c.channel), ['maplehollow_tv']);
    assert.deepEqual(slugsToResolve('see https://clips.twitch.tv/HappyClip-x1y2'), ['HappyClip-x1y2']);
    const links = { links: true, clips_allow: true, clip_channels: 'friendly_tv' };
    assert.equal(evaluateMessage(`look ${own}`, links, { channel: 'maplehollow_tv' }), null);
    assert.equal(evaluateMessage('kick.com/friendly_tv/clips/clip_01ABCDEF', links, { channel: 'maplehollow_tv' }), null);
    assert.equal(evaluateMessage('https://www.twitch.tv/stranger/clip/X-1', links, { channel: 'maplehollow_tv' })?.rule, 'links');
    assert.equal(evaluateMessage(`${own} and example.com`, links, { channel: 'maplehollow_tv' })?.rule, 'links', 'a clip plus another link');
    assert.equal(evaluateMessage('https://clips.twitch.tv/HappyClip-x1y2', links, { channel: 'maplehollow_tv', clipOwners: { 'HappyClip-x1y2': 'maplehollow_tv' } }), null, 'clips.twitch.tv resolved to the owner');
    assert.equal(evaluateMessage('https://clips.twitch.tv/HappyClip-x1y2', links, { channel: 'maplehollow_tv' })?.rule, 'links', 'unresolved: not allowed');
    assert.equal(evaluateMessage(`look ${own}`, { links: true }, { channel: 'maplehollow_tv' })?.rule, 'links', 'clips_allow off');
    assert.equal(onlyAllowedClips(own, { allowed: [] }), false);
});

test('saves: add-ons are checked and kept when a save does not mention them (the Kick page form)', () => {
    const v = cleanAutomodSettings({ zalgo: true, zalgo_marks: 99, emote_cap: 'on', emote_max: 0, clip_channels: '@Friendly_TV, bad name!, x', double_purge: true, purge_delay: 50 });
    assert.equal(v.ok, true);
    assert.equal(v.value.zalgo_marks, 20);
    assert.equal(v.value.emote_cap, true);
    assert.equal(v.value.emote_max, 1);
    assert.equal(v.value.clip_channels, 'friendly_tv, bad', 'names are split on spaces and commas; "name!" and "x" are not names');
    assert.equal(v.value.purge_delay, 10);
    const kept = cleanAutomodSettings({ links: true }, { zalgo: true, stylised: true, stylised_pct: 40 });
    assert.equal(kept.value.zalgo, true);
    assert.equal(kept.value.stylised_pct, 40);
    assert.equal(cleanAddons({ clip_channels: Array.from({ length: 60 }, (_, i) => `chan${i}`).join(',') }).errors.length, 1);
    for (const r of ['zalgo', 'emote_cap', 'numbers', 'me', 'fake_removal', 'stylised']) { assert.ok(PUNISH_RULES.includes(r)); assert.ok(RULE_LABELS[r]); }
});

test('Twitch: the decision reads the IRC emotes, /me and the channel; a trusted viewer\'s !permit counts', () => {
    const features = { automod: { links: true, emote_cap: true, emote_max: 1, me: true } };
    const tags = { username: 'viewer1', emotes: { 25: ['0-4', '6-10'] } };
    assert.equal(twitchDecision({ message: 'Kappa Kappa', tags, features, channel: '#maple' })?.rule, 'emote_cap');
    assert.equal(twitchDecision({ message: 'waves', tags: { username: 'v', 'message-type': 'action' }, features, channel: '#maple' })?.rule, 'me');
    assert.equal(twitchDecision({ message: '!permit pal', tags: { username: 'helper' }, features, channel: '#maple' })?.rule, undefined, 'not a mod: no permit');
    assert.deepEqual(twitchDecision({ message: '!permit pal', tags: { username: 'helper' }, features, channel: '#maple', trustedPermit: true }), { action: 'permit', name: 'pal' });
});

test('double purge: a second removal is scheduled; a 1-second purge when the viewer may be timed out, else a second delete', async () => {
    const calls = [];
    let fire = null;
    const setTimer = (fn, ms) => { calls.push(['timer', ms]); fire = fn; };
    assert.equal(scheduleSecondPurge({ am: {}, tags: {}, roles: {}, deleteAgain: async () => {}, purge: async () => {}, setTimer }), false, 'off by default');
    assert.equal(scheduleSecondPurge({ am: { double_purge: true, purge_delay: 3 }, tags: { 'user-id': '42' }, roles: {}, setTimer,
        deleteAgain: async () => calls.push(['delete']), purge: async () => { calls.push(['purge']); return { ok: true }; } }), true);
    await fire();
    assert.deepEqual(calls, [['timer', 3000], ['purge']]);
    calls.length = 0;
    scheduleSecondPurge({ am: { double_purge: true }, tags: { 'user-id': '42' }, roles: { mod: true }, setTimer, deleteAgain: async () => calls.push(['delete']), purge: async () => { calls.push(['purge']); return { ok: true }; } });
    await fire();
    assert.deepEqual(calls, [['timer', 2000], ['delete']], 'a moderator is never purged; the message is deleted again');
    calls.length = 0;
    scheduleSecondPurge({ am: { double_purge: true }, tags: { 'user-id': '42' }, roles: {}, setTimer, deleteAgain: async () => calls.push(['delete']), purge: async () => ({ ok: false }) });
    await fire();
    assert.deepEqual(calls, [['timer', 2000], ['delete']], 'the purge failed (no scope): delete again');
});

test('Kick: emotes counted from the text, a second delete after the delay, and a trusted !permit', async () => {
    const settings = { emote_cap: true, emote_max: 1, double_purge: true, purge_delay: 1, links: true };
    const load = async () => settings;
    const deletes = [];
    const timers = [];
    const replies = [];
    const r = await runKickAutomod({ channelPk: 5, channelId: '777', channelName: 'maple', userId: '42', messageId: 'm1', message: '[emote:1:a] [emote:2:b]', username: 'viewer1',
        isMod: false, isBroadcaster: false, reply: (t) => replies.push(t), deleteMessage: async (id) => deletes.push(id), setTimer: (fn, ms) => timers.push([fn, ms]), load,
        offenceLog: createOffenceLog(), trusted: async () => false });
    assert.equal(r, true);
    assert.deepEqual(deletes, ['m1']);
    assert.equal(timers.length, 1);
    assert.equal(timers[0][1], 1000);
    timers[0][0]();
    await new Promise((res) => setImmediate(res));
    assert.deepEqual(deletes, ['m1', 'm1'], 'removed again');
    assert.match(replies[0], /too many emotes/);
    // A trusted viewer's !permit (the stream bot says so) grants the link; a plain viewer's does nothing.
    const permitReplies = [];
    const p1 = await runKickAutomod({ channelPk: 5, channelId: '777', userId: '43', messageId: 'm2', message: '!permit pal', username: 'helper', isMod: false, isBroadcaster: false,
        reply: (t) => permitReplies.push(t), deleteMessage: async () => {}, load, trusted: async (q) => q.command === 'permit' && q.login === 'helper', offenceLog: createOffenceLog() });
    assert.equal(p1, true);
    assert.match(permitReplies[0], /@pal can post a link/);
    const p2 = await runKickAutomod({ channelPk: 5, channelId: '777', userId: '44', messageId: 'm3', message: '!permit pal', username: 'random', isMod: false, isBroadcaster: false,
        reply: () => {}, deleteMessage: async () => {}, load: async () => ({ links: true }), trusted: async () => false, offenceLog: createOffenceLog() });
    assert.equal(p2, false);
});

test('the chat bots pass the live data and look a trusted !permit up only when it can matter', () => {
    const tw = fs.readFileSync(path.join(root, 'services/certifried-bot/automod.js'), 'utf8');
    assert.match(tw, /if \(am0\?\.links && !roles\.mod && parsePermit\(message\)\)/);
    assert.match(tw, /scheduleSecondPurge\(/);
    assert.ok(tw.indexOf('await deleteMessage(tags') < tw.lastIndexOf('scheduleSecondPurge({ am, tags'), 'the second removal comes after the first');
    const off = createOffenceLog();
    assert.equal(off.size(), 0);
});
