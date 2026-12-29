// Stay in voice (core/voice-stay.js): the one stay choice over music_config's two columns, and the rules for
// starting live captions by themselves in the stay channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    modeFrom, columnsFor, describeStay, getStay, setStay, settingsFrom, decideAutoCaption,
    suppressAutoCaption, _isSuppressed, _resetForTests, MODES,
} from '../core/voice-stay.js';

const CH = '100000000000000201';
const G = '100000000000000001';

test('modeFrom: the two columns read as one choice; a saved channel with 24/7 off is off', () => {
    assert.deepEqual(modeFrom(null), { mode: 'off', channelId: null });
    assert.deepEqual(modeFrom({ twenty_four_seven: 0, default_voice_channel_id: CH }), { mode: 'off', channelId: null });
    assert.deepEqual(modeFrom({ twenty_four_seven: 1, default_voice_channel_id: null }), { mode: 'last', channelId: null });
    assert.deepEqual(modeFrom({ twenty_four_seven: 1, default_voice_channel_id: '' }), { mode: 'last', channelId: null });
    assert.deepEqual(modeFrom({ twenty_four_seven: 1, default_voice_channel_id: CH }), { mode: 'channel', channelId: CH });
    assert.deepEqual(modeFrom({ twenty_four_seven: '1', default_voice_channel_id: Number.NaN }), { mode: 'last', channelId: null });
});

test('columnsFor: every choice writes both columns, so no combination is left that does nothing', () => {
    assert.deepEqual(columnsFor('off'), { twenty_four_seven: 0, default_voice_channel_id: null });
    assert.deepEqual(columnsFor('off', CH), { twenty_four_seven: 0, default_voice_channel_id: null });
    assert.deepEqual(columnsFor('last', CH), { twenty_four_seven: 1, default_voice_channel_id: null });
    assert.deepEqual(columnsFor('channel', CH), { twenty_four_seven: 1, default_voice_channel_id: CH });
    assert.throws(() => columnsFor('channel'), /voice channel/);
    assert.throws(() => columnsFor('channel', 'general'), /voice channel/);
    assert.throws(() => columnsFor('always'), /Unknown stay mode/);
    for (const m of MODES) assert.equal(modeFrom(columnsFor(m, CH)).mode, m);
});

test('describeStay: one plain line per choice', () => {
    assert.match(describeStay({ mode: 'channel', channelId: CH }), new RegExp(`<#${CH}>`));
    assert.match(describeStay({ mode: 'last' }), /last used/);
    assert.match(describeStay({ mode: 'off' }), /leaves voice/);
});

function fakeDb(row) {
    const calls = [];
    return {
        calls,
        async execute(sql, params) {
            calls.push({ sql, params });
            if (/^SELECT/i.test(sql.trim())) return [row ? [row] : []];
            return [{ affectedRows: 1 }];
        },
    };
}

test('getStay reads music_config; setStay upserts both columns together', async () => {
    const db = fakeDb({ twenty_four_seven: 1, default_voice_channel_id: CH });
    assert.deepEqual(await getStay(G, { db }), { mode: 'channel', channelId: CH });

    const w = fakeDb(null);
    assert.deepEqual(await setStay(G, 'channel', CH, { db: w }), { mode: 'channel', channelId: CH });
    const up = w.calls.find(c => /INSERT INTO music_config/.test(c.sql));
    assert.ok(up, 'upserts music_config');
    assert.match(up.sql, /twenty_four_seven = VALUES\(twenty_four_seven\), default_voice_channel_id = VALUES\(default_voice_channel_id\)/);
    assert.deepEqual(up.params, [G, 1, CH]);

    const off = fakeDb(null);
    await setStay(G, 'off', CH, { db: off });
    assert.deepEqual(off.calls[0].params, [G, 0, null], 'off clears the channel too');
    await assert.rejects(setStay(G, 'channel', null, { db: fakeDb(null) }), /voice channel/);
});

test('settingsFrom: automatic captions are off unless explicitly true', () => {
    assert.deepEqual(settingsFrom(null), { autoCaptions: false });
    assert.deepEqual(settingsFrom('{"autoCaptions":true}'), { autoCaptions: true });
    assert.deepEqual(settingsFrom({ autoCaptions: 1 }), { autoCaptions: false });
    assert.deepEqual(settingsFrom('not json'), { autoCaptions: false });
});

const base = { autoCaptions: true, stayChannelId: CH, botChannelId: CH, humans: 2, hasSession: false, allowed: true, isSuppressed: false, backoffUntil: 0, now: 1000 };

test('decideAutoCaption: starts only with someone there, the bot already in the stay channel, and nothing running', () => {
    assert.equal(decideAutoCaption(base), 'start');
    assert.equal(decideAutoCaption({ ...base, autoCaptions: false }), null, 'off by default');
    assert.equal(decideAutoCaption({ ...base, stayChannelId: null }), null, 'needs a stay channel');
    assert.equal(decideAutoCaption({ ...base, hasSession: true }), null, 'one session at a time');
    assert.equal(decideAutoCaption({ ...base, allowed: false }), null, 'transcription turned off for the server');
    assert.equal(decideAutoCaption({ ...base, botChannelId: '100000000000000202' }), null, 'never moves the bot away from music elsewhere');
    assert.equal(decideAutoCaption({ ...base, botChannelId: null }), null, 'waits for the bot to arrive');
    assert.equal(decideAutoCaption({ ...base, isSuppressed: true }), null, 'stopped by hand');
    assert.equal(decideAutoCaption({ ...base, backoffUntil: 5000 }), null, 'a failed start waits');
    assert.equal(decideAutoCaption({ ...base, backoffUntil: 500 }), 'start', 'and tries again after');
});

test('decideAutoCaption: an empty room clears a manual stop and the back-off, even while suppressed', () => {
    assert.equal(decideAutoCaption({ ...base, humans: 0 }), 'clear');
    assert.equal(decideAutoCaption({ ...base, humans: 0, isSuppressed: true, backoffUntil: 5000 }), 'clear');
    assert.equal(decideAutoCaption({ ...base, humans: 0, autoCaptions: false }), null);
});

test('suppressAutoCaption marks a server until it is cleared', () => {
    _resetForTests();
    assert.equal(_isSuppressed(G), false);
    suppressAutoCaption(G);
    assert.equal(_isSuppressed(G), true);
    _resetForTests();
    assert.equal(_isSuppressed(G), false);
});
