import { GuildAuditLogsEntry } from 'discord.js';
import pool from '../../utils/db.js';
import onAuditEntry from '../../events/guildAuditLogEntryCreate.js';

export const G = '100000000000000001', LOG = '300000000000000001', ANA = '400000000000000001', ME = '100000000000000099';
export const VOICE = '300000000000000002', STAFF_VOICE = '300000000000000003';

/**
 * What a server's log channel gets for one audit log entry, as the gateway sends it.
 * @param {object} data  the raw entry (action_type, user_id, target_id, options, ...)
 * @param {object} [o]  events: the saved list (null = none saved); savedAt; off: categories with a row that says no;
 *                      cached: the bot has the person in memory; partials: as in the real bot, an unknown person is only an id
 */
export async function logged(data, { events = null, savedAt = new Date(), off = [], cached = true, partials = [] } = {}) {
    const said = [], lookups = [];
    const ana = { id: ANA, username: 'ana', tag: 'ana', bot: false };
    const client = {
        user: { id: ME }, isDefaultBot: false, options: { partials }, guilds: { cache: new Map() },
        users: {
            cache: new Map(cached ? [[ANA, ana]] : []), resolve: () => null,
            fetch: async (id) => { lookups.push(id); return id === ANA ? ana : Promise.reject(new Error('Unknown User')); },
            _add: (d) => (cached && d.id === ANA ? ana : { id: d.id, tag: null }),
        },
        channels: { cache: new Map() },
    };
    const guild = { id: G, client, roles: { cache: new Map() }, members: { cache: new Map() } };
    const post = { isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: async (m) => { said.push(m); return { id: '1' }; } };
    const channels = new Map([[LOG, { id: LOG, name: 'log', guild, ...post }], [VOICE, { id: VOICE, name: 'Lounge', guild, permissionsFor: () => ({ has: () => true }) }]]);
    guild.channels = { cache: channels, fetch: async (id) => channels.get(id) ?? null };
    client.channels.cache.set(LOG, channels.get(LOG)); client.channels.fetch = guild.channels.fetch; client.guilds.cache.set(G, guild);
    const real = pool.execute;
    pool.execute = async (sql, [, type] = []) => {
        if (/FROM logging_config/.test(sql)) return [[{ enabled: 1, log_channel_id: LOG, enabled_events: events && JSON.stringify(events), events_saved_at: savedAt }]];
        if (/FROM log_event_config/.test(sql)) return [off.includes(type) ? [{ log_channel_id: null, enabled: 0 }] : []];
        return [[]];
    };
    try {
        const raw = { id: `9${String(++logged.n).padStart(17, '0')}`, guild_id: G, user_id: ANA, target_id: null, ...data };
        onAuditEntry.packets.GUILD_AUDIT_LOG_ENTRY_CREATE(raw);   // the packet comes first, then the event discord.js makes of it
        await onAuditEntry.execute(new GuildAuditLogsEntry(guild, raw), guild);
    } finally { pool.execute = real; }
    return Object.assign(said.map(m => m.embeds[0].data ?? m.embeds[0]), { lookups });
}
logged.n = 0;
