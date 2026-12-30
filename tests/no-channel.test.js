/* A post whose channel cannot be found: a moment without an answer loses nothing, and a channel that is gone can be found in the log. */
import './fixtures/test-log-dir.js';
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);   // made up
const { default: botManager } = await import('../core/bot-manager.js');
import { _setDb } from '../core/feature-config.js';

const G = '100000000000000001', CH = '300000000000000001', SHOPCH = '300000000000000002', USER = '400000000000000001';
let answer = () => null, writes = [], said = [], sent = [], fail = null, tables = {};
const run = async (sql, p = []) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) writes.push([sql, p]);
    return answer(sql, p) ?? (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) ? [{ affectedRows: 1, insertId: 1 }] : [[]]);
};
const real = [pool.execute, pool.query];
pool.execute = run; pool.query = run; _setDb({ execute: run });
for (const level of ['warn', 'error', 'info']) logger[level] = (...a) => { said.push([level, JSON.stringify(a)]); return logger; };
const awake = setInterval(() => {}, 1000);
after(async () => { clearInterval(awake); [pool.execute, pool.query] = real; _setDb(null); await pool.end().catch(() => {}); });

const gone = () => Object.assign(new Error('Unknown Channel'), { code: 10003, status: 404 });
const away = () => Object.assign(new Error('Service Unavailable'), { code: 0, status: 503 });
/** A bot in one server. `fail`: what Discord answers instead of the channel. */
const channel = (id) => ({ id, guildId: G, type: 0, isTextBased: () => true, send: async (m) => { sent.push(m); return { id: '1' }; } });
const guild = { id: G, name: 'Maple', channels: { cache: new Map(), fetch: async (id) => { if (fail) throw fail(); return channel(id); } }, members: { cache: new Map(), me: null, fetch: async () => null }, roles: { cache: new Map() } };
const client = { isDefaultBot: true, user: { id: '9' }, isReady: () => true, guilds: { cache: new Map([[G, guild]]), fetch: async () => guild }, users: { cache: new Map(), fetch: async () => null } };
const manager = { clients: new Map([['1', client]]), guildBotMapping: new Map(), getClientForGuild: () => client, getDefaultClient: () => client, getClient: () => client, allClientEntries: () => [['1', client]] };
global.botManager = manager;
botManager.getClientForGuild = () => client;
const { default: FreeGames } = await import('../core/free-games-manager.js');
const { default: Steam } = await import('../core/steam-watcher-manager.js');
const { default: Coffee } = await import('../core/buymeacoffee-manager.js');
const { default: scraper } = await import('../utils/scrapers/fourthwall-scraper.js');
const { runCycle } = await import('../core/fourthwall-shop-tracker.js');
const { announceResult } = await import('../core/word-game-results.js');
const { postDailyChallenges } = await import('../jobs/habit-tracker-scheduler.js');
const { refreshLeaderboard } = await import('../jobs/cannabis-scheduler.js');
const { runRecapCycle } = await import('../core/weekly-recap-manager.js');
const { rejoinCamp } = await import('../core/voice-camp-manager.js');
const { ingestWebUpload } = await import('../core/showcase-manager.js');
beforeEach(() => { answer = () => null; writes = []; said = []; sent = []; fail = null; tables = {}; });

const warned = () => said.filter(([, text]) => /gone or could not be reached/.test(text) && (text.includes(CH) || text.includes(G)));
const wrote = (re) => writes.filter(([sql]) => re.test(sql));
const feature = (config) => (sql) => (/FROM guild_feature_config/.test(sql) ? [[{ guild_id: G, config: JSON.stringify(config) }]] : null);

// ── a moment without an answer is not a deleted channel ──
const freeGame = async () => {
    const m = new FreeGames(client);
    m.announcementMessage = () => ({ content: 'free' });
    return m.sendNotificationToSubscription({ id: 5, guild_id: G, discord_channel_id: CH }, { id: 8 }, []);
};
test('control: a free game goes to a channel that is gone: closed for this server', async () => {
    fail = gone;
    assert.equal(await freeGame(), true);
    assert.equal(wrote(/free_games_notifications/).length, 1);
});
test('Discord does not answer for a moment: a free game is not marked as delivered, so it is tried again', async () => {
    fail = away;
    const ok = await freeGame();
    assert.equal(wrote(/free_games_notifications/).length, 0);
    assert.equal(ok, false);
});

test('Discord does not answer for a moment: Steam news is not marked as posted, so it is tried again', async () => {
    fail = away;
    const m = new Steam(client);
    m.steamAPI = { getLatestNews: async () => ({ gid: '7', date: 1, title: 'Patch', contents: 'x', url: 'https://example.com' }) };
    await m.checkAppNews({ id: 3, guild_id: G, discord_channel_id: CH, steam_id: '10', steam_name: 'Game', watcher_type: 'app_news' });
    assert.equal(sent.length, 0);
    assert.equal(wrote(/steam_notifications/).length, 0);
});

// ── a channel that is not there: somebody has to be able to find out ──
test('Buy Me a Coffee: the channel is gone, and the supporter is passed over: the log says so', async () => {
    fail = gone;
    await Coffee.prototype._announceType.call(Object.assign(Object.create(Coffee.prototype), { client }), USER, [{ guild_id: G, channel_id: CH }], [{ id: '5', type: 'supporter' }], 0n, 'last_support_id');
    assert.equal(wrote(/bmc_user_links/).length, 1, 'it does not come again');
    assert.notEqual(warned().length, 0);
});

test('a followed shop: the channel is gone: the log says so', async () => {
    const product = (amount) => ({ slug: 'mug', name: 'Mug', image: null, price: { amount, currency: 'USD' }, status: 'available' });
    scraper.getShop = async () => ({ name: 'Shop', products: [product(500)] });
    scraper.getProductDetails = async () => null;
    answer = (sql) => {
        if (/SELECT DISTINCT shop_handle/.test(sql)) return [[{ shop_handle: 'shop' }]];
        if (/FROM fourthwall_tracked_products/.test(sql)) return [[{ slug: 'mug', name: 'Mug', price_minor_units: 1500, currency: 'USD', variants_json: '[{"id":"a"}]', images_json: '[]', last_status: 'available' }]];
        if (/SELECT \* FROM fourthwall_tracked_shops/.test(sql)) return [[{ id: 1, guild_id: G, channel_id: CH, notify_price_drops: 1, notify_sale: 1 }]];
        return null;
    };
    await runCycle();
    assert.equal(sent.length, 1, `control: with its channel the price is posted ${JSON.stringify(said)}`);
    fail = gone; said = [];
    await runCycle();
    assert.notEqual(warned().length, 0);
});

test('"Announce results in" of the word games is gone: the log says so', async () => {
    fail = gone;
    answer = feature({ enabled: 1, announce_channel_id: CH });
    assert.equal(await announceResult({ client, guildId: G, sourceChannelId: SHOPCH, embed: {} }), false);
    assert.notEqual(warned().length, 0);
});

test('the channel for the daily challenges is gone: the log says so', async () => {
    fail = gone;
    answer = feature({ enabled: 1, daily_challenge_channel_id: CH });
    assert.equal(await postDailyChallenges(), 0);
    assert.notEqual(warned().length, 0);
});

test('the channel of the toke leaderboard is gone: the log says so', async () => {
    fail = gone;
    assert.equal(await refreshLeaderboard(G, CH), 'no-channel');
    assert.notEqual(warned().length, 0);
});

test('the channel of the weekly recap is gone: the log says so', async () => {
    fail = gone;
    answer = (sql) => (/FROM weekly_recap_config/.test(sql) ? [[{ guild_id: G, channel_id: CH, enabled: 1, day_of_week: 1, hour: 9, last_posted_at: new Date('2026-01-01') }]] : null);
    await runRecapCycle();
    assert.equal(wrote(/weekly_recap_config/).length, 0, 'it was due');
    assert.notEqual(warned().length, 0);
});

test('the voice channel to stay in is gone: the log says so', async () => {
    fail = gone;
    answer = (sql) => (/FROM music_config/.test(sql) ? [[{ guild_id: G, twenty_four_seven: 1, default_voice_channel_id: CH }]] : null);
    await rejoinCamp(client, { nodes: { get: () => null } }, G);
    assert.notEqual(warned().length, 0);
});

test('an upload for the showcase whose channel is gone is not reported as posted', async () => {
    fail = gone;
    const wav = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'own-')), 'a.wav'), data = Buffer.alloc(16000), head = Buffer.alloc(44);
    head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
    head.writeUInt32LE(8000, 24); head.writeUInt32LE(16000, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
    fs.writeFileSync(wav, Buffer.concat([head, data]));
    const result = await ingestWebUpload({ inputPath: wav, name: 'a.wav', size: 16044, guildId: G, channelId: CH, creatorId: USER, title: 'A' }).catch((err) => ({ error: err.message }));
    assert.equal(sent.length, 0);
    assert.ok(/channel/i.test(result.error ?? '') || result.posted === false || warned().length, JSON.stringify(result));
});

test('a server whose own bot is still starting is tried again; one the bot has left is closed', async () => {
    fail = () => Object.assign(new Error('Missing Access'), { code: 50001, status: 403 });
    assert.equal(await freeGame(), true);
    manager.guildBotMapping.set(G, '1');
    manager.getClient = () => null;
    try { assert.equal(await freeGame(), false); } finally { manager.guildBotMapping.clear(); manager.getClient = () => client; }
});

test('Steam: a watcher whose channel could not be reached stays due; with a channel that is gone it goes on', async () => {
    const m = new Steam(client);
    m.steamAPI = { getLatestNews: async () => ({ gid: '7', date: 1, title: 'Patch', contents: 'x', url: 'https://example.com' }) };
    const watcher = { id: 3, guild_id: G, discord_channel_id: CH, steam_id: '10', steam_name: 'Game', watcher_type: 'app_news' };
    fail = away;
    await m.checkWatcher(watcher);
    assert.equal(writes.length, 0);
    fail = gone;
    await m.checkWatcher(watcher);
    assert.deepEqual([wrote(/steam_notifications/).length, wrote(/UPDATE steam_watchers/).length], [1, 1]);
});
