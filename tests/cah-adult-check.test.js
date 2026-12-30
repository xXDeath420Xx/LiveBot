import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { adultWord, readable, looksAdult } from '../core/cah-adult-check.js';
import { up } from '../migrations/626_cah_adult_decks.js';

/*
 * "NSFW off" only kept the built-in adult decks out of a Cards Against Humanity game: the 5,194 decks from other sites were
 * nearly all marked clean, although most hold explicit cards. A deck from another site counts as adult now unless its
 * cards were read and found clean.
 */
const CLEAN = ['A bag of magic beans.', 'The cat that sleeps on my keyboard.', 'Waking up before the alarm.', 'All of the snacks at the back of the drawer.',
    'What did I find in the attic? _____.', 'My favourite way to spend a rainy day is _____.', 'Nobody told me that the moon was closed today.', 'A very small hat for a very big dog.'];

test('one adult card makes the whole deck adult', () => {
    assert.equal(looksAdult(['A nice deck', ...CLEAN]), false);
    for (const card of ['Fucking up again.', 'A big black d!ck.', 'Porn stars.', 'Jerking off into a pool.', 'An erect moose.', 'Auschwitz.', 'Sh*t happens.', 'PÉNIS.', 'Dead babies.', 'cocaine']) {
        assert.equal(looksAdult(['A nice deck', ...CLEAN, card]), true, card);
    }
    assert.equal(looksAdult(['Sexy times', ...CLEAN]), true, 'the name counts as well');
});

test('ordinary words that only contain a listed one are fine', () => {
    for (const text of ['The classic assistant.', 'A cocktail in Scunthorpe.', 'Passing the bass.', 'Grass on the glass.', 'Essex and Sussex.', 'A dictionary.', 'The parachute.', 'Class of 1999.', 'An analysis of canals.', 'A pimple.', 'Methodical spice racks.', 'Tainted love.', 'An escort mission.', 'A cockatoo in the cockpit.']) {
        assert.equal(adultWord(text), null, text);
    }
});

test('what the check cannot read stays adult: another language, or too few words', () => {
    const polish = ['Mój kot śpi na klawiaturze przez cały dzień.', 'Bardzo mały kapelusz dla bardzo dużego psa.', 'Nikt mi nie powiedział, że księżyc jest dziś zamknięty.', 'Co znalazłem na strychu? _____.',
        'Wszystkie przekąski z dna szuflady.', 'Mój ulubiony sposób na deszczowy dzień to _____.', 'Wstawanie przed budzikiem.', 'Torba magicznej fasoli.'];
    assert.equal(readable(polish), false);
    assert.equal(looksAdult(polish), true);
    assert.equal(looksAdult(['Tiny', 'A bag of magic beans.']), true);
    assert.equal(looksAdult([]), true);
});

test('the built-in family pack passes the check', () => {
    const pack = JSON.parse(fs.readFileSync(new URL('../data/cah/certifried-family-pack.json', import.meta.url), 'utf8'));
    const texts = [...pack.white, ...pack.black.map((b) => b.text)];
    assert.deepEqual(texts.filter((t) => adultWord(t)), []);
    assert.equal(looksAdult(texts), false);
});

test('migration 626 marks imported adult decks, leaves clean, built-in and empty ones alone, and never clears a mark', async () => {
    const cards = { 1: CLEAN, 2: [...CLEAN, 'Fucking up again.'], 3: [] };
    const sent = [];
    const db = { query: async (sql, params = []) => {
        sent.push([sql, params]);
        if (/FROM cah_decks/.test(sql)) return [[{ id: 1, name: 'Snacks', description: 'for all', source: 'cast' }, { id: 2, name: 'Words', description: 'x', source: 'manydecks' }, { id: 3, name: 'Empty', description: '', source: 'cast' }]];
        if (/cah_white_cards/.test(sql)) return [cards[params[0]].map((text) => ({ text }))];
        if (/cah_black_cards/.test(sql)) return [[]];
        return [{ affectedRows: 1 }];
    } };
    await up(db);
    const writes = sent.filter(([sql]) => /^\s*(UPDATE|DELETE|INSERT)/i.test(sql));
    assert.equal(writes.length, 1);
    assert.match(writes[0][0], /SET nsfw = 1 WHERE id IN/);
    assert.deepEqual(writes[0][1], [[2]]);
    assert.match(sent[0][0], /source IN \('cast', 'manydecks'\) AND nsfw = 0/);
});

test('both importers let the cards decide', () => {
    const src = fs.readFileSync(new URL('../core/cah-deck-importer.js', import.meta.url), 'utf8');
    assert.equal(src.match(/const nsfw = markNsfw \|\| looksAdult\(/g).length, 2);
    assert.doesNotMatch(src, /markNsfw \? 1 : 0/);
});
