import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

/*
 * /fun joke asked its source without the safe mode, so "Any" and "Dark" could post crude and offensive jokes in every
 * channel. Those are for age-restricted channels now. No network: axios is a stand-in.
 */
const { default: fun } = await import('../commands/fun/fun.js');

const real = axios.get;
test.after(() => { axios.get = real; });
let asked, data;
test.beforeEach(() => {
    asked = [];
    data = { error: false, category: 'Pun', type: 'twopart', setup: 'Why?', delivery: 'Because.' };
    axios.get = async (url) => { asked.push(url.replace('https://v2.jokeapi.dev/joke/', '')); return { data }; };
});

async function joke(channel, category = null) {
    let reply;
    const say = async (p) => { reply = p; };
    await fun.execute({ guildId: null, channel, user: { id: '200000000000000001' }, deferred: true, deferReply: async () => {}, editReply: say, reply: say,
        options: { getSubcommandGroup: () => null, getSubcommand: () => 'joke', getString: () => category } });
    return reply.embeds ? JSON.stringify(reply.embeds[0].toJSON()) : reply.content;
}

test('outside age-restricted channels only jokes the source marks as safe for everyone', async () => {
    for (const channel of [{ nsfw: false }, { parent: { nsfw: false } }, null]) for (const category of [null, 'Programming', 'Misc', 'Pun']) assert.match(await joke(channel, category), /Why\?.*Because\./);
    assert.deepEqual([...new Set(asked)], ['Any?safe-mode', 'Programming?safe-mode', 'Misc?safe-mode', 'Pun?safe-mode']);
});

test('Dark outside them: says where it works, and the source is not asked', async () => {
    assert.match(await joke({ nsfw: false }, 'Dark'), /only told in age-restricted channels/);
    assert.deepEqual(asked, []);
});

test('in an age-restricted channel, and in a thread of one, every category as before', async () => {
    await joke({ nsfw: true }, 'Dark');
    await joke({ parent: { nsfw: true } });
    assert.deepEqual(asked, ['Dark', 'Any']);
});

test('no joke of that kind: an answer in words, not an empty card', async () => {
    data = { error: true, code: 106, message: 'No matching joke found' };
    assert.match(await joke({ nsfw: false }, 'Pun'), /error occurred/);
});

test('the option says it', () => {
    const { description } = fun.data.toJSON().options.find((o) => o.name === 'joke').options[0];
    assert.match(description, /Dark only in age-restricted channels; elsewhere only jokes safe for everyone/);
});
