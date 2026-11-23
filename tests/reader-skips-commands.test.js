import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { isCommandMessage } from '../core/prefix-command-manager.js';

// The chat reader read "/voice disconnect" aloud, which pulled the bot straight back into voice.
// isCommandMessage is what the reader now asks; a guild with no prefix config gets the defaults.
const BOT = '999000000000000777';
const msg = (content) => ({
    content,
    guild: { id: '999000000000000402' },
    guildId: '999000000000000402',
    client: { user: { id: BOT, username: 'Member74' } },
});

after(() => pool.end().catch(() => {}));

test('typed commands are recognised', async () => {
    for (const c of ['/voice disconnect', '/voice join', '/joinvc', '/voice  leave', `<@${BOT}> help`]) {
        assert.equal(await isCommandMessage(msg(c)), true, c);
    }
});

test('ordinary chat is still read', async () => {
    for (const c of ['hello there', '...lol', '!!!', '?? what', '$5 says no', '/s', '/j okay', 'see /voice later', '<@123> hi']) {
        assert.equal(await isCommandMessage(msg(c)), false, c);
    }
});

test('never throws on odd input', async () => {
    assert.equal(await isCommandMessage(null), false);
    assert.equal(await isCommandMessage({ content: '/voice x' }), false);
});
