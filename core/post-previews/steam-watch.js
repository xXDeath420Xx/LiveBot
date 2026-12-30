/*
 * Steam Watch: one post for every kind of watch this server has (news, prices, Workshop items, free weekends, Valve), made by the functions that post them, for
 * the watch that was added last. Prices are in the currency the form has now.
 */
import pool from '../../utils/db.js';
import SteamAPIService from '../../utils/services/steam-api.js';
import SteamWatcherManager from '../steam-watcher-manager.js';
import { caught } from './capture.js';
import { fromSite } from './outside.js';

const REGION = /^[a-z]{2}$/;
const KINDS = ['app_news', 'app_price', 'app_workshop', 'free_promotions', 'valve_news'];
const NEWS = { title: 'Example update', url: 'https://store.steampowered.com/news/', contents: 'The first part of the news, so that members can read the changes without leaving Discord.', date: 1_767_000_000 };
const ITEM = { publishedfileid: '1', title: 'Example item', short_description: 'The first part of its description.', creator: null, time_created: 1_767_000_000, time_updated: 1_767_000_000, tags: ['Example'] };

/** The watcher's posts, handed over instead of posted. */
function posted(run) {
    return caught((channel) => {
        const manager = Object.create(SteamWatcherManager.prototype);
        manager.getChannel = async () => channel;
        return run(manager, channel);
    });
}

/** What Steam has for one watch: { messages, real }. */
async function postOf(watcher, region) {
    const steam = new SteamAPIService();
    const id = watcher.steam_id;
    if (watcher.watcher_type === 'app_price') {
        const now = await fromSite(`steam-price:${id}:${region}`, () => steam.getAppPrice(id, region));
        const price = now?.known ? now : { is_free: false, currency: 'USD', final: 1999, discount_percent: 0, formatted: '$19.99' };
        return { real: !!now?.known, priceless: !!now?.why && !now.known, messages: await posted((m) => m.sendPriceNotification(watcher, price, { final: Math.round(price.final * 1.25) })) };
    }
    if (watcher.watcher_type === 'free_promotions') {
        const free = (await fromSite('steam-free', () => steam.getFreePromotions()))?.[0];
        return { real: !!free, messages: await posted((m) => m.sendFreePromotionNotification(watcher, free ?? { app_id: '730', name: 'Example game', type: 'free_weekend' })) };
    }
    if (watcher.watcher_type === 'app_workshop') {
        const items = await fromSite(`steam-workshop:${id}`, () => steam.getWorkshopItems(id, { sort: 'newest' }));
        const item = items?.find((i) => !i.banned && !i.maybe_inappropriate_sex);
        return { real: !!item, messages: await posted((m, channel) => { m.steamAPI = steam; return m.sendWorkshopNotification(watcher, channel, [{ item: item ?? ITEM }], [], []); }) };
    }
    const valve = watcher.watcher_type === 'valve_news';
    const news = await fromSite(`steam-news:${valve ? 'valve' : id}`, async () => (valve ? (await steam.getValveNews(1))[0] : steam.getLatestNews(id)));
    return { real: !!news, messages: await posted((m) => m.sendNewsNotification(watcher, news ?? NEWS, valve ? 'Valve News' : null)) };
}

export default {
    async settings({ guild, form }) {
        const [watchers] = await pool.execute('SELECT * FROM steam_watchers WHERE guild_id = ? ORDER BY is_enabled DESC, id DESC LIMIT 200', [guild.id]);
        const [[saved]] = await pool.execute('SELECT currency FROM steam_guild_settings WHERE guild_id = ?', [guild.id]);
        const region = form.text('currency', saved?.currency, 2) ?? 'us';
        const on = watchers.filter((w) => Number(w.is_enabled));
        return { any: watchers.length > 0, on, region: REGION.test(region) ? region : 'us', watched: KINDS.map((kind) => (on.length ? on : watchers).find((w) => w.watcher_type === kind)).filter(Boolean) };
    },
    channel: (s) => s.watched[0]?.discord_channel_id ?? null,
    next: async (s) => {
        if (!s.any) return { missing: ['choose "Watch a game" on this page'], alone: true };
        if (!s.on.length) return { missing: ['every game here is paused'] };
        return `when there is news of ${s.on.length === 1 ? s.on[0].steam_name ?? 'the game you watch' : `one of the ${s.on.length} games you watch`}`;
    },
    async build(s) {
        const watched = s.watched.length ? s.watched : [{ id: 0, watcher_type: 'app_price', steam_id: '730', steam_name: 'Example game', mention_role_ids: null, mention_user_ids: null }];
        const posts = await Promise.all(watched.map((w) => postOf(w, s.region)));
        const [message, ...more] = posts.flatMap((p) => p.messages);
        const namesOf = (list) => [...new Set(list.map((w) => w.steam_name).filter(Boolean))].join(', ');
        const names = namesOf(watched.filter((w, i) => !posts[i].priceless));
        const without = namesOf(watched.filter((w, i) => posts[i].priceless));
        const price = without ? `Steam shows no price for ${without}, so that post is made up and none will come for now.` : watched.some((w) => w.watcher_type === 'app_price') ? 'The old price is made up.' : null;
        return { message, more, also: price, ...(posts.some((p) => p.real) && s.watched.length ? { from: `what Steam has now for ${names || 'the games you watch'}` } : { example: without ? 'nothing here has a price at Steam' : s.watched.length ? 'Steam did not answer just now, so it is made up' : 'no game is watched yet, so it is made up' }) };
    },
};
