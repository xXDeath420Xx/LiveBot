// H-875: emoji-hunt finds are posted in the finds channel or the hunt's announcement channel, never as a reply in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { findPostChannelId } from '../core/emoji-hunt-logic.js';
import { DEFAULTS } from '../core/bgames-settings.js';

test('a configured finds channel wins', () => {
    assert.equal(findPostChannelId({ found_channel_id: '111' }, { announce_channel_id: '222' }), '111');
});

test('with no finds channel, the hunt announcement channel is used', () => {
    assert.equal(findPostChannelId({ found_channel_id: null }, { announce_channel_id: '222' }), '222');
    assert.equal(findPostChannelId(null, { announce_channel_id: 222 }), '222');
});

test('with neither, there is no channel (the find is not posted in place)', () => {
    assert.equal(findPostChannelId({}, {}), null);
});

test('found_channel_id is a known setting, so the dashboard value is kept', () => {
    assert.ok('found_channel_id' in DEFAULTS.emojihunt);
    const spec = readFileSync(new URL('../core/feature-config-spec.js', import.meta.url), 'utf8');
    assert.match(spec, /key: 'found_channel_id', label: 'Post finds in', type: 'channel'/);
});

test('the claim handler no longer replies to the spot message', () => {
    const src = readFileSync(new URL('../core/emoji-hunt-manager.js', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export async function handleReactionAdd('));
    const body = fn.slice(0, fn.indexOf('\nexport ', 10));
    assert.doesNotMatch(body, /reaction\.message\.reply\(/);
    assert.match(body, /L\.findPostChannelId\(settings, hunt\)/);
});
