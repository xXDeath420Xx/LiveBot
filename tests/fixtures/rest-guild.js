/**
 * A server as discord.js itself builds it, without Discord: the REST-only client of core/bot-bridge/raw.js, filled from a raw payload, with
 * every request answered here. Permissions, ranks, channel types and mentions are discord.js's own, so a test sees what the bot would.
 *
 *   const d = restGuild();                 the server below; { roles, channels, members } add to it
 *   d.guild, d.client, d.manager           manager: enough of a bot manager for this one server
 *   d.posts                                every message the bot wrote: { channel, id, content, embeds, allowed_mentions, ... }, edits applied
 *   d.calls                                every request as 'POST /channels/1/messages'
 *   d.history.set(channelId, [raw])        messages of members the bot can read back
 *   d.refuse = (method, route) => error    make a request fail
 */
import { ChannelType, PermissionFlagsBits as P } from 'discord.js';
import { createRestClient, hydrateGuild } from '../../core/bot-bridge/raw.js';

export const GUILD = '100000000000000001', BOT = '100000000000000099';
export const OWNER = '200000000000000001', MANAGER = '200000000000000002', MEMBER = '200000000000000003';
export const GENERAL = '300000000000000001', GAMES = '300000000000000002', STAFF = '300000000000000003', VOICE = '300000000000000004', LOCKED = '300000000000000005';
export const EVERYONE_ROLE = GUILD, BOT_ROLE = '400000000000000001', MANAGER_ROLE = '400000000000000002', VIP = '400000000000000003', HIGH = '400000000000000004', PINGABLE = '400000000000000005';

const bits = (...flags) => flags.reduce((a, f) => a | f, 0n).toString();
const TALK = [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory, P.AddReactions];

const user = (id, name) => ({ id, username: name.toLowerCase(), global_name: name, discriminator: '0', avatar: null, bot: id === BOT });
const role = (id, name, position, permissions = '0', more = {}) => ({ id, name, position, permissions, color: 0, hoist: false, managed: false, mentionable: false, flags: 0, ...more });
const channel = (id, name, type = ChannelType.GuildText, permission_overwrites = []) => ({ id, name, type, guild_id: GUILD, position: 0, parent_id: null, permission_overwrites, topic: null, nsfw: false });
const member = (id, name, roles = []) => ({ user: user(id, name), nick: null, avatar: null, roles, joined_at: '2026-01-01T00:00:00.000Z', deaf: false, mute: false, flags: 0 });
const deny = (id, ...flags) => ({ id, type: 0, allow: '0', deny: bits(...flags) });

export function restGuild({ roles = [], channels = [], members = [], memberCount = 40, boosts = 2 } = {}) {
    const people = new Map([
        member(OWNER, 'Olive'), member(MANAGER, 'Max', [MANAGER_ROLE]), member(MEMBER, 'Mia'), member(BOT, 'CertiFried', [BOT_ROLE]), ...members,
    ].map((m) => [m.user.id, m]));
    const raw = {
        id: GUILD, name: 'Test server', icon: null, owner_id: OWNER, features: [], member_count: memberCount, premium_subscription_count: boosts, premium_tier: 0,
        verification_level: 0, default_message_notifications: 0, explicit_content_filter: 0, mfa_level: 0, nsfw_level: 0, preferred_locale: 'en-US', joined_at: '2026-01-01T00:00:00.000Z',
        roles: [
            role(EVERYONE_ROLE, '@everyone', 0, bits(...TALK)),
            role(VIP, 'VIP', 1), role(PINGABLE, 'News', 2, '0', { mentionable: true }), role(MANAGER_ROLE, 'Managers', 3, bits(P.ManageGuild, P.ManageRoles)),
            role(BOT_ROLE, 'CertiFried', 5, bits(P.Administrator), { managed: true }), role(HIGH, 'High', 9), ...roles,
        ],
        channels: [
            channel(GENERAL, 'general'), channel(GAMES, 'games'), channel(VOICE, 'Lounge', ChannelType.GuildVoice),
            channel(STAFF, 'staff', ChannelType.GuildText, [deny(MANAGER_ROLE, P.SendMessages)]),       // the manager may not write here
            channel(LOCKED, 'locked', ChannelType.GuildText, [{ id: BOT_ROLE, type: 0, allow: '0', deny: bits(P.SendMessages) }]), ...channels,
        ],
        threads: [], emojis: [], stickers: [], me: people.get(BOT),
    };
    const client = createRestClient({ token: 'x', user: user(BOT, 'CertiFried'), applicationId: BOT, botId: 'default', isDefaultBot: true });
    client.isRemote = false;   // this process has the bot's session

    const d = { client, posts: [], calls: [], history: new Map(), refuse: null };
    let next = 500000000000000000n;
    const unknown = (code, message) => Object.assign(new Error(message), { code, status: 404 });
    client.rest.request = async ({ method, fullRoute, body: given }) => {
        const [, path] = /^([^?]*)/.exec(fullRoute);
        const body = given === undefined ? {} : JSON.parse(JSON.stringify(given));   // what is undefined is not sent
        d.calls.push(`${method} ${path}`);
        const error = d.refuse?.(method, path);
        if (error) throw error;
        const at = path.split('/').filter(Boolean);
        if (at[0] === 'channels' && at[2] === 'messages' && at.length === 3) {
            if (method === 'GET') return d.history.get(at[1]) || [];
            const message = { id: String(++next), channel_id: at[1], channel: at[1], type: 0, author: user(BOT, 'CertiFried'), timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], pinned: false, content: '', embeds: [], components: [], ...body };
            d.posts.push(message);
            return message;
        }
        if (at[0] === 'channels' && at[2] === 'messages' && at.length === 4) {
            const message = d.posts.find((m) => m.id === at[3]) || (d.history.get(at[1]) || []).find((m) => m.id === at[3]);
            if (!message) throw unknown(10008, 'Unknown Message');
            return method === 'PATCH' ? Object.assign(message, body) : message;
        }
        if (at[4] === 'reactions') return null;
        if (at[0] === 'guilds' && at[2] === 'members' && at.length === 4) {
            if (!people.has(at[3])) throw unknown(10007, 'Unknown Member');
            return people.get(at[3]);
        }
        if (at[0] === 'guilds' && at[4] === 'roles') { people.get(at[3]).roles.push(at[5]); return null; }
        throw new Error(`rest-guild does not answer ${method} ${path}`);
    };
    d.guild = hydrateGuild(client, raw);
    d.manager = {
        getClientForGuild: () => client, getLocalClientForGuild: (id) => (id === GUILD ? client : null), getClient: () => client, getDefaultClient: () => client, guildBotMapping: new Map(),
    };
    /** Somebody wrote in a channel: { id, content }. */
    d.say = (channelId, content, by = MEMBER, minutesAgo = 5) => {
        const list = d.history.get(channelId) || [];
        const at = Date.now() - minutesAgo * 60_000;
        const message = { id: String((BigInt(at - 1420070400000) << 22n) + BigInt(list.length)), channel_id: channelId, type: 0, author: user(by, 'Mia'), timestamp: new Date(at).toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], reactions: [], pinned: false, content };
        d.history.set(channelId, [message, ...list]);
        return message;
    };
    return d;
}
