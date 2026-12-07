import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfigRow, DEFAULTS } from '../core/translate/config-parse.js';

const DEFAULT_CONFIG = {
    enabled: false,
    languages: ['en', 'de', 'es'],
    reactions: true,
    reaction_delete_after_min: 10,
    auto_channels: [],
    voice_captions: false,
    voice_speak: false,
    voice_speak_language: 'en',
};

test('parseConfigRow(null) equals the defaults', () => {
    assert.deepEqual(parseConfigRow(null), DEFAULT_CONFIG);
    assert.deepEqual(parseConfigRow(undefined), DEFAULT_CONFIG);
    assert.deepEqual(DEFAULTS, DEFAULT_CONFIG);
});

test('DEFAULTS is not shared: mutating a result does not change later results', () => {
    const a = parseConfigRow(null);
    a.languages.push('fr');
    a.auto_channels.push('1');
    assert.deepEqual(parseConfigRow(null), DEFAULT_CONFIG);
});

test('fewer than 2 valid languages falls back to the default list', () => {
    assert.deepEqual(parseConfigRow({ languages: '["de","xx"]' }).languages, ['en', 'de', 'es']);
    assert.deepEqual(parseConfigRow({ languages: '[]' }).languages, ['en', 'de', 'es']);
    assert.deepEqual(parseConfigRow({ languages: null }).languages, ['en', 'de', 'es']);
    assert.deepEqual(parseConfigRow({ languages: 'not json' }).languages, ['en', 'de', 'es']);
});

test('two or more valid languages are kept, unknown ones dropped, duplicates removed', () => {
    assert.deepEqual(parseConfigRow({ languages: '["de","es","xx","de"]' }).languages, ['de', 'es']);
    assert.deepEqual(parseConfigRow({ languages: ['es', 'en'] }).languages, ['es', 'en']);
});

test('auto_channels arrives as a JSON string and is parsed to a string array', () => {
    assert.deepEqual(parseConfigRow({ auto_channels: '["123456789012345678","223456789012345678"]' }).auto_channels,
        ['123456789012345678', '223456789012345678']);
    assert.deepEqual(parseConfigRow({ auto_channels: ['1', 2] }).auto_channels, ['1', '2']);
    assert.deepEqual(parseConfigRow({ auto_channels: 'garbage' }).auto_channels, []);
    assert.deepEqual(parseConfigRow({ auto_channels: null }).auto_channels, []);
});

test('tinyint columns become booleans and the numbers are clamped', () => {
    const c = parseConfigRow({ enabled: 1, reactions: 0, voice_captions: 1, voice_speak: 1, reaction_delete_after_min: 0 });
    assert.equal(c.enabled, true);
    assert.equal(c.reactions, false);
    assert.equal(c.voice_captions, true);
    assert.equal(c.voice_speak, true);
    assert.equal(c.reaction_delete_after_min, 0);
    assert.equal(parseConfigRow({ reaction_delete_after_min: 99999 }).reaction_delete_after_min, 1440);
    assert.equal(parseConfigRow({ reaction_delete_after_min: -5 }).reaction_delete_after_min, 0);
    assert.equal(parseConfigRow({ reaction_delete_after_min: null }).reaction_delete_after_min, 10);
});

test('voice_speak_language must be a supported language', () => {
    assert.equal(parseConfigRow({ voice_speak_language: 'de' }).voice_speak_language, 'de');
    assert.equal(parseConfigRow({ voice_speak_language: 'xx' }).voice_speak_language, 'en');
    assert.equal(parseConfigRow({ voice_speak_language: null }).voice_speak_language, 'en');
});
