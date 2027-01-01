/**
 * What the Twitch chat bot sends is a message, never a chat command: a reply can begin with what a viewer typed
 * (services/certifried-bot/twitch-client.js, plainChatLine).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { plainChatLine } from '../services/certifried-bot/twitch-client.js';

/** The rule tmi.js applies in say(): such a line goes out as a command. */
const tmiReadsAsCommand = (m) => (m.startsWith('.') && !m.startsWith('..')) || m.startsWith('/') || m.startsWith('\\');

test('a line that starts like a command is sent as text', () => {
    for (const line of ['/ban somebody', '.timeout somebody 600', '\\clear', '/w somebody hello', '.5 seconds left', '/']) {
        const out = plainChatLine(line);
        assert.equal(tmiReadsAsCommand(out), false, line);
        assert.equal(out.trim(), line);
    }
});

test('/me and ordinary lines are left as they are', () => {
    for (const line of ['/me waves', '.me waves', 'hello there', '...and then', 'a /ban in the middle', '']) {
        assert.equal(plainChatLine(line), line);
    }
});

test('/me cannot carry a second command past the check', () => {
    assert.equal(tmiReadsAsCommand(plainChatLine('/mexican food')), false);
    assert.equal(plainChatLine('/me /ban somebody'), '/me /ban somebody'); // shown as an action line, not run
});

test('anything that is not text becomes text', () => {
    assert.equal(plainChatLine(null), '');
    assert.equal(plainChatLine(12), '12');
});
