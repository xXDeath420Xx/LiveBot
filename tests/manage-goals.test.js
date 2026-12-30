import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, resolveGoals } from '../core/manage-goals.js';
import { buildManageNav } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';

test('every goal step is a page in the menu', () => {
    const nav = buildManageNav(FEATURE_SPECS);
    const pages = new Set(nav.flatMap(s => (s.items || []).map(i => i.page)));
    const missing = GOALS.flatMap(g => g.steps.filter(p => !pages.has(p)).map(p => `${g.id}: ${p}`));
    assert.deepEqual(missing, []);
    const all = resolveGoals(nav);
    assert.equal(all.length, GOALS.length);
    for (const g of all) for (const s of g.steps) assert.ok(s.title && s.title !== s.page, `${g.id}/${s.page} has a menu title`);
});

test('goals are plain and well formed', () => {
    const ids = new Set();
    for (const g of GOALS) {
        assert.match(g.id, /^[a-z-]+$/);
        assert.ok(!ids.has(g.id), `duplicate ${g.id}`); ids.add(g.id);
        assert.ok(g.title.length <= 40, g.title);
        assert.ok(g.desc.length <= 110, g.desc);
        assert.ok(!/[!]/.test(g.title + g.desc), 'no exclamation marks');
        assert.ok(!/\p{Extended_Pictographic}/u.test(g.title + g.desc), 'no emoji');
        assert.ok(g.steps.length >= 1 && g.steps.length <= 4);
    }
});

test('resolveGoals drops missing pages and empty goals, labels from the menu', () => {
    const nav = [{ items: [{ page: 'welcome', title: 'Welcome messages' }, { page: 'music', title: 'Music' }] }];
    const r = resolveGoals(nav);
    assert.deepEqual(r.map(g => g.id), ['welcome', 'music']);
    assert.deepEqual(r[0].steps, [{ page: 'welcome', title: 'Welcome messages' }]);
    assert.deepEqual(resolveGoals([]), []);
    assert.deepEqual(resolveGoals(null), []);
});
