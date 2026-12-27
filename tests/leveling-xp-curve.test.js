import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * Per-server XP curve (migration 560), message XP range and reaction XP. The Linear curve must give
 * the same level for the same XP as Arcane's Linear curve at multiplier 1 (75 XP for level 1, then
 * 100 more per level), so a server moving over keeps every member's level.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const curve = await import('../core/xp-curve.js');
const settings = await import('../core/leveling-settings.js');

test('default curve is unchanged: 5n^2 + 50n + 100', () => {
    assert.equal(curve.xpForLevel(1), 155);
    assert.equal(curve.xpForLevel(10), 1100);
    assert.equal(curve.totalXp(2, 10), 155 + 220 + 10);
    assert.deepEqual(curve.levelFromTotal(154), { level: 0, xp: 154 });
    assert.deepEqual(curve.levelFromTotal(155), { level: 1, xp: 0 });
});

test('linear curve matches the Arcane Linear thresholds', () => {
    assert.equal(curve.xpForLevel(1, 'arcane_linear'), 75);
    assert.equal(curve.xpForLevel(2, 'arcane_linear'), 175);
    assert.equal(curve.xpForLevel(10, 'arcane_linear'), 975);
    // total XP at the start of a level: 50n(n-1) + 75n
    for (const n of [1, 2, 9, 10, 40, 300]) {
        assert.equal(curve.totalXp(n, 0, 'arcane_linear'), 50 * n * (n - 1) + 75 * n, `level ${n}`);
    }
    // members seen on an Arcane board: 65 XP is level 0, 75 is level 1, 5001 is level 9
    assert.equal(curve.levelFromTotal(65, 'arcane_linear').level, 0);
    assert.equal(curve.levelFromTotal(75, 'arcane_linear').level, 1);
    assert.deepEqual(curve.levelFromTotal(5001, 'arcane_linear'), { level: 9, xp: 5001 - 4275 });
});

test('levelFromTotal and totalXp round-trip on both curves', () => {
    for (const c of curve.XP_CURVES) {
        for (const t of [0, 1, 74, 75, 999, 123456]) {
            const { level, xp } = curve.levelFromTotal(t, c);
            assert.equal(curve.totalXp(level, xp, c), t, `${c} ${t}`);
            assert.ok(xp < curve.xpForLevel(level + 1, c));
        }
    }
});

test('unknown curve names fall back to the default curve', () => {
    assert.equal(curve.normalizeCurve('nope'), 'default');
    assert.equal(curve.xpForLevel(3, 'nope'), curve.xpForLevel(3));
});

test('message XP: a range when a maximum is set, else base plus 0 to 9', () => {
    const cfg = { xp_per_message: 15, xp_per_message_max: 40 };
    assert.equal(settings.messageXpRoll(cfg, () => 0), 15);
    assert.equal(settings.messageXpRoll(cfg, () => 0.9999), 40);
    assert.equal(settings.messageXpRoll({ xp_per_message: 15 }, () => 0.9999), 24);
    assert.equal(settings.messageXpRoll({ xp_per_message: 15, xp_per_message_max: 10 }, () => 0), 15);
});

test('reaction XP goes to the giver, the author or both, never to yourself, nothing on a bot message', () => {
    const t = (awards, o) => settings.reactionXpTargets({ reaction_xp_awards: awards }, o);
    assert.deepEqual(t('both', { giverId: 'a', authorId: 'b' }), ['a', 'b']);
    assert.deepEqual(t('giver', { giverId: 'a', authorId: 'b' }), ['a']);
    assert.deepEqual(t('receiver', { giverId: 'a', authorId: 'b' }), ['b']);
    assert.deepEqual(t('both', { giverId: 'a', authorId: 'a' }), []);
    // A role panel, rules post or poll from a bot: neither the member reacting nor the bot earns XP
    assert.deepEqual(t('both', { giverId: 'a', authorId: 'b', authorIsBot: true }), []);
    assert.deepEqual(t('giver', { giverId: 'a', authorId: 'b', authorIsBot: true }), []);
});

test('every formula copy now reads the shared curve module', () => {
    for (const f of ['dashboard/routes/public-leaderboard.js', 'dashboard/routes/api/features/rankcard.js']) {
        const src = read(f);
        assert.ok(!/5 \* \(level \*\* 2\)/.test(src), `${f} still has its own formula`);
        assert.ok(src.includes('core/xp-curve.js'), `${f} imports core/xp-curve.js`);
    }
    assert.ok(!/5 \* \(level \*\* 2\)/.test(read('core/leveling-manager.js')));
});

test('the Leveling page posts the new fields the save reads', () => {
    const page = read('dashboard/views/partials/manage/leveling.ejs');
    for (const name of ['leveling_form_v3', 'xp_curve', 'leveling_xp_rate_max', 'reaction_xp_enabled',
        'reaction_xp_min', 'reaction_xp_max', 'reaction_xp_cooldown_seconds', 'reaction_xp_awards']) {
        assert.ok(page.includes(`name="${name}"`), name);
    }
});
