/**
 * One bot in two servers with a channel each, for "an id out of a request or a saved row counts only in its own server"
 * (utils/guild-channel.js). `ours` and `theirs` list what was done in each: ['send', payload], ['edit', messageId], ...
 * As with discord.js, the bot itself finds the channels of both servers, a server only its own. `cached: false`: their channel is in
 * no cache, like an archived thread, so a check that only looks there (middleware/same-server.js) does not see it either.
 *
 *   const w = twoServers();          w.install() also sets globalThis.botManager
 *   ... run the code with a row of HERE that names THEIRS ...
 *   assert.deepEqual(w.theirs, []);
 */
import { Collection } from 'discord.js';

export const HERE = '200000000000000001', THERE = '200000000000000002';
export const OURS = '400000000000000001', THEIRS = '400000000000000002', GONE = '400000000000000003';
export const MSG = '900000000000000001', BOT = '100000000000000001', STAFF = '300000000000000001', MEMBER = '300000000000000002', ROLE = '500000000000000001', EMOJI = '🥚';

const yes = () => ({ has: () => true, bitfield: 8n });
const no = (code) => Object.assign(new Error('no such channel'), { code });

export function twoServers({ type = 0, embeds = [{ title: 'A post', description: 'Text', fields: [], data: {} }], author = BOT, cached = true } = {}) {
    const w = { ours: [], theirs: [], dms: [] };
    const user = (id) => ({ id, username: 'kestrel', tag: 'kestrel', bot: id === BOT, displayAvatarURL: () => null, send: async (m) => { w.dms.push([id, m]); return { id: MSG }; }, toString: () => `<@${id}>` });
    const all = new Collection(), seen = new Collection(), guilds = new Collection();

    const message = (id, channel, log) => {
        const m = {
            id, author: user(author), embeds, components: [], content: '', channel, channelId: channel.id, guild: channel.guild, guildId: channel.guildId, webhookId: null,
            attachments: new Collection(), pinned: false, createdTimestamp: Date.now() - 3600_000, url: `https://discord.com/channels/${channel.guildId}/${channel.id}/${id}`,
            reactions: { cache: new Collection([[EMOJI, { emoji: { name: EMOJI, id: null }, me: true, remove: async () => { log.push(['unreact', id]); }, users: { remove: async () => { log.push(['unreact', id]); } } }]]) },
            edit: async (p) => { log.push(['edit', id, p]); return m; }, delete: async () => { log.push(['delete', id]); return m; },
            react: async () => { log.push(['react', id]); }, reply: async (p) => { log.push(['reply', id, p]); return m; }, pin: async () => { log.push(['pin', id]); },
        };
        return m;
    };
    for (const [guildId, channelId, log] of [[HERE, OURS, w.ours], [THERE, THEIRS, w.theirs]]) {
        const cache = new Collection();
        const me = { id: BOT, user: user(BOT), permissions: yes(), roles: { highest: { position: 100 }, cache: new Collection() } };
        const member = (id) => ({ id, user: user(id), displayName: 'Kestrel', permissions: yes(), roles: { highest: { position: 50 }, cache: new Collection([[ROLE, { id: ROLE }]]) }, displayAvatarURL: () => null, toString: () => `<@${id}>` });
        const guild = {
            id: guildId, name: 'Test server', ownerId: STAFF, iconURL: () => null,
            roles: { cache: new Collection([[ROLE, { id: ROLE, name: 'Role', position: 1, managed: false, editable: true, permissions: { has: () => false, bitfield: 0n }, members: new Collection() }]]), everyone: { id: guildId } },
            members: { me, cache: new Collection(), fetch: async (id) => member(typeof id === 'object' ? id.user : id), fetchMe: async () => me },
            channels: { cache, resolve: (id) => cache.get(id) ?? null, fetch: async (id) => { if (!cache.has(id)) throw no(all.has(id) ? 'GuildChannelUnowned' : 10003); return cache.get(id); } },
        };
        const channel = {
            id: channelId, guildId, guild, name: 'general', type, archived: false, parent: null, isTextBased: () => true, isThread: () => false, isVoiceBased: () => type === 2, isDMBased: () => false,
            permissionOverwrites: { cache: new Collection() }, permissionsFor: () => yes(), toString: () => `<#${channelId}>`,
            send: async (p) => { log.push(['send', p]); return message(MSG, channel, log); },
            delete: async () => { log.push(['delete channel']); }, setName: async () => { log.push(['rename']); }, setArchived: async () => { log.push(['open']); },
            bulkDelete: async (list) => { log.push(['bulk delete']); return { size: list.size ?? list.length }; },
            fetchWebhooks: async () => new Collection(), createWebhook: async () => { log.push(['webhook']); return { id: MSG, token: 'x', send: async (p) => { log.push(['send', p]); return message(MSG, channel, log); } }; },
        };
        channel.messages = {
            cache: new Collection(),
            fetch: async (what) => { log.push(['read']); return typeof what === 'object' ? new Collection([[MSG, message(MSG, channel, log)]]) : message(what, channel, log); },
            delete: async (id) => { log.push(['delete', id]); }, edit: async (id, p) => { log.push(['edit', id, p]); return message(id, channel, log); },
        };
        if (cached || guildId === HERE) { cache.set(channelId, channel); seen.set(channelId, channel); }
        all.set(channelId, channel); guilds.set(guildId, guild);
    }
    w.client = {
        user: user(BOT), token: null, isReady: () => true, guilds: { cache: guilds, fetch: async (id) => guilds.get(id) ?? Promise.reject(no(10004)) },
        users: { cache: new Collection(), fetch: async (id) => user(id) },
        channels: { cache: seen, resolve: (id) => seen.get(id) ?? null, fetch: async (id) => all.get(id) ?? Promise.reject(no(10003)) },
    };
    for (const g of guilds.values()) g.client = w.client;
    for (const c of all.values()) c.client = w.client;
    w.guild = guilds.get(HERE); w.other = guilds.get(THERE);
    w.channel = all.get(OURS); w.otherChannel = all.get(THEIRS);
    /** What was done in our own server, as words: ['send', 'edit']. */
    w.did = () => w.ours.map(([what]) => what);
    w.install = () => {
        globalThis.botManager = {
            clients: new Map([['default', w.client]]), remoteClients: new Map(), guildBotMapping: new Map(),
            getClientForGuild: () => w.client, getDefaultClient: () => w.client, getClient: () => w.client,
            allClientEntries: () => [['default', w.client]], allClientValues: () => [w.client], getGuildFromAnyClient: (id) => guilds.get(id) ?? null,
            removeCustomBot: async () => {}, updateGuildMapping() {},
        };
        return w;
    };
    return w;
}
