import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, usesPremium, withoutPremium, plainText } from '../core/stream-bot/tts/parse.js';
import { ttsPlusWithDefaults, cleanTtsPlus, decideSource, needsReview, allowedFor, TTS2_DEFAULTS } from '../core/stream-bot/tts/settings.js';
import { licenceOf, effectiveLibrary, defaultTagFor } from '../core/stream-bot/tts/library.js';
import { createTtsQueue } from '../core/stream-bot/tts/queue.js';
import { parseRemote, createOverlayRemote } from '../core/stream-bot/tts/remote.js';
import { stripCheers, parseModCommand } from '../core/stream-bot/tts/index.js';

/*
 * Wave F text to speech 2, the pure parts: the voice-tag and sound-bite parser with its caps, the settings and per-source
 * minimums with featured ("premium") pricing, the YouTube no-points rule, the voice licences and library, the queue's hold,
 * moderator review, pause / mute / skip / clear / replay with refunds through a mocked settle, and the remote-control messages.
 * No database, no chat, no audio.
 */
const voices = new Map([['amy', 'amy'], ['ryan', 'ryan'], ['michael', 'kokoro_am_michael']]);
const sounds = new Map([['airhorn', '0123456789abcdef'], ['boo', 'fedcba9876543210']]);
const premiumSet = new Set(['kokoro_am_michael']);
const isPremium = (v) => premiumSet.has(v);

test('voice tags switch voices; unknown "word:" and links stay text; the start voice reads the untagged part', () => {
    const p = parseMessage('hello there amy: hi friends note: this https://example.com/x ryan: bye', { voices, sounds, startVoice: 'joe' });
    assert.deepEqual(p.parts, [
        { kind: 'speech', voice: 'joe', text: 'hello there' },
        { kind: 'speech', voice: 'amy', text: 'hi friends note: this https://example.com/x' },
        { kind: 'speech', voice: 'ryan', text: 'bye' },
    ]);
    assert.deepEqual(p.voicesUsed, ['amy', 'ryan']);
    assert.equal(plainText(p), 'hello there hi friends note: this https://example.com/x bye');
    // A tag must be followed by a space or the end, and start the message or follow a space.
    assert.equal(parseMessage('amy:hello', { voices }).parts[0].text, 'amy:hello');
    assert.equal(parseMessage('xamy: hi', { voices }).parts[0].text, 'xamy: hi');
    assert.equal(parseMessage('AMY: shout', { voices }).parts[0].voice, 'amy', 'tags ignore case');
});

test('sound bites in brackets become sound parts; unknown brackets stay text; caps drop extra tags', () => {
    const p = parseMessage('go (airhorn) team (unknown) (boo)', { voices, sounds, startVoice: 'amy' });
    assert.deepEqual(p.parts.map((x) => x.kind === 'sound' ? `[${x.tag}]` : x.text), ['go', '[airhorn]', 'team (unknown)', '[boo]']);
    assert.deepEqual(p.sounds, ['0123456789abcdef', 'fedcba9876543210']);
    const capped = parseMessage('a (airhorn) (airhorn) (boo) b', { voices, sounds, startVoice: 'amy', caps: { sounds: 2 } });
    assert.equal(capped.sounds.length, 2);
    assert.equal(capped.ignoredSounds, 1);
    assert.equal(plainText(capped), 'a b', 'a dropped tag is not read as text');
    const v = parseMessage('amy: one ryan: two amy: three ryan: four', { voices, sounds, startVoice: 'joe', caps: { voices: 2 } });
    assert.equal(v.ignoredVoices, 2);
    assert.deepEqual(v.parts.map((x) => `${x.voice}=${x.text}`), ['amy=one', 'ryan=two three four']);
    const c = parseMessage('amy: abcdefghij ryan: klmnopqrst', { voices, sounds, caps: { chars: 14 } });
    assert.equal(c.truncated, true);
    assert.equal(c.chars, 14);
    assert.deepEqual(c.parts.map((x) => x.text), ['abcdefghij', 'klmn']);
    assert.deepEqual(parseMessage('', { voices }).parts, []);
});

test('featured voices and sound bites: detection and the standard fallback', () => {
    const p = parseMessage('michael: deep voice (airhorn) amy: normal', { voices, sounds, startVoice: 'ryan' });
    assert.equal(usesPremium(p, isPremium), true);
    assert.equal(usesPremium(parseMessage('amy: hi', { voices, sounds, startVoice: 'ryan' }), isPremium), false);
    assert.equal(usesPremium(parseMessage('just text', { voices, startVoice: 'kokoro_am_michael' }), isPremium), true, 'a featured saved voice counts');
    const down = withoutPremium(p, isPremium, 'ryan');
    assert.deepEqual(down.parts, [{ kind: 'speech', voice: 'ryan', text: 'deep voice' }, { kind: 'speech', voice: 'amy', text: 'normal' }]);
    assert.equal(down.sounds.length, 0);
    assert.equal(down.downgraded, true);
});

test('settings: everything off by default; featured minimums never below standard; command clashes refused', () => {
    const d = ttsPlusWithDefaults(undefined);
    assert.equal(d.enabled, false);
    for (const k of Object.keys(TTS2_DEFAULTS.sources)) assert.equal(d.sources[k].on, false, k);
    const raised = ttsPlusWithDefaults({ sources: { chat: { cost: 500, premiumCost: 100 }, bits: { min: 300, premiumMin: 50 }, resub: { minMonths: 6, premiumMonths: 2 } } });
    assert.equal(raised.sources.chat.premiumCost, 500);
    assert.equal(raised.sources.bits.premiumMin, 300);
    assert.equal(raised.sources.resub.premiumMonths, 6);
    const clash = cleanTtsPlus({ sources: { chat: { command: 'voice' } }, viewerVoice: { command: 'voice' } });
    assert.equal(clash.ok, false);
    assert.match(clash.errors[0], /different words/);
    const dupTags = cleanTtsPlus({ library: { voices: { amy: { on: true, tag: 'x' }, ryan: { on: true, tag: 'x' } } } });
    assert.equal(dupTags.ok, false);
    const both = ttsPlusWithDefaults({ sources: { points: { rewards: [{ platform: 'twitch', id: 'r1' }], premiumRewards: [{ platform: 'twitch', id: 'r1' }] } } });
    assert.deepEqual(both.sources.points.rewards, [], 'a reward in both lists counts as featured');
    const keep = cleanTtsPlus({ sources: { bits: { on: true } } }, { enabled: true, sources: { chat: { on: true, cost: 42 } } });
    assert.equal(keep.value.enabled, true);
    assert.equal(keep.value.sources.chat.cost, 42, 'keys left out keep their saved value');
    assert.equal(keep.value.sources.bits.on, true);
});

test('per-source minimums and featured pricing', () => {
    const s = ttsPlusWithDefaults({ enabled: true, sources: {
        chat: { on: true, cost: 100, premiumCost: 300 }, bits: { on: true, min: 100, premiumMin: 500 }, tips: { on: true, min: 2, premiumMin: 5 },
        resub: { on: true, minMonths: 3, premiumMonths: 12 }, kicks: { on: true, min: 50, premiumMin: 200 },
        points: { on: true, rewards: [{ platform: 'twitch', id: 'std' }], premiumRewards: [{ platform: 'kick', id: 'prem' }] }, extension: { on: true, cost: 50, premiumCost: 150 } } });
    assert.deepEqual(decideSource({ source: 'chat', platform: 'twitch', premium: false, s }), { ok: true, reason: null, premiumOk: true, cost: 100 });
    assert.equal(decideSource({ source: 'chat', platform: 'kick', premium: true, s }).cost, 300);
    assert.deepEqual(decideSource({ source: 'bits', platform: 'twitch', amount: 99, s }), { ok: false, reason: 'below', premiumOk: false, cost: 0 });
    assert.deepEqual(decideSource({ source: 'bits', platform: 'twitch', amount: 100, s }), { ok: true, reason: null, premiumOk: false, cost: 0 });
    assert.equal(decideSource({ source: 'bits', platform: 'twitch', amount: 500, s }).premiumOk, true);
    assert.equal(decideSource({ source: 'tips', platform: 'kofi', amount: 1.99, s }).ok, false);
    assert.equal(decideSource({ source: 'tips', platform: 'kofi', amount: 5, s }).premiumOk, true);
    assert.equal(decideSource({ source: 'resub', platform: 'twitch', months: 2, s }).reason, 'below');
    assert.equal(decideSource({ source: 'resub', platform: 'twitch', months: 12, s }).premiumOk, true);
    assert.equal(decideSource({ source: 'kicks', platform: 'kick', amount: 199, s }).premiumOk, false);
    assert.deepEqual(decideSource({ source: 'points', platform: 'twitch', rewardId: 'std', s }), { ok: true, reason: null, premiumOk: false, cost: 0 });
    assert.equal(decideSource({ source: 'points', platform: 'kick', rewardId: 'prem', s }).premiumOk, true);
    assert.equal(decideSource({ source: 'points', platform: 'twitch', rewardId: 'other', s }).reason, 'not_linked');
    assert.equal(decideSource({ source: 'points', platform: 'twitch', rewardId: 'prem', s }).reason, 'not_linked', 'a reward id is per platform');
    assert.equal(decideSource({ source: 'extension', platform: 'twitch', premium: true, s }).cost, 150);
    assert.equal(decideSource({ source: 'extension', platform: 'kick', s }).ok, false, 'the extension is Twitch only');
    const off = ttsPlusWithDefaults({ enabled: false, sources: { chat: { on: true } } });
    assert.equal(decideSource({ source: 'chat', platform: 'twitch', s: off }).reason, 'off', 'the main switch covers every source');
    assert.equal(decideSource({ source: 'automation', platform: 'bot', s: off }).ok, true, 'the streamer\'s own steps always read');
});

test('YouTube never costs or earns points: only its own free row, and no paid source through YouTube', () => {
    const s = ttsPlusWithDefaults({ enabled: true, sources: { chat: { on: true, cost: 100, premiumCost: 300 }, youtube: { on: true, premium: false }, tips: { on: true, min: 0 }, extension: { on: true } } });
    assert.deepEqual(decideSource({ source: 'youtube', platform: 'youtube', premium: true, s }), { ok: true, reason: null, premiumOk: false, cost: 0 });
    assert.equal(decideSource({ source: 'chat', platform: 'youtube', s }).reason, 'youtube', 'the points row refuses YouTube');
    assert.equal(decideSource({ source: 'tips', platform: 'youtube', amount: 50, s }).reason, 'youtube', 'Super Chats are not read');
    assert.equal(decideSource({ source: 'extension', platform: 'youtube', s }).reason, 'youtube');
    const allowPremium = ttsPlusWithDefaults({ enabled: true, sources: { youtube: { on: true, premium: true } } });
    assert.deepEqual(decideSource({ source: 'youtube', platform: 'youtube', premium: true, s: allowPremium }), { ok: true, reason: null, premiumOk: true, cost: 0 });
    assert.equal(decideSource({ source: 'youtube', platform: 'youtube', s: ttsPlusWithDefaults({ enabled: true }) }).reason, 'off');
});

test('review and who-may-send', () => {
    assert.equal(needsReview({ approval: 'none' }, []), false);
    assert.equal(needsReview({ approval: 'all' }, ['moderator']), true);
    assert.equal(needsReview({ approval: 'viewers' }, []), true);
    assert.equal(needsReview({ approval: 'viewers' }, ['vip']), false);
    assert.equal(needsReview({ approval: 'viewers' }, ['broadcaster']), false);
    assert.equal(allowedFor('mods', ['vip']), false);
    assert.equal(allowedFor('vips', ['vip']), true);
    assert.equal(allowedFor('subs', ['subscriber']), true);
    assert.equal(allowedFor('subs', []), false);
    assert.equal(allowedFor('everyone', []), true);
});

test('voice licences are read from the model card; only free-to-use voices are on by default', () => {
    assert.equal(licenceOf('* License: public domain').kind, 'open');
    assert.equal(licenceOf('* License: CC0').kind, 'open');
    assert.equal(licenceOf('* License: https://creativecommons.org/licenses/by/4.0/').kind, 'attribution');
    assert.equal(licenceOf('* License: CC-BY-SA 4.0 International').kind, 'attribution');
    assert.equal(licenceOf('* License: CC BY-NC-SA 4.0').kind, 'noncommercial');
    assert.equal(licenceOf('* License: https://creativecommons.org/licenses/by-nc/4.0/').kind, 'noncommercial');
    assert.equal(licenceOf('* License: https://www.cstr.ed.ac.uk/projects/blizzard/2013/lessac_blizzard2013/license.html').kind, 'restricted');
    assert.equal(licenceOf('* License: See URL').kind, 'unknown');
    assert.equal(licenceOf('* License: https://www.apache.org/licenses/LICENSE-2.0.txt').kind, 'open');
    assert.equal(defaultTagFor('kokoro_am_michael'), 'michael');
    assert.equal(defaultTagFor('amy_low'), 'amy_low');
    const catalog = [
        { id: 'joe', label: 'Joe', engine: 'piper', licence: { kind: 'open' }, defaultTag: 'joe', defaultOn: true, defaultPremium: false },
        { id: 'ryan', label: 'Ryan', engine: 'piper', licence: { kind: 'noncommercial' }, defaultTag: 'ryan', defaultOn: false, defaultPremium: false },
        { id: 'kokoro_am_michael', label: 'Michael', engine: 'kokoro', licence: { kind: 'open' }, defaultTag: 'michael', defaultOn: true, defaultPremium: true },
    ];
    const lib = effectiveLibrary(ttsPlusWithDefaults({}), catalog, [{ id: '0123456789abcdef', name: 'Air Horn' }]);
    assert.equal(lib.enabled('ryan'), false, 'non-commercial voices start off');
    assert.equal(lib.defaultVoice, 'joe', 'the default is the first standard voice switched on');
    assert.equal(lib.isPremium('kokoro_am_michael'), true);
    assert.equal(lib.voiceTags.get('michael'), 'kokoro_am_michael');
    assert.equal(lib.soundTags.size, 0, 'sound bites start off');
    assert.equal(lib.sounds[0].tag, 'air_horn');
    const mine = effectiveLibrary(ttsPlusWithDefaults({ library: { voices: { ryan: { on: true, tag: 'bob' }, joe: { on: false } }, sounds: { '0123456789abcdef': { on: true, tag: 'horn' } }, defaultVoice: 'ryan' } }), catalog,
        [{ id: '0123456789abcdef', name: 'Air Horn' }]);
    assert.equal(mine.byTag('bob'), 'ryan');
    assert.equal(mine.defaultVoice, 'ryan');
    assert.equal(mine.enabled('joe'), false);
    assert.equal(mine.soundTags.get('horn'), '0123456789abcdef');
});

function queueHarness(o = {}) {
    let t = 1_000_000;
    const played = [];
    const settled = [];
    const controls = [];
    const reviews = [];
    const q = createTtsQueue({
        now: () => t, timers: false,
        play: async (pid, it, { replay }) => { played.push([it.display, replay]); return o.fail ? { ok: false, detail: 'synthesis failed' } : { ok: true }; },
        settle: async (pid, it, how, why) => { settled.push([it.display, how, why]); },
        onControl: (pid, a) => controls.push(a), onReview: (pid, b) => reviews.push(b.display),
    });
    return { q, played, settled, controls, reviews, advance: (ms) => { t += ms; }, tick: async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); } };
}

test('queue: plays at once without review; a failure is given back', async () => {
    const h = queueHarness();
    const r = h.q.add(7, { display: 'hello', payment: { kind: 'points' }, cost: 100 });
    assert.equal(r.status, 'waiting');
    await h.tick();
    assert.deepEqual(h.played, [['hello', false]]);
    assert.deepEqual(h.settled, [['hello', 'done', null]]);
    const f = queueHarness({ fail: true });
    f.q.add(7, { display: 'oops', payment: { kind: 'points' }, cost: 100 });
    await f.tick();
    assert.deepEqual(f.settled, [['oops', 'refund', 'synthesis failed']]);
});

test('queue: hold N seconds, skip during the hold drops it silently and gives it back', async () => {
    const h = queueHarness();
    const a = h.q.add(7, { display: 'held one', holdSec: 10 });
    const b = h.q.add(7, { display: 'held two', holdSec: 10 });
    assert.equal(a.status, 'held');
    h.q.tick();
    await h.tick();
    assert.deepEqual(h.played, []);
    await h.q.skip(7, a.id);
    assert.deepEqual(h.settled, [['held one', 'refund', 'skipped before it was read']]);
    assert.deepEqual(h.controls, [], 'a dropped message never reaches the page');
    h.advance(10_000);
    h.q.tick();
    await h.tick();
    assert.deepEqual(h.played, [['held two', false]]);
    void b;
});

test('queue: moderator approval: approve plays at once, reject refunds, the review hook fires', async () => {
    const h = queueHarness();
    const a = h.q.add(7, { display: 'needs a mod', needsApproval: true, holdSec: 30, payment: { kind: 'channel_points' } });
    const b = h.q.add(7, { display: 'not this one', needsApproval: true, payment: { kind: 'points' }, cost: 300 });
    assert.equal(a.status, 'review');
    assert.deepEqual(h.reviews, ['needs a mod', 'not this one']);
    assert.equal(h.q.view(7).review.length, 2);
    assert.equal((await h.q.approve(7, a.id, 'mod')).ok, true);
    await h.tick();
    assert.deepEqual(h.played, [['needs a mod', false]], 'approval skips the remaining hold');
    assert.deepEqual(h.settled[0], ['needs a mod', 'done', null]);
    assert.equal((await h.q.reject(7, b.id, 'mod')).ok, true);
    assert.deepEqual(h.settled[1], ['not this one', 'refund', 'turned down by mod']);
    assert.equal((await h.q.reject(7, b.id, 'mod')).ok, false, 'only once');
});

test('queue: pause holds everything, resume releases; mute, skip, clear and replay reach the page', async () => {
    const h = queueHarness();
    h.q.pause(7);
    h.q.add(7, { display: 'one' });
    h.q.add(7, { display: 'two', payment: { kind: 'points' }, cost: 10 });
    await h.tick();
    assert.deepEqual(h.played, []);
    assert.equal(h.q.view(7).paused, true);
    h.q.resume(7);
    await h.tick();
    assert.deepEqual(h.played.map((p) => p[0]), ['one', 'two']);
    h.q.mute(7); h.q.unmute(7);
    await h.q.skip(7);
    h.q.pause(7);
    h.q.add(7, { display: 'three', payment: { kind: 'points' }, cost: 10 });
    const c = await h.q.clear(7, 'mod');
    assert.equal(c.cleared, 1);
    assert.deepEqual(h.settled.at(-1), ['three', 'refund', 'cleared by mod']);
    assert.deepEqual(h.controls, ['pause', 'resume', 'mute', 'unmute', 'skip', 'pause', 'clear']);
    const r = await h.q.replay(7);
    assert.equal(r.ok, true);
    assert.deepEqual(h.played.at(-1), ['two', true], 'replay reads the last message again, flagged as a replay');
    assert.equal(h.settled.filter((s) => s[0] === 'two').length, 1, 'a replay is never charged or given back again');
    h.advance(11 * 60_000);
    assert.equal((await h.q.replay(7)).ok, false, 'nothing after ten minutes');
});

test('queue: a full queue refuses more', () => {
    const h = queueHarness();
    h.q.pause(7);
    for (let i = 0; i < 30; i++) assert.equal(h.q.add(7, { display: `m${i}` }).ok, true);
    assert.deepEqual(h.q.add(7, { display: 'too many' }), { ok: false, error: 'full' });
});

test('remote-control messages: TTS and overlay actions are checked; hidden overlays stay hidden for pages that open later', () => {
    assert.deepEqual(parseRemote({ what: 'tts', action: 'skip' }), { ok: true, what: 'tts', action: 'skip', overlay: null, value: null });
    assert.deepEqual(parseRemote({ what: 'tts', action: 'volume', value: '35' }), { ok: true, what: 'tts', action: 'volume', overlay: null, value: 35 });
    assert.equal(parseRemote({ what: 'tts', action: 'volume', value: 101 }).ok, false);
    assert.equal(parseRemote({ what: 'tts', action: 'explode' }).ok, false);
    assert.deepEqual(parseRemote({ what: 'overlay', action: 'hide', overlay: '12' }), { ok: true, what: 'overlay', action: 'hide', overlay: 12, value: null });
    assert.equal(parseRemote({ what: 'overlay', action: 'hide' }).ok, false);
    assert.equal(parseRemote({ what: 'overlay', action: 'delete', overlay: 3 }).ok, false);
    assert.equal(parseRemote(null).ok, false);
    const frames = [];
    const r = createOverlayRemote();
    const entry = { overlay: { id: 12 }, clients: new Set() };
    r.plugin.bind({ entry: (id) => (id === 12 ? entry : null), sendAll: (e, ev, d) => { frames.push([ev, d]); return 2; } });
    assert.deepEqual(r.control({ id: 12 }, 'toggle'), { ok: true, action: 'hide', hidden: true, pages: 2 });
    assert.deepEqual(frames.pop(), ['remote', { hidden: true }]);
    const late = [];
    r.plugin.onAttach(entry, { send: (ev, d) => late.push([ev, d]) }, { preview: false });
    assert.deepEqual(late, [['remote', { hidden: true }]]);
    r.plugin.onAttach(entry, { send: (ev, d) => late.push([ev, d]) }, { preview: true });
    assert.equal(late.length, 1, 'a dashboard preview is never hidden');
    assert.equal(r.control({ id: 12 }, 'toggle').hidden, false);
    assert.equal(r.control({ id: 12 }, 'reload').action, 'reload');
    assert.deepEqual(frames.pop(), ['remote', { reload: true }]);
    assert.equal(r.control({ id: 99 }, 'hide').pages, 0, 'an overlay with no page open is remembered as hidden');
    assert.equal(r.isHidden(99), true);
});

test('cheer words are left out; the moderators\' command is parsed', () => {
    assert.equal(stripCheers('Cheer100 good luck Corgo50 on the boss'), 'good luck on the boss');
    assert.equal(stripCheers('cheer1'), '');
    assert.deepEqual(parseModCommand('!ttsmod approve 2'), { action: 'approve', n: 2 });
    assert.deepEqual(parseModCommand('!TTSMOD'), { action: 'status', n: null });
    assert.deepEqual(parseModCommand('!ttsmod volume 40'), { action: 'volume', n: 40 });
    assert.deepEqual(parseModCommand('!ttsmod dance'), { action: 'help' });
    assert.equal(parseModCommand('!tts hello'), null);
    assert.equal(parseModCommand('!speech pause', 'speech').action, 'pause');
});
