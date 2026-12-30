import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { execute } from '../commands/info/media/anime.js';

/*
 * /media anime took AniList's first hit, also when it was a pornographic title, and posted its cover in any channel.
 * Outside age-restricted channels AniList is asked for non-adult titles only. AniList is a fake here.
 */
const title = (name) => ({ romaji: name, english: name, native: name });
const ADULT = { title: title('Forbidden garden'), isAdult: true };
const NORMAL = { title: title('Normal title'), isAdult: false };
const full = (m) => ({
    ...m, id: 1, type: 'ANIME', description: 'About it', genres: ['Drama'], status: 'FINISHED', siteUrl: 'https://anilist.co/anime/1', format: 'MANGA',
    coverImage: { large: 'https://example.com/cover.png' }, studios: { nodes: [] }, startDate: { year: 2020 }, bannerImage: null, episodes: 12,
});
let catalogue = [];
const queries = [];
const real = axios.post;
axios.post = async (url, { query }, options) => {
    queries.push(query);
    const hits = catalogue.filter((m) => !/isAdult: false/.test(query) || !m.isAdult).map(full);
    if (/Character \(/.test(query)) {
        return { status: 200, data: { data: { Character: { name: { full: 'Somebody' }, image: { large: 'https://example.com/c.png' }, favourites: 1, siteUrl: 'https://anilist.co/character/1', media: { nodes: catalogue.map(full) } } } } };
    }
    if (/Page\(/.test(query)) return { status: 200, data: { data: { Page: { media: hits } } } };
    if (!hits.length) {   // AniList answers "Not Found." with HTTP 404
        if (!options?.validateStatus?.(404)) throw new Error('Request failed with status code 404');
        return { status: 404, data: { data: { Media: null } } };
    }
    return { status: 200, data: { data: { Media: hits[0] } } };
};
test.after(() => { axios.post = real; });

async function run(sub, channel) {
    let out = '';
    await execute({
        guildId: '100000000000000001', channel, options: { getSubcommand: () => sub, getString: () => 'x' },
        deferReply: async () => {}, editReply: async (p) => { out = JSON.stringify({ c: p.content, e: (p.embeds || []).map((e) => e.toJSON()) }); },
    });
    return out;
}
const PLAIN = { nsfw: false };
const RESTRICTED = { nsfw: true };
const THREAD_IN_RESTRICTED = { parent: { nsfw: true } };

test('a normal channel gets the first title that is not adult', async () => {
    catalogue = [ADULT, NORMAL];
    for (const sub of ['search', 'manga', 'trending']) {
        const out = await run(sub, PLAIN);
        assert.match(out, /Normal title/, sub);
        assert.doesNotMatch(out, /Forbidden garden/, sub);
    }
    assert.doesNotMatch(await run('search', null), /Forbidden garden/, 'an unknown channel counts as a normal one');
});

test('an age-restricted channel, or a thread in one, gets everything', async () => {
    catalogue = [ADULT, NORMAL];
    assert.match(await run('search', RESTRICTED), /Forbidden garden/);
    assert.match(await run('manga', THREAD_IN_RESTRICTED), /Forbidden garden/);
});

test('only an adult title matches: the answer says so instead of "failed"', async () => {
    catalogue = [ADULT];
    for (const sub of ['search', 'manga', 'character']) {
        const out = await run(sub, PLAIN);
        assert.match(out, /No (anime|manga|character) found[^"]*age-restricted channel/, sub);
        assert.doesNotMatch(out, /Forbidden garden|example\.com/, sub);
    }
    catalogue = [];
    assert.match(await run('search', RESTRICTED), /No anime found with that name\."/);
});

test("a character's adult titles are left out of the list", async () => {
    catalogue = [ADULT, NORMAL];
    const out = await run('character', PLAIN);
    assert.match(out, /Normal title/);
    assert.doesNotMatch(out, /Forbidden garden/);
});
