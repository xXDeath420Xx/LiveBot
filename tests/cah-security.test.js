import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CAHGame, _putGameForTest, STATES, sanitizeSettings, findBlockedDecks, SETTING_LIMITS, REACTION_EMOJI } from '../core/cah-manager.js';
import { cahHandler, cleanPayload } from '../dashboard/socket/handlers/cah.js';
import { KNOWN_ERROR_CODES } from '../core/cah-text.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const GID = '245b7103-4483-4a8b-ae3b-50ce04149a0b';

function game(over = {}) {
    const g = new CAHGame({ id: GID, guildId: null, channelId: null, hostUserId: 'h', settings: {} });
    g._persist = async () => {};
    Object.assign(g, over);
    return g;
}

// ── 1. socket handlers ──────────────────────────────────────────────────────
test('cleanPayload: any payload shape comes out checked, never throws', () => {
    for (const bad of [null, undefined, 'x', 42, [], [1], { gameId: 5 }, { gameId: '../x' }]) {
        const p = cleanPayload(bad);
        assert.equal(p.gameId, null);
        assert.equal(p.picks, null);
    }
    const p = cleanPayload({ gameId: GID, submissionId: '2', emoji: '🔥', picks: [3, { id: -1, text: 'hi' }], password: 'x'.repeat(100) });
    assert.equal(p.gameId, GID);
    assert.equal(p.submissionId, 2);
    assert.deepEqual(p.picks, [3, { id: -1, text: 'hi' }]);
    assert.equal(p.password.length, 64);
    assert.equal(cleanPayload({ picks: [1, 2, 3, 4] }).picks, null, 'more than 3 picks');
    assert.equal(cleanPayload({ picks: [{ id: 'x' }] }).picks, null);
    assert.equal(cleanPayload({ submissionId: { a: 1 } }).submissionId, undefined);
});

test('every socket event survives a null, missing or junk payload', async () => {
    const handlers = new Map();
    const emitted = [];
    const socket = {
        user: { id: 'u1', username: 'U' },
        join() {}, leave() {},
        on(ev, fn) { handlers.set(ev, fn); },
        emit(ev, p) { emitted.push([ev, p]); },
    };
    const io = { to: () => ({ emit() {} }) };
    cahHandler(io, socket);
    assert.ok(handlers.size >= 12, `${handlers.size} events`);
    for (const [ev, fn] of handlers) {
        for (const payload of [null, undefined, 'junk', 7, [], { gameId: null }, { gameId: GID, picks: 'x', submissionId: {} }]) {
            if (ev === 'cah:joinGame' && payload?.gameId === GID) continue;   // would go to the DB to rehydrate
            await assert.doesNotReject(async () => fn(payload), `${ev} with ${JSON.stringify(payload)}`);
        }
    }
    assert.ok(emitted.every(([ev, p]) => ev !== 'cah:error' || typeof p.message === 'string'));
});

test('a game with a password is seen by its players and host only; one without by anybody with the link', () => {
    const g = game({ passwordHash: 'x' });
    g.players.set('p', { userId: 'p' });
    assert.deepEqual([null, undefined, 'stranger', 'p', 'h'].map((id) => g.visibleTo(id)), [false, false, false, true, true]);
    assert.equal(game().visibleTo(null), true);
});

test('the live room, the chat and the page of such a game ask for it', async () => {
    const g = game({ passwordHash: 'x' });
    _putGameForTest(g);
    try {
        const run = async (userId, event, payload) => {
            const handlers = new Map(); const seen = [];
            const socket = { user: userId ? { id: userId } : undefined, join: (r) => seen.push(`join ${r}`), leave() {}, on: (ev, fn) => handlers.set(ev, fn), emit: (ev) => seen.push(ev) };
            cahHandler({ to: () => ({ emit: (ev) => seen.push(`room ${ev}`) }) }, socket);
            seen.length = 0;
            await handlers.get(event)({ gameId: GID, ...payload });
            return seen;
        };
        for (const who of [null, 'stranger']) assert.deepEqual(await run(who, 'cah:joinGame'), ['cah:locked']);
        assert.deepEqual((await run('h', 'cah:joinGame')).slice(0, 2), [`join cah:game:${GID}`, 'cah:state']);
        assert.deepEqual(await run('stranger', 'cah:chat:send', { text: 'hi' }), []);
        assert.deepEqual(await run('h', 'cah:chat:send', { text: 'hi' }), ['room cah:chat']);
    } finally { _putGameForTest(g, true); }
});

test('a throw inside a handler is logged, not thrown out of the listener', async () => {
    const handlers = new Map();
    const socket = { user: { id: 'u1' }, join() {}, leave() {}, on(ev, fn) { handlers.set(ev, fn); }, emit() { throw new Error('emit broke'); } };
    cahHandler({ to: () => ({ emit() {} }) }, socket);
    await assert.doesNotReject(async () => handlers.get('cah:joinPlayer')({ gameId: GID }));
});

test('burnHand: the website button works, once a round, for 1 point, never negative', () => {
    const g = game();
    g.players.set('a', { userId: 'a', platform: 'web', points: 2, hand: [1, 2, 3], strikes: 0 });
    g.players.set('c', { userId: 'c', platform: 'web', points: 0, hand: [4], strikes: 0 });
    for (let i = 10; i < 30; i++) g.whiteCards.set(i, { id: i, text: `w${i}` });
    g.whiteDraw = Array.from({ length: 20 }, (_, i) => i + 10);
    g.state = STATES.SUBMITTING; g.czarUserId = 'c';
    const events = [];
    g.on('playerBurned', e => events.push(['burned', e.userId]));
    g.on('handDealt', e => events.push(['hand', e.userId, e.hand.length]));
    assert.deepEqual(g.burnHand('a'), { ok: true });
    const a = g.players.get('a');
    assert.equal(a.points, 1);
    assert.equal(a.hand.length, 3);
    assert.ok(!a.hand.some(id => [1, 2, 3].includes(id)), 'a fresh hand');
    assert.deepEqual(g.whiteDiscard, [1, 2, 3]);
    assert.deepEqual(events, [['burned', 'a'], ['hand', 'a', 3]]);
    assert.equal(g.burnHand('a').reason, 'already_burned');
    assert.equal(g.burnHand('c').reason, 'czar_cannot_submit');
    g.players.set('b', { userId: 'b', platform: 'web', points: 0, hand: [5], strikes: 0 });
    assert.equal(g.burnHand('b').reason, 'not_enough_points');
    assert.equal(g.burnHand('nobody').reason, 'not_in_game');
    g.state = STATES.JUDGING;
    assert.equal(g.burnHand('b').reason, 'not_submitting');
    g.settings.aceRuleEnabled = false;
    assert.equal(g.burnHand('b').reason, 'burn_disabled');
});

test('addReaction: tallies per answer, toggles, only offered emoji, only while judging', () => {
    const g = game();
    assert.equal(g.addReaction('a', 0, '🔥').reason, 'not_judging');
    g.state = STATES.JUDGING;
    g._judgingOrder = [{ submissionId: 0, userId: 'x', cards: [] }, { submissionId: 1, userId: 'y', cards: [] }];
    let last = null;
    g.on('reactionUpdated', e => { last = e.tallies; });
    assert.equal(g.addReaction('a', 0, '🔥').ok, true);
    assert.equal(g.addReaction('b', 0, '🔥').ok, true);
    assert.equal(g.addReaction('b', 1, '😂').ok, true);
    assert.deepEqual(last, { 0: { '🔥': 2 }, 1: { '😂': 1 } });
    g.addReaction('a', 0, '🔥');                     // same emoji again: taken back
    assert.deepEqual(last, { 0: { '🔥': 1 }, 1: { '😂': 1 } });
    g.addReaction('b', 0, '👍');                     // another emoji replaces
    assert.deepEqual(last, { 0: { '👍': 1 }, 1: { '😂': 1 } });
    assert.equal(g.addReaction('a', 0, '<script>').reason, 'bad_reaction');
    assert.equal(g.addReaction('a', 9, '🔥').reason, 'bad_submission');
    // the website offers exactly these
    const ejs = read('dashboard/views/cah-game.ejs');
    assert.deepEqual(JSON.parse(ejs.match(/const REACTIONS = (\[[^\]]+\])/)[1].replace(/'/g, '"')), [...REACTION_EMOJI]);
});

// ── 4. settings ─────────────────────────────────────────────────────────────
test('sanitizeSettings clamps numbers to what the UI offers and checks choices', () => {
    const s = sanitizeSettings({
        blankCardCount: 1e9, pointsToWin: -5, maxRounds: '9999', timeoutSeconds: 1, randoCount: 50,
        czarRotation: 'evil', timeoutPolicy: 'x', visibility: 'everyone', handSize: 100000,
        nsfw: 'true', joinPassword: 'p'.repeat(500), deckIds: [1, '2', 2, -3, 'x', 4.5],
    });
    assert.equal(s.blankCardCount, SETTING_LIMITS.blankCardCount[1]);
    assert.equal(s.pointsToWin, 3);
    assert.equal(s.maxRounds, 50);
    assert.equal(s.timeoutSeconds, 30);
    assert.equal(s.randoCount, 3);
    assert.equal(s.handSize, 10);
    assert.equal(s.czarRotation, 'rotate');
    assert.equal(s.timeoutPolicy, 'skip');
    assert.equal(s.visibility, 'guild_only');
    assert.equal(s.nsfw, false, 'only a real true opts in');
    assert.equal(s.joinPassword.length, 64);
    assert.deepEqual(s.deckIds, [1, 2]);
    // legitimate values pass through unchanged
    const ok = sanitizeSettings({ pointsToWin: 7, maxRounds: 20, blankCardCount: 5, timeoutSeconds: 90, randoCount: 1, czarRotation: 'previous_winner', timeoutPolicy: 'strike_kick', visibility: 'public', nsfw: true, timeoutEnabled: false });
    assert.equal(ok.czarRotation, 'previous_winner');
    assert.equal(ok.timeoutPolicy, 'strike_kick');
    assert.equal(ok.visibility, 'public');
    assert.equal(ok.blankCardCount, 5);
    assert.equal(ok.nsfw, true);
    assert.equal(ok.timeoutEnabled, false);
    // the UI ranges match
    const lobby = read('dashboard/views/cah-lobby.ejs');
    for (const [name, key] of [['points', 'pointsToWin'], ['maxRounds', 'maxRounds'], ['timeoutSeconds', 'timeoutSeconds'], ['blankCardCount', 'blankCardCount'], ['randoCount', 'randoCount']]) {
        const m = lobby.match(new RegExp(`name="${name}"[^>]*min="(\\d+)" max="(\\d+)"`));
        assert.deepEqual([Number(m[1]), Number(m[2])], SETTING_LIMITS[key], name);
    }
    assert.match(read('core/cah-manager.js'), /settings = sanitizeSettings\(settings\);/);
});

// ── 5. private decks ────────────────────────────────────────────────────────
test('findBlockedDecks: someone else\'s private deck is blocked unless added with its share code', async () => {
    const seen = [];
    const exec = async (sql, params) => { seen.push([sql, params]); return [[{ id: 7, name: 'Secret' }, { id: 9, name: 'Shared' }]]; };
    const blocked = await findBlockedDecks([1, 7, 9], 'host', [9], exec);
    assert.deepEqual(blocked, [{ id: 7, name: 'Secret' }]);
    assert.match(seen[0][0], /source = 'custom' AND is_public = 0 AND \(owner_user_id IS NULL OR owner_user_id <> \?\)/);
    assert.deepEqual(seen[0][1], [1, 7, 9, 'host']);
    assert.deepEqual(await findBlockedDecks([], 'host', [], exec), []);
    assert.match(read('core/cah-manager.js'), /findBlockedDecks\(settings\.deckIds, hostUserId, sharedDeckIds\)/);
    // /cah decks select runs in the bot process now (core/cah-actions.js 'decks', H-842)
    assert.match(read('core/cah-actions.js'), /findBlockedDecks\(ids, userId\)/);
    assert.match(read('commands/fun/cah.js'), /cahAction\('decks'/);
    assert.match(read('dashboard/routes/cah.js'), /findByShareCode\(code\)[\s\S]*sharedDeckIds/);
    assert.ok(KNOWN_ERROR_CODES.includes('deck_not_allowed'));
});

// ── 2. deck refresh ─────────────────────────────────────────────────────────
test('deck refresh only touches CAST decks and never lowers NSFW', () => {
    const src = read('core/cah-deck-importer.js');
    assert.doesNotMatch(src, /WHERE cast_id = \?/, 'every cast_id lookup is scoped by source');
    assert.equal((src.match(/SELECT id FROM cah_decks WHERE source = 'cast' AND cast_id = \?/g) || []).length, 2);
    assert.doesNotMatch(src, /nsfw=\?/, 'no refresh sets nsfw outright');
    assert.equal((src.match(/nsfw=GREATEST\(nsfw, \?\)/g) || []).length, 3);
});

// ── 3. admin-only deck jobs ─────────────────────────────────────────────────
test('discover_all and bulk_import are super-admin only', () => {
    const src = read('dashboard/routes/cah.js');
    for (const route of ['discover_all', 'bulk_import', 'rebuild_mega', 'seed_420']) {
        const body = src.split(`'/cah/decks/${route}'`)[1].split('router.')[0];
        assert.match(body, /if \(!isSuperAdmin\(req\.user\.id\)\)/, route);
    }
});
