/*
 * Free game alerts: one subscription (`id`), or the one that is being added. Shown with the newest free game its filters let through.
 */
import pool from '../../utils/db.js';
import FreeGamesManager, { suitsPlatforms } from '../free-games-manager.js';
import { dayOf } from './when.js';

const EXAMPLE = { title: 'Example game', url: 'https://store.epicgames.com/', store: 'epic', description: 'The start of the game\'s description.', org_price_usd: 19.99, platform_windows: 1 };
const NEW = { is_enabled: 1, notify_free: 1, notify_dlc: 0 };   // what a new subscription starts with; every store and platform

const takes = (s, game) => s[game.is_dlc ? 'notify_dlc' : 'notify_free'] && (s[`filter_${game.store}`] ?? 1) && suitsPlatforms(s, game);

export default {
    async settings({ guild, form, id }) {
        const [[row]] = id ? await pool.execute('SELECT * FROM free_games_subscriptions WHERE id = ? AND guild_id = ?', [id, guild.id]) : [[NEW]];
        if (!row) return null;
        return { ...row, channelId: form.id('channel_id', row.discord_channel_id), mention_role_id: form.id('mention_role_id', row.mention_role_id), custom_message: form.text('custom_message', row.custom_message, 200) };
    },
    channel: (s) => s.channelId,
    next: async (s) => (!s.is_enabled ? { missing: ['it is paused'] } : s.notify_free ? 'when a store gives away the next game' : s.notify_dlc ? 'when a store gives away the next add-on' : { missing: ['tick games or add-ons under Filters'] }),
    async build(s) {
        const [games] = await pool.execute('SELECT * FROM free_games_products ORDER BY id DESC LIMIT 60');
        const game = games.find((g) => takes(s, g));
        return {
            message: FreeGamesManager.prototype.announcementMessage(s, { title: (game ?? EXAMPLE).title }, [game ?? EXAMPLE]),
            picture: 'The picture of the game',
            ...(game ? { from: `the newest game that fits: ${game.title}, given away on ${dayOf(game.created_at)}` } : { example: 'none of the last free games fits the filters, so this one is made up' }),
        };
    },
};
