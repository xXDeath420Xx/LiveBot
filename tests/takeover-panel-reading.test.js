/* What a role panel says about itself is read before anything is guessed (core/takeover-profile.js). The layouts are real, the names and ids made up. */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { derivePanels, readPanelLines } from '../core/takeover-profile.js';

const G = '100000000000000001';
const role = (n, name) => [String(500000000000000000n + BigInt(n)), { id: String(500000000000000000n + BigInt(n)), name, managed: false }];
const at = (n) => `<@&${500000000000000000n + BigInt(n)}>`;
const guild = (...names) => ({ id: G, roles: { cache: new Collection(names.map((name, i) => role(i + 1, name))) } });

/** A server where everybody who pressed anything wears `worn`, so a guess from the crowd would name that role. */
async function read(g, title, description, emojis, worn) {
    const people = Array.from({ length: 6 }, (_, i) => ({ id: String(i), bot: false }));
    const wearing = new Collection(worn ? [[worn, g.roles.cache.get(worn)]] : []);
    const members = new Collection([...people.map((p) => [p.id, { id: p.id, roles: { cache: wearing } }]), ...Array.from({ length: 60 }, (_, i) => [`x${i}`, { id: `x${i}`, roles: { cache: new Collection() } }])]);
    const reactions = new Collection(emojis.map((e) => [e, { emoji: typeof e === 'string' ? { id: null, name: e } : e, users: { fetch: async () => new Collection(people.map((p) => [p.id, p])) } }]));
    const m = { id: '9', channelId: '8', content: '', author: { id: '235148962103951360', bot: true, username: 'Carl-bot' }, embeds: [{ title, description, fields: [] }], reactions: { cache: reactions }, components: [] };
    const { panels } = await derivePanels([m], g, members);
    return panels.value[0].options.map((o) => [o.emoji, o.label, o.roleConfidence]);
}

test('the role stands before the emoji', async () => {
    const g = guild('White', 'Visionaries', 'Hear-oes', 'Speak-less');
    const text = `${at(1)} 🤍 White for any\n${at(2)} 💙 Visionaries for blind peeps\n${at(3)} 💚 Hear-oes for deaf/hard of hearing peeps\n${at(4)} 🖤 Speak-less for mute peeps`;
    assert.deepEqual(await read(g, 'Panel', text, ['💙', '💚', '🖤', '🤍'], role(1)[0]),
        [['💙', 'Visionaries', 'certain'], ['💚', 'Hear-oes', 'certain'], ['🖤', 'Speak-less', 'certain'], ['🤍', 'White', 'certain']]);
});

test('a line with only an emoji and a role is read, and the crowd is not asked', async () => {
    const g = guild('Taurus', 'Gemini', 'He/Him');
    assert.deepEqual(await read(g, 'What is your sign?', `♉: ${at(1)}\n♊: ${at(2)}`, ['♉', '♊'], role(3)[0]), [['♉', 'Taurus', 'certain'], ['♊', 'Gemini', 'certain']]);
});

test('names of emojis, custom emojis, number keys and a heart without its variation sign', async () => {
    const g = guild('PC', 'Tank', 'One', 'Other');
    const text = `:computer: : ${at(1)}\n<:tank:700000000000000001>: ${at(2)}\n1️⃣ ${at(3)}\n❤ : ${at(4)}`;
    assert.deepEqual((await read(g, 'P', text, ['💻', { id: '700000000000000001', name: 'tank' }, '1️⃣', '❤️'])).map((o) => o.slice(1)),
        [['PC', 'certain'], ['Tank', 'certain'], ['One', 'certain'], ['Other', 'certain']]);
});

test('the name without a mention can stand before the emoji', async () => {
    const g = guild('Kick', 'Youtuber', 'Vtuber');
    assert.deepEqual(await read(g, 'Streamer Roles', 'Vtuber - :candy:\nKick - :monkey:\nYoutuber - :arrow_forward:', ['🍬', '🐒', '▶️'], role(1)[0]),
        [['🍬', 'Vtuber', 'likely'], ['🐒', 'Kick', 'likely'], ['▶️', 'Youtuber', 'likely']]);
});

test('several on one line go in order; an uneven line and an emoji with two roles say nothing certain', () => {
    const r = (...names) => names.map((name) => ({ emoji: { id: null, name } }));
    const got = (text, ...names) => [...readPanelLines(text, r(...names)).roles];
    assert.deepEqual(got(`🔵 ${at(1)} | 🔴 ${at(2)}`, '🔴', '🔵'), [['🔵', role(1)[0]], ['🔴', role(2)[0]]]);
    assert.deepEqual(got(`🎉 🔵 ${at(1)} 🎉`, '🔵'), [['🔵', role(1)[0]]], 'decoration nobody can press does not count');
    assert.deepEqual(got(`🔵 🔴 ${at(1)}`, '🔴', '🔵'), []);
    assert.deepEqual(got(`🔵 ${at(1)}\n🔵 ${at(2)}`, '🔵'), [['🔵', null]]);
    assert.deepEqual(got(`👩‍💻 ${at(1)}`, '👩'), [], 'a longer emoji is another emoji');
});

test('a role that was deleted is said, not replaced by a guess', async () => {
    const g = guild('He/Him');
    assert.deepEqual(await read(g, 'P', `♊: ${at(77)}`, ['♊'], role(1)[0]), [['♊', null, 'unknown']]);
});

test('a guess never takes the role a panel names for another emoji', async () => {
    const g = guild('He/Him');
    assert.deepEqual(await read(g, 'P', `🧡: ${at(1)}\nand one more`, ['🧡', '♊'], role(1)[0]), [['🧡', 'He/Him', 'certain'], ['♊', null, 'unknown']]);
});

test('without any text the crowd still answers, marked as such', async () => {
    const g = guild('Reader');
    assert.deepEqual(await read(g, 'P', 'Pick one', ['📚'], role(1)[0]), [['📚', 'Reader', 'likely']]);
});
