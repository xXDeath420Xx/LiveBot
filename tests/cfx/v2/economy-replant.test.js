// Greenhouse Tycoon (cfx v2), phase 4: the economy with quests, Replant and decorations (sim/economy.js
// options meta, replant, decorate). The phase 2 bands (economy-sim.test.js) run with these options off and
// must not move; these tests check what the phase 4 additions do on top.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from '../../../services/cfx/sim/economy.js';
import { SOLD_DECORATIONS } from '../../../services/cfx/domain/meta.js';
import { SEASON_TIERS } from '../../../services/cfx/config/catalog.js';
import { SEASON } from '../../../services/cfx/config/game.js';

// simulate() is deterministic and these tests read the summary without changing it, so identical runs are
// computed once. The file is CPU bound (half a year of simulated play per call); without this it took long
// enough to hit the runner's per-file timeout when CI or other test files shared the cores. The Replant tests
// live in economy-replant-cycles.test.js for the same reason: together they took 59.6 s of the 60 s per-file
// budget in CI (2026-11-29), and each file gets its own.
const memo = new Map();
const run = (profile, days, opts = {}) => {
    const key = JSON.stringify([profile, days, opts]);
    if (!memo.has(key)) memo.set(key, simulate({ profile, strategy: 'balanced', days, seed: 1, ...opts }).summary);
    return memo.get(key);
};
const META = { meta: true, decorate: true };

describe('phase 4 options leave the phase 2 economy alone', () => {
    test('with every option off the simulation is exactly the phase 2 one', () => {
        for (const p of ['casual', 'regular', 'heavy', 'idle']) {
            const a = simulate({ profile: p, strategy: 'balanced', days: 30, seed: 1 });
            const b = simulate({ profile: p, strategy: 'balanced', days: 30, seed: 1, meta: false, replant: null, decorate: false });
            assert.equal(JSON.stringify(a.summary), JSON.stringify(b.summary), p);
            assert.equal(a.summary.prestige, 0);
            assert.equal(a.summary.questIncome, 0);
        }
    });

    test('quests add a little, mostly early: at most 25 % at 30 days and 10 % at 90 days', () => {
        for (const p of ['casual', 'regular', 'heavy']) {
            for (const [days, cap] of [[30, 1.25], [90, 1.10]]) {
                const base = run(p, days).totalIncome;
                const meta = run(p, days, META).totalIncome;
                assert.ok(meta >= base, `${p} ${days}: quests never cost income`);
                assert.ok(meta <= base * cap, `${p} ${days}: ${meta} vs ${base}`);
            }
        }
        assert.equal(run('idle', 30, META).totalIncome, run('idle', 30).totalIncome, 'an idle player finishes no quests');
    });
});

describe('decorations and season rewards', () => {
    test('decorations are the sink after the upgrade tree: heavy players buy them all in months, not days', () => {
        const s = run('heavy', 180, META);
        assert.ok(s.treeDoneDay != null && s.treeDoneDay > 20, `tree done on day ${s.treeDoneDay}`);
        assert.equal(s.decorations, SOLD_DECORATIONS.length);
        assert.equal(s.decorSpend, SOLD_DECORATIONS.reduce((a, d) => a + d.price, 0));
        assert.ok(s.allDecorDay - s.treeDoneDay >= 60, `all bought ${(s.allDecorDay - s.treeDoneDay).toFixed(0)} days after the tree`);
        const h90 = run('heavy', 90, META);
        assert.ok(h90.decorations >= 3 && h90.decorations < SOLD_DECORATIONS.length, `90 days: ${h90.decorations}`);
        assert.equal(run('regular', 30, META).decorations, 0, 'regular players are still on the tree at day 30');
    });

    test('season cash rewards are small next to the economy (badges carry the weight)', () => {
        const casual30 = run('casual', SEASON.LENGTH_DAYS).totalIncome;
        const heavy30 = run('heavy', SEASON.LENGTH_DAYS).totalIncome;
        const top = Math.max(...SEASON_TIERS.map(t => t.cash));
        const least = Math.min(...SEASON_TIERS.map(t => t.cash));
        assert.ok(top <= heavy30 * 0.02, `champion ${top} vs heavy month ${heavy30}`);
        assert.ok(least <= casual30 * 0.025, `participation ${least} vs casual month ${casual30}`);
    });
});
