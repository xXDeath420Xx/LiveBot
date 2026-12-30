import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { levelsEarned, LEVELS_OFF_NOTE } from '../core/leveling-state.js';

test('levelsEarned is false only when leveling is known to be off', async () => {
    const client = (fn) => ({ levelingManager: { isEnabledForGuild: fn } });
    assert.equal(await levelsEarned(client(async () => false), '1'), false);
    assert.equal(await levelsEarned(client(async () => true), '1'), true);
    assert.equal(await levelsEarned(client(async () => { throw new Error('db'); }), '1'), true);
    assert.equal(await levelsEarned({}, '1'), true);
    assert.equal(await levelsEarned(null, '1'), true);
});

test('all four level gates use it, so none tells members to earn XP nobody can earn', () => {
    const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
    for (const p of ['events/streamSignupTracker.js', 'core/reaction-role-manager.js', 'core/channel-post-rules.js', 'core/self-promo-handler.js']) {
        assert.match(read(p), /await levelsEarned\(/, p);
    }
    assert.ok(!/earn XP|\p{Extended_Pictographic}/u.test(LEVELS_OFF_NOTE));
});
