import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/*
 * Steam price watchers (core/steam-watcher-manager.js, utils/services/steam-api.js). Prices were saved under "USD" and
 * looked up under "us", so a watcher never posted. No Steam, Discord or database: the answer of the store, the price
 * table and the clock are stand-ins.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const { default: SteamAPIService } = await import('../utils/services/steam-api.js');
const { default: SteamWatcherManager } = await import('../core/steam-watcher-manager.js');
const steamCommand = await import('../commands/info/media/steam.js');
const { addWatcher } = await import('../core/steam-watchers.js');
const { default: page } = await import('../core/page-lists/steam.js');

let now, history, region, store, rows, saved;
const real = { execute: pool.execute, query: pool.query, request: SteamAPIService.prototype.cachedRequest };
test.after(() => { pool.execute = real.execute; pool.query = real.query; SteamAPIService.prototype.cachedRequest = real.request; });
pool.execute = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ');
    if (/INSERT INTO steam_price_history/.test(s)) { history.push({ app_id: params[0], currency: params[1], price_cents: params[2], discount_percent: params[3], final_price_cents: params[4], recorded_at: now }); return [{}]; }
    if (/FROM steam_price_history/.test(s)) {
        const until = /recorded_at <= \?/.test(s) ? params[2].getTime() : Infinity;
        return [history.filter((r) => r.app_id === params[0] && r.currency === params[1] && r.recorded_at <= until).slice(-1)];
    }
    if (/FROM steam_guild_settings/.test(s)) return [[{ currency: region }]];
    if (/INSERT INTO steam_watchers/.test(s)) { rows.push({ id: rows.length + 1, watcher_type: params[2], steam_id: params[3], steam_name: params[4], discord_channel_id: params[1], is_enabled: 1 }); return [{ insertId: rows.length }]; }
    if (/SELECT \* FROM steam_watchers WHERE id/.test(s)) return [rows.filter((r) => r.id === params[0])];
    if (/SELECT \* FROM steam_watchers/.test(s)) return [rows];
    return [[]];
};
// The answers Steam gave before (steam_cache), by the address they came from
pool.query = async (sql, [keys]) => {
    assert.match(sql, /FROM steam_cache WHERE cache_key IN/);
    return [saved.filter((r) => keys.includes(r.cache_key))];
};
const remember = (url, answer) => saved.push({ cache_key: createHash('md5').update(url).digest('hex'), data: JSON.stringify(answer) });
const asked = [];
SteamAPIService.prototype.cachedRequest = async (url) => { asked.push(url); return store; };
const price = (initial, discount) => ({ 10: { success: true, data: { name: 'A game', is_free: false, price_overview: {
    currency: 'USD', initial, final: Math.round(initial * (100 - discount) / 100), discount_percent: discount,
    initial_formatted: discount ? `$${(initial / 100).toFixed(2)}` : '', final_formatted: `$${(initial * (100 - discount) / 10000).toFixed(2)}` } } } });
test.beforeEach(() => { now = Date.UTC(2026, 11, 1); history = []; region = 'us'; store = price(6999, 0); asked.length = 0; rows = []; saved = []; });

/** A watcher in one server: check() looks once, five minutes later than the last look. */
function watcher() {
    const m = new SteamWatcherManager({});
    const sent = [];
    m.getChannel = async () => ({ send: async (p) => { sent.push(p.content); } });
    m.recordNotification = async () => {};
    const row = { id: 1, guild_id: '100000000000000001', steam_id: '10', steam_name: 'A game', watcher_type: 'app_price', last_checked_at: null };
    return { sent, check: async () => { now += 5 * 60_000; await m.checkAppPrice(row); row.last_checked_at = new Date(now); } };
}

test('a sale is posted once, and so is its end', async () => {
    const w = watcher();
    await w.check(); await w.check();
    assert.deepEqual(w.sent, [], 'the first look only notes the price');
    store = price(6999, 75);
    await w.check(); await w.check(); await w.check();
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0], /^\*\*A game - 75% OFF\*\*\n\n~~\$69\.99~~ → \*\*\$17\.50\*\*/);
    store = price(6999, 0);
    await w.check(); await w.check();
    assert.equal(w.sent.length, 2);
    assert.match(w.sent[1], /Now: \*\*\$69\.99\*\*\nPreviously: \$17\.50/);
    assert.equal(history.length, 3, 'one row per price, not one per check');
});

test('every server is told, also when another one or the price command saw the new price first', async () => {
    const a = watcher(), b = watcher();
    await a.check(); await b.check();
    store = price(6999, 50);
    now += 60_000;
    await new SteamAPIService().getAppPrice('10', 'us');
    await a.check(); await b.check(); await a.check(); await b.check();
    assert.deepEqual([a.sent.length, b.sent.length], [1, 1]);
});

test('no answer from Steam is not a price of zero; a game that becomes free is', async () => {
    const w = watcher();
    await w.check();
    store = null; await w.check();
    store = { 10: { success: false } }; await w.check();
    store = price(6999, 0); await w.check();
    assert.deepEqual(w.sent, []);
    assert.equal(history.length, 1);
    store = { 10: { success: true, data: { name: 'A game', is_free: true } } };
    await w.check(); await w.check();
    assert.equal(w.sent.length, 1);
    assert.match(w.sent[0], /Now FREE/);
});

test('Europe is asked for by a country Steam knows', async () => {
    region = 'eu';
    await watcher().check();
    assert.match(asked[0], /appids=10&cc=de$/);
});

test('/media steam price answers for a game that is on sale', async () => {
    store = price(6999, 75);
    let reply;
    const interaction = { deferReply: async () => {}, editReply: async (p) => { reply = p; }, guild: { id: '100000000000000001' }, options: { getString: () => '10', getSubcommand: () => 'price' } };
    await (steamCommand.execute || steamCommand.default.execute)(interaction);
    const fields = reply.embeds[0].toJSON().fields.map((f) => f.value);
    assert.deepEqual(fields, ['**75% OFF**', '~~$69.99~~', '**$17.50**']);
});

const G = '100000000000000001', CH = '100000000000000002';
const game = (more) => ({ 10: { success: true, data: { name: 'A game', is_free: false, ...more } } });
const NONE = [
    ['free', { is_free: true }, /^This game is free/],
    ['not out yet', { release_date: { coming_soon: true }, packages: [1] }, /^This game is not out yet/],
    ['sold only in packages', { packages: [1, 2], release_date: { coming_soon: false } }, /^Steam sells this game only in packages/],
    ['not sold', {}, /^Steam shows no price for this game in your currency/],
];

test('whoever adds a price watch for a game without a price reads why, on the page and by command', async () => {
    const add = (type = 'app_price') => page.add({ guildId: G, guild: null }, { watcher_type: type, game: '10', discord_channel_id: CH });
    for (const [what, data, words] of NONE) {
        store = game(data);
        assert.match((await add()).say.replace(/^Added\. /, ''), words, what);
        assert.match((await addWatcher(G, { type: 'app_price', game: '10', channelId: CH })).note, words, what);
        assert.doesNotMatch((await add('app_news')).say, words, 'its news come all the same');
    }
    store = price(6999, 0);
    assert.match((await add()).say, /^Added\. The bot looks within five minutes/);

    store = game({ packages: [1] });
    let reply;
    const channel = { id: CH, name: 'games', guild: { id: G }, guildId: G, type: 0, isTextBased: () => true, toString: () => `<#${CH}>`, permissionsFor: () => ({ has: () => true }) };
    const guild = { id: G, ownerId: '300000000000000001', channels: { cache: new Map([[CH, channel]]), fetch: async () => channel }, members: { cache: new Map() } };
    const member = { id: '300000000000000001', permissions: { has: () => true }, roles: { highest: { position: 9 } } };
    const typed = (sub) => (steamCommand.execute || steamCommand.default.execute)({
        deferReply: async () => {}, editReply: async (p) => { reply = p; }, reply: async (p) => { reply = p; }, guild, guildId: G, member, user: { id: member.id }, memberPermissions: member.permissions,
        options: { getString: (n) => (n === 'app' ? '10' : 'app_price'), getChannel: (n) => (sub === 'watch' ? channel : null), getRole: () => null, getSubcommand: () => sub },
    });
    await typed('watch');
    assert.match(reply.embeds[0].toJSON().fields.find((f) => f.name === 'No price').value, NONE[2][2]);
    await typed('price');
    assert.deepEqual(reply.embeds[0].toJSON().fields.map((f) => f.value), ['Sold only in packages']);
    rows = rows.slice(-1);
    remember('https://store.steampowered.com/api/appdetails?appids=10&cc=us', store);
    await typed('watchers');
    assert.match(reply.embeds[0].toJSON().fields[0].value, /\*\*No price:\*\* Steam sells this game only in packages/);
});

test('the list says which price watches can post nothing, and does not ask Steam for it', async () => {
    const row = (over = {}) => ({ id: 1, watcher_type: 'app_price', steam_id: '10', steam_name: 'A game', discord_channel_id: CH, is_enabled: 1, ...over });
    const url = (cc) => `https://store.steampowered.com/api/appdetails?appids=10&cc=${cc}`;
    rows = [row(), row({ id: 2, watcher_type: 'app_news' }), row({ id: 3, is_enabled: 0 }), row({ id: 4, steam_id: '11' })];
    const list = async () => (await page.rows({ guildId: G })).map((r) => [r.state?.[0] ?? null, r.facts.at(-1)]);
    for (const [what, data, words] of NONE) {
        saved = []; remember(url('us'), game(data));
        const [priced, news, paused, unknown] = await list();
        assert.equal(priced[0], 'No price', what);
        assert.match(priced[1], words, what);
        assert.deepEqual([news, unknown], [[null, 'Nothing posted yet'], [null, 'Nothing posted yet']], 'news are not about a price, and where Steam never answered nothing is claimed');
        assert.equal(paused[0], 'Paused');
    }
    saved = []; remember(url('us'), price(6999, 0));
    assert.deepEqual((await list())[0], [null, 'Nothing posted yet'], 'a game with a price');
    saved = []; remember(url('us'), { 10: { success: false } });
    assert.deepEqual((await list())[0], [null, 'Nothing posted yet'], 'no answer is not "no price"');
    region = 'eu'; saved = []; remember(url('de'), game({})); remember(url('us'), price(6999, 0));
    assert.equal((await list())[0][0], 'No price', 'in the currency of the server');
    assert.deepEqual(asked, []);
});
