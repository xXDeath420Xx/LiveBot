/*
 * A message in a made-up server, for tests that send one through a filter or through the message handler itself.
 * Nothing here reaches Discord. What happened to it: message.deleted, author.dms, channel.sent, member.removed.
 */
import { Collection } from 'discord.js';

const DAY = 86_400_000;
const BOT = '900000000000000002';
let seq = 0;

/**
 * @param {string} guildId
 * @param {{ content?: string, userId?: string, name?: string, channelId?: string, channelName?: string, parentId?: string|null,
 *           ageDays?: number, permissions?: bigint[], client?: object }} [options]  permissions: what the member may do
 */
export function fakePost(guildId, {
    content = '', userId = '200000000000000001', name = 'grower', channelId = '300000000000000009', channelName = 'general', parentId = null,
    ageDays = 400, permissions = [], client = {},
} = {}) {
    const author = {
        id: userId, bot: false, tag: name, username: name, createdAt: new Date(Date.now() - ageDays * DAY), createdTimestamp: Date.now() - ageDays * DAY,
        dms: [], send: async function (p) { this.dms.push(p); return { id: 'd' }; }, displayAvatarURL: () => 'https://cdn.example/a.png', toString: () => `<@${userId}>`,
    };
    const guild = { id: guildId, name: 'Test server', ownerId: '900000000000000001', createdTimestamp: 0, memberCount: 200, vanityURLCode: null,
        channels: { cache: new Collection(), fetch: async (id) => guild.channels.cache.get(id) ?? null }, roles: { cache: new Collection(), everyone: { id: guildId } } };
    const member = {
        id: userId, guild, user: author, nickname: null, displayName: name, joinedTimestamp: Date.now() - DAY, voice: {},
        roles: { cache: new Collection(), highest: { position: 1, name: 'Member' } }, permissions: { has: (p) => permissions.includes(p) },
        moderatable: true, kickable: true, bannable: true, removed: null, send: (p) => author.send(p),
        ban: async () => { member.removed = 'ban'; }, kick: async () => { member.removed = 'kick'; }, timeout: async () => { member.removed = 'timeout'; },
    };
    guild.members = { me: { id: BOT, permissions: { has: () => true }, roles: { highest: { position: 50, name: 'Bot' } } }, cache: new Collection([[userId, member]]), fetch: async () => member };
    const hooks = [];
    const channel = {
        id: channelId, name: channelName, guild, guildId, parentId, parent: parentId ? { id: parentId, parentId: null } : null, type: 0, sent: [],
        isThread: () => false, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), toString: () => `<#${channelId}>`,
        send: async function (p) { this.sent.push(p); return { id: 'n', delete: async () => {} }; }, messages: { fetch: async () => new Collection() },
        // What was posted through a webhook, such as a message under a member persona.
        reposted: [], fetchWebhooks: async () => new Collection(hooks.map((h) => [h.id, h])),
        createWebhook: async ({ name: hookName }) => {
            const hook = { id: '700000000000000001', name: hookName, token: 't', owner: { id: BOT }, send: async (p) => { channel.reposted.push(p); return { id: '700000000000000002' }; } };
            hooks.push(hook);
            return hook;
        },
    };
    guild.channels.cache.set(channelId, channel);
    guild.client = { user: { id: BOT }, isDefaultBot: false, guilds: { cache: new Collection([[guildId, guild]]) }, channels: { cache: guild.channels.cache }, ...client };
    const message = {
        id: `95000000000000${String(++seq).padStart(4, '0')}`, guild, guildId, channel, channelId, client: guild.client, author, member, content, system: false, webhookId: null,
        type: 0, partial: false, createdTimestamp: Date.now(), editedTimestamp: null, attachments: new Collection(), embeds: [], stickers: new Collection(),
        url: 'https://discord.example/m', reference: null, mentions: { users: new Collection(), roles: new Collection(), everyone: false },
        deleted: false, delete: async () => { message.deleted = true; }, react: async () => {},
        reply: async (p) => { channel.sent.push(p); return { id: 'r', delete: async () => {} }; },
    };
    return message;
}
