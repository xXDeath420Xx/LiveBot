import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMessage, isExempt, cleanAutomodSettings, EXEMPT_DEFAULTS } from '../services/certifried-bot/kick-automod.js';
import { twitchDecision, twitchRoles } from '../services/certifried-bot/automod.js';
import { cleanGiveaway, cleanGiveawayRules, entryDecision, ticketsFor, pickWeighted, rulesOf, DEFAULT_RULES } from '../services/certifried-bot/giveaway.js';
import { kickBadge } from '../services/certifried-bot/kick-client.js';
import {
    validateConfig, defaultConfig, pickVariation, variationMatches, FONTS, EXIT_ANIMATIONS, LABEL_KEYS, LABEL_TITLE,
} from '../core/stream-bot/overlays/config.js';
import { labelLine, sessionLine, goalLine, labelText } from '../core/stream-bot/overlays/widgets.js';
import { createOverlayService } from '../core/stream-bot/overlays/service.js';
import { summarise, daily, streamsFrom, dayOf } from '../core/stream-bot/session.js';
import { tipUrl, cleanTipLinks, publicView, chatLine, TIP_SERVICES } from '../core/stream-bot/tip-links.js';
// Wave G giveaway modes (services/certifried-bot/giveaway.js): the new rule fields at their defaults.
const WG = Object.freeze({ mode: 'keyword', activeMinutes: 10, dropInactive: false, numberMax: 100, claimSeconds: 0, vipLuck: 1, regularLuck: 1, regularHours: 10 });


/*
 * Studio Web part 2 (2026-11-22, studio-web-gaps-report.md), the pure parts:
 *   chat filters   the shared rules (repeats is new), who is skipped per platform, a dashboard save, and the Twitch decision
 *                  (permit, exemptions, emote-only, the old behaviour when nothing is set)
 *   giveaways      the rules, who may enter, tickets, the weighted draw that skips winners
 *   alerts         per-alert font, colours and exit; variation ranges, "exactly", message contains, chance, tie order
 *   labels         the new labels, this stream's numbers and a goal's progress
 *   stats          leaders, per day, per stream
 *   tip links      only https links on the chosen service's own host, the public view and the chat line
 * Database parts: tests/studio-web-giveaways-db.test.js; routes and pages: tests/studio-web-tools-api.test.js.
 */

// ── chat filters ──

test('filters: repeats catch one character over and over and one word again and again, not ordinary messages', () => {
    const s = { repeats: true };
    assert.equal(evaluateMessage('aaaaaaaaaaaa', s)?.rule, 'repeats');
    assert.equal(evaluateMessage('nice!!!!!!!!!!', s)?.rule, 'repeats');
    assert.equal(evaluateMessage('spam Spam spam SPAM spam', s)?.rule, 'repeats');
    assert.equal(evaluateMessage('aaaaaaaaa', s), null, '9 in a row is under the default 10');
    assert.equal(evaluateMessage('the boss is the boss and the end', s), null);
    assert.equal(evaluateMessage('aaaaa', { repeats: true, repeat_chars: 5 })?.rule, 'repeats');
    assert.equal(evaluateMessage('go go go', { repeats: true, repeat_words: 3 })?.rule, 'repeats');
    assert.equal(evaluateMessage('aaaaaaaaaaaa', {}), null, 'off unless switched on');
    // the order: banned words first
    assert.equal(evaluateMessage('scammer aaaaaaaaaaaaa', { repeats: true, words: 'scam*' }).rule, 'words');
});

test('filters: who is skipped; without a setting Twitch skips mods and VIPs and Kick mods only, as before', () => {
    assert.deepEqual({ ...EXEMPT_DEFAULTS.twitch }, { mod: true, vip: true, sub: false });
    assert.equal(isExempt({ broadcaster: true }, { mod: false, vip: false, sub: false }), true, 'the broadcaster always');
    assert.equal(isExempt({ vip: true }, null, 'twitch'), true);
    assert.equal(isExempt({ vip: true }, null, 'kick'), false);
    assert.equal(isExempt({ mod: true }, null, 'kick'), true);
    assert.equal(isExempt({ sub: true }, null, 'twitch'), false);
    assert.equal(isExempt({ sub: true }, { sub: true }, 'twitch'), true);
    assert.equal(isExempt({ mod: true }, { mod: false }, 'twitch'), false, 'moderators can be filtered when the streamer wants');
    assert.equal(isExempt({}, { mod: true, vip: true, sub: true }), false);
});

test('filters: a dashboard save is clamped and cleaned, keeps the Kick-only AI mode, and refuses one-letter banned words', () => {
    const v = cleanAutomodSettings({ links: 'on', caps: true, caps_pct: 400, symbols_pct: -3, repeat_chars: 2, max_len: 9999, words: ' scam* , free followers,scam*, ,', exempt: { sub: true, mod: false }, warn: false, evil: 1 },
        { ai_mode: 'detect' });
    assert.equal(v.ok, true, v.errors.join());
    assert.equal(v.value.links, true);
    assert.equal(v.value.caps_pct, 100);
    assert.equal(v.value.symbols_pct, 10);
    assert.equal(v.value.repeat_chars, 4);
    assert.equal(v.value.max_len, 500);
    assert.equal(v.value.words, 'scam*, free followers');
    assert.deepEqual(v.value.exempt, { mod: false, vip: true, sub: true });
    assert.equal(v.value.warn, false);
    assert.equal(v.value.ai_mode, 'detect');
    assert.equal(v.value.evil, undefined);
    assert.equal(cleanAutomodSettings({ words: 'a, ok' }).ok, false);
    assert.equal(cleanAutomodSettings({ words: 'x'.repeat(4001) }).ok, false);
    const d = cleanAutomodSettings({});
    assert.equal(d.value.warn, true, 'warn defaults on');
    assert.deepEqual(d.value.exempt, { mod: true, vip: true, sub: false });
});

test('filters on Twitch: the rules, !permit for links, exemptions and the emote-only default', () => {
    const tags = (badges = {}, o = {}) => ({ badges, username: 'wren', 'display-name': 'Wren', ...o });
    const feats = { automod: { caps: true, links: true, warn: true } };
    assert.deepEqual(twitchRoles(tags({ founder: '0' })), { broadcaster: false, mod: false, vip: false, sub: true });
    const d = twitchDecision({ message: 'HELLO EVERYONE HOW ARE YOU', tags: tags(), features: feats, channel: '#maple' });
    assert.equal(d.action, 'delete');
    assert.equal(d.rule, 'caps');
    assert.equal(d.warn, true);
    assert.equal(twitchDecision({ message: 'HELLO EVERYONE HOW ARE YOU', tags: tags({ vip: '1' }), features: feats }), null, 'VIPs skipped by default');
    assert.equal(twitchDecision({ message: 'HELLO EVERYONE HOW ARE YOU', tags: tags({ subscriber: '1' }), features: { automod: { ...feats.automod, exempt: { sub: true } } } }), null);
    // !permit from a moderator while links are filtered; a permitted viewer's link passes but caps still count
    assert.deepEqual(twitchDecision({ message: '!permit @Hazel', tags: tags({ moderator: '1' }), features: feats }), { action: 'permit', name: 'hazel' });
    assert.equal(twitchDecision({ message: '!permit @Hazel', tags: tags({ moderator: '1' }), features: { automod: { caps: true } } }), null, 'no link filter: no permit');
    assert.equal(twitchDecision({ message: '!permit hazel', tags: tags(), features: feats })?.rule, undefined, 'a viewer cannot permit');
    const permitted = () => true;
    assert.equal(twitchDecision({ message: 'see example.com', tags: tags(), features: feats, permitted }), null);
    assert.equal(twitchDecision({ message: 'SEE EXAMPLE.COM RIGHT NOW', tags: tags(), features: feats, permitted }).rule, 'caps');
    assert.equal(twitchDecision({ message: 'see example.com', tags: tags(), features: feats, permitted: () => false }).rule, 'links');
    // emote-only: on unless switched off, never a chat line
    const emotes = { 25: ['0-4'] };
    assert.deepEqual(twitchDecision({ message: 'Kappa', tags: tags({}, { emotes }), features: null }), { action: 'delete', rule: 'emotes', reason: 'emote-only messages are not allowed', warn: false });
    assert.equal(twitchDecision({ message: 'Kappa', tags: tags({}, { emotes }), features: { emote_filter: false } }), null);
    assert.equal(twitchDecision({ message: 'Kappa', tags: tags({ broadcaster: '1' }, { emotes }), features: null }), null);
    assert.equal(twitchDecision({ message: 'hello', tags: tags(), features: null }), null, 'nothing set: nothing removed');
});

test('Kick badges: subscribers, founders and VIPs from sender.identity.badges', () => {
    const sender = { identity: { badges: [{ type: 'subscriber', text: 'Subscriber' }, { type: 'VIP' }] } };
    assert.equal(kickBadge(sender, 'subscriber'), true);
    assert.equal(kickBadge(sender, 'vip'), true);
    assert.equal(kickBadge(sender, 'moderator'), false);
    assert.equal(kickBadge({}, 'vip'), false);
});

// ── giveaways ──

test('giveaways: a new one is checked, the keyword loses its prefix, and the rules are clamped', () => {
    const g = cleanGiveaway({ title: '  A copy of Lantern Hollow ', keyword: '!Join', rules: { eligible: 'subscribers', subLuck: 50, skipWinnersDays: -1 } });
    assert.equal(g.ok, true);
    assert.deepEqual(g.value, { title: 'A copy of Lantern Hollow', keyword: 'join', rules: { eligible: 'subscribers', subLuck: 10, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0, ...WG } });
    assert.equal(cleanGiveaway({ title: '', keyword: 'join' }).ok, false);
    assert.equal(cleanGiveaway({ title: 'x', keyword: 'two words' }).ok, false);
    assert.deepEqual(cleanGiveawayRules({ eligible: 'admins' }), { ...DEFAULT_RULES });
    assert.deepEqual(rulesOf(null), { ...DEFAULT_RULES }, 'old giveaways: everyone, one ticket');
    assert.deepEqual(rulesOf('{"subLuck":3}'), { eligible: 'everyone', subLuck: 3, skipWinnersDays: 0, followersOnly: false, minFollowDays: 0, ...WG });
    assert.deepEqual(rulesOf('not json'), { ...DEFAULT_RULES });
});

test('giveaways: who may enter, and subscriber luck', () => {
    const subsOnly = { eligible: 'subscribers', subLuck: 3 };
    assert.equal(entryDecision(subsOnly, {}), 'not_eligible');
    for (const r of [{ sub: true }, { vip: true }, { mod: true }, { broadcaster: true }]) assert.equal(entryDecision(subsOnly, r), 'ok');
    assert.equal(entryDecision(null, {}), 'ok');
    assert.equal(entryDecision(null, {}, { wonRecently: true }), 'recent_winner');
    assert.equal(ticketsFor(subsOnly, { sub: true }), 3);
    assert.equal(ticketsFor(subsOnly, { vip: true }), 1);
});

test('giveaways: the draw is weighted by tickets and never picks someone who already won', () => {
    const entries = [{ id: 1, tickets: 1 }, { id: 2, tickets: 3 }, { id: 3, tickets: 1, wonAt: new Date() }];
    assert.equal(pickWeighted(entries, () => 0).id, 1);
    assert.equal(pickWeighted(entries, () => 0.3).id, 2);
    assert.equal(pickWeighted(entries, () => 0.99).id, 2);
    const counts = { 1: 0, 2: 0 };
    let seed = 7;
    const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 4000; i++) counts[pickWeighted(entries, rand).id]++;
    assert.ok(counts[2] > counts[1] * 2.4 && counts[2] < counts[1] * 3.6, JSON.stringify(counts));
    assert.equal(pickWeighted([{ id: 1, wonAt: 'x' }]), null);
    assert.equal(pickWeighted([]), null);
});

// ── alerts ──

test('alerts: own font, colours and exit animation per alert are kept; unknown values fall back', () => {
    assert.ok(Object.keys(FONTS).length >= 14 && FONTS.impact && FONTS.palatino);
    assert.deepEqual([...EXIT_ANIMATIONS], ['fadeup', 'fade', 'sink', 'shrink', 'slide', 'none']);
    const d = defaultConfig('alerts').alerts.follow;
    assert.equal(d.exitAnimation, 'fadeup');
    assert.equal(d.font, '');
    assert.equal(d.ownColors, false);
    const v = validateConfig('alerts', { alerts: { follow: { font: 'impact', exitAnimation: 'sink', ownColors: true, textColor: '#FFEEDD', accentColor: 'red' } } });
    assert.equal(v.ok, true, v.errors.join());
    const a = v.value.alerts.follow;
    assert.equal(a.font, 'impact');
    assert.equal(a.exitAnimation, 'sink');
    assert.equal(a.ownColors, true);
    assert.equal(a.textColor, '#ffeedd');
    assert.equal(a.accentColor, '#b4e04f', 'a bad colour keeps the default');
    const bad = validateConfig('alerts', { alerts: { follow: { font: 'comic-papyrus', exitAnimation: 'explode' } } }).value.alerts.follow;
    assert.equal(bad.font, '');
    assert.equal(bad.exitAnimation, 'fadeup');
    assert.equal(validateConfig('chat', { font: 'courier' }).value.font, 'courier', 'the new fonts work for every overlay');
});

test('alerts: variation ranges, "exactly", message contains and chance are checked on save', () => {
    const v = validateConfig('alerts', { alerts: { sub: { variations: [
        { min: 2, max: 2, message: 'Tier 2' }, { min: 1, max: '', contains: '  hype  ', chance: 50 }, { min: 3, max: 1 }, { min: 1, chance: 0 },
    ] } } });
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => /up to/.test(e)) && v.errors.some((e) => /chance/.test(e)), v.errors.join(' | '));
    const vars = v.value.alerts.sub.variations;
    assert.equal(vars.length, 2);
    assert.deepEqual(vars.map((x) => [x.min, x.max, x.contains, x.chance]), [[1, '', 'hype', 50], [2, 2, '', 100]]);
    assert.equal(validateConfig('alerts', { alerts: { cheer: { variations: [{ min: 1, contains: 'x'.repeat(80) }] } } }).value.alerts.cheer.variations[0].contains.length, 60);
});

test('alerts: which variation shows', () => {
    const alert = { message: 'base', variations: [
        { min: 1, max: 1, message: 'tier 1 only' },
        { min: 2, max: 3, message: 'tier 2 or 3' },
        { min: 100, max: '', message: '100 or more' },
        { min: 100, max: 499, message: '100 to 499' },
        { min: 100, max: '', contains: 'hype', message: 'hype message' },
        { min: 1000, max: '', chance: 25, message: 'sometimes' },
    ] };
    const pick = (amount, ctx) => pickVariation(alert, amount, ctx).message;
    assert.equal(pick(1), 'tier 1 only');
    assert.equal(pick(2), 'tier 2 or 3');
    assert.equal(pick(3), 'tier 2 or 3');
    assert.equal(pick(50), 'base', 'no range covers 50');
    assert.equal(pick(150), '100 to 499', 'the narrower range wins a tie');
    assert.equal(pick(150, { message: 'HYPE hype' }), 'hype message', 'a message condition wins a tie');
    assert.equal(pick(600), '100 or more');
    assert.equal(pick(1500, { rand: () => 0.1 }), 'sometimes');
    assert.equal(pick(1500, { rand: () => 0.9 }), '100 or more', 'the chance missed: the next best one');
    assert.equal(pickVariation(alert, 150).variation, 3);
    // old variations (no max, contains, chance) behave as before: the highest minimum reached
    const old = { message: 'b', variations: [{ min: 100, message: 'a' }, { min: 500, message: 'c' }] };
    assert.equal(pickVariation(old, 700).message, 'c');
    assert.equal(pickVariation(old, 99).message, 'b');
    assert.equal(variationMatches({ min: 0, contains: 'Boss' }, 5, { message: 'the boss fight' }), true);
    assert.equal(variationMatches({ min: 0, contains: 'Boss' }, 5, { message: null }), false);
});

test('alerts: the alert sent to the page carries its exit, its own font and colours, and the variation\'s', async () => {
    const render = async (t, { ev }) => String(t).replace('{amount}', String(ev.amount));
    const svc = createOverlayService({ store: {}, ostore: { touch: async () => {}, list: async () => [] }, timers: false, render, random: () => 0 });
    const cfg = validateConfig('alerts', { alerts: { cheer: { exitAnimation: 'shrink', ownColors: true, textColor: '#112233', accentColor: '#445566',
        variations: [{ min: 1000, font: 'impact', exitAnimation: 'slide', message: 'Big {amount}' }] } } }).value;
    const o = { id: 8, type: 'alerts', profileId: 1, config: cfg };
    const small = (await svc.previewAlert(o, cfg, 'cheer', 50)).alert;
    assert.equal(small.exit, 'shrink');
    assert.equal(small.fontCss, null, 'the box font');
    assert.equal(small.textColor, '#112233');
    assert.equal(small.accentColor, '#445566');
    const big = (await svc.previewAlert(o, cfg, 'cheer', 1500)).alert;
    assert.equal(big.title, 'Big 1500');
    assert.equal(big.exit, 'slide');
    assert.equal(big.fontCss, FONTS.impact.css);
    const plain = (await svc.previewAlert(o, defaultConfig('alerts'), 'follow')).alert;
    assert.equal(plain.exit, 'fadeup');
    assert.equal(plain.textColor, null);
});

// ── labels and stats ──

test('labels: the new keys, their lines, this stream\'s numbers and a goal\'s progress', () => {
    for (const k of ['latest_cheer', 'latest_raid', 'latest_gifter', 'top_donor', 'top_gifter', 'session_followers', 'session_subs', 'session_bits', 'session_tips', 'goal_progress']) {
        assert.ok(LABEL_KEYS.includes(k) && LABEL_TITLE[k], k);
    }
    assert.ok(LABEL_KEYS.slice(0, 4).join() === 'latest_follower,latest_sub,latest_tip,top_cheer', 'the old four keep their place');
    assert.deepEqual(labelLine('latest_cheer', { name: 'Wren', amount: 1500 }), { name: 'Wren', detail: '1,500 Bits' });
    assert.deepEqual(labelLine('latest_raid', { name: 'Bramble', metadata: { viewers: 42 } }), { name: 'Bramble', detail: '42 viewers' });
    assert.deepEqual(labelLine('latest_gifter', { name: 'Juniper', metadata: { count: 5 } }), { name: 'Juniper', detail: '5 gifted' });
    assert.deepEqual(labelLine('top_donor', { name: 'Hazel', amount: 25, currency: 'usd' }), { name: 'Hazel', detail: '25.00 USD' });
    assert.equal(labelLine('top_gifter', null), null);
    const sum = summarise([{ type: 'follow', name: 'A' }, { type: 'follow', name: 'B' }, { type: 'resub', name: 'C' }, { type: 'cheer', name: 'D', amount: 300 },
        { type: 'tip', name: 'E', amount: 5, currency: 'USD' }, { type: 'tip', name: 'F', amount: 3, currency: 'EUR' }]);
    assert.equal(sessionLine('session_followers', sum).name, '2');
    assert.equal(sessionLine('session_subs', sum).name, '1');
    assert.equal(sessionLine('session_bits', sum).name, '300');
    assert.equal(sessionLine('session_tips', sum).name, '5.00 USD + 3.00 EUR');
    assert.equal(sessionLine('session_tips', summarise([])).name, '0');
    assert.deepEqual(goalLine({ current: 45, config: { target: 100, title: 'Follower goal', metric: 'followers' } }), { name: '45 / 100', detail: 'Follower goal' });
    assert.equal(goalLine({ current: 12.5, config: { target: 50, title: 'Tips', metric: 'tips' } }).name, '12.50 / 50');
    assert.equal(labelText(goalLine({ current: 1, config: { target: 2, title: 'G' } })), '1 / 2 (G)');
    const v = validateConfig('labels', { items: ['session_tips', 'goal_progress', 'nope'], goalId: '17' });
    assert.deepEqual(v.value.items, ['session_tips', 'goal_progress']);
    assert.equal(v.value.goalId, 17);
    assert.equal(validateConfig('labels', { goalId: 'x' }).value.goalId, '');
});

test('labels in the service: values from the event log, goal progress for the chosen goal, all-time tops summed', async () => {
    const since = [];
    const ostore = {
        touch: async () => {}, setState: async () => {},
        list: async () => [{ id: 3, type: 'goal', config: { target: 100, title: 'Subs', metric: 'subs' }, state: { current: 40 } }, { id: 4, type: 'goal', config: { target: 10, title: 'Raids', metric: 'manual' }, state: { current: 2 } }],
        lastStreamStart: async () => new Date('2026-11-22T10:00:00Z'),
        latestEvent: async (pid, types) => (types.includes('raid') ? { name: 'Bramble', amount: 12, metadata: {} } : null),
        biggestEvent: async () => null,
        eventsSince: async (pid, s) => { since.push(s); return [{ type: 'follow', name: 'Wren' }, { type: 'gift_sub', name: 'Juniper', amount: 5 }, { type: 'tip', name: 'Hazel', amount: 4, currency: 'USD' }]; },
        topActor: async (pid, types) => (types[0] === 'tip' ? { name: 'Big Spender', amount: 900, currency: 'USD' } : { name: 'Gift King', amount: 250 }),
    };
    const svc = createOverlayService({ store: {}, ostore, timers: false });
    const snap = await svc.labelsSnapshot(1);
    assert.equal(snap.values.latest_raid.detail, '12 viewers');
    assert.equal(snap.values.session_followers.name, '1');
    assert.equal(snap.values.top_donor.name, 'Hazel', 'this stream by default');
    assert.equal(snap.values.top_gifter.detail, '5 gifted');
    assert.equal(snap.values.goal_progress.name, '40 / 100', 'the first goal');
    assert.equal(snap.titles.goal_progress, 'Goal');
    const all = await svc.labelsSnapshot(2, { config: { topCheerScope: 'all', goalId: 4 } });
    assert.equal(all.values.top_donor.name, 'Big Spender');
    assert.equal(all.values.top_gifter.detail, '250 gifted');
    assert.equal(all.values.goal_progress.name, '2 / 10');
    assert.equal(since[0].toISOString(), '2026-11-22T10:00:00.000Z', 'session numbers since the stream went live');
    // labels pages get the titles
    assert.equal(svc.pageConfig({ id: 9, type: 'labels', profileId: 1, config: defaultConfig('labels') }).labelTitles.top_donor, 'Top donor');
});

test('stats: leaders, per day in a time zone, and each stream with its own numbers', () => {
    const ev = (type, name, amount, at, extra = {}) => ({ type, name, amount, currency: extra.currency || null, metadata: extra.metadata || {}, at });
    const events = [
        ev('follow', 'A', null, '2026-11-20T23:30:00Z'), ev('cheer', 'Wren', 500, '2026-11-20T23:40:00Z'), ev('cheer', 'Hazel', 900, '2026-11-21T01:00:00Z'),
        ev('tip', 'Hazel', 5, '2026-11-21T01:10:00Z', { currency: 'USD' }), ev('gift_sub', 'Juniper', 5, '2026-11-21T02:00:00Z'), ev('follow', 'B', null, '2026-11-22T18:00:00Z'),
    ];
    const s = summarise(events);
    assert.deepEqual(s.leaders.cheerers, [{ name: 'Hazel', bits: 900 }, { name: 'Wren', bits: 500 }]);
    assert.deepEqual(s.leaders.tippers, [{ name: 'Hazel', amount: 5, currency: 'USD' }]);
    assert.deepEqual(s.leaders.gifters, [{ name: 'Juniper', count: 5 }]);
    assert.equal(dayOf('2026-11-21T01:00:00Z', 'America/Chicago'), '2026-11-20');
    const days = daily(events, { since: '2026-11-20T06:00:00Z', until: '2026-11-22T20:00:00Z', timeZone: 'America/Chicago', currency: 'USD' });
    assert.deepEqual(days.map((d) => d.day), ['2026-11-20', '2026-11-21', '2026-11-22']);
    assert.deepEqual(days[0], { day: '2026-11-20', followers: 1, subs: 5, bits: 1400, tips: 5 });
    assert.equal(days[2].followers, 1);
    assert.equal(daily([], { since: 'nope' }).length, 0);
    const marks = [{ type: 'stream.online', at: '2026-11-20T23:00:00Z' }, { type: 'stream.offline', at: '2026-11-21T03:00:00Z' }, { type: 'stream.online', at: '2026-11-22T17:00:00Z' }];
    const streams = streamsFrom(marks, events, { now: Date.parse('2026-11-22T19:00:00Z') });
    assert.equal(streams.length, 2);
    assert.equal(streams[0].end, null, 'the newest is still live');
    assert.equal(streams[0].counts.followers, 1);
    assert.equal(streams[1].counts.bits, 1400);
    assert.equal(streams[1].end, '2026-11-21T03:00:00.000Z');
    assert.equal(streams[1].top.gifter.name, 'Juniper');
});

// ── tip links ──

test('tip links: https on the service\'s own host only, never back to CertiFried', () => {
    assert.equal(tipUrl('kofi', 'ko-fi.com/maple'), 'https://ko-fi.com/maple');
    assert.equal(tipUrl('kofi', 'https://www.ko-fi.com/maple#x'), 'https://www.ko-fi.com/maple');
    assert.equal(tipUrl('kofi', 'https://evil.example/ko-fi.com'), null);
    assert.equal(tipUrl('kofi', 'http://ko-fi.com/maple'), null, 'https only');
    assert.equal(tipUrl('kofi', 'javascript:alert(1)'), null);
    assert.equal(tipUrl('kofi', 'https://user:pw' + String.fromCharCode(64) + 'ko-fi.com/x'), null, 'no user info in a link');
    assert.equal(tipUrl('fourthwall', 'https://maple.fourthwall.com'), 'https://maple.fourthwall.com/');
    assert.equal(tipUrl('throne', 'https://throne.com/maple'), 'https://throne.com/maple');
    assert.equal(tipUrl('other', 'https://maple.example/support'), 'https://maple.example/support');
    assert.equal(tipUrl('other', 'https://certifriedmultitool.com/x'), null);
    assert.equal(tipUrl('other', 'https://127.0.0.1/x'), null);
    assert.equal(tipUrl('nope', 'https://ko-fi.com/x'), null);
    assert.ok(TIP_SERVICES.streamlabs && TIP_SERVICES.streamelements);
});

test('tip links: a save, the public view and the chat line', () => {
    const v = cleanTipLinks({ links: [{ service: 'kofi', url: 'ko-fi.com/maple', label: ' Coffee ' }, { service: 'throne', url: '' }, { service: 'kofi', url: 'https://ko-fi.com/maple' }],
        note: 'Thank you', public: true });
    assert.equal(v.ok, true, v.errors.join());
    assert.deepEqual(v.value.links, [{ service: 'kofi', url: 'https://ko-fi.com/maple', label: 'Coffee' }], 'empty rows and repeats dropped');
    assert.match(v.value.key, /^[A-Za-z0-9_-]{16}$/);
    const again = cleanTipLinks({ links: [], public: true }, v.value);
    assert.equal(again.value.key, v.value.key, 'the address stays');
    assert.notEqual(cleanTipLinks({ links: [], public: true, newKey: true }, v.value).value.key, v.value.key, 'New address');
    assert.equal(cleanTipLinks({ links: [], public: false }, v.value).value.public, false);
    const bad = cleanTipLinks({ links: [{ service: 'throne', url: 'https://ko-fi.com/x' }, { service: 'mystery', url: 'x' }] });
    assert.equal(bad.ok, false);
    assert.equal(bad.errors.length, 2);
    assert.equal(cleanTipLinks({ links: Array.from({ length: 11 }, () => ({ service: 'kofi', url: 'ko-fi.com/a' })) }).ok, false);
    const pv = publicView({ ...v.value, links: [...v.value.links, { service: 'kofi', url: 'https://evil.example' }] }, 'Maple');
    assert.deepEqual(pv, { name: 'Maple', note: 'Thank you', links: [{ url: 'https://ko-fi.com/maple', label: 'Coffee', service: 'Ko-fi' }] });
    assert.ok(!JSON.stringify(pv).includes(v.value.key), 'the key never shows');
    assert.equal(chatLine(v.value), 'Coffee: https://ko-fi.com/maple');
});
