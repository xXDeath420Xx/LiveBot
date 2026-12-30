import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAnagram, handleTruthOrDare } from '../commands/fun/fun-partygames-handler.js';

/*
 * These games run in servers with children and have no age check: no puzzle about suicide, no dare that asks for a photo
 * or a recording of yourself. Every line is drawn, by a random number that counts up.
 */
async function all(handler, options = {}) {
    const real = Math.random, out = [];
    try {
        for (let i = 0; i < 200; i++) {
            Math.random = () => i / 200;
            await handler({ guildId: null, options: { getString: (k) => options[k] ?? null }, reply: async (p) => { out.push(p.embeds[0].toJSON()); } });
        }
    } finally { Math.random = real; }
    return out;
}

test('no dare asks for a picture or a recording of somebody', async () => {
    const dares = new Set((await all(handleTruthOrDare, { choice: 'dare' })).map((c) => c.description));
    assert.ok(dares.size >= 10);
    for (const dare of dares) assert.doesNotMatch(dare, /photo|selfie|record|video|webcam/i, dare);
});

test('every anagram uses the same letters, and none is about death', async () => {
    const letters = (s) => [...s.replace(/[^A-Z]/g, '')].sort().join('');
    for (const card of await all(handleAnagram)) {
        const word = card.description.match(/\*\*(.+)\*\*/)[1];
        const answer = card.fields.find((f) => /Answer/.test(f.name)).value.replaceAll('|', '');
        assert.equal(letters(answer), letters(word), `${word} = ${answer}`);
        assert.doesNotMatch(`${word} ${answer}`, /ROPE|DEATH|DEAD|KILL/);
    }
});
