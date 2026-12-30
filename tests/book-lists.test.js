import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { execute } from '../commands/info/media/books.js';

/*
 * /media book: "bestsellers" were the newest catalogue entries, books dated years ahead, and answers from Open Library
 * said "Powered by Google Books". No network: axios is a stand-in.
 */
const real = axios.get;
test.after(() => { axios.get = real; });
const work = (n) => ({ key: `/works/OL${n}W`, title: `Book ${n}`, author_name: [`Writer ${n}`], first_publish_year: 2000 + n });

async function run(subcommand, options = {}) {
    let reply;
    await execute({ deferReply: async () => {}, editReply: async (p) => { reply = p; }, guildId: null, options: { getSubcommand: () => subcommand, getString: (k) => options[k] ?? null } });
    return reply.embeds ? reply.embeds[0].toJSON() : reply.content;
}

test('popular books are what readers open, not the newest catalogue entries', async () => {
    const asked = [];
    axios.get = async (url) => { asked.push(url); return { data: { works: Array.from({ length: 12 }, (_, i) => work(i + 1)) } }; };
    const card = await run('bestsellers');
    assert.deepEqual(asked, ['https://openlibrary.org/trending/weekly.json?limit=8']);
    assert.equal(card.fields.length, 8);
    assert.deepEqual([card.fields[0].name, card.fields[0].value], ['1. Book 1', 'by Writer 1 (2001)']);
    assert.doesNotMatch(JSON.stringify(card), /highly rated|Google/);
    axios.get = async () => ({ data: { works: [] } });
    assert.match(await run('bestsellers'), /Try again later/);
});

test('the card names the source that answered', async () => {
    axios.get = async (url) => {
        if (url.includes('googleapis')) throw Object.assign(new Error('429'), { response: { status: 429 } });
        return { data: { docs: [work(1)] } };
    };
    for (const [sub, options] of [['search', { query: 'dune' }], ['bygenre', { genre: 'fantasy' }], ['random', {}]]) assert.equal((await run(sub, options)).footer.text, 'From Open Library', sub);
    axios.get = async () => ({ data: { items: [{ volumeInfo: { title: 'Dune' } }] } });
    assert.equal((await run('search', { query: 'dune' })).footer.text, 'From Google Books');
});
