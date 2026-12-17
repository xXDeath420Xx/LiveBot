// H-873: auto hunts with no hunt channels set used to be skipped silently, forever.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { autoHuntChannels } from '../core/emoji-hunt-logic.js';

test('hunt channels win when set', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: ['1', '2'], announce_channel_id: '9' }), ['1', '2']);
});

test('no hunt channels: the announce channel, as a manual /start uses its own channel', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: [], announce_channel_id: '1582077974726053928' }), ['1582077974726053928']);
});

test('neither set: nothing', () => {
    assert.deepEqual(autoHuntChannels({ hunt_channels: [], announce_channel_id: null }), []);
    assert.deepEqual(autoHuntChannels({}), []);
});

test('the auto-hunt loop uses autoHuntChannels and passes them to startHunt', () => {
    const src = readFileSync(new URL('../core/emoji-hunt-manager.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /if \(!settings\.hunt_channels\.length\) continue;/);
    assert.match(src, /const channelIds = L\.autoHuntChannels\(settings\);/);
    assert.match(src, /startHunt\(\{ guild, client: c, trigger: 'auto', channelIds \}\)/);
});
