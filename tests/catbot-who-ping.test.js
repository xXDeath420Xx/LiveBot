// H-872: "Who Ping" only for typing the bot's tag, and only in a Cat Bot channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDirectPing } from '../core/catbot/ping.js';

const BOT = '1438889625388060723';

test('typing the bot tag is a ping', () => {
    assert.equal(isDirectPing(`<@${BOT}> hi`, BOT), true);
    assert.equal(isDirectPing(`hey <@!${BOT}>`, BOT), true);
});

test('a reply without the tag, another user, or the bare id is not a ping', () => {
    assert.equal(isDirectPing('thanks bot', BOT), false);
    assert.equal(isDirectPing('<@1234567890123456789> look', BOT), false);
    assert.equal(isDirectPing(`id ${BOT}`, BOT), false);
    assert.equal(isDirectPing('', BOT), false);
    assert.equal(isDirectPing(undefined, BOT), false);
    assert.equal(isDirectPing(`<@${BOT}>`, undefined), false);
});

test('the message hook awards Who Ping only for a typed tag in a cat channel', () => {
    const src = readFileSync(new URL('../core/catbot/spawn-manager.js', import.meta.url), 'utf8');
    const hook = src.slice(src.indexOf('export async function handleCatMessage('));
    const call = hook.indexOf('awardPing(message)');
    assert.ok(call > 0);
    const guard = hook.slice(0, call);
    assert.match(guard, /if \(catChannelIds\.has\(message\.channelId\) && isDirectPing\(message\.content, message\.client\.user\.id\)\)/);
    assert.doesNotMatch(guard, /mentions\?\.users\?\.has/);
});
