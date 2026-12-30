import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

/*
 * Fun commands that promised more than they did: "Your custom meme has been generated!" without a picture, a battle that
 * stopped after ten rounds and named one of those still standing. No network or database: axios is a stand-in.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const { default: fun } = await import('../commands/fun/fun.js');
const { sendMeme, handleStory } = await import('../commands/fun/fun-creative-handler.js');
const { default: games } = await import('../commands/fun/entertainment-handlers.js');
const { memeUrl, MEMES } = await import('../core/meme-image.js');
const real = axios.get;
test.after(() => { axios.get = real; });

async function run(handler, options = {}) {
    let reply;
    const get = (name) => options[name] ?? null;
    const result = await handler({ deferred: true, guildId: null, guild: null, user: { id: '1', username: 'player', displayName: 'player' }, options: { getString: get, getInteger: get, getSubcommandGroup: () => null, getSubcommand: () => options.sub },
        deferReply: async () => {}, reply: async (p) => { reply = p; }, editReply: async (p) => { reply = p; return p; }, followUp: async () => {} });
    return { reply, result, card: reply.embeds?.[0].toJSON() };
}

test('a meme is a picture with the words that were given', async () => {
    let asked;
    axios.get = async (url) => { asked = url; return { data: Buffer.from('jpeg') }; };
    const creatememe = (options) => run((i) => fun.execute(i), { sub: 'creatememe', ...options });
    const { reply, card } = await creatememe({ template: 'boyfriend', top_text: 'new idea', bottom_text: 'me' });
    assert.equal(asked, 'https://api.memegen.link/images/db/new_idea/me.jpg');
    assert.equal(card.image.url, 'attachment://meme.jpg');
    assert.equal(reply.files[0].name, 'meme.jpg');
    assert.equal(reply.files[0].attachment.toString(), 'jpeg');
    assert.equal(memeUrl('drake', ['What? 50% #1 / a_b c-d "q"', '..']), "https://api.memegen.link/images/drake/What~q_50~p_~h1_~s_a__b_c--d_''q''/.._.jpg");
    assert.equal(memeUrl('drake', ['', 'ä']), 'https://api.memegen.link/images/drake/_/%C3%A4.jpg');
    await creatememe({ template: 'success', top_text: 'one line' });
    assert.equal(asked, 'https://api.memegen.link/images/success/one_line.jpg');
    await creatememe({ template: 'brain', top_text: 'a', last_text: 'c' });
    assert.equal(asked, 'https://api.memegen.link/images/gb/a/_/c.jpg');
});

test('without a picture the answer says so, and it does not count as a meme made', async () => {
    axios.get = async () => { throw new Error('503'); };
    const { reply, result } = await run((i) => sendMeme(i, 'drake', ['a', 'b']));
    assert.equal(result, null);
    assert.match(reply.content, /could not be made/);
});

test('the meme command offers every picture there is', () => {
    const { options } = fun.data.toJSON().options.find((o) => o.name === 'creatememe');
    assert.deepEqual(options.find((o) => o.name === 'template').choices.map((c) => c.value), Object.keys(MEMES));
});

test('a battle ends with one left, and its text fits a message', async () => {
    for (let i = 0; i < 300; i++) {
        const players = [5, 10, 20][i % 3];
        const { card } = await run(games.handleBattle, { players });
        const out = card.description.split('\n').filter((l) => /^- .*( defeats | falls to | ambushes | is eliminated by | outmaneuvers )/.test(l)).length;
        assert.equal(out, players - 1, card.description);
        assert.match(card.description, /is the champion!/);
        assert.ok(card.description.length < 4096);
    }
});

test('the story command calls itself a story starter', async () => {
    const { card } = await run(handleStory, { prompt: 'Alice finds a door', genre: 'mystery' });
    assert.match(card.title, /story starter/);
    assert.match(card.description, /Alice finds a door/, 'names keep their capital letter');
});
