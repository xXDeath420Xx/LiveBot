/**
 * The list "What was asked for" on Replace other bots: a feature that needs a decision stops asking for it once
 * the decision was made on the feature's own page (core/takeover-catalogue.js).
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { catalogueWork, applyCatalogue } from '../core/takeover-catalogue.js';

const real = pool.execute;
after(() => { pool.execute = real; });
const on = new Set();
pool.execute = async (sql) => [[on.has(/FROM `(\w+)`/.exec(sql)?.[1]) ? { v: 1 } : undefined]];

const guild = { id: '1' };
const wanted = (...keys) => ({ wanted: keys.map((key) => ({ key, name: key })) });

test('a feature that needs a decision asks for it while nothing is set up', async () => {
    on.clear();
    const [item] = await catalogueWork(guild, wanted('feat_achievements'));
    assert.equal(item.kind, 'needs-input');
    assert.equal(item.done, false);
    assert.equal(item.label, 'Achievements');
});

test('once it is switched on, it says so and no longer asks', async () => {
    on.clear(); on.add('achievement_config'); on.add('qotd_channels'); on.add('game_patch_watchers');
    const work = await catalogueWork(guild, wanted('feat_achievements', 'feat_qotd', 'feat_gamepatch'));
    assert.deepEqual(work.map((w) => w.done), [true, true, true]);
    const results = await applyCatalogue(guild, wanted('feat_achievements', 'feat_qotd'));
    assert.deepEqual(results.map((r) => r.outcome), ['already on', 'already on']);
});

test('a decision nobody made is still reported as needed when applying', async () => {
    on.clear();
    const [r] = await applyCatalogue(guild, wanted('feat_qotd'));
    assert.equal(r.outcome, 'needs you');
});
