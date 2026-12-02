import test from 'node:test';
import assert from 'node:assert/strict';
import {
    scoreCandidate, rankMatches, settingsFrom, shouldWatch, actionFor, levelFor, compareNames, nameKey, isGenericName,
    namesOf, avatarOf, parseReasons, reasonsText, snowflakeTime, span, normaliseAltAction, LEVELS, WEIGHTS, WEAK_CAP,
} from '../core/alt-detection-logic.js';
import { variantFromBits } from '../core/avatar-match-logic.js';

/*
 * Alt detection's scoring (core/alt-detection-logic.js): realistic returns of a banned account, and the false-positive
 * guards (default and flat avatars, common names, the same account, a dismissed pair, context with no identity).
 * Pictures are synthetic 256-bit fingerprints: the same picture, a lightly edited copy (bits flipped), an unrelated one.
 */

const H = 3_600_000;
const D = 86_400_000;
const NOW = Date.UTC(2026, 11, 1, 12);

function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
/** A picture: seven variants of one 256-bit hash and colour grid (as avatarFingerprint stores them). */
function picture(seed, { flip = 0 } = {}) {
    const r = rng(seed);
    const bits = Array.from({ length: 256 }, () => (r() < 0.5 ? 1 : 0));
    const colour = Array.from({ length: 48 }, () => Math.floor(r() * 256));
    if (flip) { const f = rng(seed * 31 + flip); for (let i = 0; i < flip; i++) { const k = Math.floor(f() * 256); bits[k] = bits[k] ? 0 : 1; } }
    const v = variantFromBits(bits, colour);
    return { variants: Array.from({ length: 7 }, () => v), usable: true };
}
const SAME = picture(7);
const EDITED = picture(7, { flip: 14 });
const OTHER = picture(99);

/** A banned account on the watch list. */
const banned = (over = {}) => ({
    userId: '400000000000000001', username: 'nightshade_vex', displayName: 'Nightshade', avatar: SAME,
    removedAt: NOW - 3 * D, source: 'ban', inviteCode: 'abcDEF', ...over,
});
/** A joiner. */
const joiner = (over = {}) => ({
    userId: '400000000000000002', username: 'someone_else', globalName: null, avatar: null,
    createdAt: NOW - 400 * D, joinedAt: NOW, inviteCode: null, ...over,
});
const score = (j, c, o = {}) => scoreCandidate(j, c, { now: NOW, ...o });
const keys = (r) => r.reasons.map((x) => x.key);

// ── realistic returns ───────────────────────────────────────────────────────

test('the same avatar on an account made two days after the ban, joining a day later, is High', () => {
    const r = score(joiner({ avatar: SAME, createdAt: NOW - 1 * D, joinedAt: NOW }), banned());
    assert.equal(r.level, 'high');
    assert.ok(r.score >= LEVELS.high);
    assert.deepEqual(keys(r).slice(0, 1), ['avatar']);
    assert.match(r.reasons[0].text, /^Same avatar \(100% alike\)$/);
    assert.ok(r.reasons.some((x) => /^Account created 2 days after the matched account was banned$/.test(x.text)), JSON.stringify(r.reasons));
    assert.ok(r.reasons.some((x) => /^Account is 1 day old$/.test(x.text)));
});

test('the same avatar alone, on an old account joining months later, is Medium: logged, not acted on by default', () => {
    const r = score(joiner({ avatar: SAME, createdAt: NOW - 900 * D }), banned({ removedAt: NOW - 120 * D }));
    assert.equal(r.score, WEIGHTS.avatarSame);
    assert.equal(r.level, 'medium');
    assert.equal(actionFor(r.level, settingsFrom({ alt_enabled: 1 })), 'log');
});

test('a lightly edited copy of the avatar counts as very similar; with a fresh account it is High', () => {
    const alone = score(joiner({ avatar: EDITED }), banned({ removedAt: NOW - 200 * D }));
    assert.match(alone.reasons[0].text, /^Very similar avatar \(\d\d% alike\)$/);
    assert.equal(alone.level, 'low', 'an edited picture on its own is only Low');
    const fresh = score(joiner({ avatar: EDITED, createdAt: NOW - 5 * H, joinedAt: NOW }), banned({ removedAt: NOW - 1 * D }));
    assert.equal(fresh.level, 'high');
});

test('a near-identical distinctive name on a new account that joined soon after the ban is High', () => {
    const c = banned({ avatar: null, username: 'nightshade_vex', removedAt: NOW - 20 * H });
    for (const name of ['nightshade_vex2', 'N1ghtshade.Vex', 'nightshadevexx', 'nightshade_vex_alt', 'ｎｉｇｈｔｓｈａｄｅ＿ｖｅｘ']) {
        const r = score(joiner({ username: name, createdAt: NOW - 10 * H, joinedAt: NOW }), c);
        assert.ok(r, name);
        assert.equal(r.level, 'high', `${name}: ${r.score} ${JSON.stringify(r.reasons)}`);
        assert.equal(r.reasons[0].key, 'name');
    }
});

test('the display name is compared too, either way round', () => {
    const r = score(joiner({ username: 'xq_77812', globalName: 'Nightshade Vex', createdAt: NOW - 2 * D }), banned({ avatar: null, username: 'nightshadevex' }));
    assert.equal(r.reasons[0].key, 'name');
    assert.match(r.reasons[0].text, /display name "Nightshade Vex"/);
});

test('the same distinctive name alone, old account, months later: Low (lookup only)', () => {
    const r = score(joiner({ username: 'nightshade_vex' }), banned({ avatar: null, removedAt: NOW - 300 * D }));
    assert.equal(r.score, WEIGHTS.nameSame);
    assert.equal(r.level, 'low');
    assert.equal(actionFor('low', settingsFrom({ alt_enabled: 1, alt_medium_action: 'ban', alt_high_action: 'ban' })), null);
});

test('avatar and name together are High with no context at all', () => {
    const r = score(joiner({ avatar: SAME, username: 'nightshade_vex' }), banned({ removedAt: null }));
    assert.equal(r.level, 'high');
});

test('joined with the same invite is a reason; the server vanity invite is not', () => {
    const c = banned({ inviteCode: 'abcDEF' });
    const j = joiner({ avatar: SAME, inviteCode: 'abcDEF' });
    assert.ok(keys(score(j, c)).includes('invite'));
    assert.ok(!keys(score(j, c, { ignoreInvites: new Set(['abcDEF']) })).includes('invite'));
    assert.ok(!keys(score(joiner({ avatar: SAME, inviteCode: 'zzz' }), c)).includes('invite'));
});

test('a ban time nobody recorded adds no timing reasons', () => {
    const r = score(joiner({ avatar: SAME, createdAt: NOW - 2 * H }), banned({ removedAt: null }));
    assert.deepEqual(keys(r), ['avatar', 'new']);
});

test('an account created before the ban gets no "created after" reason', () => {
    const r = score(joiner({ avatar: SAME, createdAt: NOW - 30 * D }), banned({ removedAt: NOW - 2 * D }));
    assert.ok(!keys(r).includes('created'));
    assert.ok(keys(r).includes('joined'));
});

// ── false-positive guards ───────────────────────────────────────────────────

test('default avatars never match: no fingerprint on either side', () => {
    assert.equal(score(joiner({ avatar: null }), banned({ avatar: null })), null);
    assert.equal(score(joiner({ avatar: null, createdAt: NOW - H }), banned()), null, 'joiner on a default avatar');
    assert.equal(score(joiner({ avatar: SAME }), banned({ avatar: null })), null, 'banned account had a default avatar');
});

test('a flat or unreadable picture never matches, even when identical', () => {
    const flatBits = Array.from({ length: 256 }, () => 0);
    const flat = variantFromBits(flatBits, new Array(48).fill(0));
    const fp = { variants: Array.from({ length: 7 }, () => flat), bits: 0, contrast: 0 };
    const a = avatarOf(fp);
    assert.equal(a.usable, false);
    assert.equal(score(joiner({ avatar: a }), banned({ avatar: { ...a } })), null);
    assert.equal(avatarOf(null), null);
});

test('unrelated pictures do not match', () => {
    assert.equal(score(joiner({ avatar: OTHER, createdAt: NOW - H }), banned()), null);
});

test('common names never make a strong match: "alex" alone stays Low even on a brand new account', () => {
    const c = banned({ avatar: null, username: 'alex', displayName: 'Alex' });
    const r = score(joiner({ username: 'Alex', createdAt: NOW - H, joinedAt: NOW }), c);
    assert.equal(r.strong, false);
    assert.ok(r.score <= WEAK_CAP);
    assert.equal(r.level, 'low');
    assert.equal(score(joiner({ username: 'alex2004', createdAt: NOW - H }), c), null, 'common name with digits is not a near match');
    for (const name of ['Sam', 'GamerGuy', 'xXShadowXx', 'darkwolf', 'shadow99', 'luna']) {
        const m = score(joiner({ username: name, createdAt: NOW - H }), banned({ avatar: null, username: name.toLowerCase() }));
        assert.ok(!m || m.level === 'low', `${name}: ${m?.level}`);
    }
});

test("Discord's generated usernames are not distinctive", () => {
    assert.equal(isGenericName('brave.badger1234'), true);
    assert.equal(compareNames('brave.badger1234', 'brave.badger5678'), null, 'two generated names share only their shape');
    const r = score(joiner({ username: 'brave_badger2210', createdAt: NOW - H }), banned({ avatar: null, username: 'brave_badger2210' }));
    assert.equal(r.strong, false);
    assert.equal(r.level, 'low');
});

test('the same user id is never an alt of itself (the rejoin limit handles that)', () => {
    const c = banned();
    assert.equal(score(joiner({ userId: c.userId, avatar: SAME, username: c.username, createdAt: NOW - H }), c), null);
    assert.deepEqual(rankMatches(joiner({ userId: c.userId, avatar: SAME }), [c], { now: NOW }), []);
});

test('context alone never flags: a new account joining an hour after a ban, nothing else in common', () => {
    assert.equal(score(joiner({ username: 'completely_different', createdAt: NOW - 2 * H, joinedAt: NOW, inviteCode: 'abcDEF' }), banned({ removedAt: NOW - H })), null);
});

test('a pair staff marked "not an alt" is never matched again', () => {
    const c = banned();
    const j = joiner({ avatar: SAME, createdAt: NOW - H });
    assert.equal(rankMatches(j, [c], { now: NOW }).length, 1);
    assert.equal(rankMatches(j, [c], { now: NOW, dismissed: new Set([c.userId]) }).length, 0);
});

// ── ranking, levels, settings ───────────────────────────────────────────────

test('rankMatches: strongest first, Low filtered by minLevel, limit respected', () => {
    const strong = banned({ userId: '500000000000000001' });
    const nameOnly = banned({ userId: '500000000000000002', avatar: null, removedAt: NOW - 300 * D });
    const unrelated = banned({ userId: '500000000000000003', avatar: OTHER, username: 'zzz_other', displayName: null });
    const j = joiner({ avatar: SAME, username: 'nightshade_vex', createdAt: NOW - 400 * D });
    const all = rankMatches(j, [nameOnly, unrelated, strong], { now: NOW });
    assert.deepEqual(all.map((m) => m.candidate.userId), [strong.userId, nameOnly.userId]);
    assert.deepEqual(rankMatches(j, [nameOnly, strong], { now: NOW, minLevel: 'medium' }).map((m) => m.candidate.userId), [strong.userId]);
    assert.equal(rankMatches(j, [nameOnly, strong], { now: NOW, limit: 1 }).length, 1);
});

test('levels sit where the header says', () => {
    assert.equal(levelFor(LEVELS.high), 'high');
    assert.equal(levelFor(LEVELS.high - 1), 'medium');
    assert.equal(levelFor(LEVELS.medium), 'medium');
    assert.equal(levelFor(LEVELS.low), 'low');
    assert.equal(levelFor(LEVELS.low - 1), null);
});

test('settings: off by default; switched on, Medium logs and High quarantines; the shared list is included', () => {
    const off = settingsFrom(null);
    assert.equal(off.enabled, false);
    const on = settingsFrom({ alt_enabled: 1 });
    assert.deepEqual([on.enabled, on.mediumAction, on.highAction, on.watchKicks, on.watchProtection, on.includeGlobal],
        [true, 'log', 'quarantine', false, false, true]);
    assert.equal(settingsFrom({ alt_enabled: 1, alt_high_action: 'nuke' }).highAction, 'quarantine');
    assert.equal(normaliseAltAction('APPLY'), 'apply');
    assert.equal(actionFor('high', on), 'quarantine');
    assert.equal(actionFor('medium', on), 'log');
});

test('which removals are watched: bans always; kicks and protection removals only when chosen; nothing while off', () => {
    const on = settingsFrom({ alt_enabled: 1 });
    assert.equal(shouldWatch('ban', on), true);
    assert.equal(shouldWatch('kick', on), false);
    assert.equal(shouldWatch('protection', on), false);
    const all = settingsFrom({ alt_enabled: 1, alt_watch_kicks: 1, alt_watch_protection: 1 });
    assert.equal(shouldWatch('kick', all), true);
    assert.equal(shouldWatch('protection', all), true);
    assert.equal(shouldWatch('ban', settingsFrom({ alt_enabled: 0 })), false);
    assert.equal(shouldWatch('global', all), false);
});

// ── names and helpers ───────────────────────────────────────────────────────

test('compareNames: lookalikes and separators fold; near matches need distinctive names', () => {
    assert.equal(compareNames('Nightshade.Vex', 'nightshade_vex').kind, 'same');
    assert.equal(compareNames('n1ghtshadevex', 'nightshadevex').kind, 'same');
    assert.equal(compareNames('nightshadevex7', 'nightshadevex').kind, 'numbers');
    assert.equal(compareNames('nightshade_vex_2024', 'NightshadeVex99').kind, 'numbers');
    assert.equal(compareNames('nightshadevxe', 'nightshadevex').kind, 'near');
    assert.equal(compareNames('thenightshadevex', 'nightshadevex').kind, 'contains');
    assert.equal(compareNames('moonlight', 'nightshadevex'), null);
    assert.equal(compareNames('bob', 'bob').weak, true, 'short');
    assert.equal(compareNames('shadow99', 'shadow12'), null, 'a common word with other digits');
    assert.equal(compareNames('', 'x'), null);
    assert.equal(nameKey('Ｎｉｇｈｔｓｈａｄｅ'), nameKey('nightshade'), 'fullwidth letters fold');
});

test('namesOf drops blanks and a display name equal to the username', () => {
    assert.deepEqual(namesOf({ username: 'nightshade_vex', globalName: 'Nightshade_Vex' }).map((n) => n.field), ['username']);
    assert.deepEqual(namesOf({ username: 'a_b', globalName: '' }).map((n) => n.field), ['username']);
});

test('reasons round-trip through the stored JSON; damaged values read as none', () => {
    const r = score(joiner({ avatar: SAME, createdAt: NOW - H }), banned());
    assert.deepEqual(parseReasons(JSON.stringify(r.reasons)), r.reasons);
    assert.deepEqual(parseReasons('{oops'), []);
    assert.deepEqual(parseReasons(null), []);
    assert.match(reasonsText(r.reasons), /^- Same avatar/);
    assert.ok(reasonsText(Array.from({ length: 200 }, () => ({ text: 'x'.repeat(50) })), 100).length <= 100);
});

test('snowflakeTime and span', () => {
    assert.equal(snowflakeTime('175928847299117063'), 1462015105796);
    assert.ok(Number.isNaN(snowflakeTime('nope')));
    assert.equal(span(1 * D), '1 day');
    assert.equal(span(3 * D), '3 days');
    assert.equal(span(1 * H), '1 hour');
    assert.equal(span(30_000), '1 minute');
});
