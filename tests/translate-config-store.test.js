import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, CACHE_TTL_MS, FAILURE_TTL_MS } from '../core/translate/config-store.js';

function harness(impl) {
    const t = { now: 1_000_000, queries: 0, warns: [] };
    const store = createStore({
        query: async (sql, params) => { t.queries++; return impl(sql, params); },
        warn: (m) => t.warns.push(m),
        now: () => t.now,
    });
    return { t, store };
}

test('getUserPrefs fails closed: a read error means opted out, with one warning', async () => {
    const { t, store } = harness(() => { throw new Error('boom'); });
    assert.deepEqual(await store.getUserPrefs('u1'), { language: null, opted_out: true });
    assert.equal(t.warns.length, 1);
});

test('failed reads are remembered for 30 s: no re-query, no re-log; then retried', async () => {
    const { t, store } = harness(() => { throw new Error('no such table'); });
    await store.getTranslationConfig('g1'); await store.getUserPrefs('u1');
    const q = t.queries, w = t.warns.length;
    t.now += FAILURE_TTL_MS - 1;
    const cfg = await store.getTranslationConfig('g1');
    assert.equal(cfg.enabled, false);
    assert.equal((await store.getUserPrefs('u1')).opted_out, true);
    assert.equal(t.queries, q);
    assert.equal(t.warns.length, w);
    t.now += 2;
    await store.getTranslationConfig('g1');
    assert.equal(t.queries, q + 1);
});

test('a good read is cached 60 s and invalidate() drops it', async () => {
    const { t, store } = harness(() => [{ enabled: 1 }]);
    assert.equal((await store.getTranslationConfig('g1')).enabled, true);
    await store.getTranslationConfig('g1');
    assert.equal(t.queries, 1);
    store.invalidate('g1');
    await store.getTranslationConfig('g1');
    assert.equal(t.queries, 2);
    t.now += CACHE_TTL_MS + 1;
    await store.getTranslationConfig('g1');
    assert.equal(t.queries, 3);
});

test('getUserPrefs: no row is not opted out; saved row is read; setting opt-out clears a failure', async () => {
    let fail = true;
    const { store } = harness((sql) => {
        if (/^INSERT/.test(sql)) return [];
        if (fail) throw new Error('down');
        return [{ language: 'de', opted_out: 0 }];
    });
    assert.equal((await store.getUserPrefs('u1')).opted_out, true);
    fail = false;
    assert.equal(await store.setUserOptOut('u1', false), true);
    assert.deepEqual(await store.getUserPrefs('u1'), { language: 'de', opted_out: false });
    assert.equal(await store.setUserLanguage('u1', 'xx'), false);
});
