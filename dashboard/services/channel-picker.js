/*
 * The channel lists the dashboard offers in its selects and chip pickers: every channel the bot can see. One it cannot
 * see (core/hidden-channels.js) is only listed when this server's saved settings name it, as "private channel (hidden from
 * the bot)": the bot can do nothing in the others, and a page that did not list a saved choice would drop it on saving.
 */
import pool from '../../utils/db.js';
import { hiddenChannels, pickable } from '../../core/hidden-channels.js';
import { referencedIds } from '../../core/tune-up/tune-up-model.js';

const TTL_MS = 60_000;
const cache = new Map();   // guildId -> { at, ids: Promise<Set> }

/** The ids this server's settings name. Read only for a server with hidden channels, at most once a minute. */
export async function usedHidden(guild, { read = (id) => referencedIds(pool, id) } = {}) {
    if (!guild || !hiddenChannels(guild).size) return new Set();
    let hit = cache.get(guild.id);
    if (!hit || Date.now() - hit.at > TTL_MS) {
        if (cache.size > 500) cache.clear();
        hit = { at: Date.now(), ids: read(guild.id) };
        cache.set(guild.id, hit);
        hit.ids.catch(() => cache.delete(guild.id));
    }
    return hit.ids;
}

/**
 * The channels of a server to offer in a list, in the order they have in Discord unless `sort` says otherwise.
 * @param {import('discord.js').Guild|null} guild
 * @param {(channel: object) => boolean} filter
 */
export async function pickerChannels(guild, filter, sort = (a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0)) {
    if (!guild) return [];
    return pickable([...guild.channels.cache.values()].filter(filter).sort(sort), await usedHidden(guild));
}
