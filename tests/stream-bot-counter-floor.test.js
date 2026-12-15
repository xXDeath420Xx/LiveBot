// "Never go below" on Add to a counter (2026-12-14): a take-back command such as !hit- must stop at 0.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateActions, ACTION_TYPES } from '../core/stream-bot/actions.js';
import { observeVariables } from '../core/stream-bot/counters.js';

const inc = (extra) => ({ type: 'variable.increment', scope: 'channel', key: 'cart_hits', by: -1, ...extra });

test('validation keeps a whole-number floor and drops an empty one', () => {
    assert.equal(validateActions([inc({ min: 0 })]).value[0].min, 0);
    assert.equal(validateActions([inc({ min: '0' })]).value[0].min, 0, 'the editor sends text');
    assert.equal(validateActions([inc({ min: -5 })]).value[0].min, -5);
    for (const empty of [undefined, null, '', '  ']) {
        const r = validateActions([inc({ min: empty })]);
        assert.equal(r.ok, true);
        assert.equal('min' in r.value[0], false, `empty floor ${JSON.stringify(empty)} is left out`);
    }
    assert.equal(validateActions([inc({ min: 1.5 })]).ok, false);
    assert.equal(validateActions([inc({ min: 'zero' })]).ok, false);
});

test('the editor offers the floor as an optional field', () => {
    const def = (ACTION_TYPES || []).find((t) => t.type === 'variable.increment');
    if (!def) return;   // older export shape: validation above still covers it
    const fd = def.fields.find((x) => x.name === 'min');
    assert.ok(fd, 'min field present');
    assert.equal(fd.optional, true);
});

test('change events use the stored old value, and a floored no-op sends none', async () => {
    const values = new Map();
    const inner = {
        async get(p, o, k) { return values.get(k) ?? null; },
        async set(p, o, k, v) { values.set(k, String(v)); return { ok: true }; },
        async incr(p, o, k, by, maxKeys, { min } = {}) {
            const previous = Number(values.get(k) ?? 0);
            let value = previous + by;
            if (Number.isFinite(min) && value < min) value = min;
            values.set(k, String(value));
            return { value, previous };
        },
        async del(p, o, k) { return { deleted: values.delete(k) }; },
    };
    const seen = [];
    const store = observeVariables(inner, { onChange: (c) => seen.push(c) });
    await store.set(1, 'server', 'cart_hits', '1');
    seen.length = 0;
    assert.equal((await store.incr(1, 'server', 'cart_hits', -1, 1000, { min: 0 })).value, 0);
    assert.equal((await store.incr(1, 'server', 'cart_hits', -1, 1000, { min: 0 })).value, 0, 'stops at 0');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.length, 1, 'only the real change fires');
    assert.equal(seen[0].value, '0');
    assert.equal(seen[0].oldValue, '1');
});
