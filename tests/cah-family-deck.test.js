/**
 * H-843: the built-in Family Pack (data/cah/certifried-family-pack.json) and the default deck a game gets when the
 * host picked none (core/cah-manager.js chooseDefaultDeck / defaultDeckIds, seeded by
 * core/cah-deck-importer.js seedFamilyPack).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadFamilyPack, seedFamilyPack } from '../core/cah-deck-importer.js';
import { chooseDefaultDeck, looksNonEnglish, DEFAULT_DECK_MIN } from '../core/cah-manager.js';

const pack = loadFamilyPack();
const BLANK = /_____/g;

test('the Family Pack is big enough: at least 400 answers and 100 prompts, a fair share of pick-2', () => {
    assert.ok(pack.white.length >= 400, `${pack.white.length} white cards`);
    assert.ok(pack.black.length >= 100, `${pack.black.length} black cards`);
    const pick2 = pack.black.filter(b => b.pick === 2).length;
    assert.ok(pick2 / pack.black.length >= 0.15, `${pick2} pick-2 prompts`);
    // and more than the default-deck minimum, so it is the one picked
    assert.ok(pack.white.length >= DEFAULT_DECK_MIN.white && pack.black.length >= DEFAULT_DECK_MIN.black);
});

test('no duplicates (the same key the engine dedupes on: trimmed, lower case; prompts with their pick count)', () => {
    const w = pack.white.map(t => t.trim().toLowerCase());
    assert.deepEqual(w.filter((t, i) => w.indexOf(t) !== i), []);
    const b = pack.black.map(c => `${c.text.trim().toLowerCase()}|p${c.pick}`);
    assert.deepEqual(b.filter((t, i) => b.indexOf(t) !== i), []);
    const both = new Set(w);
    assert.deepEqual(pack.black.map(c => c.text.toLowerCase()).filter(t => both.has(t)), []);
});

test('every prompt has a pick count and blank format the game accepts', () => {
    for (const b of pack.black) {
        const blanks = (b.text.match(BLANK) || []).length;
        assert.ok([1, 2].includes(b.pick), `pick ${b.pick}: ${b.text}`);
        // a blank is exactly five underscores (cah-discord-adapter fmtBlack, the website)
        assert.doesNotMatch(b.text, /_{6,}/, b.text);
        assert.doesNotMatch(b.text.replace(BLANK, ''), /_/, b.text);
        // blanks = cards to play; a question with no blank takes one card
        if (blanks === 0) assert.equal(b.pick, 1, b.text); else assert.equal(blanks, b.pick, b.text);
        assert.equal(b.draw, 0, b.text);
        assert.ok(b.text.length <= 500);
    }
});

test('every card survives the engine\'s English filter and fits Discord (select menu labels are 100 characters)', () => {
    const dropped = [...pack.white, ...pack.black.map(b => b.text)].filter(looksNonEnglish);
    assert.deepEqual(dropped, []);
    for (const t of pack.white) {
        assert.ok(t.length > 0 && t.length <= 100, t);
        assert.equal(t, t.trim());
        assert.match(t, /^[\x20-\x7E]+$/, `plain characters only: ${t}`);
    }
    for (const b of pack.black) assert.match(b.text, /^[\x20-\x7E]+$/, b.text);
});

test('it stays family-friendly: none of the words the NSFW packs lean on', () => {
    const banned = /\b(sex\w*|nude|naked|porn\w*|penis|vagina|boobs?|butts?|ass|asses|damn|hell|shit\w*|fuck\w*|bitch\w*|crap|piss\w*|drunk|beer|wine|vodka|booze|alcohol|weed|joint|bong|stoned|drugs?|cocaine|meth|kill\w*|murder\w*|blood\w*|gore|corpse\w*|dead|die|dying|suicide|nazi\w*|racis\w*|slave\w*|shoot\w*|stab\w*)\b/i;
    const hits = [...pack.white, ...pack.black.map(b => b.text)].filter(t => banned.test(t));
    assert.deepEqual(hits, []);
});

test('the deck is marked safe and English, with a name and description', () => {
    const raw = JSON.parse(readFileSync(new URL('../data/cah/certifried-family-pack.json', import.meta.url), 'utf8'));
    assert.equal(raw.language, 'en');
    assert.ok(raw.name && raw.description);
    assert.equal('nsfw' in raw, false);
});

// ─── The default deck ───────────────────────────────────────────────────────

const BUILTINS = [
    // NSFW since migration 539 (H-854): its cards are adult
    { id: 1, name: 'CertiFried Base Set', nsfw: 1, language: 'en', white_count: 26, black_count: 8 },
    { id: 5302, name: 'CertiFried Mega Pack', nsfw: 1, language: 'en', white_count: 437524, black_count: 166300 },
    { id: 5400, name: 'CertiFried Family Pack', nsfw: 0, language: 'en', white_count: 517, black_count: 124 },
];

test('NSFW off (a server without NSFW, or the host left it off): the safe Family Pack, never the Mega Pack', () => {
    assert.equal(chooseDefaultDeck(BUILTINS, { nsfwOk: false }).id, 5400);
    assert.equal(chooseDefaultDeck(BUILTINS).id, 5400);
    // MySQL hands back counts as strings sometimes, and nsfw as '1'
    const asStrings = BUILTINS.map(d => ({ ...d, nsfw: String(d.nsfw), white_count: String(d.white_count), black_count: String(d.black_count) }));
    assert.equal(chooseDefaultDeck(asStrings, { nsfwOk: false }).id, 5400);
});

test('NSFW on and allowed: the biggest built-in deck, as before (the Mega Pack)', () => {
    assert.equal(chooseDefaultDeck(BUILTINS, { nsfwOk: true }).id, 5302);
});

test('no safe deck with enough cards: the biggest safe one; nothing safe at all: none', () => {
    const smallSafe = { id: 2, name: 'Small safe deck', nsfw: 0, language: 'en', white_count: 40, black_count: 9 };
    assert.equal(chooseDefaultDeck([...BUILTINS.filter(d => d.id !== 5400), smallSafe], { nsfwOk: false }).id, 2);
    // the Base Set is NSFW (H-854): never the default with NSFW off
    assert.equal(chooseDefaultDeck(BUILTINS.filter(d => d.id !== 5400), { nsfwOk: false }), null);
    assert.equal(chooseDefaultDeck(BUILTINS.filter(d => d.id === 5302), { nsfwOk: false }), null);
    assert.equal(chooseDefaultDeck([], { nsfwOk: true }), null);
    assert.equal(chooseDefaultDeck(null), null);
    // a non-English built-in deck is never the default
    assert.equal(chooseDefaultDeck([{ id: 9, nsfw: 0, language: 'de', white_count: 9999, black_count: 999 }, ...BUILTINS]).id, 5400);
});

test('createGame uses the default only when the host picked no deck, with NSFW only if the game has it on', () => {
    const src = readFileSync(new URL('../core/cah-manager.js', import.meta.url), 'utf8');
    const create = src.slice(src.indexOf('export async function createGame('), src.indexOf('export function getGame('));
    assert.match(create, /if \(settings\.deckIds\.length === 0\) settings\.deckIds = await defaultDeckIds\(\{ nsfwOk: settings\.nsfw === true \}\);/);
    // after the server's NSFW rule is checked, before the NSFW deck gate
    assert.ok(create.indexOf('nsfw_not_allowed_in_guild') < create.indexOf('defaultDeckIds('));
    assert.ok(create.indexOf('defaultDeckIds(') < create.indexOf('nsfw_deck_requires_opt_in'));
});

// ─── Seeding ────────────────────────────────────────────────────────────────

/** A stand-in mysql2 pool: one cah_decks table in memory, every statement recorded. */
function fakeDb(existingDecks = []) {
    const decks = [...existingDecks];
    const log = [];
    let nextId = 6000;
    const conn = {
        async query(sql) { log.push(sql); return [[{ got: 1 }]]; },
        async execute(sql, params) {
            log.push(sql);
            if (/^SELECT id FROM cah_decks/.test(sql)) return [decks.filter(d => d.source === 'builtin' && d.name === params[0]).map(d => ({ id: d.id }))];
            if (/^INSERT INTO cah_decks/.test(sql)) { const id = nextId++; decks.push({ id, name: params[0], source: 'builtin', nsfw: /'builtin', 0,/.test(sql) ? 0 : 1, language: params[2] }); return [{ insertId: id }]; }
            return [{ affectedRows: params.length }];
        },
        async beginTransaction() { log.push('BEGIN'); }, async commit() { log.push('COMMIT'); }, async rollback() { log.push('ROLLBACK'); },
        release() { log.push('RELEASE'); },
    };
    return { db: { getConnection: async () => conn }, decks, log };
}

test('seed: adds the deck once (safe, English, every card), then leaves it alone; never touches another deck', async () => {
    const other = { id: 1, name: 'CertiFried Base Set', source: 'builtin', nsfw: 0 };
    const { db, decks, log } = fakeDb([other]);
    const first = await seedFamilyPack({ db });
    assert.equal(first.ok, true);
    assert.equal(first.seeded, true);
    const made = decks.find(d => d.name === pack.name);
    assert.equal(made.nsfw, 0);
    assert.equal(made.language, 'en');
    assert.equal(log.filter(s => /INSERT INTO cah_white_cards/.test(s)).length, 1);
    assert.equal(log.filter(s => /INSERT INTO cah_black_cards/.test(s)).length, 1);
    // run it again (another process booting, the next restart): nothing new
    const second = await seedFamilyPack({ db });
    assert.deepEqual(second, { ok: true, deckId: made.id, seeded: false });
    assert.equal(decks.filter(d => d.name === pack.name).length, 1);
    assert.equal(log.filter(s => /INSERT INTO cah_decks/.test(s)).length, 1);
    // only ever reads and inserts: no UPDATE or DELETE of any deck or card
    assert.deepEqual(log.filter(s => /\b(UPDATE|DELETE)\b/i.test(s)), []);
    assert.deepEqual(decks.find(d => d.id === 1), other);
    // the lock is taken and given back each time, and the connection released
    assert.equal(log.filter(s => /GET_LOCK/.test(s)).length, 2);
    assert.equal(log.filter(s => /RELEASE_LOCK/.test(s)).length, 2);
    assert.equal(log.filter(s => s === 'RELEASE').length, 2);
});

test('seed: a failed insert rolls back and reports, without throwing', async () => {
    const { db, log } = fakeDb();
    const conn = await db.getConnection();
    const real = conn.execute;
    conn.execute = async (sql, p) => { if (/cah_black_cards/.test(sql)) throw new Error('boom'); return real(sql, p); };
    const r = await seedFamilyPack({ db });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'seed_error');
    assert.ok(log.includes('ROLLBACK'));
    assert.ok(log.some(s => /RELEASE_LOCK/.test(s)));
});

test('seed: a lock another process holds is skipped at once, not waited on', async () => {
    const src = (await import('node:fs')).readFileSync(new URL('../core/cah-deck-importer.js', import.meta.url), 'utf8');
    assert.match(src, /GET_LOCK\('cf_cah_seed_family_pack', 0\)/);
    const { db } = fakeDb();
    const conn = await db.getConnection();
    const real = conn.query;
    conn.query = async (sql, p) => (/GET_LOCK/.test(sql) ? [[{ got: 0 }]] : real(sql, p));
    const r = await seedFamilyPack({ db });
    assert.equal(r.ok, true);
    assert.equal(r.seeded, false);
});
