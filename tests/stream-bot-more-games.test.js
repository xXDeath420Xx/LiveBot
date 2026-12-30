import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openPage, renderPage } from './fixtures/page-script.js';
import { createExtraGames } from '../core/stream-bot/extras/games.js';
import { extrasWithDefaults, LIMITS } from '../core/stream-bot/extras/settings.js';
import { extraDrafts } from '../core/stream-bot/extras/seed.js';

/*
 * Auctions and emote bingo from the dashboard, and the balances of a streamer's own currencies on the viewer page (SBOT-29): both could
 * only be used in chat. No database, no chat, no network.
 */
const bidCommand = (o = {}) => ({ ...extraDrafts()[0], id: 9, enabled: true, ...o });
function box({ settings = {}, automations = [bidCommand()], balances = new Map() } = {}) {
    const said = [];
    const s = extrasWithDefaults({ auction: { enabled: true, minBid: 10 }, bingo: { enabled: true, emotes: ['Kappa', 'LUL'], prize: 25 }, currencies: [{ key: 'gems', name: 'gems', enabled: true }, { key: 'shells', name: 'shells', enabled: false }], ...settings });
    const games = createExtraGames({
        store: { getSettingsKey: async () => s, setSettingsKey: async () => {}, listAutomations: async () => automations }, timers: false, rng: () => 0,
        io: { channelsFor: async () => [{ platform: 'twitch', platform_user_id: '9', login: 'maple' }, { platform: 'kick', platform_user_id: '7', login: 'maple' }], sendChat: async (m) => { said.push([m.platform, m.text]); return { ok: true }; } },
        viewersRef: { current: null },
        cstore: { available: async () => true, forViewer: async (pid, id) => [...balances].filter(([k]) => k.startsWith(`${id}:`)).map(([k, balance]) => ({ currency: k.split(':')[1], balance })),
            change: async (pid, id, key, d) => { const k = `${id}:${key}`; balances.set(k, Math.max(0, (balances.get(k) || 0) + d)); return { ok: true, balance: balances.get(k) }; } },
    });
    return { games, said };
}
const p = { id: 1 };

test('an auction from the dashboard is the moderator\'s auction, said in both chats; closing it says who won', async () => {
    const { games, said } = box({ automations: [bidCommand({ name: 'Bieten', trigger_config: { match: { mode: 'command', text: '!bieten' } } })] });
    const r = await games.openAuction(p, { item: '  Pick the  next game ', seconds: 5 }, 'Juniper');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(said.map((x) => x[0]), ['twitch', 'kick']);
    assert.match(said[0][1], /Auction open for Pick the next game: bid with !bieten and .*\(at least 10\)\. It closes in 15 seconds/, 'the word this channel really has');
    assert.equal(games.status(1).auction.item, 'Pick the next game');
    assert.match((await games.openAuction(p, { item: 'Another' })).error, /already open/);
    said.length = 0;
    const closed = await games.closeAuction(p);
    assert.match(closed.text, /closed with no bids/);
    assert.deepEqual(said, [['twitch', closed.text], ['kick', closed.text]]);
    assert.equal((await games.closeAuction(p)).ok, false);
});

test('it is refused with the reason when nobody could take part', async () => {
    assert.match((await box({ settings: { auction: { enabled: false } } }).games.openAuction(p, { item: 'x' })).error, /Auctions are off/);
    assert.match((await box({ automations: [bidCommand({ enabled: false })] }).games.openAuction(p, { item: 'x' })).error, /!bid command is not switched on/);
    assert.match((await box({ automations: [] }).games.openAuction(p, { item: 'x' })).error, /!bid command is not switched on/);
    assert.match((await box().games.openAuction(p, { item: ' ' })).error, /what the auction is for/);
    assert.match((await box({ settings: { bingo: { enabled: false } } }).games.startBingo(p)).error, /Emote bingo is off/);
});

test('bingo starts with a prize of its own and stops, both said in chat; the command in chat still works as before', async () => {
    const { games, said } = box();
    assert.match((await games.startBingo(p, { prize: '500' })).text, /Kappa LUL\. Send just that emote to win 500 points/);
    assert.equal(games.status(1).bingo.prize, 500);
    assert.match((await games.stopBingo(p)).text, /The emote was Kappa/);
    assert.equal(said.length, 4);
    const mod = { platform: 'twitch', type: 'chat', user: { id: '1', name: 'Mod', roles: ['moderator'] } };
    assert.match((await games.run(p, 'bingo', { ev: mod, input: 'start' })).reply, /to win 25 points/);
    assert.match((await games.run(p, 'bingo', { ev: mod, input: 'stop' })).reply, /Bingo stopped/);
    assert.equal(said.length, 4, 'a command is answered by the command, not twice');
    assert.match((await games.run(p, 'auction', { ev: mod, input: 'open' })).reply, /^Use it like this/);
    assert.match((await games.run(p, 'auction', { ev: mod, input: 'open 60 Next game' })).reply, /Auction open for Next game.*60 seconds/);
});

test('balances: one per account and currency that is on; a change keeps what was earned meanwhile', async () => {
    const balances = new Map([['40:gems', 12]]);
    const { games } = box({ balances });
    const rows = [{ id: 40, platform: 'twitch' }, { id: 61, platform: 'kick' }, { id: 70, platform: 'youtube' }];
    assert.deepEqual((await games.balances(1, rows)).map((b) => [b.viewerId, b.key, b.balance]), [[40, 'gems', 12], [61, 'gems', 0]]);
    balances.set('40:gems', 15);   // three messages while the page was open
    assert.equal((await games.setBalance(1, rows[0], 'gems', { from: '12', to: '20' })).balance, 23);
    assert.equal((await games.setBalance(1, rows[0], 'shells', { from: 0, to: 5 })).ok, false, 'that currency is off');
    assert.equal((await games.setBalance(1, rows[2], 'gems', { from: 0, to: 5 })).ok, false, 'YouTube viewers hold none');
    assert.match((await games.setBalance(1, rows[0], 'gems', { from: 12, to: '-4' })).error, /whole number/);
});

const moreLocals = (status) => ({ active: 'community', section: 'more', pageTitle: 'More games', profile: { id: 7 }, ready: true, currenciesReady: true, settings: extrasWithDefaults(null), limits: LIMITS, currency: 'leaves', status, commands: [] });
test('the page: Open and Start while nothing runs, the state and Close while something does', async () => {
    const auction = { item: 'Next game', bids: 2, high: { name: 'Wren', amount: 40 }, endsAt: '2026-11-20T20:00:00Z' };
    const page = await openPage({ view: 'stream-bot/community-more', scripts: ['stream-bot-extras.js'], locals: moreLocals({ auction: null, bingo: null }), routes: {
        'POST /stream/bot/api/extras/auction/open': { ok: true, message: 'Auction open for Next game', status: { auction, bingo: null } }, 'POST /stream/bot/api/extras/auction/close': { ok: true, message: 'Wren won', status: { auction: null, bingo: null } },
        'POST /stream/bot/api/extras/bingo/start': { status: 409, ok: false, error: 'Emote bingo is off. Switch it on above and save first.' }, 'GET /stream/bot/api/extras/status': { ok: true, status: { auction, bingo: null } } } });
    const hidden = () => ['auction-open', 'auction-running', 'bingo-start', 'bingo-running'].map((k) => page.$(`#sbx-${k}`).hidden);
    assert.deepEqual(hidden(), [false, true, false, true]);
    page.$('#sbx-auction-item').value = 'Next game';
    await page.submit(page.$('#sbx-auction-open'));
    assert.deepEqual(page.fetched[0].body, { item: 'Next game', seconds: '120' });
    assert.deepEqual(hidden(), [true, false, false, true]);
    assert.match(page.text('#sbx-auction-state'), /Next game: 2 bids, Wren leads with 40/);
    await page.submit(page.$('#sbx-bingo-start'));
    assert.match(page.text('#sbx-live-status'), /Emote bingo is off/);
    await page.click(page.$('#sbx-auction-close'));
    assert.deepEqual([hidden()[0], page.text('#sbx-auction-state')], [false, 'No auction is open.']);
});

test('a bidder\'s name cannot close the page\'s data block', async () => {
    const html = await renderPage('stream-bot/community-more', moreLocals({ auction: { item: '</script><b>x</b>', bids: 1, high: { name: '<img src=x>', amount: 1 }, endsAt: '2026-11-20T20:00:00Z' }, bingo: null }));
    const data = html.match(/id="sbx-live-data">([\s\S]*?)<\/script>/)[1];
    assert.deepEqual([JSON.parse(data).auction.item, /<img src=x>|<b>x/.test(html)], ['</script><b>x</b>', false]);
});

test('the viewer page: balances are there only when the streamer has currencies, and saving sends what was shown', async () => {
    const { viewersDemo } = await import('../scripts/site-shots/stream-bot-viewers-demo.mjs');
    const V = (await viewersDemo({ root: new URL('..', import.meta.url).pathname })).viewer;
    assert.doesNotMatch(await renderPage(V.template, V.locals), /Your own currencies/);
    const balances = [{ viewerId: 40, platform: 'twitch', key: 'gems', name: 'gems', balance: 12 }, { viewerId: 61, platform: 'kick', key: 'gems', name: 'gems', balance: 0 }];
    const page = await openPage({ view: V.template, locals: { ...V.locals, balances }, scripts: ['stream-bot-viewers.js'], routes: { 'PUT /stream/bot/api/viewers/40/currency': { ok: true, balance: 23 } } });
    assert.deepEqual(page.$$('[data-balance] label').map((l) => l.textContent), ['gems (Twitch)', 'gems (Kick)']);
    const f = page.$('[data-id="40"]');
    f.querySelector('input').value = '20';
    await page.submit(f);
    assert.deepEqual(page.fetched[0].body, { currency: 'gems', from: '12', to: '20' });
    assert.deepEqual([f.getAttribute('data-from'), page.text('#sbv-cur-status')], ['23', 'Saved: 23 gems.']);
});
