import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachEconomy } from '../core/stream-bot/economy/index.js';
import { createEscrow } from '../core/stream-bot/economy/escrow.js';
import { createEconomyGames, parsePool } from '../core/stream-bot/economy/games.js';
import { createDrops } from '../core/stream-bot/economy/drops.js';
import { createInventory } from '../core/stream-bot/economy/inventory.js';
import { createLoyalty, parseLinkTarget } from '../core/stream-bot/economy/loyalty.js';
import { economyOf, stateOf } from '../core/stream-bot/economy/settings.js';
import { seeded } from '../core/stream-bot/economy/rules.js';
import { economyHooks } from '../core/stream-bot/economy/hooks.js';
import { ECONOMY_DRAFTS, ECONOMY_COMMAND_KEYS, seedEconomyCommands } from '../core/stream-bot/economy/register.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { YT_POINTS_REPLY } from '../core/stream-bot/youtube/policy.js';
import { makeBank } from './fixtures/wave-g-bank.js';

/*
 * Wave G wired together on fakes: the games with held stakes and refunds, drops, the inventory and trades, tiers, the season
 * pass, resets and !link, and the YouTube rule (never earns, never spends). Points live in an in-memory bank; nothing reaches
 * a chat, a database, Twitch, Kick or YouTube, and no real viewer's points change.
 */
const tick = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const ev = (id, login, platform = 'twitch', roles = [], message = '') => ({ platform, type: 'chat', channelId: platform === 'twitch' ? '900' : '700', user: { id: String(id), login, name: login, roles }, message });
const MOD = ['moderator'];

function setup({ games = {}, extra = {}, rng = seeded(1), start = 1000 } = {}) {
    const bank = makeBank(start);
    const said = [];
    const raised = [];
    let settings = economyOf({ games, ...extra });
    let state = stateOf(null);
    const viewersRef = { current: { service: bank.svc, vstore: bank.vstore } };
    const io = { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'kick', platform_user_id: '700', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UCm', login: 'Maple' }], sendChat: async (m) => { said.push([m.platform, m.text]); return { ok: true }; } };
    const escrow = createEscrow({ estore: bank.estore, viewersRef });
    const g = createEconomyGames({ settingsOf: async () => settings, stateOf: async () => state, saveState: async (pid, s) => { state = stateOf(s); }, viewersRef, escrow, io, raise: async (pid, e) => { raised.push(e); }, rng, timers: false });
    return { bank, said, raised, escrow, g, viewersRef, io, set: (s) => { settings = economyOf(s); }, get settings() { return settings; }, state: () => state };
}
const P = { id: 7, enabled: true };

test('instant games: roulette, fishing, bomb pay out or take the bet strictly; bad bets are explained', async () => {
    const t = setup({ games: { roulette: { enabled: true, cooldownSec: 0 }, fish: { enabled: true, cooldownSec: 0 }, bomb: { enabled: true, cooldownSec: 0 } } });
    let r = await t.g.run(P, 'roulette', { ev: ev(1, 'ann'), input: '100 purple' });
    assert.match(r.reply, /Bet 10 to 5,000 points on red/);
    r = await t.g.run(P, 'roulette', { ev: ev(1, 'ann'), input: 'red 100' });
    assert.match(r.reply, /The ball lands on \d+ (red|black|green)\. ann (wins 100|loses 100) points/);
    const after = t.bank.pointsOf('twitch', 1);
    assert.ok(after === 1100 || after === 900);
    r = await t.g.run(P, 'roulette', { ev: ev(1, 'ann'), input: '99999 red' });
    assert.match(r.reply, /Bet 10 to 5,000/);
    r = await t.g.run(P, 'fish', { ev: ev(2, 'bo') });
    assert.match(r.reply, /bo reeled in/);
    r = await t.g.run(P, 'bomb', { ev: ev(3, 'cy'), input: 'blue 100' });
    assert.match(r.reply, /cy cut the blue wire/);
    const c = t.bank.pointsOf('twitch', 3);
    assert.ok(c === 1190 || c === 900, `bomb settles to ${c}`);
});

test('a switched-off game is silent; YouTube chat is told points are Twitch and Kick only and nothing changes', async () => {
    const t = setup({ games: { roulette: { enabled: true } } });
    assert.equal((await t.g.run(P, 'fish', { ev: ev(1, 'ann') })).reply, null);
    const r = await t.g.run(P, 'roulette', { ev: ev('UC1', 'yt', 'youtube'), input: '100 red' });
    assert.equal(r.reply, YT_POINTS_REPLY);
    assert.equal(t.bank.rows.size, 0, 'no YouTube record was even created');
});

test('steal: works or fails at the chance; the money moves between the two viewers only; targets rest afterwards', async () => {
    const works = setup({ games: { steal: { enabled: true, chance: 60, cooldownSec: 0 } }, rng: () => 0.1 });
    await works.bank.svc.ensureViewer(7, ev(2, 'bo'));
    let r = await works.g.run(P, 'steal', { ev: ev(1, 'ann'), input: '@bo 100' });
    assert.match(r.reply, /ann stole 100 points from bo/);
    assert.equal(works.bank.pointsOf('twitch', 1), 1100);
    assert.equal(works.bank.pointsOf('twitch', 2), 900);
    r = await works.g.run(P, 'steal', { ev: ev(3, 'cy'), input: '@bo 100' });
    assert.match(r.reply, /keeping a close eye/);
    const fails = setup({ games: { steal: { enabled: true, chance: 5, cooldownSec: 0 } }, rng: () => 0.9 });
    await fails.bank.svc.ensureViewer(7, ev(2, 'bo'));
    r = await fails.g.run(P, 'steal', { ev: ev(1, 'ann'), input: '@bo 100' });
    assert.match(r.reply, /got caught and pays bo 100/);
    assert.equal(fails.bank.pointsOf('twitch', 1), 900);
    assert.equal(fails.bank.pointsOf('twitch', 2), 1100);
});

test('lock box: guesses pay into the jackpot; the right code wins it and a new box starts', async () => {
    const t = setup({ games: { lockbox: { enabled: true, guessCost: 25, seed: 500, digits: 3, cooldownSec: 0 } }, rng: () => 0.15 });   // code 111
    let r = await t.g.run(P, 'lockbox', { ev: ev(1, 'ann') });
    assert.match(r.reply, /holds 500 points/);
    r = await t.g.run(P, 'lockbox', { ev: ev(1, 'ann'), input: '123' });
    assert.match(r.reply, /123: 1 digit right and in place\. The jackpot is 525/);
    r = await t.g.run(P, 'lockbox', { ev: ev(2, 'bo'), input: '111' });
    assert.match(r.reply, /bo opened the lock box with 111 and takes 550 points/);
    assert.equal(t.bank.pointsOf('twitch', 2), 1000 - 25 + 550);
    assert.equal(t.state().lockbox.jackpot, 500, 'a fresh box');
});

test('bet pool: stakes are held while betting is open; winners share the pool; cancel gives everything back', async () => {
    const t = setup({ games: { pool: { enabled: true, min: 1, max: 1000 } } });
    let r = await t.g.run(P, 'pool', { ev: ev(9, 'mod', 'twitch', MOD), input: 'open Will we win? | yes | no' });
    assert.match(r.reply, /Bets are open: Will we win\? 1\) yes 2\) no/);
    await t.g.run(P, 'bet', { ev: ev(1, 'ann'), input: '1 100' });
    await t.g.run(P, 'bet', { ev: ev(2, 'bo'), input: '1 300' });
    await t.g.run(P, 'bet', { ev: ev(3, 'cy', 'kick'), input: '2 600' });
    assert.equal(t.bank.pointsOf('twitch', 1), 900, 'held, not just checked');
    assert.equal((await t.bank.estore.heldTotal()).points, 1000);
    r = await t.g.run(P, 'bet', { ev: ev(1, 'ann'), input: '2 50' });
    assert.match(r.reply, /already bet on yes/);
    r = await t.g.run(P, 'bet', { ev: ev(4, 'dee'), input: '1 5000' });
    assert.match(r.reply, /Bet like this/);
    await t.g.run(P, 'pool', { ev: ev(9, 'mod', 'twitch', MOD), input: 'close' });
    r = await t.g.run(P, 'bet', { ev: ev(4, 'dee'), input: '1 10' });
    assert.match(r.reply, /Betting is closed/);
    assert.equal((await t.g.run(P, 'pool', { ev: ev(1, 'ann'), input: 'win 1' })).reply, null, 'only moderators settle');
    await t.g.run(P, 'pool', { ev: ev(9, 'mod', 'twitch', MOD), input: 'win 1' });
    assert.equal(t.bank.pointsOf('twitch', 1), 900 + 250);
    assert.equal(t.bank.pointsOf('twitch', 2), 700 + 750);
    assert.equal(t.bank.pointsOf('kick', 3), 400);
    assert.equal((await t.bank.estore.heldTotal()).count, 0, 'nothing left held');
    assert.ok(t.said.some(([, s]) => /The answer was yes! 2 winners/.test(s)), 'announced in chat (a fake chat)');
    // cancel
    await t.g.pool.open(P, 'Again? | a | b', 'you');
    await t.g.run(P, 'bet', { ev: ev(1, 'ann'), input: '2 100' });
    await t.g.pool.cancel(P);
    assert.equal(t.bank.pointsOf('twitch', 1), 1150, 'given back');
    // nobody picked the winner: everyone back
    await t.g.pool.open(P, 'Q | a | b', 'you');
    await t.g.run(P, 'bet', { ev: ev(2, 'bo'), input: '1 100' });
    const s = await t.g.pool.settle(P, 2);
    assert.equal(s.refunded, 1);
    assert.equal(t.bank.pointsOf('twitch', 2), 1450);
    assert.deepEqual(parsePool('Q | only'), null);
});

test('race, hot potato and last standing: stakes held at join; the pot is paid out exactly; too few players are refunded', async () => {
    const t = setup({ games: { race: { enabled: true, racers: 3 }, potato: { enabled: true }, survive: { enabled: true } }, rng: seeded(21) });
    await t.g.run(P, 'race', { ev: ev(1, 'ann'), input: '100 1' });
    await t.g.run(P, 'race', { ev: ev(2, 'bo'), input: '200 2' });
    await t.g.run(P, 'race', { ev: ev(3, 'cy'), input: '300 3' });
    assert.match((await t.g.run(P, 'race', { ev: ev(4, 'dee'), input: '100 9' })).reply, /Back a runner 1 to 3/);
    const before = [1, 2, 3].reduce((s, i) => s + t.bank.pointsOf('twitch', i), 0);
    assert.equal(before, 3000 - 600);
    await t.g.finishRound(7, 'race');
    const after = [1, 2, 3].reduce((s, i) => s + t.bank.pointsOf('twitch', i), 0);
    assert.equal(after, 3000, 'the winner takes the whole pool: nothing created or lost');
    await t.g.run(P, 'potato', { ev: ev(1, 'ann'), input: '100' });
    const lone = await t.g.finishRound(7, 'potato');
    assert.equal(lone.refunded, 1);
    await t.g.run(P, 'survive', { ev: ev(1, 'ann'), input: '50' });
    await t.g.run(P, 'survive', { ev: ev(2, 'bo') });
    await t.g.run(P, 'survive', { ev: ev(3, 'cy') });
    const total = () => [1, 2, 3].reduce((s, i) => s + t.bank.pointsOf('twitch', i), 0);
    assert.equal(total(), 3000 - 150, 'the same stake for everyone, held');
    await t.g.finishRound(7, 'survive');
    assert.equal(total(), 3000);
    assert.equal((await t.bank.estore.heldTotal()).count, 0);
});

test('a restart gives back every hold that was still open', async () => {
    const t = setup({ games: { pool: { enabled: true } } });
    await t.g.pool.open(P, 'Q | a | b', 'you');
    await t.g.run(P, 'bet', { ev: ev(1, 'ann'), input: '1 400' });
    assert.equal(t.bank.pointsOf('twitch', 1), 600);
    assert.equal(await t.escrow.recover(), 0, 'this process made it: a bet placed while start-up runs is never given back by mistake');
    const n = await createEscrow({ estore: t.bank.estore, viewersRef: t.viewersRef }).recover();   // the next process
    assert.equal(n, 1);
    assert.equal(t.bank.pointsOf('twitch', 1), 1000);
});

test('free word games: scramble and trivia answered in chat win the prize; a YouTube winner is named but paid nothing', async () => {
    const t = setup({ games: { scramble: { enabled: true, prize: 100, words: ['kettle'] }, quiz: { enabled: true, prize: 50, questions: 'Capital of France? | paris' }, hangman: { enabled: true, prize: 30, words: ['box'] } } });
    let r = await t.g.run(P, 'scramble', { ev: ev(9, 'mod', 'twitch', MOD), input: 'start' });
    assert.match(r.reply, /Unscramble this for 100 points: [A-Z]+/);
    assert.equal(await t.g.onChat(7, ev(1, 'ann', 'twitch', [], 'kettel')), null);
    const won = await t.g.onChat(7, ev(1, 'ann', 'twitch', [], 'Kettle'));
    assert.equal(won.paid, true);
    assert.equal(t.bank.pointsOf('twitch', 1), 1100);
    await t.g.run(P, 'quiz', { ev: ev(9, 'mod', 'twitch', MOD), input: 'start' });
    const yt = await t.g.onChat(7, ev('UC9', 'ytfan', 'youtube', [], 'Paris!'));
    assert.equal(yt.winner, 'ytfan');
    assert.equal(yt.paid, false, 'no points for YouTube');
    assert.ok(t.said.some(([, s]) => /ytfan got it: paris!.*Twitch and Kick only/.test(s)));
    await t.g.run(P, 'hangman', { ev: ev(9, 'mod', 'twitch', MOD), input: 'start' });
    r = await t.g.run(P, 'guess', { ev: ev(2, 'bo'), input: 'o' });
    assert.match(r.reply, /^_ o _/);
    r = await t.g.run(P, 'guess', { ev: ev(2, 'bo'), input: 'box' });
    assert.match(r.reply, /bo solved it: box! \+30 points/);
});

test('drops: the first N to type the word get the points once each; YouTube lines are ignored without a reply', async () => {
    const bank = makeBank(0);
    const said = [];
    let s = economyOf({ drops: { enabled: true, amount: 200, claimers: 2, words: ['grab'] } });
    const raised = [];
    const d = createDrops({ settingsOf: async () => s, channelsOf: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }, { platform: 'youtube', platform_user_id: 'UC', login: 'maple' }],
        viewersRef: { current: { service: bank.svc } }, io: { sendChat: async (m) => { said.push([m.platform, m.text]); return { ok: true }; } }, raise: async (pid, e) => raised.push(e), rng: () => 0 });
    const r = await d.drop(P, { by: 'test' });
    assert.equal(r.ok, true);
    assert.ok(said.every(([p]) => p !== 'youtube'), 'never announced in YouTube chat (no rewards there)');
    assert.equal(raised[0].type, 'economy.drop');
    assert.deepEqual(await d.onChat(7, ev('UC1', 'yt', 'youtube', [], 'grab')), { ignored: 'youtube' });
    assert.deepEqual(await d.onChat(7, ev(1, 'ann', 'twitch', [], 'grab')), { claimed: true, amount: 200 });
    assert.deepEqual(await d.onChat(7, ev(1, 'ann', 'twitch', [], 'grab')), { already: true });
    await d.onChat(7, ev(2, 'bo', 'kick', [], 'GRAB'));
    assert.equal(d.status(7).open, null, 'closed when full');
    assert.equal(await d.onChat(7, ev(3, 'cy', 'twitch', [], 'grab')), null);
    assert.equal(bank.pointsOf('twitch', 1), 200);
    assert.equal(bank.pointsOf('kick', 2), 200);
    assert.ok(said.some(([, t]) => /ann, bo got 200 points/.test(t)));
    s = economyOf({ drops: { enabled: false } });
    assert.deepEqual((await d.command(P, ev(1, 'ann'), '100')).detail, 'moderators only');
});

test('inventory: delivered items wait in the inventory, !use runs the item, trades move items and points with a confirm step', async () => {
    const bank = makeBank(1000);
    const runs = [];
    const s = economyOf({ trade: { enabled: true } });
    const inv = createInventory({ estore: bank.estore, cstore: { getItem: async (pid, id) => (id === 5 ? { id: 5, name: 'Hydrate', cost: 100, automationId: 41 } : null) },
        viewersRef: { current: { service: bank.svc, vstore: bank.vstore } }, store: { getAutomation: async () => ({ id: 41, name: 'Drink' }) },
        engineRef: { current: { runAutomation: async (p, a, e, o) => { runs.push([a.id, o.vars['args.item']]); return { status: 'ok' }; } } }, settingsOf: async () => s, raise: async () => {} });
    const ann = await bank.svc.ensureViewer(7, ev(1, 'ann'));
    const d = await inv.deliver(P, ev(1, 'ann'), { id: 5, name: 'Hydrate', cost: 100, delivery: 'inventory' }, ann, 12);
    assert.match(d.reply, /It is in your inventory/);
    assert.match((await inv.run(P, 'inventory', { ev: ev(1, 'ann') })).reply, /ann has: Hydrate x1/);
    await bank.svc.ensureViewer(7, ev(2, 'bo'));
    let r = await inv.run(P, 'trade', { ev: ev(1, 'ann'), input: '@bo hydrate 300' });
    assert.match(r.reply, /bo, ann offers you Hydrate for 300 points/);
    r = await inv.run(P, 'trade', { ev: ev(2, 'bo'), input: 'accept' });
    assert.match(r.reply, /bo got Hydrate from ann for 300/);
    assert.equal(bank.pointsOf('twitch', 1), 1300);
    assert.equal(bank.pointsOf('twitch', 2), 700);
    r = await inv.run(P, 'use', { ev: ev(2, 'bo'), input: 'hydr' });
    assert.match(r.reply, /bo used Hydrate/);
    assert.deepEqual(runs, [[41, 'Hydrate']]);
    assert.match((await inv.run(P, 'use', { ev: ev(2, 'bo'), input: 'hydrate' })).reply, /inventory is empty/);
    assert.equal((await inv.run(P, 'inventory', { ev: ev('UC', 'yt', 'youtube') })).reply, YT_POINTS_REPLY);
    const m = await inv.deliver(P, ev(1, 'ann'), { id: 6, name: 'Game key', cost: 5000, delivery: 'manual' }, ann, 13);
    assert.match(m.reply, /The streamer will hand it over soon/);
});

test('tiers: the multiplier hook uses the highest tier (watch hours, points or a grant); YouTube cannot get a tier', async () => {
    const bank = makeBank(0);
    const s = economyOf({ tiers: [{ name: 'Regular', basis: 'watch', min: 10, multiplier: 1.5 }, { name: 'Gold', basis: 'grant', multiplier: 3 }] });
    const l = createLoyalty({ estore: bank.estore, viewersRef: { current: { service: bank.svc, vstore: bank.vstore } }, settingsOf: async () => s, stateOf: async () => stateOf(null), saveState: async () => {} });
    const m = await l.multiplier(7, new Map([[1, { watch: 11 * 60, points: 0 }], [2, { watch: 60, points: 0 }]]));
    assert.equal(m.get(1), 1.5);
    assert.equal(m.has(2), false, 'no tier, no entry (1x)');
    const bo = await bank.svc.ensureViewer(7, ev(2, 'bo'));
    const g = await l.grant(P, bo, 'gold', 30, 'test');
    assert.equal(g.ok, true);
    assert.equal((await l.multiplier(7, new Map([[bo.id, { watch: 60, points: 0 }]]))).get(bo.id), 3);
    const yt = await bank.svc.ensureViewer(7, ev('UC', 'yt', 'youtube'));
    assert.equal((await l.grant(P, yt, 'gold', 30, 'test')).ok, false);
});

test('the multiplier really changes watch-time points in the viewer service', async () => {
    const { createViewerService } = await import('../core/stream-bot/viewers/service.js');
    const bulk = [];
    const vstore = {
        available: async () => true,
        seen: async (pid, platform, users, o) => users.map((u, i) => ({ row: { id: 10 + i, personId: null, platform, roles: [], login: u.login }, beforeMinutes: 0 })),
        personTotals: async () => new Map([[10, { watch: 700, points: 0, rankName: null }], [11, { watch: 5, points: 0, rankName: null }]]),
        addPointsBulk: async (pid, awards) => { bulk.push(new Map(awards)); return awards.size; },
    };
    const hooked = [];
    const st = createViewerService({ db: {}, store: { getProfile: async () => ({ settings: { viewers: { earn: { minutes: 5, points: 10 } } } }) }, vstore,
        streamInfo: { get: async () => ({ live: true }) } });
    st.setEarnMultiplier(async (pid, totals) => new Map([...totals].filter(([, t]) => t.watch >= 600).map(([k]) => [k, 2])));
    st.addWatchHook((pid, platform, rows, minutes) => { hooked.push([platform, rows.length, minutes]); });
    st._active.set('1:kick', new Map([['a', { at: Date.now(), id: 'a', login: 'a' }], ['b', { at: Date.now(), id: 'b', login: 'b' }]]));
    await st.sampleProfile(1, [{ platform: 'kick', platform_user_id: '700', login: 'maple' }]);
    assert.deepEqual([...bulk.at(-1)], [[10, 20], [11, 10]], 'the regular earns double, the other the normal 10');
    assert.deepEqual(hooked.at(-1), ['kick', 2, 5]);
});

test('season pass: XP from watching and chatting (not YouTube), tier rewards: badge, item into the inventory, bonus points', async () => {
    const bank = makeBank(0);
    let state = stateOf(null);
    const raised = [];
    const s = economyOf({ pass: { enabled: true, xpPerMinute: 2, xpPerMessage: 5, tiers: [{ name: 'Bronze', xp: 10, reward: { kind: 'badge', badge: 'Early bird' } },
        { name: 'Silver', xp: 20, reward: { kind: 'item', itemId: 5 } }, { name: 'Gold', xp: 25, reward: { kind: 'points', amount: 300 } }] } });
    const l = createLoyalty({ estore: bank.estore, cstore: { getItem: async () => ({ id: 5, name: 'Emote slot' }) }, viewersRef: { current: { service: bank.svc, vstore: bank.vstore } },
        settingsOf: async () => s, stateOf: async () => state, saveState: async (pid, v) => { state = stateOf(v); }, raise: (pid, e) => { raised.push(e); return Promise.resolve(); } });
    const ann = await bank.svc.ensureViewer(7, ev(1, 'ann'));
    const yt = await bank.svc.ensureViewer(7, ev('UC', 'yt', 'youtube'));
    await l.onWatch(7, 'twitch', [ann], 5);   // 10 XP: Bronze
    assert.deepEqual(await l.onWatch(7, 'youtube', [yt], 5), [], 'no XP on YouTube');
    await l.onChat(7, ev(1, 'ann', 'twitch', [], 'hi'));   // +5
    await l.onChat(7, ev(1, 'ann', 'twitch', [], 'hi again'));   // within a minute: nothing
    await l.onWatch(7, 'twitch', [ann], 5);   // 25: Silver and Gold
    const se = state.season;
    const p = await bank.estore.passOf(7, ann.id, se.key);
    assert.equal(p.xp, 25);
    assert.equal(p.badge, 'Early bird');
    assert.deepEqual((await bank.estore.inventory(7, ann.id)).map((i) => i.name), ['Emote slot']);
    assert.equal(bank.pointsOf('twitch', 1), 300);
    assert.deepEqual(raised.map((e) => e.message), ['Bronze', 'Silver', 'Gold']);
    const r = await l.run(P, 'pass', { ev: ev(1, 'ann') });
    assert.match(r.reply, /25 XP, tier 3 \(Gold\) · Early bird\. Every tier reached!/);
    assert.match((await l.run(P, 'pass', { ev: ev('UC', 'yt', 'youtube') })).reply, /Twitch and Kick only/);
});

test('point resets: wait while a bet is open, then everyone keeps the set share; monthly starts the clock first', async () => {
    const bank = makeBank(1000);
    let state = stateOf(null);
    const s = economyOf({ reset: { mode: 'monthly', keepPercent: 10 } });
    let now = Date.UTC(2026, 10, 23);
    const l = createLoyalty({ estore: bank.estore, viewersRef: { current: { service: bank.svc, vstore: bank.vstore } }, settingsOf: async () => s, stateOf: async () => state, saveState: async (pid, v) => { state = stateOf(v); }, now: () => now });
    await bank.svc.ensureViewer(7, ev(1, 'ann'));
    assert.equal(await l.tick([7]), 0);
    assert.ok(state.lastResetAt, 'the clock started, nothing reset');
    assert.equal(bank.pointsOf('twitch', 1), 1000);
    now = Date.UTC(2026, 11, 1, 1);
    await bank.estore.hold(7, 1, 100, { kind: 'pool' });
    assert.equal(await l.tick([7]), 0, 'a bet is open: wait');
    await bank.estore.release(7, 1);
    assert.equal(await l.tick([7]), 1);
    assert.equal(bank.pointsOf('twitch', 1), 100);
    assert.equal(await l.tick([7]), 0, 'once a month');
});

test('!link: both accounts must type it; points move once; nobody can link someone else; a second link is refused', async () => {
    const bank = makeBank(500);
    const s = economyOf({ link: { enabled: true } });
    const l = createLoyalty({ estore: bank.estore, viewersRef: { current: { service: bank.svc, vstore: bank.vstore } }, settingsOf: async () => s, stateOf: async () => stateOf(null), saveState: async () => {} });
    assert.deepEqual(parseLinkTarget('kick:@Wren'), { platform: 'kick', login: 'wren' });
    assert.equal(parseLinkTarget('discord:wren'), null);
    let r = await l.run(P, 'link', { ev: ev(1, 'wren_tw'), input: 'kick:wren' });
    assert.match(r.reply, /now type !link twitch:wren_tw in Kick chat as wren/);
    // An impostor on Kick cannot finish it.
    r = await l.run(P, 'link', { ev: ev(66, 'mallory', 'kick'), input: 'twitch:wren_tw' });
    assert.match(r.reply, /now type !link kick:mallory in Twitch chat/, 'starts its own request instead');
    assert.equal(bank.rows.get(1).personId, null);
    r = await l.run(P, 'link', { ev: ev(2, 'wren', 'kick'), input: 'twitch:wren_tw' });
    assert.match(r.reply, /accounts are now one; 500 points moved across/);
    assert.equal(bank.pointsOf('twitch', 1), 1000, 'no double counting: 500 + 500');
    assert.equal(bank.pointsOf('kick', 2), 1000, 'the Kick account now shares the same person');
    r = await l.run(P, 'link', { ev: ev(1, 'wren_tw'), input: 'kick:other' });
    await bank.svc.ensureViewer(7, ev(3, 'other', 'kick'));
    r = await l.run(P, 'link', { ev: ev(3, 'other', 'kick'), input: 'twitch:wren_tw' });
    assert.match(r.reply, /already linked/);
    const off = createLoyalty({ estore: bank.estore, viewersRef: { current: { service: bank.svc, vstore: bank.vstore } }, settingsOf: async () => economyOf({}), stateOf: async () => stateOf(null), saveState: async () => {} });
    assert.equal((await off.run(P, 'link', { ev: ev(1, 'wren_tw'), input: 'kick:wren' })).reply, null, 'off by default');
});

test('attachEconomy on a fake stream bot: the step runs commands; chat claims drops; linked accounts merge their inventory once; seeds are off', async () => {
    const bank = makeBank(1000);
    const feed = createFeed();
    const profile = { id: 7, enabled: true, settings: { economy: { games: { fish: { enabled: true, cooldownSec: 0 } }, drops: { enabled: true, words: ['grab'] } } } };
    const autos = [];
    const box = {
        store: { prefix: 'stream_bot_', getProfile: async () => profile, getSettingsKey: async (pid, k) => profile.settings[k] || null, setSettingsKey: async (pid, k, v) => { profile.settings[k] = v; },
            listAutomations: async () => autos, createAutomation: async (pid, a) => { autos.push(a); return autos.length; } },
        feed, logger: null, pool: { query: async () => [[]] },
        io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '900', login: 'maple' }], sendChat: async () => ({ ok: true }), streamInfo: async () => ({ live: true }) },
        ingest: { internal: async () => 1, allowInternal: () => {} },
        viewers: { service: bank.svc, vstore: bank.vstore },
    };
    const eco = await attachEconomy(box, { estore: bank.estore, timers: false, rng: () => 0 });
    assert.equal(economyHooks.escrow, eco.escrow);
    assert.equal(economyHooks.inventory, eco.inventory);
    const r = await eco.command(profile, 'fish', { ev: ev(1, 'ann') });
    assert.match(r.reply, /ann reeled in/);
    assert.equal((await eco.command(profile, 'drop', { ev: ev(2, 'bo'), input: '50' })).detail, 'moderators only');
    await eco.drops.drop(profile, { amount: 75 });
    feed.publish(7, { ...ev(2, 'bo', 'twitch', [], 'grab'), occurredAt: new Date().toISOString() });
    await tick();
    assert.equal(bank.pointsOf('twitch', 2), 1075);
    // link through the wrapped viewer store: the Kick record's items move to the person once
    const kick = await bank.svc.ensureViewer(7, ev(5, 'ann_k', 'kick'));
    await bank.estore.addItem(7, kick.id, { name: 'Hat', qty: 2 });
    const tw = await bank.svc.ensureViewer(7, ev(1, 'ann'));
    const l = await bank.vstore.link(7, tw.id, kick.id);
    assert.equal(l.ok, true);
    assert.deepEqual((await bank.estore.inventory(7, tw.id)).map((i) => [i.name, i.qty]), [['Hat', 2]]);
    assert.deepEqual(await bank.estore.inventory(7, kick.id), []);
    const seeded_ = await eco.seed(7);
    assert.equal(seeded_.created, ECONOMY_DRAFTS.length);
    assert.ok(autos.every((a) => a.enabled === false), 'every chat command starts switched off');
    assert.equal((await seedEconomyCommands(box.store, 7)).created, 0, 'never twice');
    for (const d of ECONOMY_DRAFTS) assert.ok(ECONOMY_COMMAND_KEYS.includes(d.actions[0].command));
    const pointsDrafts = ECONOMY_DRAFTS.filter((d) => !['hangman', 'guess', 'scramble', 'quiz', 'link'].includes(d.actions[0].command));
    assert.ok(pointsDrafts.every((d) => !d.trigger_config.platforms.includes('youtube')), 'points commands never listen on YouTube');
    eco.stop();
});
