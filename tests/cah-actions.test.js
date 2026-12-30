import { test } from 'node:test';
import { inServers } from './fixtures/in-servers.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runCahAction, cahAction, ownsCahGames, CAH_ACTIONS, discordClientFor, cleanDeckIds, reattachDiscord, installDiscordReattach } from '../core/cah-actions.js';
import { attachDiscordAdapter } from '../core/cah-discord-adapter.js';
import { sanitizeSettings } from '../core/cah-manager.js';
import { EventEmitter } from 'node:events';
import { rpcHandlers } from '../core/bot-bridge/server.js';

const GAME = '245b7103-4483-4a8b-ae3b-50ce04149a0b';

/** A stand-in CAHGame with just what the actions touch. */
function fakeGame(over = {}) {
    const g = {
        id: GAME, state: 'LOBBY', hostUserId: 'host', czarUserId: null, passwordHash: null, round: 0,
        players: new Map([['host', { userId: 'host', hand: [1, 2] }]]),
        submissions: new Map(), currentBlack: null, calls: [],
        addPlayer(p) { g.calls.push(['addPlayer', p]); g.players.set(p.userId, { userId: p.userId, hand: [] }); return { ok: true }; },
        async removePlayer(id) { g.calls.push(['removePlayer', id]); return g.players.delete(id) ? { ok: true } : { ok: false, reason: 'not_in_game' }; },
        async startGame() { g.calls.push(['startGame']); return { ok: false, reason: 'need_3_players', neededMore: 1, current: 2, randos: 0 }; },
        async pickWinner(u, s) { g.calls.push(['pickWinner', u, s]); return { ok: true }; },
        submitCards(u, picks) { g.calls.push(['submitCards', u, picks]); return { ok: true }; },
        _handPayload(p) { return p.hand.map(id => ({ id, text: `card ${id}`, isBlank: id < 0 })); },
        _playerSummaries() { return [...g.players.values()].map(p => ({ userId: p.userId, hasSubmitted: g.submissions.has(p.userId) })); },
        _expectedSubmitters() { return Math.max(0, g.players.size - 1); },
        setMainMessage(id) { g.calls.push(['setMainMessage', id]); g._mainMessageId = id; },
        setDiscordBot(b) { g._discordBot = b; },
        async setDecks(ids) { g.calls.push(['setDecks', ids]); g.settings.deckIds = ids; },
        ...over,
    };
    return g;
}
const CHANNEL = '111111111111111111';
const depsFor = (game, rehydrated = null) => ({
    getGame: (id) => (game && id === GAME ? game : undefined),
    getGameByChannel: (ch) => (game && ch === CHANNEL ? game : null),
    rehydrateOneGame: async (id) => (id === GAME ? rehydrated : null),
    activeGameIdForChannel: async (ch) => (ch === CHANNEL && rehydrated ? GAME : null),
});

test('a worker without the game relays the click to the bot process over the bot bridge', async () => {
    const calls = [];
    const botManager = { remoteRpc: async (method, args, key) => { calls.push([method, args, key]); return { ok: true, result: { ok: true, playerCount: 2 } }; } };
    const r = await cahAction('join', { gameId: GAME, userId: 'u1', displayName: 'Ale' }, { botManager, owner: false, deps: depsFor(null) });
    assert.deepEqual(r, { ok: true, playerCount: 2 });
    assert.deepEqual(calls, [['cah.action', [{ action: 'join', params: { gameId: GAME, userId: 'u1', displayName: 'Ale' } }], 'default']]);
});

test('a worker that holds the game (made with /cah start there) runs it locally, no relay', async () => {
    const game = fakeGame();
    const botManager = { remoteRpc: async () => { throw new Error('must not relay'); } };
    const r = await cahAction('join', { gameId: GAME, userId: 'u1', displayName: 'Ale' }, { botManager, owner: false, deps: depsFor(game) });
    assert.equal(r.ok, true);
    assert.equal(game.players.has('u1'), true);
});

test('bot process unreachable: a clear answer, never a throw', async () => {
    const botManager = { remoteRpc: async () => { throw new Error('ECONNREFUSED'); } };
    assert.deepEqual(await cahAction('hand', { gameId: GAME, userId: 'u1' }, { botManager, owner: false, deps: depsFor(null) }), { ok: false, reason: 'unreachable' });
    assert.deepEqual(await cahAction('hand', { gameId: GAME, userId: 'u1' }, { botManager: {}, owner: false, deps: depsFor(null) }), { ok: false, reason: 'unreachable' });
});

test('the owner process loads a game from the DB when it is not in memory; a worker never does', async () => {
    const game = fakeGame();
    const r = await cahAction('status', { gameId: GAME }, { owner: true, deps: depsFor(null, game) });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'LOBBY');
    const r2 = await runCahAction('status', { gameId: GAME }, { rehydrate: false, deps: depsFor(null, game) });
    assert.deepEqual(r2, { ok: false, reason: 'no_such_game' });
});

test('end to end: worker -> bridge rpc cah.action -> the game in the bot process', async () => {
    const game = fakeGame({ state: 'SUBMITTING', czarUserId: 'host', currentBlack: { text: 'Why ____?', pick: 1 } });
    game.players.set('u1', { userId: 'u1', hand: [5, -1] });
    // the bot process side: the real rpc handler, with the in-memory game found through cah-manager
    const handlers = rpcHandlers({ getClient: () => null, getClientForGuild: () => null, getDefaultClient: () => null });
    assert.equal(typeof handlers['cah.action'], 'function');
    // no game with that id in this test process's cah-manager: the handler answers, it does not throw
    // (worker role here so the handler does not go to the DB to rehydrate)
    const prevRole = process.env.CF_PROCESS_ROLE;
    process.env.CF_PROCESS_ROLE = 'worker';
    let miss;
    try { miss = await handlers['cah.action']({ action: 'hand', params: { gameId: '00000000-0000-0000-0000-000000000000', userId: 'u1' } }); }
    finally { if (prevRole === undefined) delete process.env.CF_PROCESS_ROLE; else process.env.CF_PROCESS_ROLE = prevRole; }
    assert.equal(miss.ok, true);
    assert.equal(miss.result.ok, false);
    // the worker side renders what the owner answered
    const botManager = { remoteRpc: async (m, [{ action, params }]) => ({ ok: true, result: await runCahAction(action, params, { deps: depsFor(game) }) }) };
    const hand = await cahAction('hand', { gameId: GAME, userId: 'u1' }, { botManager, owner: false, deps: depsFor(null) });
    assert.deepEqual(hand, { ok: true, hand: [{ id: 5, text: 'card 5', isBlank: false }, { id: -1, text: 'card -1', isBlank: true }], blackCard: { text: 'Why ____?', pick: 1 } });
    const czar = await cahAction('hand', { gameId: GAME, userId: 'host' }, { botManager, owner: false, deps: depsFor(null) });
    assert.deepEqual(czar, { ok: false, reason: 'czar_cannot_submit' });
});

test('join: password lobby asks for the password; wrong state and doubles are refused', async () => {
    const game = fakeGame({ passwordHash: 'x' });
    assert.deepEqual(await runCahAction('join', { gameId: GAME, userId: 'u1' }, { deps: depsFor(game) }), { ok: false, needsPassword: true, gameId: GAME });
    await runCahAction('join', { gameId: GAME, userId: 'u1', password: 'pw' }, { deps: depsFor(game) });
    assert.equal(game.calls.at(-1)[1].password, 'pw');
    assert.equal((await runCahAction('join', { gameId: GAME, userId: 'host' }, { deps: depsFor(game) })).reason, 'already_joined');
    game.state = 'SUBMITTING';
    assert.equal((await runCahAction('join', { gameId: GAME, userId: 'u2' }, { deps: depsFor(game) })).reason, 'game_in_progress');
});

test('start: only the host or a server admin; failure fields come back for the text', async () => {
    const game = fakeGame();
    assert.deepEqual(await runCahAction('start', { gameId: GAME, userId: 'u9' }, { deps: depsFor(game) }), { ok: false, reason: 'not_host' });
    const r = await runCahAction('start', { gameId: GAME, userId: 'u9', isAdmin: true }, { deps: depsFor(game) });
    assert.equal(r.reason, 'need_3_players');
    assert.equal(r.neededMore, 1);
});

test('judge: only the czar, bad ids refused, engine throws become round_error', async () => {
    const game = fakeGame({ state: 'JUDGING', czarUserId: 'host' });
    assert.equal((await runCahAction('judge', { gameId: GAME, userId: 'u1', submissionId: 0 }, { deps: depsFor(game) })).reason, 'not_czar');
    assert.equal((await runCahAction('judge', { gameId: GAME, userId: 'host', submissionId: 'x' }, { deps: depsFor(game) })).reason, 'bad_submission');
    assert.equal((await runCahAction('judge', { gameId: GAME, userId: 'host', submissionId: '1' }, { deps: depsFor(game) })).ok, true);
    assert.deepEqual(game.calls.at(-1), ['pickWinner', 'host', 1]);
    game.pickWinner = async () => { throw new Error('boom'); };
    assert.deepEqual(await runCahAction('judge', { gameId: GAME, userId: 'host', submissionId: 1 }, { deps: depsFor(game) }), { ok: false, reason: 'round_error' });
});

test('submit, leave and unknown actions', async () => {
    const game = fakeGame();
    await runCahAction('submit', { gameId: GAME, userId: 'host', picks: [{ id: -1, text: 'hi' }] }, { deps: depsFor(game) });
    assert.deepEqual(game.calls.at(-1), ['submitCards', 'host', [{ id: -1, text: 'hi' }]]);
    assert.equal((await runCahAction('leave', { gameId: GAME, userId: 'nobody' }, { deps: depsFor(game) })).reason, 'not_in_game');
    assert.equal((await runCahAction('leave', { gameId: GAME, userId: 'host' }, { deps: depsFor(game) })).ok, true);
    assert.equal((await runCahAction('drop_table', { gameId: GAME }, { deps: depsFor(game) })).ok, false);
    assert.equal((await runCahAction('status', { gameId: 42 }, { deps: depsFor(game) })).ok, false);
    assert.deepEqual([...CAH_ACTIONS].sort(), ['config', 'create', 'decks', 'end', 'hand', 'join', 'judge', 'leave', 'set_message', 'start', 'status', 'submit']);
});

test('only the bot process owns games (and rehydrates / runs the cleanup)', () => {
    assert.equal(ownsCahGames({ CF_PROCESS_ROLE: 'worker' }), false);
    assert.equal(ownsCahGames({}), true);
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.match(index, /if \(processRole\(\) === 'bot'\) \{\s*const \{ rehydrateActiveGames \}/);
});

test('no CAH interaction handler looks the game up in its own process memory any more', () => {
    for (const f of ['interactions/buttons/cah_buttons.js', 'interactions/select-menus/cah_pick.js', 'interactions/modals/cah_blank.js', 'interactions/modals/cah_pwjoin.js']) {
        const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
        assert.doesNotMatch(src, /getGame\(/, f);
        assert.doesNotMatch(src, /\$\{r\.reason\}|\$\{result\.reason\}/, `${f} shows a raw code`);
    }
});

// ─── H-842: the /cah command itself runs in the bot process too ────────────────

const GUILD = '222222222222222222';

test('/cah start on a custom bot\'s worker: the lobby is made in the bot process, never in the worker', async () => {
    const calls = [];
    const botManager = { remoteRpc: async (method, args, key) => { calls.push([method, args, key]); return { ok: true, result: { ok: true, gameId: GAME, settings: { pointsToWin: 7 } } }; } };
    let madeHere = 0;
    const deps = { ...depsFor(null), createGame: async () => { madeHere++; return { ok: false }; } };
    const params = { guildId: GUILD, channelId: CHANNEL, userId: 'host', displayName: 'Host', settings: { nsfw: false }, botId: 'bot42', isDefaultBot: false };
    const r = await cahAction('create', params, { botManager, owner: false, deps, client: { fake: true } });
    assert.deepEqual(r, { ok: true, gameId: GAME, settings: { pointsToWin: 7 } });
    assert.equal(madeHere, 0);
    assert.deepEqual(calls, [['cah.action', [{ action: 'create', params }], 'default']]);
});

test('create in a worker that still holds an old game in that channel is relayed anyway (one owner for new games)', async () => {
    const old = fakeGame();
    const calls = [];
    const botManager = { remoteRpc: async (m, a) => { calls.push(a[0].action); return { ok: true, result: { ok: false, reason: 'channel_has_game' } }; } };
    const r = await cahAction('create', { channelId: CHANNEL, userId: 'host' }, { botManager, owner: false, deps: depsFor(old) });
    assert.equal(r.reason, 'channel_has_game');
    assert.deepEqual(calls, ['create']);
});

test('create in the bot process: game made, host seated, messages posted as the bot the command came in on', async () => {
    const game = fakeGame({ players: new Map() });
    const made = [], attached = [];
    const customRest = { id: 'rest-client-of-bot42' };
    const deps = {
        createGame: async (o) => { made.push(o); return { ok: true, game: Object.assign(game, { settings: sanitizeSettings({ pointsToWin: 5, maxRounds: 9, nsfw: false, deckIds: [7] }) }) }; },
        attachDiscordAdapter: (g, c) => attached.push([g.id, c]),
        discordClientFor: (p) => (p.botId === 'bot42' ? customRest : null),
    };
    const r = await runCahAction('create', { guildId: GUILD, channelId: CHANNEL, userId: 'host', displayName: 'Host', settings: { nsfw: false }, botId: 'bot42' }, { deps });
    assert.equal(r.ok, true);
    assert.equal(r.gameId, GAME);
    assert.equal(r.settings.pointsToWin, 5);
    assert.deepEqual(r.settings.deckIds, [7]);
    assert.deepEqual(made, [{ guildId: GUILD, channelId: CHANNEL, hostUserId: 'host', settings: { nsfw: false } }]);
    assert.equal(game.players.has('host'), true);
    assert.deepEqual(attached, [[GAME, customRest]]);
    // which bot posts is saved with the game, so a restart posts as the same bot (H-852)
    assert.deepEqual(game._discordBot, { botId: 'bot42', isDefaultBot: false });
    // the result crosses the bridge as JSON
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
    // when the command ran in this process, its own client posts
    const own = { id: 'main-bot' };
    await runCahAction('create', { channelId: CHANNEL, userId: 'host' }, { deps, client: own });
    assert.equal(attached.at(-1)[1], own);
});

test('create failures come back with the fields the reply text needs', async () => {
    const deps = { createGame: async () => ({ ok: false, reason: 'nsfw_deck_requires_opt_in', nsfwDeckNames: ['Spicy'] }) };
    const r = await runCahAction('create', { channelId: CHANNEL, userId: 'host' }, { deps });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'nsfw_deck_requires_opt_in');
    assert.deepEqual(r.nsfwDeckNames, ['Spicy']);
    assert.equal((await runCahAction('create', { channelId: 'nope', userId: 'host' }, { deps })).ok, false);
});

test('discordClientFor: the custom bot\'s own client, the main bot for the main bot, else the server\'s bot', () => {
    const bm = {
        getClient: (id) => (id === 'bot42' ? 'bot42-rest' : undefined),
        getDefaultClient: () => 'main',
        getClientForGuild: (g) => (g === GUILD ? 'guild-bot' : null),
    };
    assert.equal(discordClientFor({ guildId: GUILD, botId: 'bot42' }, bm), 'bot42-rest');
    assert.equal(discordClientFor({ guildId: GUILD, isDefaultBot: true }, bm), 'main');
    assert.equal(discordClientFor({ guildId: GUILD, botId: 'gone' }, bm), 'guild-bot');
    assert.equal(discordClientFor({ botId: 'gone' }, bm), null);
    assert.equal(discordClientFor({ guildId: GUILD }, null), null);
});

test('set_message: the host links the lobby message; anyone else or a bad id is refused', async () => {
    const game = fakeGame();
    assert.equal((await runCahAction('set_message', { gameId: GAME, userId: 'u9', messageId: '333333333333333333' }, { deps: depsFor(game) })).reason, 'not_host');
    assert.equal((await runCahAction('set_message', { gameId: GAME, userId: 'host', messageId: 'x' }, { deps: depsFor(game) })).ok, false);
    assert.equal(game._mainMessageId, undefined);
    assert.equal((await runCahAction('set_message', { gameId: GAME, userId: 'host', messageId: '333333333333333333' }, { deps: depsFor(game) })).ok, true);
    assert.equal(game._mainMessageId, '333333333333333333');
    // linked through the game's own setter, which saves it with the game (H-852)
    assert.deepEqual(game.calls.filter(c => c[0] === 'setMainMessage'), [['setMainMessage', '333333333333333333']]);
});

// ─── H-852: after a restart the game keeps editing the same Discord message, as the same bot ────────────────

test('reattachDiscord: a reloaded game gets its adapter back, posting as its saved bot, resolved when it posts', () => {
    const attached = [];
    const asked = [];
    const deps = {
        getAdapterState: () => undefined,
        attachDiscordAdapter: (g, c) => attached.push([g.id, c]),
        discordClientFor: (p) => { asked.push(p); return 'bot42-rest'; },
    };
    const game = fakeGame({ guildId: GUILD, channelId: CHANNEL, _discordBot: { botId: 'bot42', isDefaultBot: false }, _mainMessageId: '444444444444444444' });
    assert.equal(reattachDiscord(game, deps), true);
    assert.equal(attached.length, 1);
    assert.equal(typeof attached[0][1], 'function', 'the client is looked up when a message goes out');
    assert.deepEqual(asked, []);
    assert.equal(attached[0][1](), 'bot42-rest');
    assert.deepEqual(asked, [{ guildId: GUILD, botId: 'bot42', isDefaultBot: false }]);
    // a game saved before this fix (no bot saved): the server's bot
    reattachDiscord(fakeGame({ guildId: GUILD, channelId: CHANNEL }), deps);
    attached.at(-1)[1]();
    assert.deepEqual(asked.at(-1), { guildId: GUILD, botId: undefined, isDefaultBot: undefined });
    // website-only games (no Discord channel) and games already attached are left alone
    assert.equal(reattachDiscord(fakeGame({ guildId: null, channelId: null }), deps), false);
    assert.equal(reattachDiscord(fakeGame({ guildId: GUILD, channelId: CHANNEL }), { ...deps, getAdapterState: () => ({}) }), false);
    assert.equal(attached.length, 2);
});

test('installDiscordReattach: hooked once to the rehydrate event, a throw never breaks the reload', () => {
    const events = new EventEmitter();
    const attached = [];
    const deps = { getAdapterState: () => undefined, attachDiscordAdapter: (g) => attached.push(g.id), discordClientFor: () => null };
    // the real module installs at most once per process (index.js may run per bot)
    const first = installDiscordReattach(events, deps);
    const second = installDiscordReattach(events, deps);
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(events.listenerCount('gameRehydrated'), 1);
    events.emit('gameRehydrated', fakeGame({ guildId: GUILD, channelId: CHANNEL }));
    assert.deepEqual(attached, [GAME]);
    assert.doesNotThrow(() => events.emit('gameRehydrated', null));
    // and index.js installs it in the bot process before the games are reloaded
    const idx = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.ok(idx.indexOf('installDiscordReattach();') > 0);
    assert.ok(idx.indexOf('installDiscordReattach();') < idx.indexOf('await rehydrateActiveGames(client);'));
});

test('a reloaded game\'s adapter edits the saved message; if it was deleted it posts a new one and saves that', async () => {
    const game = Object.assign(new EventEmitter(), fakeGame(), { channelId: CHANNEL, _mainMessageId: '444444444444444444' });
    game.setMainMessage = function (id) { this.calls.push(['setMainMessage', id]); this._mainMessageId = id; };
    const sent = [];
    const channel = {
        messages: { fetch: async () => { throw new Error('Unknown Message'); } },
        send: async (p) => { sent.push(p); return { id: '555555555555555555' }; },
    };
    let client = null;                                  // the bot is not connected yet when the game is reloaded
    attachDiscordAdapter(game, () => client);
    client = inServers({ user: { id: 'bot' }, channels: { fetch: async () => channel } });
    game.emit('playerJoined', {});
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(sent.length, 1);
    assert.equal(game._mainMessageId, '555555555555555555');
    assert.deepEqual(game.calls.filter(c => c[0] === 'setMainMessage'), [['setMainMessage', '555555555555555555']]);
    // a channel that refuses the new post too: logged, no throw, the old link is kept
    const quiet = Object.assign(new EventEmitter(), fakeGame(), { channelId: CHANNEL, _mainMessageId: '444444444444444444' });
    attachDiscordAdapter(quiet, inServers({ channels: { fetch: async () => ({ messages: { fetch: async () => { throw new Error('gone'); } }, send: async () => { throw new Error('Missing Permissions'); } }) } }));
    quiet.emit('playerJoined', {});
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(quiet._mainMessageId, '444444444444444444');
});

test('the adapter edits the lobby message linked after it was attached (/cah start replies after the game exists)', async () => {
    const game = Object.assign(new EventEmitter(), fakeGame(), { channelId: CHANNEL });
    const fetched = [];
    const channel = { messages: { fetch: async (id) => { fetched.push(id); return { edit: async (p) => p }; } }, send: async () => ({ id: 'new' }) };
    attachDiscordAdapter(game, inServers({ user: { id: 'bot' }, channels: { fetch: async () => channel } }));
    game._mainMessageId = '444444444444444444';      // what set_message does
    game.emit('playerJoined', {});
    await new Promise(r => setImmediate(r));
    assert.deepEqual(fetched, ['444444444444444444']);
});

test('/cah join, leave and end find the game by channel; the bot process loads it from the DB if needed', async () => {
    const game = fakeGame();
    const j = await runCahAction('join', { channelId: CHANNEL, userId: 'u1', displayName: 'Ale' }, { deps: depsFor(game) });
    assert.equal(j.ok, true);
    assert.equal(j.playerCount, 2);
    assert.equal((await runCahAction('leave', { channelId: CHANNEL, userId: 'u1' }, { deps: depsFor(game) })).ok, true);
    assert.equal((await runCahAction('join', { channelId: '999999999999999999', userId: 'u1' }, { deps: depsFor(game) })).reason, 'no_such_game');
    // owner process, nothing in memory: found through active_channel_id and rehydrated
    const loaded = fakeGame();
    const r = await runCahAction('status', { channelId: CHANNEL }, { rehydrate: true, deps: depsFor(null, loaded) });
    assert.equal(r.ok, true);
    // a password lobby tells the caller which game to ask the password for
    const locked = fakeGame({ passwordHash: 'x' });
    assert.deepEqual(await runCahAction('join', { channelId: CHANNEL, userId: 'u2' }, { deps: depsFor(locked) }), { ok: false, needsPassword: true, gameId: GAME });
});

test('end: host or server admin only', async () => {
    let ended = null;
    const game = fakeGame({ endGame(reason) { ended = reason; return { ok: true, cancelled: true }; } });
    assert.equal((await runCahAction('end', { channelId: CHANNEL, userId: 'u9' }, { deps: depsFor(game) })).reason, 'not_host');
    assert.equal(ended, null);
    assert.deepEqual(await runCahAction('end', { channelId: CHANNEL, userId: 'u9', isAdmin: true }, { deps: depsFor(game) }), { ok: true, cancelled: true });
    assert.equal(ended, 'ended_by_host');
});

test('decks: host only, lobby only, private and (without the NSFW option) NSFW decks refused', async () => {
    const game = fakeGame({ settings: { nsfw: false, deckIds: [1] } });
    const deps = {
        ...depsFor(game),
        findBlockedDecks: async (ids) => ids.filter(i => i === 66).map(id => ({ id, name: 'Secret' })),
        findNsfwDecks: async (ids) => ids.filter(i => i === 5302).map(id => ({ id, name: 'Mega' })),
    };
    assert.equal((await runCahAction('decks', { channelId: CHANNEL, userId: 'u9', deckIds: [3] }, { deps })).reason, 'not_host');
    assert.equal((await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: [] }, { deps })).reason, 'no_deck_ids');
    assert.deepEqual((await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: [66] }, { deps })).deckNames, ['Secret']);
    const n = await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: [3, 5302] }, { deps });
    assert.equal(n.reason, 'nsfw_deck_requires_opt_in');
    assert.deepEqual(n.nsfwDeckNames, ['Mega']);
    assert.deepEqual(game.settings.deckIds, [1]);
    assert.deepEqual(await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: '3, 4,3,x' }, { deps }), { ok: true, deckIds: [3, 4] });
    assert.deepEqual(game.settings.deckIds, [3, 4]);
    // through the game's setter, which saves the pick with the game (H-853); refused picks never reach it
    assert.deepEqual(game.calls.filter(c => c[0] === 'setDecks'), [['setDecks', [3, 4]]]);
    game.settings.nsfw = true;
    assert.equal((await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: [5302] }, { deps })).ok, true);
    game.state = 'SUBMITTING';
    assert.equal((await runCahAction('decks', { channelId: CHANNEL, userId: 'host', deckIds: [3] }, { deps })).reason, 'not_in_lobby');
});

test('cleanDeckIds: positive whole numbers, no repeats, at most 200', () => {
    assert.deepEqual(cleanDeckIds('1, 2,2, x, -3, 0, 4.5'), [1, 2, 4]);
    assert.deepEqual(cleanDeckIds([5, '6', 5]), [5, 6]);
    assert.equal(cleanDeckIds(Array.from({ length: 300 }, (_, i) => i + 1)).length, 200);
});

test('config: saved where the games are made, admins only', async () => {
    const saved = [];
    const deps = { updateGuildConfig: async (g, p) => { saved.push([g, p]); return { ok: true }; } };
    assert.equal((await runCahAction('config', { guildId: GUILD, patch: { nsfw_allowed: 1 } }, { deps })).reason, 'not_host');
    assert.equal((await runCahAction('config', { guildId: GUILD, isAdmin: true, patch: { nsfw_allowed: 1 } }, { deps })).ok, true);
    assert.deepEqual(saved, [[GUILD, { nsfw_allowed: 1 }]]);
});

test('the /cah command makes and changes games only through cah-actions (H-842)', () => {
    const src = readFileSync(new URL('../commands/fun/cah.js', import.meta.url), 'utf8');
    for (const direct of [/\bcreateGame\(/, /getGameByChannel\(/, /attachDiscordAdapter\(/, /updateGuildConfig\(/, /\.addPlayer\(/, /\.removePlayer\(/, /\.endGame\(/, /settings\.deckIds\s*=/]) {
        assert.doesNotMatch(src, direct, `commands/fun/cah.js still calls ${direct}`);
    }
    for (const action of ['create', 'set_message', 'join', 'leave', 'end', 'decks', 'config']) {
        assert.match(src, new RegExp(`cahAction\\('${action}'`), `/cah does not route ${action}`);
    }
    // and nobody picks "the newest built-in deck" any more: createGame picks the default (H-843)
    assert.doesNotMatch(src, /source: 'builtin', limit: 1/);
    assert.doesNotMatch(readFileSync(new URL('../dashboard/routes/cah.js', import.meta.url), 'utf8'), /source: 'builtin', limit: 1/);
});
