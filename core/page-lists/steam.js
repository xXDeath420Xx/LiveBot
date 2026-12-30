/* Steam Watch page: what is followed, as /media steam watch and unwatch (core/steam-watchers.js). The scheduler does the posting. */
import { WATCH_TYPES, listWatchers, withoutPrice, addWatcher, updateWatcher, removeWatcher } from '../steam-watchers.js';
import { channelName, no, yes } from './words.js';

const TYPES = { app_news: 'News', app_price: 'Price changes', app_workshop: 'Workshop', free_promotions: 'Whole Steam', valve_news: 'Whole Steam' };
const idsOf = (json) => { try { const list = JSON.parse(json || '[]'); return Array.isArray(list) ? list.map(String) : []; } catch { return []; } };
const pings = (roles, users) => {
    const who = [...roles.map((id) => ({ role: id })), ...users.map((id) => ({ user: id }))];
    return who.length ? ['Pings ', ...who.flatMap((w, i) => (i ? [', ', w] : [w]))] : null;
};

export default {
    async rows({ guildId }) {
        const watchers = await listWatchers(guildId);
        const notes = await withoutPrice(guildId, watchers);
        return watchers.map((w) => {
            const roles = idsOf(w.mention_role_ids);
            return {
                id: w.id, name: w.steam_name || w.steam_id, state: !w.is_enabled ? ['Paused', 'warn'] : notes.has(w.id) ? ['No price', 'warn'] : null,
                facts: [TYPES[w.watcher_type] || w.watcher_type, ['Posts in ', { channel: w.discord_channel_id }], pings(roles, idsOf(w.mention_user_ids)),
                    w.last_update_found_at ? ['Last post ', { at: new Date(w.last_update_found_at).getTime() }] : 'Nothing posted yet', ...(notes.has(w.id) ? [notes.get(w.id)] : [])],
                can: ['edit', 'remove'],
                values: { watcher_type: w.watcher_type, discord_channel_id: w.discord_channel_id, mention_role_ids: roles, is_enabled: w.is_enabled },
            };
        });
    },
    async add({ guildId, guild }, v) {
        const r = await addWatcher(guildId, { type: v.watcher_type, game: v.game, channelId: v.discord_channel_id, roleIds: v.mention_role_ids || [] });
        if (r.games) return no('Several games have that name. Pick the one you mean.', { choices: { game: r.games.map((g) => ({ value: g.id, label: `${g.name} (${g.id})` })) } });
        if (!r.ok) return r;
        const where = channelName(guild, v.discord_channel_id);
        return yes(r.note ? `Added. ${r.note}` : `Added. The bot looks within five minutes and posts what is new in ${where}.`, `Added ${r.watcher.steam_name} (${WATCH_TYPES[v.watcher_type].toLowerCase()}) in ${where}`);
    },
    async edit({ guildId, guild }, id, v) {
        const r = await updateWatcher(guildId, id, { channelId: v.discord_channel_id, roleIds: v.mention_role_ids || [], enabled: v.is_enabled });
        return r.ok ? yes('Saved.', `Changed ${r.watcher.steam_name}: ${v.is_enabled ? `posts in ${channelName(guild, v.discord_channel_id)}` : 'paused'}`) : r;
    },
    async remove({ guildId }, id) {
        const w = await removeWatcher(guildId, id);
        return w ? yes('Removed.', `Removed ${w.steam_name}`) : no('That is not on the list any more.');
    },
};
