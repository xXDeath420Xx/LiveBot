import test from 'node:test';
import assert from 'node:assert/strict';
import { EmbedBuilder } from 'discord.js';
import { cardSlot, cardFacts, refreshDue, isUnknownMessage, REFRESH_SLOTS, MAX_CARD_AGE_MS } from '../core/cross-network-cards.js';

/*
 * Cross-Network live cards (jobs/cross-network-scheduler.js): every card fetched and re-edited at once every 5 minutes
 * drew a 429 from Discord each cycle (2026-12-16). Cards are now spread over the minutes and edited only on a visible change.
 */
const card = ({ title = 'Late night RDR2', game = 'Red Dead Redemption 2', viewers = 120 } = {}) => {
    const e = new EmbedBuilder().setAuthor({ name: 'someone is LIVE on Twitch!' }).setTitle(title).setTimestamp();
    if (game) e.addFields({ name: 'Playing', value: game, inline: true });
    if (viewers !== null) e.addFields({ name: 'Viewers', value: viewers.toLocaleString('en-US'), inline: true });
    return e;
};

test('cardSlot: stable per person and spread over the minutes', () => {
    assert.equal(cardSlot('user-1'), cardSlot('user-1'));
    const counts = Array(REFRESH_SLOTS).fill(0);
    for (let i = 0; i < 1000; i++) counts[cardSlot(`person-${i}`)]++;
    for (const c of counts) assert.ok(c > 150 && c < 250, `slots should be even: ${counts}`);
});

test('cardFacts: reads the viewer count apart from the text, ignoring the timestamp', () => {
    const a = cardFacts(card({ viewers: 1234 }));
    assert.equal(a.viewers, 1234);
    assert.equal(cardFacts(card({ viewers: 999 })).text, a.text);
    assert.notEqual(cardFacts(card({ title: 'New title' })).text, a.text);
    assert.equal(cardFacts(card({ viewers: null })).viewers, null);
});

test('refreshDue: edits on a visible change, an old card or an unknown one, not on a viewer wobble', () => {
    const now = 1_000_000_000;
    const last = { ...cardFacts(card({ viewers: 120 })), at: now - 60_000 };
    assert.equal(refreshDue(undefined, cardFacts(card()), now), true, 'unknown after a restart');
    assert.equal(refreshDue(last, cardFacts(card({ viewers: 125 })), now), false, '5 of 120 is under 10%');
    assert.equal(refreshDue(last, cardFacts(card({ viewers: 132 })), now), true, '12 of 120 is 10%');
    assert.equal(refreshDue(last, cardFacts(card({ title: 'Chapter 4' })), now), true, 'title');
    assert.equal(refreshDue(last, cardFacts(card({ game: 'GTA V' })), now), true, 'game');
    assert.equal(refreshDue({ ...last, at: now - MAX_CARD_AGE_MS }, cardFacts(card()), now), true, 'old');
    // Small streams: at least 5 viewers.
    const small = { ...cardFacts(card({ viewers: 3 })), at: now };
    assert.equal(refreshDue(small, cardFacts(card({ viewers: 6 })), now), false);
    assert.equal(refreshDue(small, cardFacts(card({ viewers: 8 })), now), true);
    // Viewer count appearing or disappearing is visible.
    assert.equal(refreshDue(last, cardFacts(card({ viewers: null })), now), true);
});

test('isUnknownMessage: only Discord 10008', () => {
    assert.equal(isUnknownMessage({ code: 10008 }), true);
    assert.equal(isUnknownMessage({ code: 50013 }), false);
    assert.equal(isUnknownMessage(null), false);
});
