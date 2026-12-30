import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

/*
 * Free games (core/free-games-manager.js). Steam and Prime Gaming name no end date, so a game stayed on the "free now"
 * list for good, and a game that was given away again months later was never announced. No store, Discord or database:
 * the four tables are small arrays, and the hours and days are read from the queries themselves.
 */
const pool = (await import('../utils/db.js')).default;
const { default: FreeGamesManager, currentFreeGames } = await import('../core/free-games-manager.js');

const HOUR = 3600_000, DAY = 24 * HOUR;
let now, products, announcements, seen;
const agoIn = (sql, unit) => now - Number(sql.match(new RegExp(`INTERVAL (\\d+) ${unit}`))[1]) * (unit === 'DAY' ? DAY : HOUR);
const realExecute = pool.execute;
test.after(() => { pool.execute = realExecute; });
pool.execute = async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, is_active, updated_at <')) {
        const p = products.find((x) => x.external_id === params[0]);
        return [p ? [{ id: p.id, is_active: p.is_active, long_gone: p.updated_at < agoIn(s, 'DAY') ? 1 : 0 }] : []];
    }
    if (s.startsWith('INSERT INTO free_games_products')) {
        const p = { id: products.length + 1, external_id: params[0], title: params[1], store: params[3], kind: params[4], until_date: params[15], is_active: 1, updated_at: now, created_at: now };
        products.push(p);
        return [{ insertId: p.id }];
    }
    if (s.startsWith('UPDATE free_games_products SET is_active = 0')) {
        assert.match(s, /updated_at = updated_at/, 'marking a game as over does not count as seeing it');
        for (const p of products) if (p.store === params[0] && p.is_active && p.updated_at < agoIn(s, 'HOUR')) p.is_active = 0;
        return [{}];
    }
    if (s.startsWith('UPDATE free_games_products SET')) {
        const p = products.find((x) => x.id === params.at(-1));
        if (/is_active = 1/.test(s)) p.is_active = 1;
        p.updated_at = now;
        return [{}];
    }
    if (s.startsWith('SELECT title, store, kind')) {
        return [products.filter((p) => p.updated_at > agoIn(s, 'HOUR') && (!p.until_date || p.until_date > now))];
    }
    if (s.startsWith('INSERT INTO free_games_announcements')) { announcements.push({ id: announcements.length + 1, title: params[0], published_at: now }); return [{ insertId: announcements.length }]; }
    if (s.startsWith('SELECT s.game_key FROM free_games_seen')) {
        const [announcementId, guildId, ...keys] = params;
        const at = announcements.find((a) => a.id === announcementId).published_at;
        const from = at - Number(s.match(/INTERVAL (\d+) DAY/)[1]) * DAY;
        assert.match(s, /source = 'incumbent' OR s\.seen_at < a\.published_at/);
        return [seen.filter((r) => r.guild_id === guildId && keys.includes(r.game_key) && r.seen_at > from && (r.source === 'incumbent' || r.seen_at < at))];
    }
    if (s.startsWith('INSERT INTO free_games_seen')) {
        const [guild_id, game_key, , source] = params;
        const row = seen.find((r) => r.guild_id === guild_id && r.game_key === game_key);
        if (row) Object.assign(row, { source, seen_at: /seen_at = NOW\(\)/.test(s) ? now : row.seen_at });
        else seen.push({ guild_id, game_key, source, seen_at: now });
        return [{}];
    }
    if (s.startsWith('SELECT 1 FROM free_games_scraper_cache')) return [[{ 1: 1 }]];
    return [{ insertId: 1 }];
};
test.beforeEach(() => { now = Date.UTC(2026, 11, 29); products = []; announcements = []; seen = []; });

const game = (n, over = {}) => ({ external_id: `steam_${n}`, title: `Game ${n}`, store: 'steam', kind: 'game', url: `https://store.steampowered.com/app/${n}`, until_date: null, ...over });
const m = new FreeGamesManager({});
const titles = async () => (await currentFreeGames()).map((p) => p.title);

test('a game leaves the list once the store stops giving it away', async () => {
    await m.saveCheck('steam', [game(1), game(2)]);
    assert.deepEqual(await titles(), ['Game 1', 'Game 2']);
    now += 2 * HOUR;
    await m.saveCheck('steam', [game(2)]);
    assert.deepEqual(await titles(), ['Game 1', 'Game 2'], 'one missed check is not the end');
    now += 2 * HOUR;
    await m.saveCheck('steam', [game(2)]);
    assert.deepEqual(await titles(), ['Game 2']);
    assert.deepEqual(products.map((p) => p.is_active), [0, 1]);
});

test('an end date in the past takes a game off too, and a check without an answer ends nothing', async () => {
    await m.saveCheck('steam', [game(1), game(3, { until_date: now - HOUR })]);
    assert.deepEqual(await titles(), ['Game 1']);
    now += 10 * HOUR;
    await m.saveCheck('steam', []);
    assert.equal(products[0].is_active, 1, 'a scraper that fails gives an empty list; that is not "nothing is free any more"');
    assert.deepEqual(await titles(), [], 'but nobody is told it is free without a check that saw it');
});

test('a game is announced once per giveaway, and again when a later one starts', async () => {
    const made = async (...games) => (await m.saveCheck('steam', games)).length;
    assert.equal(await made(game(1), game(2)), 2);
    now += HOUR;
    assert.equal(await made(game(1), game(2)), 0);
    now += 5 * HOUR;
    assert.equal(await made(game(2)), 0);
    now += 2 * DAY;
    assert.equal(await made(game(1), game(2)), 0, 'back after two days: the same giveaway');
    now += 5 * HOUR;
    await made(game(2));
    now += 60 * DAY;
    assert.equal(await made(game(1), game(2)), 1, 'back after two months: a new one');
    assert.deepEqual(announcements.map((a) => a.title), ['Game 1', 'Game 2', 'Game 1']);
});

test('a store that could not be read for weeks does not bring all its games back as news', async () => {
    await m.saveCheck('prime', [game(1, { store: 'prime' }), game(2, { store: 'prime' })]);
    for (let i = 0; i < 20; i++) { now += DAY; await m.saveCheck('prime', []); }
    assert.equal((await m.saveCheck('prime', [game(1, { store: 'prime' }), game(2, { store: 'prime' })])).length, 0);
});

test('an earlier post about the same game does not stop the new one, a recent one does', async () => {
    const guild = '100000000000000001', g = [game(1)];
    await m.recordSeen(guild, g);
    now += 60 * DAY;
    announcements.push({ id: 1, title: 'Game 1', published_at: now });
    assert.equal(await m.guildHasSeenProducts(guild, g, 1), false, 'two months ago: another giveaway');
    now += HOUR;
    await m.recordSeen(guild, g);
    assert.equal(await m.guildHasSeenProducts(guild, g, 1), false, 'a second channel of the same server gets this announcement too');
    now += DAY;
    announcements.push({ id: 2, title: 'Game 1', published_at: now });
    assert.equal(await m.guildHasSeenProducts(guild, g, 2), true, 'yesterday: the same giveaway, listed under a new number');
    const taken = '100000000000000002';
    seen.push({ guild_id: taken, game_key: 'steam:1', source: 'incumbent', seen_at: now + HOUR });
    assert.equal(await m.guildHasSeenProducts(taken, g, 2), true, 'the bot we replaced has posted it');
});
