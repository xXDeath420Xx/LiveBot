/*
 * Board games (core/board-games, 2026-12-28): Four in a Row, Tic-tac-toe, Memory and Go Fish rules, the bot opponents, the buttons each state shows, a whole
 * challenge played through fake button presses, and the dashboard spec matching the code. DB-free: the stats writes
 * and the settings read go to fakes.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as FIAR from '../core/board-games/four-in-a-row.js';
import * as TTT from '../core/board-games/tic-tac-toe.js';
import * as MEM from '../core/board-games/memory.js';
import * as GF from '../core/board-games/go-fish.js';
import * as BG from '../core/board-games/manager.js';
import { _setDb as setFeatureDb } from '../core/feature-config.js';
import { FEATURE_SPECS, COMMAND_FEATURE_MAP, featureForCommand } from '../core/feature-config-spec.js';
import { commandChars } from '../core/command-mounts.js';
import arcade from '../commands/games/arcade.js';

/** A seeded random source, so bot games are the same on every run. */
function rng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// ─── Four in a Row ─────────────────────────────────────────────────────────

test('four in a row: pieces stack, a full column refuses', () => {
    const b = FIAR.newBoard();
    for (let i = 0; i < FIAR.ROWS; i++) assert.equal(FIAR.drop(b, 2, 1 + (i % 2)), FIAR.ROWS - 1 - i);
    assert.equal(FIAR.drop(b, 2, 1), -1);
    assert.equal(FIAR.canDrop(b, 2), false);
    assert.equal(FIAR.drop(b, 7, 1), -1, 'off the board');
    assert.deepEqual(FIAR.legalColumns(b), [0, 1, 3, 4, 5, 6]);
});

test('four in a row: across, down and both diagonals win; three do not', () => {
    const across = FIAR.newBoard();
    for (const c of [0, 1, 2]) FIAR.drop(across, c, 1);
    assert.equal(FIAR.findWinner(across), null);
    const r = FIAR.drop(across, 3, 1);
    assert.equal(FIAR.lineThrough(across, r, 3).length, 4);

    const down = FIAR.newBoard();
    for (let i = 0; i < 4; i++) FIAR.drop(down, 6, 2);
    assert.equal(FIAR.findWinner(down).piece, 2);

    // Rising diagonal 0..3 for player 1, filled under with player 2.
    const diag = FIAR.newBoard();
    for (let c = 0; c < 4; c++) {
        for (let k = 0; k < c; k++) FIAR.drop(diag, c, 2);
        FIAR.drop(diag, c, 1);
    }
    assert.equal(FIAR.findWinner(diag).piece, 1);

    const fall = FIAR.newBoard();
    for (let c = 0; c < 4; c++) {
        for (let k = 0; k < 3 - c; k++) FIAR.drop(fall, c, 2);
        FIAR.drop(fall, c, 1);
    }
    assert.equal(FIAR.findWinner(fall).piece, 1);
});

test('four in a row bot: takes its win, blocks yours (normal), stays quick on hard', () => {
    const b = FIAR.newBoard();
    for (const c of [0, 1, 2]) FIAR.drop(b, c, 2);
    assert.equal(FIAR.botMove(b, 2, 'easy', rng(1)), 3, 'every level takes a one-move win');
    assert.equal(FIAR.botMove(b, 1, 'normal', rng(1)), 3, 'normal blocks');

    const start = Date.now();
    const col = FIAR.botMove(FIAR.newBoard(), 1, 'hard', rng(2));
    assert.ok(FIAR.canDrop(FIAR.newBoard(), col));
    assert.ok(Date.now() - start < 3000, `hard opening move took ${Date.now() - start} ms`);
});

test('four in a row: the hard bot beats a random player', () => {
    const r = rng(7);
    let botWins = 0;
    for (let game = 0; game < 6; game++) {
        const b = FIAR.newBoard();
        let piece = 1;
        let winner = null;
        while (!winner && !FIAR.isFull(b)) {
            const legal = FIAR.legalColumns(b);
            const c = piece === 1 ? legal[Math.floor(r() * legal.length)] : FIAR.botMove(b, 2, 'hard', r);
            const row = FIAR.drop(b, c, piece);
            if (FIAR.lineThrough(b, row, c)) winner = piece;
            piece = 3 - piece;
        }
        if (winner === 2) botWins++;
    }
    assert.equal(botWins, 6);
});

// ─── Tic-tac-toe ───────────────────────────────────────────────────────────

test('tic-tac-toe: lines win, taken cells refuse', () => {
    const b = TTT.newBoard();
    assert.equal(TTT.place(b, 4, 1), true);
    assert.equal(TTT.place(b, 4, 2), false);
    assert.equal(TTT.place(b, 9, 2), false);
    for (const [cells, piece] of [[[0, 1, 2], 1], [[2, 5, 8], 2], [[2, 4, 6], 1]]) {
        const x = TTT.newBoard();
        for (const i of cells) x[i] = piece;
        assert.deepEqual(TTT.findWinner(x), { piece, cells });
    }
});

test('tic-tac-toe: the hard bot never loses, going first or second', () => {
    const r = rng(11);
    for (let game = 0; game < 120; game++) {
        const b = TTT.newBoard();
        const botPiece = game % 2 ? 1 : 2;
        let piece = 1;
        while (!TTT.findWinner(b) && !TTT.isFull(b)) {
            const free = TTT.freeCells(b);
            const i = piece === botPiece ? TTT.botMove(b, piece, 'hard', r) : free[Math.floor(r() * free.length)];
            assert.equal(TTT.place(b, i, piece), true);
            piece = 3 - piece;
        }
        assert.notEqual(TTT.findWinner(b)?.piece, 3 - botPiece, `game ${game}`);
    }
});

// ─── Memory ────────────────────────────────────────────────────────────────

test('memory: a deck holds each symbol twice; the bot flips two different hidden cards', () => {
    for (const size of ['small', 'large']) {
        const b = MEM.newBoard(size, rng(3));
        const { rows, cols, pairs } = MEM.SIZES[size];
        assert.equal(b.cards.length, rows * cols);
        assert.equal(b.cards.length, pairs * 2);
        for (let s = 0; s < pairs; s++) assert.equal(b.cards.filter((x) => x === s).length, 2);
    }
    const b = MEM.newBoard('small', rng(4));
    const [x, y] = MEM.botPair(b, new Map(), 'normal', rng(5));
    assert.notEqual(x, y);
    // With every card seen, the hard bot (almost always) names a real pair.
    const seen = new Map(b.cards.map((s, i) => [i, s]));
    const r = rng(6);
    let pairs = 0;
    for (let k = 0; k < 50; k++) {
        const [a, c] = MEM.botPair(b, seen, 'hard', r);
        if (MEM.isPair(b, a, c)) pairs++;
    }
    assert.ok(pairs >= 45, `hard bot found ${pairs}/50 known pairs`);
});

// ─── Go Fish ───────────────────────────────────────────────────────────────

test('go fish: 7 cards each from one 52-card deck', () => {
    const s = GF.newBoard(rng(8));
    const all = [...s.deck, ...s.hands[0], ...s.hands[1]];
    assert.equal(s.hands[0].length + s.books[0].length * 4, 7);
    assert.equal(all.length + (s.books[0].length + s.books[1].length) * 4, 52);
    assert.equal(new Set(all).size, all.length);
});

test('go fish: asking takes every card of the rank; a miss fishes; four make a book', () => {
    const s = { deck: ['3♣', '9♦'], hands: [['2♦', '7♠', '7♥'], ['7♦', 'K♠']], books: [[], []] };
    assert.equal(GF.ask(s, 0, 'K').ok, false, 'only ranks you hold');
    let r = GF.ask(s, 0, '7');
    assert.equal(r.given, 1);
    assert.equal(r.again, true);
    assert.deepEqual(s.hands[1], ['K♠']);
    r = GF.ask(s, 0, '2');
    assert.equal(r.given, 0);
    assert.equal(r.drawn, '3♣');
    assert.equal(r.again, false);

    const b = { deck: [], hands: [['7♠', '7♥', '7♣'], ['7♦', 'A♠']], books: [[], []] };
    r = GF.ask(b, 0, '7');
    assert.deepEqual(r.books, ['7']);
    assert.deepEqual(b.hands[0], []);
    assert.equal(GF.prepareTurn(b, 0), null, 'empty hand, empty deck: the turn passes');
});

test('go fish: bot against bot always finishes with all 13 books', () => {
    BG._reset();
    for (let k = 0; k < 20; k++) {
        const s = GF.newBoard(rng(100 + k));
        let p = 0;
        for (let guard = 0; guard < 500 && !GF.isOver(s); guard++) {
            if (!GF.prepareTurn(s, p)) { p = 1 - p; continue; }
            const rank = GF.botAsk(s.hands[p], new Set(), k % 2 ? 'hard' : 'easy', rng(k));
            const res = GF.ask(s, p, rank);
            if (!res.again) p = 1 - p;
        }
        assert.equal(GF.isOver(s), true, `game ${k}`);
        assert.equal(s.books[0].length + s.books[1].length, 13);
    }
});

test('go fish against the bot: hands stay private, asks come from the hand view, the game ends and is recorded', async () => {
    BG._reset();
    const db = fakeDb();
    BG._setDb(db);
    const m = BG.createMatch({
        game: 'gofish', guildId: '1', channelId: '2', challengerId: '100', otherId: '999', vsBot: true,
        level: 'normal', settings: { ...BG.DEFAULTS },
    });
    const publicJson = () => JSON.stringify(BG.render(m).embeds[0].toJSON());
    assert.doesNotMatch(publicJson(), /[♠♥♦♣]/, 'no card is shown in the channel');
    assertDiscordLimits(BG.render(m));

    let r = await press(m, '100', 'hand');
    const view = r.replies[0];
    assert.equal(view.flags, 64, 'the hand is a private reply');
    const menu = view.components[0].toJSON().components[0];
    assert.deepEqual(menu.options.map((o) => o.value), GF.ranksIn(m.board.hands[0]));

    r = await press(m, '300', 'hand');
    assert.match(r.replies[0].content, /not your game/, 'nobody else sees a hand');

    for (let guard = 0; guard < 300 && m.status === 'playing'; guard++) {
        assert.equal(m.turn, 0, 'the bot finishes its turns within the press');
        const rank = GF.ranksIn(m.board.hands[0])[0];
        r = await press(m, '100', 'ask', [rank]);
        assert.ok(r.update, 'the hand view is updated in place');
        assert.doesNotMatch(publicJson(), /[♠♥♦♣]/);
    }
    assert.equal(m.status, 'over');
    assert.equal(m.board.books[0].length + m.board.books[1].length, 13);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(db.calls.some((c) => /bot_(wins|losses)/.test(c.sql)));
    BG._reset();
    BG._setDb(null);
});

// ─── The manager: buttons and a played game ────────────────────────────────

function fakeDb() {
    const calls = [];
    return { calls, execute: async (sql, params) => { calls.push({ sql, params }); return [[]]; }, query: async () => [[]] };
}

function allButtons(payload) {
    return payload.components.flatMap((row) => row.toJSON().components);
}

function assertDiscordLimits(payload) {
    assert.ok(payload.components.length <= 5, 'at most 5 rows');
    for (const row of payload.components) assert.ok(row.toJSON().components.length <= 5, 'at most 5 buttons a row');
    const ids = allButtons(payload).map((b) => b.custom_id);
    assert.equal(new Set(ids).size, ids.length, 'custom ids are unique');
    for (const id of ids) assert.ok(id.length <= 100 && id.startsWith(BG.PREFIX), id);
    for (const b of allButtons(payload)) assert.ok(b.label || b.emoji, 'every button has a label or an emoji');
}

function press(match, userId, action, values) {
    const out = { replies: [] };
    const interaction = {
        customId: `${BG.PREFIX}${match.id}:${action}`,
        user: { id: userId },
        values,
        replied: false,
        deferred: false,
        update: async (p) => { out.update = p; },
        reply: async (p) => { out.replies.push(p); },
        followUp: async (p) => { out.replies.push(p); return { id: 'm2', edit: async () => {} }; },
        editReply: async (p) => { out.edit = p; },
    };
    return BG.handleButton(interaction).then(() => out);
}

test('every state renders within Discord\'s component limits', () => {
    BG._reset();
    const base = { guildId: '1', channelId: '2', challengerId: '100', otherId: '200', settings: { ...BG.DEFAULTS } };
    const invite = BG.createMatch({ ...base, game: 'fourinarow', vsBot: false });
    const p = BG.render(invite);
    assertDiscordLimits(p);
    assert.equal(p.content, '<@200>');
    assert.deepEqual(p.allowedMentions, { users: ['200'] });
    assert.deepEqual(allButtons(p).map((b) => b.label), ['Accept', 'Decline']);
    BG._reset();

    const counts = { fourinarow: 8, tictactoe: 10 };
    for (const game of ['fourinarow', 'tictactoe']) {
        const m = BG.createMatch({ ...base, game, vsBot: true, otherId: '999' });
        const payload = BG.render(m);
        assertDiscordLimits(payload);
        assert.equal(allButtons(payload).length, counts[game], game);
        assert.deepEqual(payload.allowedMentions, { parse: [] }, 'a running game pings nobody');
        BG._reset();
    }
    for (const [size, n] of [['small', 17], ['large', 21]]) {
        const m = BG.createMatch({ ...base, game: 'memory', solo: true, size });
        const payload = BG.render(m);
        assertDiscordLimits(payload);
        assert.equal(allButtons(payload).length, n, size);
        BG._reset();
    }
});

test('a challenge: only the invited member accepts, players take turns, the win is recorded', async () => {
    BG._reset();
    const db = fakeDb();
    BG._setDb(db);
    const m = BG.createMatch({
        game: 'fourinarow', guildId: '1', channelId: '2', challengerId: '100', otherId: '200', vsBot: false,
        settings: { ...BG.DEFAULTS }, starter: 0,
    });
    assert.equal(BG.activeMatchOf('1', '100'), m);
    assert.equal(BG.activeMatchOf('1', '200'), m);

    let r = await press(m, '100', 'yes');
    assert.match(r.replies[0].content, /Only <@200> can accept/);
    r = await press(m, '200', 'yes');
    assert.equal(m.status, 'playing');

    r = await press(m, '200', 'm0');
    assert.match(r.replies[0].content, /turn/, 'out of turn');
    r = await press(m, '300', 'm0');
    assert.match(r.replies[0].content, /not your game/);

    // 100 plays column 3 four times, 200 plays column 0 in between: 100 wins down column 3.
    for (let k = 0; k < 3; k++) {
        await press(m, '100', 'm3');
        await press(m, '200', 'm0');
    }
    r = await press(m, '100', 'm3');
    assert.equal(m.status, 'over');
    assert.equal(m.outcome.reason, 'line');
    assert.equal(m.players[m.outcome.winner].id, '100');
    assert.match(r.update.embeds[0].toJSON().description, /🏆/);
    assert.deepEqual(allButtons(r.update).map((b) => b.label), ['Rematch']);
    assert.equal(BG.activeMatchOf('1', '100'), null, 'seats are free once it ends');

    await new Promise((resolve) => setImmediate(resolve));
    const writes = db.calls.filter((c) => /INSERT INTO board_game_stats/.test(c.sql));
    assert.equal(writes.length, 2);
    assert.ok(writes.some((c) => /\(guild_id, user_id, game, wins,/.test(c.sql) && c.params[1] === '100'));
    assert.ok(writes.some((c) => /\(guild_id, user_id, game, losses,/.test(c.sql) && c.params[1] === '200'));
    BG._reset();
    BG._setDb(null);
});

test('against the bot: the bot answers in the same press; giving up records a loss to the bot', async () => {
    BG._reset();
    const db = fakeDb();
    BG._setDb(db);
    const m = BG.createMatch({
        game: 'tictactoe', guildId: '1', channelId: '2', challengerId: '100', otherId: '999', vsBot: true,
        level: 'hard', settings: { ...BG.DEFAULTS },
    });
    await press(m, '100', 'm4');
    assert.equal(m.board.filter(Boolean).length, 2, 'my move and the bot\'s');
    assert.equal(m.turn, 0);
    await press(m, '100', 'quit');
    assert.equal(m.outcome.reason, 'quit');
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(db.calls.some((c) => /bot_losses/.test(c.sql)));
    BG._reset();
    BG._setDb(null);
});

test('solo memory: clearing the board records the turns taken', async () => {
    BG._reset();
    const db = fakeDb();
    BG._setDb(db);
    const m = BG.createMatch({ game: 'memory', guildId: '1', channelId: '2', challengerId: '100', solo: true, settings: { ...BG.DEFAULTS } });
    const bySymbol = new Map();
    m.board.cards.forEach((s, i) => bySymbol.set(s, [...(bySymbol.get(s) || []), i]));
    for (const [a, b] of bySymbol.values()) {
        await press(m, '100', `m${a}`);
        await press(m, '100', `m${b}`);
    }
    assert.equal(m.outcome.reason, 'cleared');
    assert.equal(m.turns, 8);
    await new Promise((resolve) => setImmediate(resolve));
    const w = db.calls.find((c) => /solo_best_small/.test(c.sql));
    assert.ok(w, 'solo result written');
    assert.equal(w.params.at(-1), 8);
    BG._reset();
    BG._setDb(null);
});

test('a missed memory pair stays up, refuses flips, then turns back', () => {
    BG._reset();
    const m = BG.createMatch({ game: 'memory', guildId: '1', channelId: '2', challengerId: '100', solo: true, settings: { ...BG.DEFAULTS } });
    const a = 0;
    const b = m.board.cards.findIndex((s, i) => i !== a && s !== m.board.cards[a]);
    assert.equal(BG.memoryFlip(m, a), 'first');
    assert.equal(BG.memoryFlip(m, a), 'invalid', 'the same card twice');
    assert.equal(BG.memoryFlip(m, b), 'miss');
    assert.equal(BG.memoryFlip(m, 5), 'invalid', 'no flips while the miss is shown');
    BG.memoryHide(m);
    assert.equal(m.showing, false);
    assert.equal(BG.memoryFlip(m, a), 'first');
    BG._reset();
});

test('a stale button (finished, or the bot restarted) takes the buttons off and says why', async () => {
    BG._reset();
    const out = await press({ id: 'gone' }, '100', 'm1');
    assert.deepEqual(out.update, { components: [] });
    assert.match(out.replies[0].content, /no longer running/);
});

// ─── Settings and the command ──────────────────────────────────────────────

test('the dashboard spec matches the code: defaults, limits and the command gate', async () => {
    const spec = FEATURE_SPECS.boardgames;
    assert.ok(spec, 'boardgames spec');
    for (const [k, v] of Object.entries(BG.DEFAULTS)) {
        assert.equal(spec.fields.find((f) => f.key === k)?.default, v, `${k} default`);
    }
    for (const game of ['fourinarow', 'tictactoe', 'memory', 'gofish']) {
        assert.equal(featureForCommand('arcade', `arcade:${game}`)?.feature, 'boardgames', game);
        assert.equal(COMMAND_FEATURE_MAP[`arcade:${game}`], 'boardgames');
    }
    // A server with no saved row gets the defaults; stored strings are parsed and clamped.
    setFeatureDb({ execute: async () => [[{ config: JSON.stringify({ turn_timeout_seconds: '5000', allow_bot_games: 0 }) }]], query: async () => [[]] });
    const s = await BG.settingsFor('42');
    assert.equal(s.turn_timeout_seconds, 900);
    assert.equal(s.allow_bot_games, false);
    assert.equal(s.challenge_timeout_seconds, 60);
    setFeatureDb(null);
});

test('/arcade keeps room under the deploy size budget and carries the four games', () => {
    const json = arcade.data.toJSON();
    assert.ok(commandChars(json) <= 7500, `arcade is ${commandChars(json)} chars`);
    for (const game of ['fourinarow', 'tictactoe', 'memory', 'gofish']) {
        const group = json.options.find((o) => o.name === game);
        assert.ok(group, game);
        assert.deepEqual(group.options.map((o) => o.name), ['play', 'stats', 'leaderboard']);
    }
    assert.ok(json.description.length <= 100);
});
