import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { messageJumpUrl, withJumpLink } from '../core/log-links.js';

const G = '111111111111111111', C = '222222222222222222', M = '333333333333333333';

test('messageJumpUrl builds the discord.com channels url', () => {
    assert.equal(messageJumpUrl(G, C, M), `https://discord.com/channels/${G}/${C}/${M}`);
});

test('messageJumpUrl returns null for missing or malformed ids', () => {
    assert.equal(messageJumpUrl(G, C, null), null);
    assert.equal(messageJumpUrl(undefined, C, M), null);
    assert.equal(messageJumpUrl(G, 'abc', M), null);
    assert.equal(messageJumpUrl(G, C, `${M}/../x`), null);
});

test('withJumpLink appends a markdown link, or leaves the description alone', () => {
    const url = messageJumpUrl(G, C, M);
    assert.equal(withJumpLink('Message by x was edited in #c', url), `Message by x was edited in #c · [Jump to message](${url})`);
    assert.equal(withJumpLink('Message by x was edited in #c', null), 'Message by x was edited in #c');
});

test('the message-edit log embed uses the jump link', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const src = fs.readFileSync(path.join(root, 'core/log-manager.js'), 'utf8');
    assert.match(src, /withJumpLink\(`Message by \$\{newMessage\.author\} was edited in \$\{newMessage\.channel\}`/);
});
