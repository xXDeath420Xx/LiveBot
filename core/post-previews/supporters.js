/*
 * What is posted about people who support somebody: Ko-fi, Buy Me a Coffee, Throne wishlists, the community support summary and shoutouts.
 * Who gave what is not kept, so payments are shown with an example.
 */
import pool from '../../utils/db.js';
import { summaryPost } from '../../jobs/community-support-rotation.js';
import BuyMeACoffeeManager from '../buymeacoffee-manager.js';
import { getConfig as communityConfig, getLeaderboard, resolveTwitchUsername } from '../community-support-manager.js';
import { getConfig as kofiConfig, thankYouMessages } from '../kofi-manager.js';
import { DEFAULT_MESSAGE, shoutoutChannel } from '../shoutout-list.js';
import { findBlockedStreamer } from '../streamer-blocklist.js';
import { getCachedWishlist, postContributionNotifications, postGiftNotifications, postMilestoneNotifications, postNewItemNotifications, postPriceChangeNotifications, postRemovedItemNotifications } from '../throne-manager.js';
import { caught } from './capture.js';
import { formOf } from './form.js';
import goLive, { lastStream } from './go-live.js';
import { serverTime } from './when.js';

const EXAMPLE_NAME = 'Alex';

/** The Twitch name the summary puts behind a member: none for a streamer this server has blocked, as on the first of the month. */
async function twitchNameOf(guildId, userId) {
    const known = await resolveTwitchUsername(guildId, userId, { lookOnly: true });
    return known && !await findBlockedStreamer(guildId, { platform: 'twitch', platformUserId: known.twitchId, username: known.username }) ? known.username : null;
}

/** Ko-fi: the thank-you for a payment. */
export const kofi = {
    async settings({ guild, form }) {
        const saved = await kofiConfig(guild.id);
        return { saved, channelId: form.id('channel_id', saved?.announce_channel_id), thank_you_message: form.text('thank_you_message', saved?.thank_you_message, 500) };
    },
    needs: [],
    channel: (s) => s.channelId,
    next: async (s) => (!s.saved ? { missing: ['connect Ko-fi'] } : !Number(s.saved.enabled) ? { missing: ['switch Ko-fi on'] } : 'when somebody tips or joins on Ko-fi'),
    build: async (s, { user }) => ({
        messages: thankYouMessages(s, { isPublic: true, fromName: EXAMPLE_NAME, amount: 5, currency: 'USD', isSubscription: true, isFirst: true, tierName: 'Gold', message: 'Keep it up' }, user.id),
        example: 'a Gold membership of 5 dollars, with you as the supporter',
    }),
};

/** Buy Me a Coffee: what the creators who post here get, with the settings of the first of them. */
export const buymeacoffee = {
    async settings({ guild, form }) {
        const [[target]] = await pool.execute('SELECT * FROM bmc_announce WHERE guild_id = ? ORDER BY enabled DESC, id LIMIT 1', [guild.id]);
        return { target: target ?? null, on: form.on('enabled', true) };   // the switch only stops new connections: posts that are set up go on
    },
    channel: (s) => s.target?.channel_id ?? null,
    next: async (s) => {
        if (!s.target) return { missing: [...(s.on ? [] : ['switch it on']), 'a creator links their account and chooses this server on their own Buy Me a Coffee page'] };
        return Number(s.target.enabled) ? 'when somebody supports one of the creators below' : { missing: ['switch the posts of a creator on'] };
    },
    build: async (s) => ({
        message: { embeds: [BuyMeACoffeeManager.prototype.buildEmbed.call(null, { type: 'supporter', name: EXAMPLE_NAME, amountNum: 15, currency: 'USD', note: 'Love what you do' }, s.target)] },
        example: 'a supporter who gave 15 dollars',
    }),
};

/** Community support: the summary on the first of the month. */
export const community = {
    async settings({ guild, form }) {
        const saved = await communityConfig(guild.id);
        return { on: form.on('enabled', saved?.enabled), channelId: form.id('shoutout_channel_id', saved?.shoutout_channel_id) };
    },
    channel: (s) => s.channelId,
    next: async (s, { guild, now }) => (s.on ? `${await serverTime(guild.id, Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 5))}, when somebody has points` : { missing: ['switch it on'] }),
    async build(s, { guild, now, user }) {
        const month = (back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
        for (const back of [0, 1]) {
            const rows = await getLeaderboard(guild.id, month(back), 10);
            if (rows.length) return { message: summaryPost(await Promise.all(rows.map(async (r) => ({ userId: r.user_id, twitchUsername: await twitchNameOf(guild.id, r.user_id), totalPoints: Number(r.total_points) }))), month(back)), from: back ? 'the points of last month' : 'the points of this month so far' };
        }
        return { message: summaryPost([{ userId: user.id, twitchUsername: 'examplestreamer', totalPoints: 42 }], month(1)), example: 'nobody has points yet, so you are the top supporter' };
    },
};

/** A shoutout: the go-live post in the shoutout channel, with the message of the batch. */
export const shoutout = {
    async settings({ guild, form }) {
        const channelId = await shoutoutChannel(guild.id);
        const s = await goLive.settings({ guild, form: formOf(), id: null });
        const row = channelId ? await lastStream(guild.id, null, channelId) : null;
        return { ...s, channelId, listed: !!row, row: row ?? s.row, sub: { ...s.sub, custom_message: form.text('message', null, 1000) ?? DEFAULT_MESSAGE } };
    },
    needs: [],
    channel: (s) => s.channelId,
    next: async (s) => (!s.channelId ? { missing: ['choose a shoutout channel on the Community support page'], alone: true } : s.listed ? 'when a streamer on the list goes live' : { missing: ['add a streamer to the list'] }),
    build: goLive.build,
};

/** Throne: every kind of alert that is switched on, for the creator who was added last. */
export const throne = {
    async settings({ guild, form }) {
        const [[creator]] = await pool.execute('SELECT * FROM throne_notifications WHERE guild_id = ? ORDER BY added_at DESC, id DESC LIMIT 1', [guild.id]);
        const [[saved]] = await pool.execute('SELECT * FROM throne_guild_settings WHERE guild_id = ?', [guild.id]);
        const on = (key, own) => form.on(key, saved ? saved[key] : own ? creator?.[own] ?? 1 : 0);   // as core/throne-manager.js decides it
        return {
            creator: creator ?? null, channelId: form.id('notification_channel_id', saved?.notification_channel_id) ?? creator?.channel_id ?? null,
            gift: on('notify_gift_received', 'notify_gifts'), item: on('notify_item_added', 'notify_new_items'), contribution: on('notify_contribution', 'notify_contributions'),
            milestone: on('notify_milestone'), price: on('notify_price_change'), removed: on('notify_item_removed'),
        };
    },
    channel: (s) => s.channelId,
    next: async (s) => (!s.creator ? { missing: ['track a creator'] } : ['gift', 'item', 'contribution', 'milestone', 'price', 'removed'].some((k) => s[k]) ? `when something happens on the wishlist of ${s.creator.throne_username}, looked at every few minutes` : { missing: ['switch on at least one kind of alert'] }),
    async build(s) {
        const name = s.creator?.throne_username ?? 'examplecreator';
        // A creator can hide their wishlist on Throne; then nothing of it is shown here either.
        const [[profile]] = await pool.execute('SELECT show_wishlist FROM throne_cached_profiles WHERE throne_username = ?', [name]);
        const real = s.creator && profile?.show_wishlist !== 0 ? (await getCachedWishlist(name))[0] : null;
        const item = real ?? { id: 'example', name: 'Example item', priceFormatted: '$25.00', priceRaw: 2500, currency: 'USD', isAvailable: true };
        const gift = { id: item.id, name: item.name, imageUrl: item.imageUrl, status: 'Purchased', gifters: [{ username: EXAMPLE_NAME, amountFormatted: item.priceFormatted }], totalFormatted: item.priceFormatted, contributorCount: 1 };
        const kinds = [
            s.gift && ((c) => postGiftNotifications(c, name, [gift])),
            s.item && ((c) => postNewItemNotifications(c, name, [item])),
            s.contribution && ((c) => postContributionNotifications(c, name, [{ ...gift, previousContributorCount: 1, contributorCount: 2 }])),
            s.milestone && ((c) => postMilestoneNotifications(c, name, [{ type: 'item_funded', value: item.name }])),
            s.price && ((c) => postPriceChangeNotifications(c, name, [{ ...item, direction: 'down', changePct: 20, oldPrice: Math.round((Number(item.priceRaw) || 2500) * 1.25) }], 0)),
            s.removed && ((c) => postRemovedItemNotifications(c, name, [item])),
        ].filter(Boolean);
        if (!kinds.length) return { nothing: 'Every kind of alert is switched off, so nothing would be posted.' };
        const [first, ...more] = (await Promise.all(kinds.map(caught))).flat();
        return { message: first, more, ...(real ? { from: `the newest item on the wishlist of ${name}, with ${EXAMPLE_NAME} as the giver` } : { example: 'the item and the giver are made up' }) };
    },
};
