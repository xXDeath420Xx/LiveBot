import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/*
 * Free games page: "Free weekends", "Prime Gaming" and "Game Pass" under Offers never led to a post, and every post
 * named another bot as its source. Each offer that can be switched on is one the bot can post, on the page, in the
 * command and in the guide. No store, Discord or database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const pool = (await import('../utils/db.js')).default;
const { default: FreeGamesManager } = await import('../core/free-games-manager.js');
const { SUBSCRIPTION_TOGGLES } = await import('../dashboard/routes/api/features/free-games.js');
const { default: GOGScraper } = await import('../utils/scrapers/gog-scraper.js');
const { default: SteamScraper } = await import('../utils/scrapers/steam-scraper.js');
const { default: alerts } = await import('../commands/admin/alerts.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const real = pool.execute;
test.after(() => { pool.execute = real; });

const gog = new GOGScraper().normalizeCatalogGame({ id: 7, title: 'A GOG game', slug: 'a_gog_game', productType: 'game', operatingSystems: ['windows'], price: { baseMoney: { amount: '19.99' } } });
const steam = (type) => new SteamScraper().normalizeSteamGame({ steam_appid: 8, name: 'A Steam game', type, is_free: false, platforms: { windows: true }, price_overview: { initial: 1999 } });

test('every offer on the page is one that posts, and every post belongs to an offer on the page', async () => {
    const asked = [];
    pool.execute = async (sql) => { const m = sql.match(/AND (notify_\w+) = 1 AND (filter_\w+) = 1/); if (m) asked.push([m[1], m[2]]); return m ? [[]] : [{ insertId: 1 }]; };
    const m = new FreeGamesManager({});
    for (const game of [gog, steam('game'), steam('dlc')]) await m.getMatchingSubscriptions(await m.createAnnouncement(1, game), game);
    assert.deepEqual(asked, [['notify_free', 'filter_gog'], ['notify_free', 'filter_steam'], ['notify_dlc', 'filter_steam']], 'a giveaway at 100% off is kept, on GOG too');
    assert.deepEqual(SUBSCRIPTION_TOGGLES.kinds.map(([col]) => col).sort(), [...new Set(asked.map(([kind]) => kind))].sort());
});

test('the page, the command and the guide offer the same', () => {
    const page = read('dashboard/views/partials/manage/free-games.ejs');
    const groups = new Function(`return ${page.match(/const fgGroups = (\[[\s\S]*?\n\]);/)[1]}`)();
    assert.deepEqual(groups.map(([, list]) => list.map(([col]) => col)), Object.values(SUBSCRIPTION_TOGGLES).map((list) => list.map(([col]) => col)));
    const filters = alerts.data.toJSON().options.find((g) => g.name === 'freegames').options.find((s) => s.name === 'filters').options.map((o) => o.name);
    assert.deepEqual(filters, ['channel', 'stores', 'platforms', 'free-to-keep', 'dlc']);
    const guide = read('dashboard/content/guides/game-news.js');
    assert.doesNotMatch(guide, /[Ff]ree weekends|Game Pass/);
    for (const [, name] of SUBSCRIPTION_TOGGLES.kinds) assert.ok(guide.includes(`**${name}**`), name);
});

test('a post names the store, not another bot', () => {
    const embed = FreeGamesManager.prototype.buildAnnouncementEmbed.call(null, { title: 'x' }, [gog]).toJSON();
    assert.equal(embed.footer.text, 'GOG');
    for (const f of ['core/free-games-manager.js', 'dashboard/views/partials/manage/free-games.ejs']) assert.doesNotMatch(read(f), /freestuffbot/i, f);
});
