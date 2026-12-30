import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Collection } from 'discord.js';

/*
 * Cannabis and grow commands answer only in channels marked 18+ in Discord, from the date in core/adult-channels.js; until
 * then everything is as it was (MKT-8). The real handlers run: slash commands, /run, typed commands on the main bot and on a
 * custom bot, the old prefix commands, and a button of an answer that was still open. No Discord and no database.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.BOT_OWNER_ID = '200000000000000099';
const pool = (await import('../utils/db.js')).default;
const { ADULT_ONLY_FROM, ADULT_REFUSAL, adultRefusal } = await import('../core/adult-channels.js');
const { default: interactionCreate } = await import('../events/interactionCreate.js');
const { default: messageCreate } = await import('../events/messageCreate.js');
const { fakePost } = await import('./fixtures/fake-post.js');
const modules = await Promise.all(['community/cannabis', 'community/cannafriend-puff', 'community/grow', 'tools/run', 'fun/fun'].map((f) => import(`../commands/${f}.js`)));
const commands = new Collection(modules.map(({ default: c }) => [c.data.name, c]));
const { refreshAll } = await import('../core/fourtwenty-panel.js');
const { handleMilestone } = await import('../commands/community/grow-journal-handler.js');
const { invalidate } = await import('../core/feature-config.js');
let growConfig = { enabled: 1 };

const GUILD = '100000000000000001', MEMBER = '200000000000000001', OWNER = '200000000000000099', BOT = '500000000000000001';
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection };
test.after(() => { Object.assign(pool, real); delete global.botManager; });
pool.getConnection = async () => { throw new Error('no database in this test'); };
pool.execute = pool.query = async (sql, p = []) => {
    if (/FROM guild_feature_config/.test(sql) && p[1] === 'grow') return [[{ config: JSON.stringify(growConfig) }]];
    if (/FROM grow_journals WHERE id = \?/.test(sql)) return [[{ id: 9, title: 'Balcony', is_public: 1 }]];
    if (/FROM guild_feature_config/.test(sql) && p[1] === 'cannabis') return [[{ config: '{"enabled":1}' }]];
    if (/FROM guild_scoped_commands/.test(sql)) return [[{ enabled: 1, command_names: '[]' }]];
    if (/FROM strains/.test(sql)) return [Array.from({ length: 40 }, (_, i) => ({ strain_name: `Strain ${i}`, rarity: 'common' }))];
    if (/FROM fourtwenty_panels/.test(sql)) return [[{ id: 1, guild_id: GUILD, channel_id: PLAIN.id, message_id: '700000000000000001', bot_user_id: BOT }]];
    return /^\s*(SELECT|SHOW)/i.test(sql) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
};

const channel = (id, over) => ({ id, name: `c${id.at(-1)}`, type: 0, nsfw: false, parent: null, guildId: GUILD, guild: { id: GUILD }, client: { user: { id: BOT } }, isTextBased: () => true, isThread: () => false, permissionsFor: () => ({ has: () => true }), toString: () => `<#${id}>`, send: async () => ({ id: 'm', url: 'u' }), messages: { fetch: async () => ({}), delete: async () => {}, edit: async () => {} }, ...over });
const PLAIN = channel('300000000000000001'), MARKED = channel('300000000000000002', { nsfw: true });
const THREAD = channel('300000000000000003', { type: 11, nsfw: undefined, parent: PLAIN }), MARKED_THREAD = channel('300000000000000004', { type: 11, nsfw: undefined, parent: MARKED });
const DM = { id: '300000000000000005', type: 1 };

const at = (t, ms) => { t.mock.timers.reset(); t.mock.timers.enable({ apis: ['Date'], now: ADULT_ONLY_FROM.getTime() + ms }); };
const BEFORE = -60_000, AFTER = 60_000;
const isRefusal = (p) => p?.content === ADULT_REFUSAL && p.ephemeral === true;

function client(over = {}) {
    return Object.assign(new EventEmitter(), { user: { id: BOT, username: 'Bot' }, isDefaultBot: true, managersReady: true, isReady: () => true, commands, cooldowns: new Collection(), guilds: { cache: new Collection() }, channels: { cache: new Collection() }, users: { cache: new Collection() } }, over);
}
/** One slash command through the real handler; what it said, in order. */
async function slash(commandName, where, { group = null, sub = null, strings = {}, channels = {}, userId = MEMBER, guild = true, message = null } = {}) {
    const said = [];
    const c = client();
    const member = { id: userId, displayName: 'Member', permissions: { has: () => true }, roles: { cache: new Collection() } };
    const g = guild ? { id: GUILD, name: 'A server', ownerId: '1', client: c, channels: { cache: new Collection() }, members: { cache: new Collection(), me: { id: BOT } }, roles: { cache: new Collection() } } : null;
    const say = (kind) => async (p) => { said.push(typeof p === 'string' ? { content: p } : p ?? { kind }); return message ?? {}; };
    const user = { id: userId, tag: 'member', username: 'member', displayAvatarURL: () => 'https://cdn.example/a.png' };
    const i = {
        id: '1', type: 2, commandName, client: c, guild: g, guildId: g?.id ?? null, channel: where, channelId: where.id, member: g ? member : null, user, memberPermissions: { has: () => true }, createdTimestamp: Date.now(), locale: 'en-US',
        isChatInputCommand: () => true, isAutocomplete: () => false, isButton: () => false, isRepliable: () => true, deferred: false, replied: false,
        options: { data: [], getSubcommandGroup: () => group, getSubcommand: () => sub, getString: (n) => strings[n] ?? null, getChannel: (n) => channels[n] ?? null, getUser: () => null, getInteger: () => null, getAttachment: () => null },
        deferReply: async () => { i.deferred = true; said.push({ deferred: true }); }, reply: say('reply'), editReply: say('edit'), followUp: say('follow-up'),
    };
    await interactionCreate.execute(i);
    return said;
}
/** One typed message through the real handler. */
async function typed(content, where, over = {}) {
    const said = [];
    const m = fakePost(GUILD, { content, channelId: where.id, client: client(over) });
    Object.assign(m.channel, { nsfw: where.nsfw, parent: where.parent, sendTyping: async () => {} });
    const answer = { id: 'r', delete: async () => {}, createMessageComponentCollector: () => new EventEmitter() };
    answer.edit = m.reply = m.channel.send = async (p) => { said.push(typeof p === 'string' ? p : p.content ?? 'an embed'); return answer; };
    await messageCreate.execute(m);
    return said;
}
const custom = { isDefaultBot: false, botId: 7, assignedGuilds: [GUILD] };

test('slash commands: as before until the date, then only in marked channels and their threads', async (t) => {
    at(t, BEFORE);
    for (const where of [PLAIN, THREAD, MARKED]) assert.match((await slash('puff', where))[0].content, /No active smoke circle/);
    at(t, AFTER);
    for (const where of [MARKED, MARKED_THREAD]) assert.match((await slash('puff', where))[0].content, /No active smoke circle/);
    for (const where of [PLAIN, THREAD]) { const said = await slash('puff', where); assert.equal(said.length, 1); assert.ok(isRefusal(said[0])); }
});

test('in a private message after the date: the same sentence and nothing else', async (t) => {
    at(t, AFTER);
    const said = await slash('puff', DM, { guild: false });
    assert.equal(said.length, 1);
    assert.ok(isRefusal(said[0]));
});

test('it holds for the bot owner too, and for no other command', async (t) => {
    at(t, AFTER);
    assert.ok(isRefusal((await slash('puff', PLAIN, { userId: OWNER }))[0]));
    for (const name of ['fun', 'arcade', 'tree', 'run', undefined]) assert.equal(adultRefusal(name, PLAIN), null, name);
    for (const name of ['cannabis', 'grow', 'smokecircle', 'join', 'puff', 'pass', 'cheers', 'endcircle', 'dailyjoint']) assert.equal(adultRefusal(name, PLAIN), ADULT_REFUSAL, name);
});

test('/run: only the member sees it', async (t) => {
    at(t, AFTER);
    const said = await slash('run', PLAIN, { strings: { command: 'cannabis strain list' } });
    assert.equal(said.length, 1);
    assert.ok(isRefusal(said[0]));
    assert.deepEqual((await slash('run', MARKED, { strings: { command: 'cannabis strain list' }, message: { createMessageComponentCollector: () => new EventEmitter() } }))[0], { deferred: true });
});

for (const [bot, over] of [['the main bot', {}], ['a custom bot', custom]]) {
    test(`typed on ${bot}: slash paths, their list and the old prefix commands`, async (t) => {
        const all = [['!puff', /No active smoke circle/], ['!cannabis', /needs a subcommand/], ['!cannabis strain list', /an embed/], ['!growstatus', /./], ['!grow tools tip', /./]];
        at(t, BEFORE);
        for (const [text, answer] of all) { const said = await typed(text, PLAIN, over); assert.match(said.join(' '), answer, text); assert.ok(!said.includes(ADULT_REFUSAL), text); }
        at(t, AFTER);
        for (const [text] of all) for (const where of [PLAIN, THREAD]) assert.deepEqual(await typed(text, where, over), [ADULT_REFUSAL], text);
        for (const [text, answer] of all) { const said = await typed(text, MARKED, over); assert.match(said.join(' '), answer, text); assert.ok(!said.includes(ADULT_REFUSAL), text); }
    });
}

test('a button of an answer from before the date', async (t) => {
    const pages = new EventEmitter();
    const press = async (where) => {
        const heard = [];
        const i = { customId: 'strains_next', user: { id: MEMBER }, channel: where, reply: async (p) => { heard.push(p); }, update: async () => { heard.push('next page'); } };
        for (const listener of pages.listeners('collect')) await listener(i);
        return heard;
    };
    at(t, BEFORE);
    await slash('cannabis', PLAIN, { group: 'strain', sub: 'list', message: { createMessageComponentCollector: () => pages, edit: async () => {} } });
    assert.deepEqual(await press(PLAIN), ['next page']);
    at(t, AFTER);
    const heard = await press(PLAIN);
    assert.equal(heard.length, 1);
    assert.ok(isRefusal(heard[0]));
    assert.deepEqual(await press(MARKED), ['next page']);
});

test('the 4:20 clock: a new one only in a marked channel, and one in another channel stands still until it is marked', async (t) => {
    const post = (to) => slash('cannabis', MARKED, { group: 'clock', sub: 'post', channels: { channel: to } });
    at(t, BEFORE);
    assert.match(JSON.stringify(await post(PLAIN)), /4:20 world clock in <#300000000000000001>/);
    at(t, AFTER);
    assert.match((await post(PLAIN))[0].content, /<#300000000000000001> is not marked 18\+/);
    assert.match(JSON.stringify(await post(MARKED)), /4:20 world clock in <#300000000000000002>/);
    let edited = 0;
    PLAIN.messages.edit = async () => { edited++; };
    const poster = inServers(client({ channels: { fetch: async () => PLAIN } }));
    global.botManager = { clients: new Map([['default', poster]]) };
    t.after(() => { PLAIN.nsfw = false; });
    await refreshAll();
    assert.equal(edited, 0, 'not in a channel that is not marked');
    PLAIN.nsfw = true;
    await refreshAll();
    assert.equal(edited, 1, 'it goes on by itself once the channel is marked');
    PLAIN.nsfw = false;
    at(t, BEFORE - 7_200_000);
    await refreshAll();
    assert.equal(edited, 2, 'before the date as always');
});

test('grow journals: from the date on, a public update is copied only into a channel that is marked', async (t) => {
    const copies = [];
    const embedHere = [];
    const milestone = async (where) => {
        growConfig = { enabled: 1, journal_channel_id: where.id };
        invalidate('grow', GUILD);
        where.send = async (m) => { copies.push(where.id); return m; };
        await handleMilestone({
            options: { getInteger: () => 9, getString: (n) => (n === 'type' ? 'topped' : null) }, user: { id: MEMBER, username: 'maple', displayAvatarURL: () => 'https://cdn.example/a.png' }, member: { displayName: 'Maple' },
            guildId: GUILD, channelId: '300000000000000009', guild: { id: GUILD, channels: { cache: new Map([[where.id, where]]) } }, reply: async (m) => { embedHere.push(m); },
        });
    };
    t.after(() => { growConfig = { enabled: 1 }; invalidate('grow', GUILD); });
    at(t, BEFORE);
    await milestone(PLAIN);
    at(t, AFTER);
    await milestone(PLAIN);
    await milestone(MARKED);
    await milestone(MARKED_THREAD);
    assert.deepEqual(copies, [PLAIN.id, MARKED.id, MARKED_THREAD.id]);
    assert.equal(embedHere.length, 4, 'the member always gets the answer');
});
