import test from 'node:test';
import assert from 'node:assert/strict';
import esc from '../core/auto-escalation.js';
import L, {
    autoEscFrom, aiFlagFrom, decide, PostTracker, priorMatch, sampleShingles, pickAction, escalationReasons, harsher, longEnoughForTextSignature, T,
} from '../core/auto-escalation-logic.js';
import { decideAction, configFrom } from '../core/ai-moderation-logic.js';
import { cleanSettingsPatch, settingsFrom } from '../core/message-threat-logic.js';
import { COLUMNS } from '../migrations/490_auto_escalation.js';

/*
 * core/auto-escalation.js: acting on its own on multi-channel waves and known scams. DB-free: every dependency
 * (settings, staff checks, enforce, labels, cards) is replaced, so nothing here reaches the database or Discord.
 *
 * The fixture is the 2026-11-22 incident in guild 1000000000008308203: one account, ten minutes after joining,
 * posted sports-betting "picks" scams in three channels within 27 s (05:04:40 → 05:05:07 UTC). AI moderation rated
 * them Scam / phishing 95% (qwen3.6, escalated; the third from the verdict cache) with cheap scores 8, 5 and 5,
 * and only posted review cards ("message left up"). Staff banned by hand.
 */

const G = '1000000000008308203';
const BOT = '1000000000016185159';
const member70 = '1000000000021175754';
const CH = ['1000000000017268986', '1000000000069118465', '1000000000042752822'];
const T0 = Date.parse('2026-11-22T05:04:40Z');
const POST1 = '# You can continue observing our 🍾🥳successful results, or you are welcome to join us and share in the benefits. The choice is yours. Join through the link in my Bio @everyone';
const PICKS = '# SPORTS ANALYSIS & PICKS. NBA 🏀 | NFL 🏈 | SOCCER ⚽️ | More. Data-driven research • Sharp matchup  breakdowns • Daily plays.$50–$150 units turning into $5k–$10k runs. Want today’s full card? DM “PICKS”';
const INCIDENT = [
    { id: '1573927100000000001', channel: CH[0], at: T0, text: POST1, score: 8, signals: ['evasion_leet', 'lure_2_groups', 'joined_10min', 'everyone_attempt'], cached: false },
    { id: '1573927100000000002', channel: CH[1], at: T0 + 15_000, text: PICKS, score: 5, signals: ['lure_2_groups', 'joined_10min'], cached: false },
    { id: '1573927100000000003', channel: CH[2], at: T0 + 27_000, text: PICKS, score: 5, signals: ['lure_2_groups', 'joined_10min'], cached: true },
];
const ON = { esc_multichannel_enabled: 1, esc_signature_enabled: 1, esc_auto_action: 'ban', esc_auto_window_seconds: 120, esc_auto_min_channels: 2, esc_auto_timeout_minutes: 1440, esc_auto_daily_cap: 50, ai_mod_use_network: 1 };

// ── fakes ────────────────────────────────────────────────────────────────────

function world({ row = ON, staff = [], enforceOutcome = 'banned', knownText = null, samples = [], countToday = 0 } = {}) {
    let clock = T0;
    const channels = new Map();
    const guild = { id: G, client: { user: { id: BOT } }, channels: { cache: channels, fetch: async (id) => channels.get(id) ?? null } };
    for (const id of [...CH, '1260439638493888604']) channels.set(id, { id, deleted: [], messages: { delete: async function (mid) { this.owner.deleted.push(mid); } } });
    for (const ch of channels.values()) ch.messages.owner = ch;
    const calls = { enforce: [], label: [], supersede: [] };
    let nextId = 100;
    esc._setDeps({
        now: () => clock,
        row: async () => row,
        isStaff: async (m) => staff.includes(m.id),
        isExempt: async () => false,
        isIgnoredChannel: async () => false,
        isWhitelisted: async () => false,
        optedOut: async () => false,
        enforce: async (d) => { calls.enforce.push(d); return { outcome: typeof enforceOutcome === 'function' ? enforceOutcome(d) : enforceOutcome, removed: true, detectionId: ++nextId }; },
        label: async (g, id, label, opts) => { calls.label.push({ id, label, source: opts.source }); return { ok: true }; },
        supersede: async (g, ids, opts) => { calls.supersede.push({ ids, ...opts }); },
        knownText: async () => knownText,
        priorSamples: async () => samples,
        countToday: async () => countToday,
    });
    const message = ({ id, channel, at, text, author = member70 }) => ({
        id, guild, channel: channels.get(channel), channelId: channel, author: { id: author, bot: false }, member: { id: author, guild },
        content: text, createdTimestamp: at, attachments: new Map(), webhookId: null, system: false,
    });
    return { guild, channels, calls, message, setClock: (t) => { clock = t; } };
}

// What core/ai-moderation.js screenMessage hands onFlag() for a verdict.
function aiFlag(post, { confidence = 0.95, weak = false } = {}) {
    const decision = { catch: true, category: 'scam', confidence, action: 'log' };
    return aiFlagFrom({ decision, classification: { weak }, cached: post.cached, score: post.score, signals: post.signals.map(id => ({ id })), text: post.text });
}
const aiBase = (post) => ({
    source: 'ai_moderation', action: 'review', reasons: ['Scam / phishing, 95%: sports betting picks scam'],
    evidence: { ai_mod: { category: 'scam', confidence: 0.95, signals: post.signals, key: 'k', sample: post.text.slice(0, 500) } },
});

// ── the incident ─────────────────────────────────────────────────────────────

test('incident, first branch: with Scam / phishing set to Ban, the first post clears the ban gate (95%, score 8) and is banned', async () => {
    const was = configFrom({ enabled: 1, ai_mod_enabled: null, ai_mod_actions: null, ai_mod_min_confidence: 0.7 });
    const now = configFrom({ enabled: 1, ai_mod_actions: JSON.stringify({ scam: 'ban' }), ai_mod_min_confidence: 0.7 });
    const classification = { flagged: true, labels: [{ category: 'scam', confidence: 0.95 }], top: 'scam', confidence: 0.95, reason: 'sports picks scam' };
    const p = INCIDENT[0];
    const signals = p.signals.map(id => ({ id }));
    assert.equal(decideAction({ classification, score: p.score, signals, config: was }).action, 'log', 'what happened: a card');
    assert.equal(decideAction({ classification, score: p.score, signals, config: now }).action, 'ban', 'now: banned on the first post');
    // posts 2 and 3 alone (score 5) do not clear the gate; they become a timeout, never a silent pass
    assert.equal(decideAction({ classification, score: 5, signals, config: now }).action, 'timeout');

    // and escalation does not get in the way of that ban: one post in one channel is no trigger
    const w = world();
    const m1 = w.message({ ...p });
    assert.equal(await esc.onMessage(m1), false);
    w.setClock(p.at + 8_000);
    const out = await esc.onFlag(m1, aiFlag(p), { base: aiBase(p) });
    assert.equal(out.acted, false);
    assert.equal(w.calls.enforce.length, 0);
});

test('incident, second branch: the first verdict below the gate is a card; the second post\'s verdict deletes all three and bans', async () => {
    const w = world();
    const [p1, p2, p3] = INCIDENT;
    const [m1, m2, m3] = INCIDENT.map(p => w.message(p));

    assert.equal(await esc.onMessage(m1), false);
    w.setClock(p1.at + 6_000);
    const f1 = aiFlag(p1, { confidence: 0.85 });           // a card-level verdict that does not clear the ban gate
    assert.equal(f1.strength, 'flag');
    assert.equal((await esc.onFlag(m1, f1, { base: aiBase(p1) })).acted, false, 'one channel: still only a card');
    esc.noteDetection(m1, 'ai_moderation', 31);            // AI moderation posted card #31

    w.setClock(p2.at); assert.equal(await esc.onMessage(m2), false, 'post 2 is not a copy of post 1 and has no flag yet');
    w.setClock(p3.at); assert.equal(await esc.onMessage(m3), false, 'post 3 copies post 2, which has no flag yet');

    // post 2's verdict lands (95%, strong model, not cached): two flagged posts + a copy, three channels, 27 s
    w.setClock(p3.at + 3_000);
    const out = await esc.onFlag(m2, aiFlag(p2), { base: aiBase(p2) });
    assert.equal(out.acted, true);
    assert.equal(out.trigger, 'multichannel');
    assert.equal(out.outcome, 'banned');
    assert.equal(w.calls.enforce.length, 1);
    const d = w.calls.enforce[0];
    assert.equal(d.action, 'ban');
    assert.equal(d.fallback, true, 'missing permissions fall back instead of failing');
    assert.equal(d.undo, true, 'the card gets an Undo button');
    assert.equal(d.source, 'ai_moderation', 'the card stays an AI moderation card');
    assert.equal(d.message, m2, 'the offending message goes through enforce (deleted with the ban)');
    assert.deepEqual(w.channels.get(CH[0]).deleted, [p1.id], 'post 1 deleted');
    assert.deepEqual(w.channels.get(CH[2]).deleted, [p3.id], 'post 3 deleted');
    assert.match(d.reasons[0], /Acted automatically: flagged content posted in 3 channels within 27 s/);
    assert.ok(d.reasons.some(r => r.includes('#31')), 'names the earlier detection');
    assert.ok(d.reasons.some(r => /Removed 2 other matching messages/.test(r)));
    assert.equal(d.evidence.auto_escalation.trigger, 'multichannel');
    assert.deepEqual(d.evidence.auto_escalation.channels.sort(), [...CH].sort());
    assert.deepEqual(w.calls.label.map(l => [l.id, l.label, l.source]), [[31, 'confirmed', 'auto'], [101, 'confirmed', 'auto']], 'learns like a staff ban');
    assert.deepEqual(w.calls.supersede[0].ids, [31], 'the earlier "message left up" card is updated');
    assert.match(w.calls.supersede[0].text, /Ban automatically .*banned.*#101/);
});

test('incident, third post: a cached 95% verdict is a known signature on its own', () => {
    const f = aiFlag(INCIDENT[2]);
    assert.equal(f.strength, 'known');
    assert.match(f.signature, /already judged a scam \(95%, cached verdict\)/);
    // but not from the small model alone, nor below the bar, nor on a message the cheap checks found clean
    assert.equal(aiFlagFrom({ decision: { catch: true, category: 'scam', confidence: 0.85 }, cached: true, score: 5 }).strength, 'flag');
    assert.equal(aiFlagFrom({ decision: { catch: true, category: 'scam', confidence: 0.95 }, cached: true, score: 2 }).strength, 'flag');
    assert.equal(aiFlagFrom({ decision: { catch: true, category: 'scam', confidence: 0.85 }, classification: { weak: true }, score: 5 }), null, 'weak and under 90%: not a flag');
    assert.equal(aiFlagFrom({ decision: { catch: true, category: 'harassment', confidence: 0.99 }, score: 9 }), null, 'only categories whose maximum is ban');
    assert.equal(aiFlagFrom({ decision: { catch: false } }), null);
});

// ── known signature at first sight ───────────────────────────────────────────

test('known signature: a near-copy of a scam staff confirmed in this server is acted on at the first post', async () => {
    const confirmed = { guildId: G, detectionId: 32, category: 'scam', shingles: sampleShingles(PICKS.slice(0, 500)) };
    const w = world({ samples: [confirmed] });
    const variant = PICKS.replace('Daily plays.', 'Daily plays tonight.').replace('DM “PICKS”', 'DM me "PICKS" now');
    const m = w.message({ id: '1573927100000000009', channel: CH[1], at: T0, text: variant, author: '1000000000004599540' });
    assert.equal(await esc.onMessage(m), true, 'removed');
    const d = w.calls.enforce[0];
    assert.equal(d.action, 'ban');
    assert.equal(d.source, 'auto_escalation');
    assert.match(d.reasons[0], /first sight: matches a scam staff confirmed in this server \(detection #32\)/);
    assert.equal(d.evidence.auto_escalation.trigger, 'signature');
    assert.equal(d.evidence.ai_mod.category, 'scam', 'recorded so the learning loop sees it');
});

test('known signature: an exact confirmed text signature, but never on a short common phrase', async () => {
    const w = world({ knownText: { id: 3, category: 'scam', scope: G } });
    const m = w.message({ id: '1573927100000000010', channel: CH[0], at: T0, text: PICKS, author: '1000000000090906685' });
    assert.equal(await esc.onMessage(m), true);
    assert.match(w.calls.enforce[0].reasons[0], /signature #3/);

    const w2 = world({ knownText: { id: 9, category: 'scam', scope: G } });
    assert.equal(await esc.onMessage(w2.message({ id: '1573927100000000011', channel: CH[0], at: T0, text: 'join my server', author: '1000000000026730750' })), false);
    assert.equal(w2.calls.enforce.length, 0);
    assert.equal(longEnoughForTextSignature('gm'), false);
    assert.equal(longEnoughForTextSignature(PICKS), true);
});

test('known signature: phishing domains and blocklisted images act on the first post (detector already deleted it)', async () => {
    const w = world();
    const m = w.message({ id: '1573927100000000012', channel: CH[0], at: T0, text: 'claim here https://steamcommunlty.example/gift', author: '1000000000022152410' });
    const out = await esc.onFlag(m, { detector: 'phishing', strength: 'known', signature: 'a known phishing domain (steamcommunlty.example)', category: 'malicious_link', detectionId: 40, removed: true });
    assert.equal(out.acted, true);
    assert.equal(out.trigger, 'signature');
    assert.equal(w.calls.enforce[0].message, null, 'no second delete attempt');
    assert.equal(w.calls.enforce[0].alreadyRemoved, true);
});

// ── no false positives ───────────────────────────────────────────────────────

test('a legit member posting "gm" in two channels (no filter flagged anything) is left alone', async () => {
    const w = world();
    const u = '1100000000000000001';
    assert.equal(await esc.onMessage(w.message({ id: '1', channel: CH[0], at: T0, text: 'gm', author: u })), false);
    w.setClock(T0 + 5_000);
    assert.equal(await esc.onMessage(w.message({ id: '2', channel: CH[1], at: T0 + 5_000, text: 'gm', author: u })), false);
    w.setClock(T0 + 9_000);
    assert.equal(await esc.onMessage(w.message({ id: '3', channel: CH[2], at: T0 + 9_000, text: 'gm everyone', author: u })), false);
    assert.equal(w.calls.enforce.length, 0);
    // and a pure duplicate wave of a longer message with no flag either
    for (let i = 0; i < 4; i++) {
        assert.equal(await esc.onMessage(w.message({ id: `x${i}`, channel: CH[i % 3], at: T0 + 10_000 + i, text: 'check out the new update notes in announcements, it looks great', author: u })), false);
    }
    assert.equal(w.calls.enforce.length, 0);
});

test('an unrelated message after a flagged one is not tied to it', () => {
    const cfg = autoEscFrom(ON);
    const t = new PostTracker();
    const a = t.mark(G, 'u', { messageId: 'a', channelId: CH[0], content: POST1, at: T0 }, { detector: 'ai_moderation', strength: 'flag' });
    const b = t.add(G, 'u', { messageId: 'b', channelId: CH[1], content: 'what time is the tournament tonight?', at: T0 + 5000 });
    assert.ok(a.flags.length);
    assert.equal(decide(t.list(G, 'u', T0 + 6000), b, cfg, T0 + 6000), null);
    // outside the window nothing counts
    const c = t.mark(G, 'u', { messageId: 'c', channelId: CH[2], content: 'buy now', at: T0 + 200_000 }, { detector: 'commission', strength: 'flag' });
    assert.equal(decide(t.list(G, 'u', T0 + 200_000), c, cfg, T0 + 200_000), null, 'the flagged post 200 s earlier is outside the 120 s window');
});

test('staff (Manage Messages or above) and the automod whitelist are never escalated', async () => {
    const w = world({ staff: [member70] });
    const [p1, p2] = INCIDENT;
    const m1 = w.message(p1); const m2 = w.message(p2);
    await esc.onMessage(m1); await esc.onFlag(m1, aiFlag(p1));
    w.setClock(p2.at); await esc.onMessage(m2);
    const out = await esc.onFlag(m2, aiFlag(p2));
    assert.equal(out.acted, false);
    assert.equal(w.calls.enforce.length, 0);
});

test('off by default: a server without the switches gets exactly the old behaviour', async () => {
    const w = world({ row: { enabled: 1, ai_mod_actions: null } });
    const m = w.message(INCIDENT[2]);
    assert.equal(await esc.onMessage(m), false);
    assert.equal((await esc.onFlag(m, aiFlag(INCIDENT[2]))).acted, false);
    assert.equal(w.calls.enforce.length, 0);
    assert.deepEqual({ multichannel: autoEscFrom(null).multichannel, signature: autoEscFrom(null).signature }, { multichannel: false, signature: false });
});

// ── permissions, caps, breaker ───────────────────────────────────────────────

test('missing ban permission falls back to a timeout, then to delete only, and says so', () => {
    const noBan = pickAction('ban', (a) => (a === 'ban' ? 'I am missing the **Ban Members** permission.' : null));
    assert.equal(noBan.action, 'timeout');
    assert.equal(noBan.fellBack, true);
    assert.deepEqual(noBan.first, { action: 'ban', why: 'I am missing the **Ban Members** permission.' });
    assert.match(noBan.notes.join(' '), /Could not ban them: I am missing the Ban Members permission\. So it fell back to a timeout\./);
    const nothing = pickAction('ban', () => 'My highest role is below theirs.');
    assert.equal(nothing.action, 'delete');
    assert.match(nothing.notes.at(-1), /only deleted the messages/);
    assert.equal(pickAction('kick', (a) => (a === 'kick' ? 'no Kick Members' : null)).action, 'timeout');
    assert.deepEqual(pickAction('ban', () => null), { action: 'ban', fellBack: false, notes: [], first: null });
    assert.equal(harsher('timeout', 'ban'), 'ban');
    assert.equal(harsher('ban', 'review'), 'ban');
});

test('the daily cap is honoured: over it, the detector behaves as without escalation', async () => {
    const w = world({ row: { ...ON, esc_auto_daily_cap: 1 } });
    const a = w.message({ id: 'a1', channel: CH[0], at: T0, text: PICKS, author: '1200000000000000001' });
    const b = w.message({ id: 'b1', channel: CH[0], at: T0, text: PICKS, author: '1200000000000000002' });
    assert.equal((await esc.onFlag(a, aiFlag(INCIDENT[2]))).acted, true);
    const second = await esc.onFlag(b, aiFlag(INCIDENT[2]));
    assert.equal(second.acted, false);
    assert.equal(second.capped, true);
    assert.equal(w.calls.enforce.length, 1);
    // the count of earlier automatic actions today comes from the database at the start of each day
    const w2 = world({ row: { ...ON, esc_auto_daily_cap: 5 }, countToday: 5 });
    assert.equal((await esc.onFlag(w2.message({ id: 'c1', channel: CH[0], at: T0, text: PICKS, author: '1200000000000000003' }), aiFlag(INCIDENT[2]))).capped, true);
});

test('the circuit breaker is honoured: tripped, nothing acts automatically', async () => {
    const w = world({ row: { ...ON, breaker_tripped_at: '2026-11-22T05:00:00Z' } });
    const m = w.message({ id: 'd1', channel: CH[0], at: T0, text: PICKS, author: '1300000000000000001' });
    const out = await esc.onFlag(m, aiFlag(INCIDENT[2]));
    assert.equal(out.acted, false);
    assert.equal(out.breaker, true);
    assert.equal(w.calls.enforce.length, 0);
});

test('one escalation per member: copies arriving while it runs are only deleted', async () => {
    const w = world();
    const [, p2, p3] = INCIDENT;
    const m2 = w.message(p2); const m3 = w.message(p3);
    w.setClock(p2.at);
    assert.equal((await esc.onFlag(m2, aiFlag({ ...p2, cached: true }))).acted, true);
    w.setClock(p3.at);
    assert.equal(await esc.onMessage(m3), true);
    assert.equal(w.calls.enforce.length, 1, 'no second ban, no second card');
    assert.deepEqual(w.channels.get(CH[2]).deleted, [p3.id]);
});

// ── settings ─────────────────────────────────────────────────────────────────

test('settings: defaults, limits, validation and the migration columns agree', () => {
    const d = autoEscFrom({});
    assert.deepEqual([d.action, d.windowSeconds, d.minChannels, d.timeoutMinutes, d.dailyCap], ['ban', 120, 2, 1440, 50]);
    assert.equal(autoEscFrom({ esc_auto_window_seconds: 5000, esc_auto_min_channels: 1 }).windowSeconds, 900);
    assert.equal(autoEscFrom({ esc_auto_min_channels: 1 }).minChannels, 2);
    assert.equal(settingsFrom(ON).autoEsc.multichannel, true);
    const ok = cleanSettingsPatch({ esc_multichannel_enabled: true, esc_signature_enabled: 0, esc_auto_action: 'kick', esc_auto_window_seconds: 300, esc_auto_min_channels: 3, esc_auto_timeout_minutes: 60, esc_auto_daily_cap: 20 });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.values, { esc_multichannel_enabled: 1, esc_signature_enabled: 0, esc_auto_action: 'kick', esc_auto_window_seconds: 300, esc_auto_min_channels: 3, esc_auto_timeout_minutes: 60, esc_auto_daily_cap: 20 });
    assert.equal(cleanSettingsPatch({ esc_auto_action: 'nuke' }).ok, false);
    assert.match(cleanSettingsPatch({ esc_auto_window_seconds: 10 }).error, /window must be between 30 and 900 seconds/);
    assert.equal(cleanSettingsPatch({ esc_auto_daily_cap: 0 }).ok, false);
    assert.deepEqual(COLUMNS.map(c => c[0]).sort(), Object.keys(ok.values).sort(), 'every saved column is created by migration 490');
});

test('near-copy check: own-server bar 0.60, network bar 0.75, short texts never match', () => {
    const own = { guildId: G, detectionId: 32, category: 'scam', shingles: sampleShingles(`${PICKS} [image text] whatever the picture said`) };
    const other = { guildId: '999999999999999999', detectionId: 7, category: 'scam', shingles: own.shingles };
    assert.ok(priorMatch(PICKS, [own], G).similarity >= 0.99);
    assert.equal(priorMatch('DM PICKS', [own], G), null, 'too short to compare');
    const loose = 'SPORTS ANALYSIS and PICKS for NBA NFL SOCCER, research and matchup breakdowns, want my card? message me';
    assert.equal(priorMatch(loose, [own], G), null, 'a loose paraphrase is left to the AI');
    assert.ok(priorMatch(PICKS, [other], G), 'an identical copy from a sharing server matches');
    assert.equal(T.PRIOR_JACCARD_NETWORK > T.PRIOR_JACCARD_GUILD, true);
});

test('card reasons name the trigger, the channels and the earlier detections', () => {
    const plan = { trigger: 'multichannel', channels: CH, spanMs: 27_000, detections: [31, 32], flagged: [{ flags: [{ detector: 'ai_moderation' }] }] };
    const lines = escalationReasons(plan, { removedOthers: 2, windowSeconds: 120 });
    assert.equal(lines[0], `Acted automatically: flagged content posted in 3 channels within 27 s (window 120 s): <#${CH[0]}>, <#${CH[1]}>, <#${CH[2]}>`);
    assert.equal(lines[1], 'Earlier detections: #31, #32');
    assert.equal(lines[2], 'Flagged by: ai moderation');
    assert.equal(lines[3], 'Removed 2 other matching messages by them.');
    assert.ok(L.BANNABLE.includes('scam'));
});

test.after(() => esc._setDeps(null));
