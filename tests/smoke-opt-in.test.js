import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(path.join(root, f), 'utf8');

// Lazy imports: a missing export must fail the test, not be masked by --test-force-exit.
const spec = () => import('../core/feature-config-spec.js');
const cfg = () => import('../core/feature-config.js');
const fakeRow = config => ({ execute: async () => [[{ config: JSON.stringify(config) }]] });

test('cannabis and grow are off by default and opt-in', async () => {
    const { defaultsFor, OPT_IN_FEATURES, optInFeatureOf } = await spec();
    assert.equal(defaultsFor('cannabis').enabled, false);
    assert.equal(defaultsFor('grow').enabled, false);
    assert.deepEqual([...OPT_IN_FEATURES].sort(), ['cannabis', 'grow']);
    for (const n of ['cannabis', 'smokecircle', 'join', 'puff', 'pass', 'endcircle', 'cheers', 'dailyjoint']) {
        assert.equal(optInFeatureOf(n), 'cannabis');
    }
    assert.equal(optInFeatureOf('grow'), 'grow');
    assert.equal(optInFeatureOf('ban'), null);
    assert.equal(optInFeatureOf('fun'), null);
});

test('config read error: cannabis and grow are off', async () => {
    const c = await cfg();
    c._setDb({ execute: async () => { throw new Error('down'); } });
    assert.equal(await c.isFeatureOn('cannabis', 'G1'), false);
    assert.equal(await c.isFeatureOn('grow', 'G1'), false);
    assert.equal(await c.isFeatureOn('cannabis', null), false);
});

test('stored enabled:1 turns it on', async () => {
    const c = await cfg();
    c._setDb(fakeRow({ enabled: 1 }));
    assert.equal(await c.isFeatureOn('cannabis', 'G2'), true);
});

test('isFeatureOn reads enabled the way listGuildsWithFeatureOn\'s SQL does', async () => {
    const c = await cfg();
    for (const [v, on] of [[1, true], ['1', true], [true, true], ['true', true], [0, false], ['0', false], [false, false], ['false', false], ['yes', false]]) {
        c._setDb(fakeRow({ enabled: v }));
        c.invalidate?.('grow', 'G4');
        assert.equal(await c.isFeatureOn('grow', 'G4'), on, `enabled: ${JSON.stringify(v)}`);
    }
});

test('no stored row: off', async () => {
    const c = await cfg();
    c._setDb({ execute: async () => [[]] });
    assert.equal(await c.isFeatureOn('grow', 'G3'), false);
});

test('listGuildsWithFeatureOn: opt-in only, empty set on error', async () => {
    const c = await cfg();
    c._setDb({ execute: async (sql, params) => { assert.match(sql, /feature_key = \?/); assert.deepEqual(params, ['cannabis']); return [[{ guild_id: 'A' }, { guild_id: 'B' }]]; } });
    assert.deepEqual([...await c.listGuildsWithFeatureOn('cannabis')].sort(), ['A', 'B']);
    await assert.rejects(() => c.listGuildsWithFeatureOn('fun'));
    c._setDb({ execute: async () => { throw new Error('down'); } });
    assert.equal((await c.listGuildsWithFeatureOn('grow')).size, 0);
});

test('featureGateFailure refuses cannabis/grow only', async () => {
    const { featureGateFailure } = await spec();
    assert.match(featureGateFailure({ feature: 'cannabis' }), /unavailable/);
    assert.match(featureGateFailure({ feature: 'grow' }), /unavailable/);
    assert.equal(featureGateFailure({ feature: 'fun' }), null);
    assert.equal(featureGateFailure(null), null);
});

test('slash and chat gates refuse cannabis/grow when the check throws', () => {
    for (const f of ['events/interactionCreate.js', 'core/universal-commands.js']) {
        assert.match(read(f), /featureGateFailure\(gate\)/);
    }
});

test('legacy cannabis prefix commands apply the feature settings', () => {
    const src = read('core/prefix-command-manager.js');
    const avail = src.indexOf('isScopedCommandAvailable(message.client, message.guildId, scopedAs)');
    const gate = src.indexOf('checkFeatureAccess(scopedAs');
    assert.ok(avail > 0 && gate > avail);
});
