/**
 * H-852 / H-853: what a CAH game saves (settings_json, state_json) and gets back after a bot-process restart: the
 * Discord lobby message and the bot that posted it, the host's deck pick, and a game in progress's card piles.
 * H-854: the built-in "CertiFried Base Set" is NSFW (migration 539, seedBuiltinDeck), and a game with NSFW off never
 * deals an NSFW deck it picked before the deck was marked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    CAHGame, STATES, sanitizeSettings, gameFromRow, applySavedState, withoutNsfwDecks, chooseDefaultDeck,
} from '../core/cah-manager.js';
import { seedBuiltinDeck, BASE_SET_NAME } from '../core/cah-deck-importer.js';
import migration539, { up as up539, down as down539 } from '../migrations/539_cah_base_set_nsfw.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const GID = '245b7103-4483-4a8b-ae3b-50ce04149a0b';
const GUILD = '222222222222222222', CHANNEL = '111111111111111111', MSG = '444444444444444444';

function newGame(settings = {}) {
    const g = new CAHGame({ id: GID, guildId: GUILD, channelId: CHANNEL, hostUserId: 'h', settings: sanitizeSettings(settings) });
    g._persist = async () => {};
    return g;
}

/** The cah_games row the game's _persist / createGame would leave behind. */
function savedRow(g) {
    return {
        id: g.id, guild_id: g.guildId, channel_id: g.channelId, host_user_id: g.hostUserId,
        password_hash: g.passwordHash, state: g.state, current_round: g.round,
        current_czar_user_id: g.czarUserId, current_black_card_id: g.currentBlack?.id || null,
        settings_json: JSON.stringify(g._settingsSnapshot()),
        state_json: JSON.stringify(g._stateSnapshot()),
    };
}

// ─── H-852 + H-853: save and restore ────────────────────────────────────────

test('lobby round trip: the deck pick, the lobby message and the bot that posted it come back after a restart', async () => {
    const g = newGame({ deckIds: [5303], joinPassword: 'hunter2' });
    const rows = [];
    await g.setDecks([7, 9], { exec: async (sql, p) => { rows.push([sql.split(' ')[0], p]); return [{}]; } });
    g.setDiscordBot({ botId: 'bot42', isDefaultBot: false });
    g._mainMessageId = MSG;
    g.players.set('h', { userId: 'h', platform: 'discord', displayName: 'Host', points: 0, hand: [], strikes: 0, isCzar: false });

    const row = savedRow(g);
    // the password is never saved in the settings, only the marker that there is one
    assert.doesNotMatch(row.settings_json, /hunter2/);
    assert.equal(JSON.parse(row.settings_json).joinPassword, '***');

    const back = applySavedState(gameFromRow(row), row);
    assert.deepEqual(back.settings.deckIds, [7, 9]);
    assert.equal(back._mainMessageId, MSG);
    assert.deepEqual(back._discordBot, { botId: 'bot42', isDefaultBot: false });
    assert.equal(back.passwordHash, g.passwordHash);
    assert.equal(back.settings.joinPassword, null);
    assert.equal(back.state, STATES.LOBBY);
    assert.deepEqual([...back.players.keys()], ['h']);
    // the game's deck rows follow the pick
    assert.deepEqual(rows, [['DELETE', [GID]], ['INSERT', [GID, 7]], ['INSERT', [GID, 9]]]);
});

test('setDecks and setMainMessage save the game; the main bot is saved as the main bot', async () => {
    const g = newGame();
    let saves = 0;
    g._persist = async () => { saves++; };
    await g.setDecks([3], { exec: async () => [{}] });
    g.setMainMessage(MSG);
    g.setMainMessage(null);
    assert.equal(saves, 3);
    assert.equal(g._mainMessageId, null);
    g.setDiscordBot({ isDefaultBot: true });
    assert.deepEqual(g._stateSnapshot().discord, { messageId: null, botId: null, isDefaultBot: true });
    // a deck-row write that fails is logged, the pick is still kept and saved
    await g.setDecks([4], { exec: async () => { throw new Error('db down'); } });
    assert.deepEqual(g.settings.deckIds, [4]);
});

test('a game in progress comes back with the same piles, hands, submissions and czar rotation', () => {
    const g = newGame({ deckIds: [7] });
    g.setDiscordBot({ botId: 'bot42' });
    g._mainMessageId = MSG;
    for (const id of ['a', 'b', 'c']) g.players.set(id, { userId: id, platform: 'discord', displayName: id, points: 1, hand: [10, 11, -1], strikes: 0, isCzar: id === 'a' });
    g.state = STATES.SUBMITTING; g.round = 4; g.czarUserId = 'a'; g.czarRotationIndex = 0; g.lastRoundWinnerId = 'b';
    g.whiteDraw = [20, 21, 22]; g.whiteDiscard = [30]; g.blackDraw = [40, 41]; g.blackDiscard = [50];
    g.submissions.set('b', [{ id: 12 }]);
    const row = savedRow(g);
    const back = applySavedState(gameFromRow(row), row);
    assert.deepEqual(back.whiteDraw, [20, 21, 22]);
    assert.deepEqual(back.whiteDiscard, [30]);
    assert.deepEqual(back.blackDraw, [40, 41]);
    assert.deepEqual(back.blackDiscard, [50]);
    assert.deepEqual(back.players.get('b').hand, [10, 11, -1]);
    assert.deepEqual(back.submissions.get('b'), [{ id: 12 }]);
    assert.equal(back.state, STATES.SUBMITTING);
    assert.equal(back.round, 4);
    assert.equal(back.czarUserId, 'a');
    // the next czar is the next in turn, not the first player again
    assert.equal(back.czarRotationIndex, 0);
    assert.equal(back.lastRoundWinnerId, 'b');
    assert.equal(back._mainMessageId, MSG);
});

test('a game saved before this fix (no link, no rotation in state_json) still loads', () => {
    const row = {
        id: GID, guild_id: GUILD, channel_id: CHANNEL, host_user_id: 'h', password_hash: null, state: 'LOBBY',
        current_round: 0, current_czar_user_id: null,
        settings_json: { ...sanitizeSettings({ deckIds: [1] }), joinPassword: null },
        state_json: JSON.stringify({ whiteDraw: [], whiteDiscard: [], blackDraw: [], blackDiscard: [], submissions: [], players: [] }),
    };
    const back = applySavedState(gameFromRow(row), row);
    assert.equal(back._mainMessageId, null);
    assert.equal(back._discordBot, null);
    assert.equal(back.czarRotationIndex, -1);
    assert.deepEqual(back.settings.deckIds, [1]);
    // and with no state_json at all
    assert.doesNotThrow(() => applySavedState(gameFromRow({ ...row, state_json: null }), { ...row, state_json: null }));
});

test('every save writes the settings (deck pick) and the host with the state; reload re-attaches Discord before timers', () => {
    const src = read('core/cah-manager.js');
    const persist = src.slice(src.indexOf('async _persist()'), src.indexOf('    serialize() {'));
    assert.match(persist, /host_user_id=\?, settings_json=\?, state_json=\?/);
    assert.match(persist, /JSON\.stringify\(this\._settingsSnapshot\(\)\)/);
    assert.match(persist, /JSON\.stringify\(this\._stateSnapshot\(\)\)/);
    const hydrate = src.slice(src.indexOf('async function _doHydrateRow('), src.indexOf('async function _backfillCardsFromState('));
    assert.ok(hydrate.indexOf("emit('gameRehydrated'") > 0);
    assert.ok(hydrate.indexOf("emit('gameRehydrated'") < hydrate.indexOf('_armTimeout()'));
    assert.ok(hydrate.indexOf("emit('gameRehydrated'") < hydrate.indexOf('_beginJudging()'));
    // the website's Discord lobby is linked the same way as /cah start's
    const web = read('dashboard/routes/cah.js');
    assert.match(web, /r\.game\.setMainMessage\(msg\.id\)/);
    assert.match(web, /r\.game\.setDiscordBot\(/);
    assert.doesNotMatch(web, /_mainMessageId\s*=/);
});

// ─── H-854: the CertiFried Base Set is NSFW ─────────────────────────────────

test('migration 539: marks only the built-in Base Set NSFW, by source and name (never by id); re-runnable', async () => {
    const log = [];
    const db = { execute: async (sql, p) => { log.push([sql, p]); return [{ affectedRows: 1 }]; } };
    await up539(db);
    await up539(db);
    assert.equal(log.length, 2);
    for (const [sql, p] of log) {
        assert.match(sql, /^UPDATE cah_decks SET nsfw = 1 WHERE source = 'builtin' AND name = \? AND nsfw = 0$/);
        assert.deepEqual(p, ['CertiFried Base Set']);
        assert.doesNotMatch(sql, /\bid\s*=/);
        assert.doesNotMatch(sql, /cah_white_cards|cah_black_cards|DELETE/i);
    }
    await down539(db);
    assert.match(log.at(-1)[0], /SET nsfw = 0 WHERE source = 'builtin' AND name = \? AND nsfw = 1/);
    assert.equal(migration539.up, up539);
    assert.equal(migration539.down, down539);
});

/** A stand-in pool with an in-memory cah_decks table. */
function fakeDb(decks) {
    const log = [];
    let nextId = 900;
    const execute = async (sql, params) => {
        log.push(sql);
        if (/^SELECT id FROM cah_decks/.test(sql)) return [decks.filter(d => d.source === 'builtin' && d.name === params[0]).map(d => ({ id: d.id }))];
        if (/^INSERT INTO cah_decks/.test(sql)) {
            const m = sql.match(/'builtin', (\d)\)/);
            const id = nextId++;
            decks.push({ id, name: params[0], source: 'builtin', nsfw: Number(m[1]) });
            return [{ insertId: id }];
        }
        return [{ affectedRows: 1 }];
    };
    const conn = { execute, async beginTransaction() {}, async commit() {}, async rollback() {}, release() {} };
    return { db: { execute, getConnection: async () => conn }, log };
}

test('seedBuiltinDeck: a fresh install adds the Base Set as NSFW; a boot never marks an existing one safe', async () => {
    const fresh = [];
    const a = fakeDb(fresh);
    const r = await seedBuiltinDeck({ db: a.db });
    assert.equal(r.seeded, true);
    assert.equal(fresh.find(d => d.name === BASE_SET_NAME).nsfw, 1);
    // already there (marked NSFW by migration 539): left exactly as it is, no UPDATE of any deck
    const existing = [{ id: 1, name: BASE_SET_NAME, source: 'builtin', nsfw: 1 }];
    const b = fakeDb(existing);
    const again = await seedBuiltinDeck({ db: b.db });
    assert.deepEqual(again, { ok: true, deckId: 1, seeded: false });
    assert.deepEqual(existing, [{ id: 1, name: BASE_SET_NAME, source: 'builtin', nsfw: 1 }]);
    assert.deepEqual(b.log.filter(s => /\b(UPDATE|INSERT|DELETE)\b/i.test(s)), []);
});

const BUILTINS = [
    { id: 1, name: 'CertiFried Base Set', nsfw: 1, language: 'en', white_count: 26, black_count: 8 },
    { id: 5302, name: 'CertiFried Mega Pack', nsfw: 1, language: 'en', white_count: 437524, black_count: 166300 },
    { id: 5303, name: 'CertiFried Family Pack', nsfw: 0, language: 'en', white_count: 517, black_count: 124 },
];

test('the default deck with NSFW off is never the Base Set, even when it is the only small built-in deck left', () => {
    assert.equal(chooseDefaultDeck(BUILTINS, { nsfwOk: false }).id, 5303);
    assert.equal(chooseDefaultDeck(BUILTINS.filter(d => d.id !== 5303), { nsfwOk: false }), null);
    assert.equal(chooseDefaultDeck(BUILTINS.filter(d => d.id === 1), { nsfwOk: false }), null);
    assert.equal(chooseDefaultDeck(BUILTINS, { nsfwOk: true }).id, 5302);
});

test('deck lists honour the flag: website pre-ticks only safe built-in decks; packs page, /cah decks list and the pick gate read nsfw', () => {
    const lobby = read('dashboard/views/cah-lobby.ejs');
    assert.match(lobby, /d\.source === 'builtin' && !d\.nsfw \? 'checked' : ''/);
    assert.match(lobby, /data-nsfw="<%= d\.nsfw \? 1 : 0 %>"/);
    assert.match(read('dashboard/routes/cah.js'), /\(includeNsfw \|\| !d\.nsfw\)/);
    assert.match(read('commands/fun/cah.js'), /d\.nsfw \? ' 🔞' : ''/);
    assert.match(read('core/cah-actions.js'), /if \(!game\.settings\.nsfw\) \{\s*const nsfw = await deps\.findNsfwDecks\(ids\)/);
});

test('withoutNsfwDecks: drops the NSFW ones, keeps the order', () => {
    assert.deepEqual(withoutNsfwDecks([1, 5303, 7], [1]), [5303, 7]);
    assert.deepEqual(withoutNsfwDecks([1], ['1']), []);
    assert.deepEqual(withoutNsfwDecks([3, 4], []), [3, 4]);
    assert.deepEqual(withoutNsfwDecks(null, [1]), []);
});

test('a lobby with NSFW off that picked the Base Set before it was marked: dropped at start, safe default if nothing is left', async () => {
    const nsfwIds = new Set([1, 5302]);
    const findNsfw = async (ids) => ids.filter(i => nsfwIds.has(i)).map(id => ({ id, name: `deck ${id}` }));
    const fallback = async () => [5303];

    const mixed = newGame({ deckIds: [1, 7] });
    const saved = [];
    mixed.setDecks = async (ids) => { saved.push(ids); mixed.settings.deckIds = ids; };
    assert.equal(await mixed._dropNsfwDecksIfSafe({ findNsfw, fallback }), true);
    assert.deepEqual(mixed.settings.deckIds, [7]);
    assert.deepEqual(saved, [[7]]);

    const only = newGame({ deckIds: [1] });
    only.setDecks = async (ids) => { only.settings.deckIds = ids; };
    await only._dropNsfwDecksIfSafe({ findNsfw, fallback });
    assert.deepEqual(only.settings.deckIds, [5303]);

    // NSFW on: the host asked for it, nothing changes; no NSFW deck picked: nothing changes
    const spicy = newGame({ deckIds: [1], nsfw: true });
    assert.equal(await spicy._dropNsfwDecksIfSafe({ findNsfw: async () => { throw new Error('must not look'); }, fallback }), false);
    assert.deepEqual(spicy.settings.deckIds, [1]);
    const clean = newGame({ deckIds: [7] });
    assert.equal(await clean._dropNsfwDecksIfSafe({ findNsfw, fallback }), false);
    assert.deepEqual(clean.settings.deckIds, [7]);

    // and startGame runs it before the cards are loaded
    const src = read('core/cah-manager.js');
    const start = src.slice(src.indexOf('async startGame()'), src.indexOf('_dealInitialHands() {'));
    assert.match(start, /await this\._dropNsfwDecksIfSafe\(\); await this\.loadDecks\(\);/);
});
