// Greenhouse Tycoon (cfx v2), phase 4: Replant (sim/economy.js replant option). Split out of
// economy-replant.test.js on 2026-11-29: the two together took 59.6 s of CI's 60 s per-file budget, and each test
// file gets its own budget. Same memoised simulate() as there: deterministic, so identical runs are computed once.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../../../services/cfx/sim/economy.js';
import { replantBonus } from '../../../services/cfx/domain/meta.js';
import { REPLANT } from '../../../services/cfx/config/game.js';

const memo = new Map();
const run = (profile, days, opts = {}) => {
    const key = JSON.stringify([profile, days, opts]);
    if (!memo.has(key)) memo.set(key, simulate({ profile, strategy: 'balanced', days, seed: 1, ...opts }).summary);
    return memo.get(key);
};
const META = { meta: true, decorate: true };

describe('Replant', () => {
    test('a heavy player who replants when the tree is done replants every month or so, each cycle no slower', () => {
        const s = run('heavy', 180, { ...META, replant: { atLevel: REPLANT.MIN_LEVEL, whenTreeDone: true } });
        assert.ok(s.prestige >= 3, `replants: ${s.prestige}`);
        const days = s.replants.map(r => r.day);
        const cycles = days.map((d, i) => d - (i ? days[i - 1] : 0));
        for (let i = 1; i < cycles.length; i++) assert.ok(cycles[i] <= cycles[0] + 0.5, `cycle ${i + 1} (${cycles[i].toFixed(1)} d) is not slower than the first (${cycles[0].toFixed(1)} d)`);
        for (const r of s.replants) assert.ok(r.level >= REPLANT.MIN_LEVEL);
    });

    test('replanting resets the economy: no inflation over half a year, but not a ruin either', () => {
        const base = run('heavy', 180, META).totalIncome;
        const rp = run('heavy', 180, { ...META, replant: { atLevel: REPLANT.MIN_LEVEL, whenTreeDone: true } }).totalIncome;
        assert.ok(rp < base, 'a replanting player earns less cash than one who keeps the tree');
        assert.ok(rp > base * 0.5, `but keeps most of it: ${(rp / base).toFixed(2)}`);
        const reg = run('regular', 180, META).totalIncome;
        const regRp = run('regular', 180, { ...META, replant: { atLevel: REPLANT.MIN_LEVEL, whenTreeDone: true } }).totalIncome;
        assert.ok(regRp > reg * 0.75 && regRp <= reg, `regular: ${(regRp / reg).toFixed(2)}`);
    });

    test('the bonus makes later cycles faster when replanting at the minimum level', () => {
        const s = run('heavy', 90, { ...META, replant: { atLevel: REPLANT.MIN_LEVEL } });
        assert.ok(s.prestige >= 3);
        const d = s.replants.map(r => r.day);
        assert.ok(d[2] - d[1] < d[0], 'the third climb to level 25 is faster than the first');
        assert.deepEqual(replantBonus(s.prestige), replantBonus(Math.min(s.prestige, REPLANT.MAX_COUNTED)));
    });

    test('casual and regular players do not reach Replant in their first month', () => {
        for (const p of ['casual', 'regular']) assert.equal(run(p, 30, { ...META, replant: { atLevel: REPLANT.MIN_LEVEL } }).prestige, 0, p);
    });
});
