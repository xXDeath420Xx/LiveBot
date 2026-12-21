import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    isKnockText, pingsFor, canAnswer, takeKnockSlot, buildKnockCard, settledCard, COOLDOWN_MS, _resetKnockForTests,
} from '../core/voice-knock.js';
import { knockFormValues } from '../core/voice-knock-config.js';

test('a knock is a message that starts with "knock knock"', () => {
    for (const t of ['knock knock', 'Knock knock', 'KNOCK KNOCK', 'Knock, knock!', '*knock knock*', '🚪 knock knock',
        'knock knock knock', 'Knock knock, can I join?', '  knock-knock', 'knock knock 👀', 'knockknock']) {
        assert.equal(isKnockText(t), true, t);
    }
    for (const t of ['knock', 'who is knocking', 'I said knock knock earlier', 'knock knockout', 'knock knocks', '', null, undefined]) {
        assert.equal(isKnockText(t), false, String(t));
    }
});

test('who is pinged: the temp owner when in the call, else up to 5 people in it', () => {
    assert.deepEqual(pingsFor({ tempOwnerId: 'owner', inCall: ['a', 'owner', 'b'] }), ['owner']);
    assert.deepEqual(pingsFor({ tempOwnerId: 'gone', inCall: ['a', 'b'] }), ['a', 'b']);
    assert.deepEqual(pingsFor({ inCall: ['1', '2', '3', '4', '5', '6', '7'] }), ['1', '2', '3', '4', '5']);
    assert.deepEqual(pingsFor({ inCall: [] }), []);
});

test('who may answer: the temp owner while in the call; else anyone in the call or with Move Members', () => {
    const inCall = ['owner', 'pal'];
    assert.equal(canAnswer({ userId: 'owner', tempOwnerId: 'owner', inCall }), true);
    assert.equal(canAnswer({ userId: 'pal', tempOwnerId: 'owner', inCall }), false);
    assert.equal(canAnswer({ userId: 'mod', tempOwnerId: 'owner', inCall, canMove: true }), false);
    assert.equal(canAnswer({ userId: 'pal', tempOwnerId: 'gone', inCall }), true);
    assert.equal(canAnswer({ userId: 'gone', tempOwnerId: 'gone', inCall }), true, 'the owner can still answer from outside');
    assert.equal(canAnswer({ userId: 'pal', inCall }), true);
    assert.equal(canAnswer({ userId: 'mod', inCall, canMove: true }), true);
    assert.equal(canAnswer({ userId: 'stranger', inCall }), false);
});

test('one knock per person per channel every 2 minutes', () => {
    _resetKnockForTests();
    const t = 1_000_000;
    assert.equal(takeKnockSlot('g:c:u', t), true);
    assert.equal(takeKnockSlot('g:c:u', t + 1000), false);
    assert.equal(takeKnockSlot('g:c2:u', t + 1000), true, 'another channel is its own knock');
    assert.equal(takeKnockSlot('g:c:u2', t + 1000), true, 'another person is their own knock');
    assert.equal(takeKnockSlot('g:c:u', t + COOLDOWN_MS), true);
});

test('the card pings users only; the answer pings the knocker and drops the buttons', () => {
    const card = buildKnockCard({ knockerId: 'k', knockerName: 'Pal', channelId: 'c', mentionIds: ['a', 'b'] });
    assert.equal(card.content, '<@a> <@b>');
    assert.deepEqual(card.allowedMentions.users, ['a', 'b']);
    assert.deepEqual(card.allowedMentions.roles, []);
    assert.deepEqual(card.allowedMentions.parse, []);
    assert.deepEqual(card.components[0].components.map(b => b.data.custom_id), ['vknock_in:c:k', 'vknock_no:c:k']);
    assert.deepEqual(card.components[0].components.map(b => b.data.label), ['Come in', 'Not now']);
    assert.match(card.embeds[0].data.description, /\*\*Pal\*\* is knocking\. Come in\?/);
    assert.equal(buildKnockCard({ knockerId: 'k', knockerName: 'Pal', channelId: 'c' }).content, undefined);

    const answered = settledCard('Pal', 'Come in.', 'k');
    assert.equal(answered.content, '<@k>');
    assert.deepEqual(answered.allowedMentions.users, ['k']);
    assert.deepEqual(answered.components, []);
    const expired = settledCard('Pal', 'Nobody answered.');
    assert.equal(expired.content, null);
    assert.deepEqual(expired.allowedMentions.parse, []);
});

test('the dashboard form: unticked switches send nothing', () => {
    assert.deepEqual(knockFormValues({ knock_sent: '1', knock_enabled: 'on', knock_speak: 'on' }), { enabled: true, speak: true });
    assert.deepEqual(knockFormValues({ knock_sent: '1', knock_enabled: 'on' }), { enabled: true, speak: false });
    assert.deepEqual(knockFormValues({ knock_sent: '1' }), { enabled: false, speak: false });
});

test('wiring: listener, buttons, reader skip and dashboard are connected', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(read('events/voiceKnock.js'), /handleKnockMessage/);
    assert.match(read('interactions/handlerRegistry.js'), /'vknock_in:': handleVoiceKnockButton/);
    assert.match(read('interactions/handlerRegistry.js'), /'vknock_no:': handleVoiceKnockButton/);
    assert.match(read('events/voiceReaderMessage.js'), /isKnockFromOutside\(message\)/);
    assert.match(read('dashboard/server.js'), /'\/manage\/:guildId\/update-knock'/);
    assert.match(read('dashboard/views/partials/manage/utilities.ejs'), /update-knock/);
});
