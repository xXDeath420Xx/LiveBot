import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../commands/info/weather/plant.js';
import weather from '../commands/info/weather.js';

/*
 * /weather plant identify knows seven house plants and looks for words, but called itself plant identification: anything
 * with dark green leaves "might be a Peace Lily!". It says what it knows and how to be sure.
 */
async function identify(description) {
    let card;
    await execute({ guildId: null, options: { getSubcommand: () => 'identify', getString: () => description }, deferReply: async () => {}, editReply: async (p) => { card = p.embeds[0].toJSON(); } });
    return card;
}

test('a match is called the closest of the plants it knows', async () => {
    const card = await identify('Dark green leaves and a thin stem');
    assert.match(card.title, /^🌿 Closest house plant: Peace Lily/);
    assert.match(card.description, /knows 7 common house plants[^]*plant app with a photo/);
});

test('without a match it lists the plants it knows', async () => {
    const card = await identify('a big oak with acorns');
    assert.match(card.description, /none of them fits/);
    assert.equal(card.fields[0].value.split('\n').length, 7);
});

test('the command menu does not promise to identify plants', () => {
    const plant = weather.data.toJSON().options.find((o) => o.name === 'plant');
    for (const text of [plant.description, plant.options.find((o) => o.name === 'identify').description]) assert.doesNotMatch(text, /[Ii]dentif/);
});
