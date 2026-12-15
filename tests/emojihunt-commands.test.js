import test from 'node:test';
import assert from 'node:assert/strict';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { getFeature } from '../core/feature-flags.js';
import arcade from '../commands/games/arcade.js';

// The Emoji Hunts page lists the command that runs it. It must be /arcade emojihunt, never another
// game's command (the Fishing page owns /fish).
test('the Emoji Hunts page and catalog point at /arcade emojihunt', () => {
    assert.deepEqual(FEATURE_SPECS.emojihunt.commands, ['/arcade emojihunt']);
    assert.deepEqual(FEATURE_SPECS.fishing.commands, ['/fish']);
    assert.equal(getFeature('emoji_hunts').command, '/arcade emojihunt');
    assert.equal(getFeature('emoji_hunts').page, 'emojihunt');
    const json = (arcade.data || arcade.default?.data).toJSON();
    const group = json.options.find(o => o.name === 'emojihunt');
    assert.equal(group.type, 2, '/arcade emojihunt is a real subcommand group');
});

test('no page lists another game\'s command', () => {
    for (const [key, spec] of Object.entries(FEATURE_SPECS)) {
        if (key === 'fishing') continue;
        assert.ok(!(spec.commands || []).some(c => /^\/fish\b/.test(c)), `${key} lists /fish`);
    }
});
