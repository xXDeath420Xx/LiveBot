import test from 'node:test';
import assert from 'node:assert/strict';
import { coerceChecks } from '../core/feature-config-checks.js';

const field = {
    key: 'languages', type: 'checks',
    options: [{ value: 'en', label: 'English' }, { value: 'de', label: 'German' }, { value: 'es', label: 'Spanish' }],
};

test('valid choices are stored as a JSON array in option order', () => {
    assert.equal(coerceChecks(field, ['de', 'es']), '["de","es"]');
    assert.equal(coerceChecks(field, ['es', 'de']), '["de","es"]');
    assert.equal(coerceChecks(field, ['de', 'de']), '["de"]');
});

test('an unknown choice is rejected (undefined)', () => {
    assert.equal(coerceChecks(field, ['xx']), undefined);
    assert.equal(coerceChecks(field, ['de', 'xx']), undefined);
});

test('nothing ticked clears the value (null)', () => {
    assert.equal(coerceChecks(field, []), null);
    assert.equal(coerceChecks(field, null), null);
    assert.equal(coerceChecks(field, undefined), null);
    assert.equal(coerceChecks(field, ''), null);
});

test('a comma-separated string is tolerated like the other list types', () => {
    assert.equal(coerceChecks(field, 'en, de'), '["en","de"]');
});
