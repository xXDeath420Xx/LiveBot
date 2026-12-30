import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import guide from '../dashboard/content/guides/stream-bot.js';
import { OVERLAY_TYPES, LIMITS } from '../core/stream-bot/overlays/config.js';

/*
 * The stream bot guide (/docs/guides/stream-bot, SBOT-35): what it says about overlays comes from the code, and the sentences that had
 * fallen behind (docks, linking accounts, voice recognition) say what is there now. No database, no network.
 */
const text = JSON.stringify(guide);

test('every overlay kind is named, with how many there are and how many one channel can have', () => {
    for (const t of OVERLAY_TYPES) assert.ok(text.includes(`**${t.label}**`), t.label);
    assert.ok(text.includes(`There are ${OVERLAY_TYPES.length} kinds`));
    assert.ok(text.includes(`up to ${LIMITS.overlays} in all`));
});

test('docks, !link and voice commands say what is there', () => {
    assert.doesNotMatch(text, /read-only\)/, 'the chat dock can be allowed to send and moderate (Devices)');
    assert.match(text, /let the Chat dock send messages as you/);
    assert.doesNotMatch(text, /Only you can link accounts/);
    assert.match(text, /`!link` switched on/);
    assert.match(text, /Whisper writes down what you said/);
});
