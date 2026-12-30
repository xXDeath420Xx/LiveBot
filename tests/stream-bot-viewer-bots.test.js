/*
 * Bots are nowhere among the viewers: one answer to "is this a bot" (core/stream-bot/viewers/bots.js) for the extension panel, the
 * leaderboard overlay, !top and !points, the Viewers page, own currencies, the season pass, top supporters, end credits and chat
 * giveaways, and no new points for them. What they have stays in the database.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TWITCH_BOT_USERNAME = 'ourownbot';
const { botSet, createViewerBots } = await import('../core/stream-bot/viewers/bots.js');
const { createViewerStore } = await import('../core/stream-bot/viewers/store.js');
const { createViewerService } = await import('../core/stream-bot/viewers/service.js');
const { createBoardReader } = await import('../core/stream-bot/ext-board/index.js');
const { createLeaderboardData } = await import('../core/stream-bot/wave4b/leaderboard.js');
const { createOverlayStore } = await import('../core/stream-bot/overlays/store.js');
const { createCurrencyStore } = await import('../core/stream-bot/extras/currency-store.js');
const { createEconomyStore } = await import('../core/stream-bot/economy/store.js');
const { summarise } = await import('../core/stream-bot/session.js');
const { creditsFrom } = await import('../core/stream-bot/overlays/widgets.js');
const { createEconomyGames } = await import('../core/stream-bot/economy/games.js');
const { createGames } = await import('../core/stream-bot/community/games.js');
const { createExtraGames } = await import('../core/stream-bot/extras/games.js');
const { makeGiveaways } = await import('../services/certifried-bot/giveaway.js');

const PID = 7;
/** Every kind of bot once, each with more points than the two people. */
const BOTS = ['tangiabot', 'nightbot', 'ourownbot', 'mychannelbot', 'marked_one', 'silent_lurker'];
const viewer = (id, login, points, over = {}) => ({ id, profile_id: PID, platform: 'twitch', platform_user_id: `u${id}`, login, display_name: login, person_id: null, points, watch_minutes: points, messages: 5, ...over });
const ROWS = [...BOTS.map((l, i) => viewer(i + 1, l, 9000 - i, l === 'silent_lurker' ? { messages: 0 } : {})), viewer(20, 'hazel', 300), viewer(21, 'talbot', 200)];

/** Answers like the database would: a "NOT IN (…)" of logins leaves those rows out, a place counts who has more. */
function world({ rows = ROWS.map((r) => ({ ...r })) } = {}) {
    const log = [];
    const query = async (sql, params = []) => {
        log.push({ sql, params });
        const out = /NOT IN \(\?/.test(sql) ? rows.filter((r) => !params.includes(r.login)) : rows;
        const by = (k) => [...out].sort((a, b) => b[k] - a[k]);
        if (/bot_accounts/.test(sql)) return [[{ login: 'MyChannelBot' }]];
        if (/twitch_known_bot_checks/.test(sql)) return [rows.filter((r) => r.login === 'silent_lurker' && r.messages === 0)];
        if (/login = \?/.test(sql)) return [rows.filter((r) => params.includes(r.login))];
        if (/information_schema|LIMIT 0|LIMIT 1$/.test(sql) && !/actor_name/.test(sql)) return [[]];
        if (/COUNT\(\*\) AS n FROM \(/.test(sql)) return [[{ n: out.filter((r) => r.watch_minutes > params.at(-1)).length }]];
        if (/COUNT\(\*\) AS n/.test(sql)) return [[{ n: /points > \?/.test(sql) ? out.filter((r) => r.points > params[1]).length : out.length }]];
        if (/SUM\(amount\) AS total/.test(sql)) return [by('points').slice(0, 1).map((r) => ({ actor_name: r.login, currency: 'USD', total: r.points }))];
        if (/actor_name AS name|MAX\(e\.actor_name\)/.test(sql)) return [by('points').map((r) => ({ name: r.login, platform: 'twitch', value: r.points }))];
        if (/FROM `stream_bot_events`/.test(sql)) return [rows.map((r) => ({ type: 'cheer', platform: 'twitch', actor_name: r.login, actor_login: r.login, amount: r.points, metadata: null, occurred_at: new Date() }))];
        if (/currency_balances/.test(sql)) return [by('points').map((r) => ({ viewer_id: r.id, balance: r.points, name: r.login, login: r.login, platform: 'twitch' }))];
        if (/season/.test(sql)) return [by('points').map((r) => ({ viewer_id: r.id, xp: r.points, tier: 1, login: r.login }))];
        if (/AS value/.test(sql)) return [by('points').map((r) => ({ pid: r.id, value: r.points }))];
        if (/^UPDATE .*viewers` SET points = \?/.test(sql)) { rows.find((r) => r.id === params[1]).points = params[0]; return [{ affectedRows: 1 }]; }
        if (/^(INSERT|UPDATE|DELETE)/.test(sql)) return [{ affectedRows: 1, insertId: 1 }];
        if (/platform_user_id = \?/.test(sql)) return [rows.filter((r) => params.includes(r.platform_user_id))];
        if (/ IN \(\?/.test(sql) && !/NOT IN/.test(sql) || /\bid = \?/.test(sql)) return [rows.filter((r) => params.includes(r.id))];
        return [by('points')];
    };
    const db = { query, execute: query, getConnection: async () => ({ query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {} }) };
    const store = { prefix: 'stream_bot_', table: (n) => `stream_bot_${n}`, getProfile: async () => ({ id: PID, settings: { viewers: { ignore: ['marked_one'], give: { enabled: true, min: 1 } } } }) };
    const bots = createViewerBots({ db, store });
    const vstore = createViewerStore({ db, bots });
    vstore.available = async () => true;
    return { rows, log, db, store, bots, vstore, service: createViewerService({ db, store, vstore, bots }) };
}
const noBots = (names, where) => assert.deepEqual(names.filter((n) => BOTS.some((b) => String(n).includes(b))), [], where);
const people = (names, where) => { noBots(names, where); assert.deepEqual(names, ['hazel', 'talbot'], where); };

test('who is a bot: known ones, ours, the channel\'s own, what the streamer marked, and silent accounts of the view bot list', async () => {
    const w = world(), b = await w.bots.of(PID);
    for (const l of BOTS) assert.ok(b.has(l), l);
    for (const l of ['TangiaBot', '@nightbot', 'streamelements']) assert.ok(b.has(l), l);
    for (const l of ['hazel', 'talbot', '', null]) assert.equal(b.has(l), false, 'a name that only ends in "bot" can be a person');
    assert.equal(b.always('silent_lurker'), false, 'their first chat line is still recorded');
    const reads = w.log.length;
    await w.bots.of(PID);
    assert.equal(w.log.length, reads, 'kept for a minute');
    w.rows.find((r) => r.login === 'silent_lurker').messages = 1;
    w.bots.forget(PID);
    assert.equal((await w.bots.of(PID)).has('silent_lurker'), false, 'somebody on that list who talks counts');
    const broken = createViewerBots({ db: { query: async () => { throw new Error('gone'); } } });
    assert.ok((await broken.of(PID)).has('tangiabot'), 'the known ones need no database');
});

test('every list of viewers leaves them out, and the places count without them', async () => {
    const w = world(), exclude = (await w.service.botsFor(PID)).list;
    const board = createBoardReader({ db: w.db });
    for (const kind of ['points', 'watch']) people((await board.leaders(PID, { kind, exclude })).map((r) => r.name), `extension panel, ${kind}`);
    const card = await board.card(PID, 'u20', { exclude });
    assert.deepEqual([card.place, card.watchPlace], [1, 1], 'the first person is first');

    const overlay = createLeaderboardData({ db: w.db, store: w.store, excludeLogins: async (pid) => (await w.service.botsFor(pid)).list });
    for (const metric of ['points', 'watch', 'bits']) people((await overlay.board(PID, metric, { count: 10, period: 'week' })).rows.map((r) => r.name), `overlay, ${metric}`);
    noBots((await createLeaderboardData({ db: w.db, store: w.store }).board(PID, 'points', { count: 10 })).rows.map((r) => r.name).filter((n) => ['tangiabot', 'nightbot', 'ourownbot'].includes(n)), 'overlay without the viewer service');

    const ev = { platform: 'twitch', user: { id: 'u20', login: 'hazel', name: 'hazel', roles: ['moderator'] } };
    const say = async (command, input = '') => (await w.service.commands.run({ id: PID }, command, { ev, input })).reply;
    assert.match(await say('top'), /^Top points: 1\. hazel \(300\), 2\. talbot \(200\)$/);
    assert.match(await say('points'), /^hazel has 300 points \(#1\)/);
    assert.equal(await say('points', 'tangiabot'), 'tangiabot is not counted on this channel and gets no points.');

    people((await w.vstore.list(PID, { exclude })).rows.map((r) => r.login), 'Viewers page');
    assert.ok((await w.vstore.list(PID, { exclude, q: 'tangia' })).rows.some((r) => r.login === 'tangiabot'), 'a search still finds one');
    people((await createCurrencyStore({ db: w.db }).top(PID, 'gems', 5, exclude)).map((r) => r.name), 'own currency');
    people((await createEconomyStore({ db: w.db }).passTop(PID, 's1', 10, exclude)).map((r) => r.name), 'season pass');
});

test('top supporters and end credits', async () => {
    const w = world();
    const ostore = createOverlayStore({ db: w.db, botsOf: w.service.botsFor });
    assert.equal((await ostore.topActor(PID, ['tip'])).name, 'hazel');
    const events = await ostore.eventsSince(PID, new Date(0), ['cheer']);
    const s = summarise(events);
    people(s.leaders.cheerers.map((c) => c.name), 'top supporters');
    assert.equal(s.counts.bits, ROWS.reduce((n, r) => n + r.points, 0), 'the numbers of the stream stay whole');
    people(creditsFrom(events, [], ['cheerers'])[0].names.map((n) => n.name), 'end credits');
});

test('no new points, from nowhere; what they have stays, and a refund still arrives', async () => {
    const w = world(), points = (login) => w.rows.find((r) => r.login === login).points;
    for (const [i, login] of BOTS.entries()) {
        for (const kind of ['bonus', 'drop', 'edit', 'automation', 'pass']) assert.equal((await w.service.changePoints(PID, i + 1, 50, { kind })).error, 'bot', `${login}, ${kind}`);
        assert.equal((await w.vstore.transfer(PID, 20, i + 1, 10)).error, 'bot', `${login} is given points`);
        assert.equal((await w.vstore.transfer(PID, i + 1, 20, 10)).error, 'bot', `${login} is robbed`);
        assert.equal(points(login), 9000 - i);
    }
    assert.equal((await w.service.changePoints(PID, 20, 50, { kind: 'bonus' })).balance, 350);
    assert.equal((await w.service.changePoints(PID, 1, 50, { kind: 'store' })).ok, true, 'a refund');
    assert.equal((await w.service.changePoints(PID, 1, -50, { kind: 'edit' })).ok, true, 'taking away works');
    const ev = { platform: 'twitch', user: { id: 'u20', login: 'hazel', name: 'hazel', roles: ['moderator'] } };
    for (const c of ['give', 'addpoints']) assert.match((await w.service.commands.run({ id: PID }, c, { ev, input: 'nightbot 10' })).reply, /^nightbot is not counted on this channel and gets no points\.$/, c);
    const seen = [];
    w.vstore.seen = async (pid, platform, users) => { seen.push(...users.map((u) => u.login)); return []; };
    for (const r of w.rows) await w.service.onEvent(PID, { platform: 'twitch', type: 'chat', channelId: '1', user: { id: r.platform_user_id, login: r.login, name: r.login } });
    assert.deepEqual(seen, ['silent_lurker', 'hazel', 'talbot']);
});

test('the watch time sample counts people only', async () => {
    const w = world(), credited = [];
    const service = createViewerService({ db: w.db, vstore: w.vstore, bots: w.bots, streamInfo: { get: async () => ({ live: true }) },
        store: { ...w.store, getTwitchGrant: async () => ({ status: 'active', twitch_user_id: '1', scopes: ['moderator:read:chatters'] }) },
        helix: { call: async () => ({ data: { data: w.rows.map((r) => ({ user_id: r.platform_user_id, user_login: r.login, user_name: r.login })) } }) } });
    const awards = [];
    w.vstore.seen = async (pid, platform, users, { minutes }) => { credited.push([minutes, ...users.map((u) => u.login)]); return users.map((u) => ({ row: { id: Number(u.id.slice(1)), personId: null, platform, login: u.login, roles: [] }, beforeMinutes: 55 })); };
    w.vstore.personTotals = async () => new Map();
    w.vstore.addPointsBulk = async (pid, m) => { awards.push(...m.keys()); };
    const st = await service.sampleProfile(PID, [{ platform: 'twitch', platform_user_id: '1', login: 'maple' }]);
    assert.deepEqual(credited, [[5, 'silent_lurker'], [5, 'hazel', 'talbot']], 'a silent account keeps its minutes, in case it is a person');
    assert.deepEqual(awards, [20, 21], 'and gets no points for them');
    assert.equal(st.channels[0].counted, 2);
});

test('a chat giveaway never draws one', async () => {
    const entered = [];
    const db = { execute: async (sql, p) => {
        if (/^INSERT IGNORE/.test(sql)) { entered.push(p[2]); return [{ affectedRows: 1 }]; }
        if (/FROM tokes_giveaways WHERE id/.test(sql)) return [[{ id: 1, title: 'x', keyword: 'wg', status: 'active', rules: JSON.stringify({ mode: 'chatters', activeMinutes: 10 }) }]];
        return [[]];
    } };
    db.query = db.execute;
    const w = world(), g = makeGiveaways({ pool: db, timers: false, botsOf: () => w.service.botsFor(PID) });
    for (const r of w.rows) g.noteChat(3, r.platform_user_id, r.login);
    await g.draw(3, 1).catch(() => null);
    assert.deepEqual(entered.sort(), ['hazel', 'talbot']);
    noBots(g.recentChatters(3).map((c) => c.name).filter((n) => ['tangiabot', 'nightbot'].includes(n)), '!winner');
    assert.equal(botSet().has('hazel'), false);
});

test('somebody on the view bot list who says something is a person from that moment, not a minute later', async () => {
    const w = world(), silent = w.rows.find((r) => r.login === 'silent_lurker');
    const ev = (type, metadata = {}) => ({ platform: 'twitch', type, channelId: '1', metadata, user: { id: silent.platform_user_id, login: 'silent_lurker', name: 'silent_lurker' } });
    const counts = async () => !(await w.service.botsFor(PID)).has('silent_lurker');
    assert.equal(await counts(), false);
    await w.service.ensureViewer(PID, ev('follow'));
    await w.service.ensureViewer(PID, ev('sub', { isGift: true }));
    assert.equal(await counts(), false, 'a follow or a gift from somebody else says nothing');
    const said = (await w.service.commands.run({ id: PID }, 'points', { ev: ev('chat') })).reply;
    assert.match(said, /^silent_lurker has 8,995 points/, 'the first line may be a command, and the record still says 0 messages');
    assert.equal(await counts(), true);
    assert.equal((await w.service.changePoints(PID, silent.id, 50, { kind: 'bonus' })).ok, true);
    await w.service.ensureViewer(PID, { ...ev('chat'), user: { id: 'u1', login: 'tangiabot', name: 'tangiabot' } });
    assert.ok((await w.service.botsFor(PID)).has('tangiabot'), 'a known bot stays one, however much it talks');
    for (const type of ['sub', 'cheer', 'raid', 'redemption']) {
        const other = world();
        await other.service.ensureViewer(PID, ev(type));
        assert.equal((await other.service.botsFor(PID)).has('silent_lurker'), false, type);
    }
});

test('whoever cannot win cannot lose: no bet of an account that is not counted is taken, and a stake taken before is paid', async () => {
    const w = world(), marked = w.rows.find((r) => r.login === 'marked_one'), before = marked.points;
    w.store.getProfile = async () => ({ id: PID, settings: { viewers: { ignore: ['marked_one'], give: { enabled: true, min: 1 }, gamble: { enabled: true, min: 1, max: 100, winChance: 45 } } } });
    const ev = { platform: 'twitch', type: 'chat', user: { id: marked.platform_user_id, login: 'marked_one', name: 'marked_one', roles: [] } };
    const line = 'marked_one is not counted on this channel and gets no points.';
    for (const [command, input] of [['gamble', '10'], ['give', 'hazel 10']]) assert.equal((await w.service.commands.run({ id: PID }, command, { ev, input })).reply, line, command);
    const holds = [];
    const games = createEconomyGames({ viewersRef: { current: { service: w.service, vstore: w.vstore } }, timers: false, rng: () => 0.01, stateOf: async () => ({ lockbox: { code: '123', jackpot: 5 } }), saveState: async () => {},
        settingsOf: async () => { const g = { enabled: true, min: 1, max: 100, cost: 5, guessCost: 5, digits: 3, seed: 5, joinSec: 30, payout: 2, chance: 50, targetCooldownSec: 0, cooldownSec: 0, racers: 4 };
            return { games: Object.fromEntries(['roulette', 'fish', 'bomb', 'steal', 'lockbox', 'potato', 'race', 'survive', 'pool'].map((k) => [k, g])) }; },
        escrow: { available: async () => true, hold: async (...a) => { holds.push(a); return { ok: true, holdId: 1 }; }, commit: async () => true, release: async () => ({ ok: true }) } });
    for (const [command, input] of [['roulette', '10 red'], ['fish', ''], ['bomb', '10 blue'], ['steal', 'hazel 10'], ['lockbox', '123'], ['potato', '10'], ['race', '10 1'], ['survive', '10']]) {
        assert.equal((await games.run({ id: PID }, command, { ev, input })).reply, line, command);
    }
    const older = createGames({ viewersRef: { current: { service: w.service, vstore: w.vstore } }, timers: false, rng: () => 0.01,
        store: { ...w.store, getSettingsKey: async () => Object.fromEntries(['slots', 'duel', 'heist'].map((k) => [k, { enabled: true, min: 1, max: 100 }])) } });
    for (const [command, input] of [['slots', '10'], ['duel', 'hazel 10'], ['heist', '10']]) assert.equal((await older.run({ id: PID }, command, { ev, input })).reply, line, command);
    const hazel = { platform: 'twitch', type: 'chat', user: { id: 'u20', login: 'hazel', name: 'hazel', roles: [] } };
    assert.equal((await older.run({ id: PID }, 'duel', { ev: hazel, input: 'marked_one 10' })).reply, line, 'nor is it challenged');
    assert.deepEqual([marked.points, holds], [before, []], 'nothing was taken');
    assert.equal((await w.vstore.changePoints(PID, marked.id, 30, { kind: 'potato' })).error, 'bot');
    assert.equal((await w.vstore.changePoints(PID, marked.id, 30, { kind: 'potato', owed: true })).balance, before + 30, 'marked while the round ran: the stake and winnings still arrive');
});

test('an own currency for each chat line goes to people only', async () => {
    const w = world(), got = [];
    const games = createExtraGames({ viewersRef: { current: { service: w.service, vstore: w.vstore } }, timers: false,
        cstore: { available: async () => true, change: async (pid, id) => { got.push(id); return { ok: true }; } },
        store: { ...w.store, getSettingsKey: async () => ({ currencies: [{ key: 'gems', name: 'gems', enabled: true, perMessage: 1 }] }) } });
    for (const r of w.rows.filter((x) => x.login !== 'silent_lurker')) await games.onChat(PID, { platform: 'twitch', type: 'chat', user: { id: r.platform_user_id, login: r.login, name: r.login, roles: [] } });
    assert.deepEqual(got, [20, 21]);
});
