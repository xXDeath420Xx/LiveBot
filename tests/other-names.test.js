/*
 * GAME-35: jokes, memes, facts, tarot, horoscopes, trivia and "would you rather" existed two to four times, each with another answer. One of
 * each is left (core/command-registration.js OTHER_NAMES). The old paths lead there, with everything that could be typed behind them, and no
 * list shows them. OLD below is what they took on 29 December 2026. No database, no Discord, no network.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { Collection } from 'discord.js';
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { buildIndex, resolve, parseOptions, validateOptions, runUniversalCommand, listCommandPaths, isKnownPath, describePath, _internals } = await import('../core/universal-commands.js');
const { OTHER_NAMES } = await import('../core/command-registration.js');
const { buildCatalog } = await import('../core/command-catalog.js');
const { FACTS, FACT_CATEGORIES, tellFact } = await import('../core/fact-sources.js');
const { default: pool } = await import('../utils/db.js');
const realGet = axios.get;
test.after(() => { axios.get = realGet; return pool.end().catch(() => {}); });

const ROOT = path.resolve(import.meta.dirname, '..');
const commands = new Collection();
for (const folder of fs.readdirSync(path.join(ROOT, 'commands'))) {
    if (!fs.statSync(path.join(ROOT, 'commands', folder)).isDirectory()) continue;
    for (const f of fs.readdirSync(path.join(ROOT, 'commands', folder)).filter((x) => x.endsWith('.js'))) {
        const c = (await import(`../commands/${folder}/${f}`)).default;
        if (c?.data && c.execute) commands.set(c.data.name, c);
    }
}
buildIndex({ commands });

/** Where a typed line leads: the command's path and the values it gets there; a string when it is refused. */
function leads(line) {
    const hit = resolve(line.split(/\s+/));
    if (!hit?.entry) return 'no such command';
    const args = parseOptions(hit.entry.options, hit.rest, { guild: null }, hit.path);
    const wrong = _internals.missingRequired(hit.entry.options, args)?.name ?? validateOptions(hit.entry.options, args);
    return wrong || [hit.path, hit.entry.forMain ? hit.entry.forMain(args) : args];
}

const SIGNS = { '♈ Aries': 'aries', '♉ Taurus': 'taurus', '♊ Gemini': 'gemini', '♋ Cancer': 'cancer', '♌ Leo': 'leo', '♍ Virgo': 'virgo', '♎ Libra': 'libra', '♏ Scorpio': 'scorpio', '♐ Sagittarius': 'sagittarius', '♑ Capricorn': 'capricorn', '♒ Aquarius': 'aquarius', '♓ Pisces': 'pisces' };
/** old path -> how else it could be typed, and its option with the choices of then ({ name: value }) */
const OLD = {
    'knowledge jokes dad': { forms: ['jokes dad', 'dad'] },
    'knowledge jokes programming': { forms: ['jokes programming', 'programming'] },
    'knowledge jokes general': { forms: ['jokes general', 'general'] },
    'knowledge inspire fact': { forms: ['inspire fact'], category: { Random: 'random', Science: 'science', Animals: 'animals', Space: 'space', History: 'history' } },
    'knowledge facts random': { forms: ['facts random'], type: { Trivia: 'trivia', Math: 'math', Date: 'date', Year: 'year' } },
    'knowledge facts date': { forms: ['facts date', 'date'] },
    'knowledge fortune tarot': { forms: ['fortune tarot'], spread: { 'Single Card': 'single', 'Three Card (Past, Present, Future)': 'three' } },
    'knowledge fortune horoscope': { forms: ['fortune horoscope'], sign: SIGNS },
    'fun random fact': { forms: ['random fact'], category: { 'Random Number': 'number', 'Random Date': 'date', 'Random Year': 'year' } },
    'fun creative meme': { forms: ['creative meme'] },
    'fun partygames wouldyourather': { forms: ['partygames wouldyourather'] },
    'fun games trivia': { forms: ['games trivia'], category: { 'General Knowledge': 'general', Science: 'science', History: 'history', Geography: 'geography', 'Pop Culture': 'popculture' } },
    'fun partygames trivia': { forms: ['partygames trivia'], difficulty: { Easy: 'easy', Medium: 'medium', Hard: 'hard' } },
};

test('every way to type an old path, with every choice it had, runs the command that is left with a value it knows', () => {
    assert.deepEqual(Object.keys(OLD).sort(), Object.keys(OTHER_NAMES).sort());
    let lines = 0;
    for (const [old, { forms, ...option }] of Object.entries(OLD)) {
        const { run } = OTHER_NAMES[old];
        const main = resolve(run.split(' ')).entry;
        const [name, choices] = Object.entries(option)[0] || [];
        const needed = { 'knowledge fortune horoscope': [' leo'], 'fun creative meme': [' template:drake text1:hello'], 'knowledge facts date': [' 7 4'] }[old] || [''];
        const ends = [...needed, ...Object.entries(choices || {}).flatMap(([label, value]) => [label, value, value.toUpperCase()].flatMap((x) => [` ${x}`, ` ${name}:${x}`]))];
        for (const form of [old, ...forms]) for (const end of ends) {
            const got = leads(form + end);
            assert.ok(Array.isArray(got), `/${form}${end}: ${got}`);
            assert.equal(got[0], run, `/${form}${end}`);
            for (const k of Object.keys(got[1])) assert.ok(main.options.some((o) => o.name === k), `/${form}${end}: ${run} has ${k}`);
            assert.equal(validateOptions(main.options, { ...got[1] }), null, `/${form}${end}: ${JSON.stringify(got[1])}`);
            lines++;
        }
    }
    assert.ok(lines > 250, `${lines} lines`);
});

test('what was asked for arrives', () => {
    const leo = ['fun astrology horoscope', { sign: 'leo' }];
    for (const [line, there] of [
        ['jokes dad', ['fun dadjoke', {}]],
        ['programming', ['fun joke', { category: 'Programming' }]],
        ['jokes general', ['fun joke', {}]],
        ['inspire fact space', ['fun fact', { category: 'space' }]],
        ['facts random', ['fun fact', {}]],
        ['facts random type:trivia', ['fun fact', { category: 'number' }]],
        ['knowledge facts random year', ['fun fact', { category: 'year' }]],
        ['random fact Random Date', ['fun fact', { category: 'date' }]],
        ['knowledge facts date month:2 day:29', ['knowledge knowledge onthisday', { month: '2', day: '29' }]],
        ['fortune tarot three', ['fun astrology tarot', { spread: 'three' }]],
        ['fortune horoscope leo', leo], ['knowledge fortune horoscope sign:♌ Leo', leo],
        ['creative meme template:Two Buttons text1:One thing text2:Another one', ['fun creatememe', { template: 'buttons', top_text: 'One thing', bottom_text: 'Another one' }]],
        ['fun creative meme template:brain text1:"a" text2:"b" text3:"c"', ['fun creatememe', { template: 'brain', top_text: 'a', bottom_text: 'b', last_text: 'c' }]],
        ['games trivia', ['arcade trivia start', { questions: '1' }]],
        ['games trivia pop culture', ['arcade trivia start', { category: 'entertainment', questions: '1' }]],
        ['partygames trivia hard', ['arcade trivia start', { difficulty: 'hard', questions: '1' }]],
        ['partygames wouldyourather', ['fun wouldyourather', {}]],
    ]) assert.deepEqual(leads(line), there, line);
    assert.match(leads('creative meme'), /template/);
    assert.match(leads('games trivia astronomy'), /must be one of/);
});

test('lists show one of each; the old paths are known, so a server\'s own alias for one goes on working', () => {
    const paths = listCommandPaths().map((p) => p.path);
    const catalog = buildCatalog({ commands }).commands.flatMap((c) => c.paths.map((p) => p.path));
    for (const [old, { run }] of Object.entries(OTHER_NAMES)) {
        assert.ok(isKnownPath(old), old);
        for (const list of [paths, catalog]) assert.deepEqual([list.includes(old), list.includes(run)], [false, true], `${old} -> ${run}`);
        assert.equal(describePath(old).text, null, 'nobody is told to type it');
    }
    for (const word of ['dadjoke', 'tarot', 'horoscope', 'wouldyourather', 'fact', 'creatememe']) assert.equal(paths.filter((p) => p.split(' ').at(-1) === word).length, 1, word);
    assert.deepEqual(['tarot', 'horoscope leo', 'fact'].map((l) => leads(l)[0]), ['fun astrology tarot', 'fun astrology horoscope', 'fun fact'], 'a word that meant two commands means one now');
});

test('typed: the command that is left answers, by its own rules', async () => {
    const asked = [], seen = [];
    axios.get = async (url) => { asked.push(url); return { data: { joke: 'A made-up joke.', error: false, category: 'Programming', type: 'single' } }; };
    const type = async (line) => {
        const client = { managersReady: true, commands };
        const message = { id: '1', client, content: `!${line}`, guild: null, guildId: null, channel: { id: '2', sendTyping: async () => {} }, channelId: '2', member: null, author: { id: '100000000000000009' }, mentions: {}, reply: async (m) => { seen.push(m); return { edit: async (e) => { seen.push(e); } }; } };
        await runUniversalCommand(message, line.split(' '), '!');
        return JSON.stringify(seen.at(-1));
    };
    assert.match(await type('knowledge jokes dad'), /Dad Joke.*A made-up joke/);
    assert.match(await type('jokes programming'), /Random Joke.*A made-up joke/);
    assert.deepEqual(asked, ['https://icanhazdadjoke.com/', 'https://v2.jokeapi.dev/joke/Programming?safe-mode']);
    assert.match(await type('creative meme text1:hello'), /Missing \*\*template\*\*.*Usage: `!fun creative meme <template> <text1> \[text2\] \[text3\]`/, 'help speaks the words that were typed');
    assert.match(await type('fortune horoscope leo'), /Leo .* Daily Horoscope/);
});

test('/fun fact has the facts of all four; a date is asked at Wikipedia, and answers without it too', async () => {
    axios.get = async () => { throw new Error('offline'); };
    for (const [category, lists] of Object.entries({ science: ['science'], history: ['history'], animals: ['animals'], space: ['space'], number: ['trivia', 'math'], date: ['date'], year: ['year'], random: Object.keys(FACTS) })) {
        assert.ok(FACT_CATEGORIES[category]);
        const known = lists.flatMap((l) => FACTS[l]);
        for (let i = 0; i < 40; i++) { const fact = await tellFact(category); assert.ok(known.includes(fact), `${category}: ${fact}`); }
    }
    axios.get = async () => ({ data: { events: [{ year: 1776, text: 'Something happened.' }] } });
    assert.match(await tellFact('date'), /^\*\*\d+\/\d+\*\* 1776: Something happened\.$/);
    const all = Object.values(FACTS).flat();
    assert.equal(new Set(all).size, all.length, 'none twice');
});
