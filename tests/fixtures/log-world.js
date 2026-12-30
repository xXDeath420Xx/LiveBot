/*
 * A server for the log tests: a bot, some people, a log channel. Entries are real discord.js audit-log entries built from
 * the raw data Discord sends. Cards posted to the log channel come back in `said`, rows of audit_logs in `rows`.
 */
import { GuildAuditLogsEntry, Collection } from 'discord.js';
import pool from '../../utils/db.js';
import { recordEntry } from '../../utils/audit-log-correlator.js';

export const G = '100000000000000001', LOG = '300000000000000001', ROOM = '300000000000000002', LOUNGE = '300000000000000003';
export const ANA = '400000000000000001', BEN = '400000000000000002', TICKER = '400000000000000003', ME = '400000000000000099';
export const RED = '500000000000000001', BLUE = '500000000000000002', TICKER_ROLE = '500000000000000003';

const person = (id, name, bot = false) => ({ id, username: name, tag: name, bot, displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => `<@${id}>` });

let nextEntry = 900000000000000000n;

/** @param {{ canRead?: boolean, me?: string, config?: object, answer?: (sql: string, params: any[]) => any }} [o] */
export function world({ canRead = true, me = ME, config = {}, answer = null } = {}) {
    const said = [];
    const rows = [];
    const sqls = [];
    const people = new Map([[ANA, person(ANA, 'ana')], [BEN, person(BEN, 'ben')], [TICKER, person(TICKER, 'ticker', true)], [me, person(me, 'helper', true)]]);
    const asked = [];   // people Discord was asked about
    const client = {
        user: people.get(me), isDefaultBot: false, options: { partials: [] }, guilds: { cache: new Map() }, channels: { cache: new Map() },
        users: {
            cache: new Map(people), resolve: () => null, _add: (d) => people.get(d.id) || { id: d.id },
            fetch: async (id) => { asked.push(id); if (!people.has(id)) throw Object.assign(new Error('Unknown User'), { code: 10013 }); return people.get(id); },
        },
    };
    const role = (id, name, extra = {}) => ({ id, name, hexColor: '#000000', position: 1, permissions: { bitfield: 0n, has: () => false }, tags: null, toString: () => `<@&${id}>`, ...extra });
    const guild = {
        id: G, name: 'Test server', client, ownerId: ANA, memberCount: 4, iconURL: () => null, verificationLevel: 0, explicitContentFilter: 0,
        roles: { cache: new Collection([[G, role(G, '@everyone')], [RED, role(RED, 'Red')], [BLUE, role(BLUE, 'Blue')], [TICKER_ROLE, role(TICKER_ROLE, 'Ticker', { tags: { botId: TICKER } })]]) },
        fetchAuditLogs: async () => { throw new Error('nobody may ask Discord for the audit log here'); },
        emojis: { cache: new Map() }, stickers: { cache: new Map() }, soundboardSounds: { cache: new Map() }, invites: { cache: new Map() },
        scheduledEvents: { cache: new Map() }, stageInstances: { cache: new Map() }, autoModerationRules: { cache: new Map() },
    };
    for (const r of guild.roles.cache.values()) Object.assign(r, { guild, client });
    const member = (id, extra = {}) => ({
        id, guild, client, user: people.get(id), displayName: people.get(id).username, partial: false, nickname: null, avatar: null, pending: false,
        communicationDisabledUntilTimestamp: null, permissions: { has: () => false }, roles: { cache: new Collection([[G, guild.roles.cache.get(G)]]) },
        displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => `<@${id}>`, ...extra,
    });
    guild.members = {
        cache: new Collection([ANA, BEN, TICKER, me].map((id) => [id, member(id)])),
        me: { id: me, permissions: { has: () => canRead } }, fetch: async () => null,
    };
    const channel = (id, name, extra = {}) => ({
        id, name, type: 0, guild, guildId: G, client, topic: null, nsfw: false, rateLimitPerUser: 0, parentId: null, parent: null, flags: { bitfield: 0 },
        permissionOverwrites: { cache: new Collection() }, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), toString: () => `<#${id}>`,
        send: async (m) => { if (id === LOG) said.push(m); return { id: String(++nextEntry) }; }, ...extra,
    });
    guild.channels = {
        cache: new Collection([[LOG, channel(LOG, 'log')], [ROOM, channel(ROOM, 'room')], [LOUNGE, channel(LOUNGE, 'lounge', { type: 2 })]]),
        fetch: async (id) => guild.channels.cache.get(id) || null,
    };
    for (const c of guild.channels.cache.values()) client.channels.cache.set(c.id, c);
    client.channels.fetch = guild.channels.fetch;
    client.guilds.cache.set(G, guild);

    pool.execute = async (sql, params = []) => {
        sqls.push(sql);
        const own = answer?.(sql, params);
        if (own !== undefined && own !== null) return own;
        const insert = sql.match(/INSERT INTO audit_logs \(([^)]+)\)/);
        if (insert) {
            const names = insert[1].split(',').map((c) => c.trim().replaceAll('`', ''));
            const row = Object.fromEntries(names.map((n, i) => [n, params[i]]));
            rows.push({ ...row, metadata: JSON.parse(row.metadata ?? '{}') });
            return [{ insertId: rows.length }];
        }
        if (/FROM logging_config/.test(sql)) return [[{ enabled: 1, log_channel_id: LOG, enabled_events: null, events_saved_at: null, ignored_channels: null, ignored_roles: null, ignore_bots: 0, ...config }]];
        return [[]];
    };
    pool.query = pool.execute;

    return {
        guild, client, said, rows, sqls, asked, channel, member, role,
        /** Discord's audit log says: @param {object} raw as the gateway sends it */
        entry(raw) {
            const e = new GuildAuditLogsEntry(guild, { id: String(++nextEntry), target_id: null, ...raw });
            recordEntry(guild, e);
            return e;
        },
        /** The cards, as { title, text, fields }. */
        cards: () => said.map((m) => m.embeds[0].data ?? m.embeds[0])
            .map((e) => ({ title: e.title, text: e.description, fields: Object.fromEntries((e.fields || []).map((f) => [f.name, f.value])) })),
    };
}

/** As a card names a channel that is there. */
export const place = (id, name) => `[#${name}](https://discord.com/channels/${G}/${id})`;
/** As a card names somebody: a link to their profile. */
export const link = (id, name) => `[${name}](https://discord.com/users/${id})`;
