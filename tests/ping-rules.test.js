// Nobody can make the bot ping everyone, here or a role by typing it somewhere (core/ping-rules.js). These tests look at the
// request Discord would get: real discord.js objects, with the REST calls recorded instead of sent.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRestClient } from '../core/bot-bridge/raw.js';
import { PEOPLE_ONLY, pingsIn, pingsOf } from '../core/ping-rules.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the bot manager and the announcer read it while loading
const { default: pool } = await import('../utils/db.js');
const { default: botManager } = await import('../core/bot-manager.js');
const { default: TagsManager } = await import('../core/tags-manager.js');
const { default: AutoResponseManager } = await import('../core/auto-response-manager.js');
const { default: SteamWatcherManager } = await import('../core/steam-watcher-manager.js');
const { default: TwitchScheduleManager } = await import('../core/twitch-schedule-manager.js');
const { postQOTD } = await import('../core/qotd-poster.js');
const { updateAnnouncement } = await import('../utils/announcer.js');
const { announceVideo } = await import('../jobs/tiktok-video-checker.js');
const { handleAnnounce } = await import('../commands/admin/admin-mod-handler.js');

const GUILD = '100000000000000001', CHANNEL = '200000000000000001';
const MEMBER = '300000000000000001', MOD = '300000000000000002', GONE = '300000000000000003';
const VIP = '400000000000000001', OPEN = '400000000000000002', MODS = '400000000000000003';
const VIEW_SEND = 1024 | 2048, MENTION_EVERYONE = 131072;

const real = { execute: pool.execute, query: pool.query };
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });
// Every SELECT finds nothing, every write changes one row. The tests below hand the rows in themselves.
let rows = {};
const answer = async (sql) => {
    const hit = Object.keys(rows).find((k) => String(sql).includes(k));
    if (hit) return [rows[hit]];
    return /^\s*(select|show|\()/i.test(String(sql)) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
};
beforeEach(() => { rows = {}; pool.execute = answer; pool.query = answer; });

let n = 0;
function server() {
    const sent = [];
    const client = createRestClient({ token: null, user: { id: '900000000000000001', username: 'Bot', discriminator: '0', bot: true }, applicationId: '900000000000000001', botId: 'test', isDefaultBot: true });
    client.rest.get = async () => { throw Object.assign(new Error('Unknown Member'), { code: 10007 }); };
    client.rest.post = async (route, { body }) => {
        sent.push(body);
        return { id: `50000000000000000${n++ % 10}`, channel_id: CHANNEL, content: body.content ?? '', type: 0, timestamp: new Date(0).toISOString(),
            author: { id: '900000000000000001', username: 'Bot', discriminator: '0', bot: true }, attachments: [], embeds: [], components: [], mentions: [], mention_roles: [] };
    };
    const role = (id, name, permissions, position, mentionable = false) => ({ id, name, color: 0, position, permissions: String(permissions), hoist: false, managed: false, mentionable, flags: 0 });
    const member = (id, roles) => ({ user: { id, username: `u${id.slice(-1)}`, discriminator: '0' }, roles, joined_at: '2026-01-01T00:00:00.000Z' });
    const guild = client.guilds._add({
        id: GUILD, name: 'Test server', owner_id: '300000000000000009', member_count: 3, features: [],
        roles: [role(GUILD, '@everyone', VIEW_SEND, 0), role(VIP, 'VIP', 0, 1), role(OPEN, 'Open', 0, 2, true), role(MODS, 'Mods', MENTION_EVERYONE, 3)],
        channels: [{ id: CHANNEL, type: 0, name: 'general', position: 0, permission_overwrites: [] }],
        members: [member(MEMBER, []), member(MOD, [MODS]), member('900000000000000001', [MODS])],
    });
    return { client, guild, channel: guild.channels.cache.get(CHANNEL), sent };
}
const said = (s, content, authorId = MEMBER, displayName = 'someone') => ({
    content, guild: s.guild, channel: s.channel, client: s.client, author: { id: authorId, username: 'someone' }, member: { displayName, roles: { cache: new Map() } },
});
/** What Discord would notify besides people: everyone and the roles by id. */
const mass = (body) => ({ everyone: (body.allowed_mentions?.parse ?? ['everyone']).includes('everyone'), roles: body.allowed_mentions?.roles ?? [] });
const NONE = { everyone: false, roles: [] };

test('a message that names no rule reaches people only, for the bots and for the dashboard\'s copy of them', async () => {
    const own = botManager.createClient();
    assert.deepEqual(own.options.allowedMentions, PEOPLE_ONLY);
    const s = server();
    await s.channel.send(`no results found for: **@everyone <@&${VIP}>**`);
    assert.deepEqual(s.sent[0].allowed_mentions, { parse: ['users'], replied_user: true });
    await own.destroy();
});

test('pingsIn: everyone, here and roles written in the text itself', () => {
    assert.deepEqual(pingsIn('hello <@300000000000000001>'), { parse: ['users'], roles: [], repliedUser: true });
    assert.deepEqual(pingsIn(null).roles, []);
    assert.deepEqual(pingsIn('@here').parse, ['users', 'everyone']);
    assert.deepEqual(pingsIn(`@everyone <@&${VIP}> <@&${VIP}> <@&${OPEN}>`), { parse: ['users', 'everyone'], roles: [VIP, OPEN], repliedUser: true });
    assert.deepEqual(pingsIn('mail me@everyones.example').parse, ['users'], 'a longer word is not the ping');
});

test('pingsOf: what the author may ping in Discord, and nothing once they left', async () => {
    const { guild, channel } = server();
    const text = `@everyone <@&${VIP}> <@&${OPEN}>`;
    const of = async (authorId) => { const p = await pingsOf(text, { guild, channel, authorId }); return { everyone: p.parse.includes('everyone'), roles: p.roles }; };
    assert.deepEqual(await of(MOD), { everyone: true, roles: [VIP, OPEN] });
    assert.deepEqual(await of(MEMBER), { everyone: false, roles: [OPEN] }, 'anybody may mention a role that is open to all');
    assert.deepEqual(await of(GONE), NONE);
    assert.deepEqual(await of(null), NONE);
});

test('a tag pings no more than the member who saved it could', async () => {
    const s = server();
    const tags = new TagsManager(s.client);
    const tag = { tag_name: 'rules', content: `@everyone read this <@&${VIP}>`, creator_id: MEMBER, embed_data: '{"title":"Rules"}' };
    tags.getTag = async (guildId, name) => (guildId === GUILD && name === 'rules' ? tag : null);
    assert.equal(await tags.answer(said(s, '!rules please')), true);
    assert.equal(s.sent[0].content, tag.content);
    assert.equal(s.sent[0].embeds[0].title, 'Rules');
    assert.deepEqual(mass(s.sent[0]), NONE);
    tag.creator_id = MOD;
    await tags.answer(said(s, '!rules'));
    assert.deepEqual(mass(s.sent[1]), { everyone: true, roles: [VIP] }, 'somebody who may ping everyone still can');
    assert.equal(await tags.answer(said(s, '!nothing')), false);
    assert.equal(await tags.answer(said(s, 'rules')), false);
    assert.equal(s.sent.length, 2);
});

test('an auto-response: a nickname never pings, the text pings what its author may', async () => {
    const s = server();
    const auto = new AutoResponseManager(s.client);
    const ar = { id: 1, response_type: 'text', response_text: 'hello {displayname}', created_by: MOD, reply_to_user: 0 };
    await auto.executeResponse(ar, said(s, 'hi', MEMBER, `@everyone <@&${VIP}>`));
    assert.equal(s.sent[0].content, `hello @everyone <@&${VIP}>`);
    assert.deepEqual(mass(s.sent[0]), NONE);
    await auto.executeResponse({ ...ar, response_text: '@everyone hello' }, said(s, 'hi'));
    assert.equal(mass(s.sent[1]).everyone, true);
    await auto.executeResponse({ ...ar, response_text: '@everyone hello', created_by: MEMBER }, said(s, 'hi'));
    assert.deepEqual(mass(s.sent[2]), NONE);
});

test('/admin announce: the ping goes out when the person announcing may use it, and they are told when it does not', async () => {
    const run = async (userId, options) => {
        const s = server(); const replies = [];
        await handleAnnounce({ guild: s.guild, guildId: GUILD, user: { id: userId }, deferReply: async () => {}, editReply: async (t) => replies.push(t),
            options: { getChannel: () => s.channel, getString: (k) => options[k] ?? null, getRole: () => options.role ? s.guild.roles.cache.get(options.role) : null } });
        return { body: s.sent[0], reply: replies[0] };
    };
    const mod = await run(MOD, { message: 'news', role: VIP });
    assert.deepEqual(mass(mod.body), { everyone: false, roles: [VIP] });
    assert.doesNotMatch(mod.reply, /did not ping/);
    const member = await run(MEMBER, { message: '@everyone news' });
    assert.deepEqual(mass(member.body), NONE);
    assert.match(member.reply, /did not ping/);
});

// ── posts that are meant to ping keep doing so, and nothing filled into them does ───────────────────────────────────

const live = (title) => ({ platform: 'twitch', username: 'streamer', url: 'https://twitch.tv/streamer', title, game: 'Chess', isLive: true });
const sub = (over) => ({ guild_id: GUILD, subscription_id: 1, streamer_id: 1, username: 'streamer', custom_message: null, ping_role_id: null, ...over });
const goLive = async (subContext, title = 'hello') => {
    const s = server();
    await updateAnnouncement(s.client, subContext, live(title), null, {}, {}, {}, CHANNEL);
    return s.sent;
};

test('go-live alert: {everyone} and a role in the server\'s own text ping, a stream title does not', async () => {
    const [own] = await goLive(sub({ custom_message: `{everyone} <@&${VIP}> {streamer} is live: {title}` }));
    assert.match(own.content, /^@everyone /);
    assert.deepEqual(mass(own), { everyone: true, roles: [VIP] });
    const [titled] = await goLive(sub({ custom_message: '{streamer} is live: {title}' }), `@everyone <@&${VIP}> free stuff`);
    assert.match(titled.content, /@everyone/);
    assert.deepEqual(mass(titled), NONE);
});

test('go-live alert: the chosen ping role and "everyone" are pinged by the message in front', async () => {
    const role = await goLive(sub({ ping_role_id: VIP }));
    assert.equal(role[0].content, `<@&${VIP}>`);
    assert.deepEqual(mass(role[0]), { everyone: false, roles: [VIP] });
    const all = await goLive(sub({ ping_role_id: 'everyone' }));
    assert.deepEqual(mass(all[0]), { everyone: true, roles: [] });
    assert.equal(all.length, 2, 'the ping and the alert itself');
});

test('TikTok video: the caption never pings, the text and ping role of the server do', async () => {
    const post = async (over, description) => {
        const s = server();
        const video = { video_id: '1', url: 'https://www.tiktok.com/@x/video/1', title: description, description, posted_at: new Date() };
        assert.equal(await announceVideo(s.client, sub({ video_announcement_channel_id: CHANNEL, tiktok_embed_video: 0, ...over }), video, 'creator', null), 'sent');
        return s.sent[0];
    };
    const caption = await post({ custom_message: 'New: {description}' }, '@everyone look');
    assert.match(caption.content, /@everyone look/);
    assert.deepEqual(mass(caption), NONE);
    assert.deepEqual(mass(await post({ custom_message: '{here} new one', ping_role_id: VIP }, 'x')), { everyone: true, roles: [VIP] });
});

test('question of the day and Steam posts ping the roles picked in their settings, not what Steam sends', async () => {
    const s = server();
    rows = { qotd_queue: [{ queue_id: 1, card_id: 5, position: 1 }], qotd_cards: [{ card_id: 5, content: 'Tea or coffee?', options: null }] };
    await postQOTD(s.client, { channel_id: CHANNEL, guild_id: GUILD, ping_role_ids: JSON.stringify([VIP]), post_format: 'question' });
    assert.deepEqual(mass(s.sent[0]), { everyone: false, roles: [VIP] });

    const steam = Object.create(SteamWatcherManager.prototype);
    steam.getChannel = async () => s.channel;
    await steam.sendFreePromotionNotification({ id: 1, mention_role_ids: JSON.stringify([VIP]) }, { type: 'free', name: '@everyone', app_id: 1 });
    assert.match(s.sent[1].content, /@everyone/);
    assert.deepEqual(mass(s.sent[1]), { everyone: false, roles: [VIP] });
});

test('the Twitch schedule, written over plain REST, pings only the role picked for it', async () => {
    const bodies = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { bodies.push(JSON.parse(init.body.get('payload_json'))); return { ok: true, json: async () => ({ id: '1' }) }; };
    try {
        const m = Object.create(TwitchScheduleManager.prototype);
        m.client = { token: 'x' };
        const base = { channelId: CHANNEL, messageId: null, embed: {}, image: null, filename: 'x.png', altText: '' };
        await m.writeScheduleMessage({ ...base, content: `<@&${VIP}> @everyone`, allowedMentions: { parse: [], roles: [VIP] } });
        await m.writeScheduleMessage({ ...base, content: '@everyone schedule' });
    } finally { globalThis.fetch = realFetch; }
    assert.deepEqual(mass(bodies[0]), { everyone: false, roles: [VIP] });
    assert.deepEqual(mass(bodies[1]), NONE, 'nothing typed in the text pings by itself');
});
