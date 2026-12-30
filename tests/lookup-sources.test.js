import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import axios from 'axios';

/*
 * /knowledge and /fun fact asked websites that are gone: number facts, rover photos, jokes and the crew of the
 * space station (names of 2024). "On this day" asked Wikipedia for 7/4 instead of 07/04. No network: axios is a stand-in.
 */
const { default: knowledge } = await import('../commands/info/info.js');
const { numberFact, mathFact } = await import('../core/fact-sources.js');
const { retiredMessage } = await import('../core/retired-commands.js');

const real = axios.get;
test.after(() => { axios.get = real; });
let asked, answer;
test.beforeEach(() => { asked = []; answer = async () => { throw new Error('no such site'); }; axios.get = async (url, opts) => { asked.push(url); return { data: await answer(url, opts) }; }; });

async function run(call, options = {}) {
    let reply;
    const get = (name) => options[name] ?? null;
    await call({ deferReply: async () => {}, editReply: async (p) => { reply = p; return p; }, deferred: true, guildId: null, options: { getInteger: get, getString: get } });
    return reply.embeds ? { ...reply.embeds[0].toJSON(), all: JSON.stringify(reply.embeds[0].toJSON()) } : { all: reply.content };
}
const facts = (sub, options) => run((i) => knowledge.handleFacts(i, sub), options);

test('a fact about a number is about that number and true, without asking anybody', async () => {
    const prime = (n) => { for (let d = 2; d < n; d++) if (n % d === 0) return false; return n > 1; };
    for (let n = 2; n <= 1000; n++) {
        const text = mathFact(n);
        assert.equal(/prime number/.test(text), prime(n), `${n}: ${text}`);
        const parts = text.match(/It is ([\d × ]+)\./)?.[1];
        if (parts) assert.equal(parts.split(' × ').reduce((a, b) => a * b, 1), n);
    }
    assert.match(mathFact(28), /triangular[^]*1 to 7[^]*perfect number/);
    assert.match(mathFact(144), /square of 12[^]*Fibonacci number: 55 \+ 89\./);
    assert.match(mathFact(999999999989), /prime number/);
    for (const n of [0, 1, -7, 2 ** 53 - 1]) for (const f of [numberFact, mathFact]) assert.ok(f(n).includes(String(n)), `${f.name}(${n})`);
    assert.match(numberFact(42), /Ultimate Question[^]*XLII[^]*101010[^]*2A/);
    assert.match((await facts('number', { number: 1234 })).description, /MCCXXXIV/);
    assert.match((await facts('math', { number: 1234 })).description, /2 × 617/);
    assert.deepEqual(asked, []);
});

test('a day of the year is asked for with leading zeros', async () => {
    answer = async () => ({ events: [{ year: 1776, text: 'Something happened.' }], births: [], deaths: [] });
    const day = (month, d) => run((i) => knowledge.knowledgeOnThisDay(i), { month, day: d });
    assert.match((await day(7, 4)).all, /1776/);
    assert.match((await day(2, 29)).all, /1776/, 'also in a year without a 29 February');
    assert.deepEqual(asked.map((url) => url.slice(-9)), ['all/07/04', 'all/02/29']);
    assert.match((await day(2, 31)).all, /only has 29 days/);
});

test('Chuck Norris jokes come from their own source, by category', async () => {
    answer = async () => ({ value: 'He counted to infinity.' });
    assert.equal((await run((i) => knowledge.handleJokes(i), { category: 'science' })).description, 'He counted to infinity.');
    await run((i) => knowledge.handleJokes(i), { category: 'random' });
    assert.deepEqual(asked, ['https://api.chucknorris.io/jokes/random?category=science', 'https://api.chucknorris.io/jokes/random']);
    answer = async () => { throw new Error('down'); };
    assert.match((await run((i) => knowledge.handleJokes(i))).all, /Failed to fetch joke/);
});

test('a rover picture comes from NASA\'s image library; when there is none the answer names no command that does not exist', async () => {
    answer = async () => ({ collection: { items: [{ data: [{ title: 'Dust', nasa_id: 'PIA1', date_created: '2024-02-29T00:00:00Z', description: 'A dune.' }], links: [{ href: 'https://images-assets.nasa.gov/x.jpg' }] }] } });
    const picture = await run((i) => knowledge.nasaMars(i), { rover: 'perseverance' });
    assert.equal(picture.image.url, 'https://images-assets.nasa.gov/x.jpg');
    assert.match(picture.footer.text, /Perseverance • Credit: NASA/);
    answer = async () => { throw Object.assign(new Error('404'), { response: { status: 404 } }); };
    assert.doesNotMatch((await run((i) => knowledge.nasaMars(i))).all, /\/info|return to service/);
});

test('the space station tracker shows where it is, and no crew of 2024', async () => {
    answer = async () => ({ timestamp: 1, iss_position: { latitude: '10', longitude: '20' }, people: [{ craft: 'ISS', name: 'Somebody' }] });
    const card = await run((i) => knowledge.nasaISS(i));
    assert.match(card.all, /10\.0000/);
    assert.doesNotMatch(card.all, /Crew|Somebody/);
    assert.equal(asked.length, 1);
});

test('facts about a chosen year are gone and say so; nothing asks the closed websites any more', () => {
    const group = knowledge.data.toJSON().options.find((g) => g.name === 'facts').options.map((s) => s.name);
    assert.deepEqual(group, ['number', 'math']);
    assert.match(retiredMessage('/knowledge facts year 1969'), /knowledge knowledge onthisday/);
    for (const f of ['commands/info/info.js', 'commands/fun/fun-random-handler.js', 'core/fact-sources.js']) {
        assert.doesNotMatch(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'), /\/\/numbersapi|official-joke-api|mars-photos|astros\.json/, f);
    }
});
