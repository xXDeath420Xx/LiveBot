/*
 * Temporary voice channels (core/temp-channel-config.js): a server has any number of creator channels, each with its category,
 * name, role and limit. The list on the Utilities page and /admin temp-channel save through the same rules. A stand-in table.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';

process.env.BOT_ENCRYPTION_KEY ||= 'ab'.repeat(32);
let parseHTML = null;
try { ({ parseHTML } = await import('linkedom')); } catch { /* skipped below: it comes with rettiwt-api */ }
const { createViewEngine } = await import('../dashboard/services/view-engine.js');
const { creatorFrom, DEFAULT_NAME, describeCreator, disableTempChannels, listCreators, saveCreator } = await import('../core/temp-channel-config.js');

const GUILD = '200000000000000001', GAMES = '300000000000000001', STUDY = '300000000000000002', TEXT = '300000000000000003', STAGE = '300000000000000004', FREE = '300000000000000005';
const ROOMS = '310000000000000001', CLOSED = '310000000000000002', VIP = '400000000000000001';
const channel = (id, name, type, may = [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers]) => [id, { id, name, type, permissionsFor: () => new PermissionsBitField(may) }];
const guild = {
    id: GUILD, members: { me: {} }, roles: { cache: new Map([[GUILD, { name: '@everyone' }], [VIP, { name: 'VIP' }]]) },
    channels: { cache: new Map([channel(GAMES, 'Join for games', ChannelType.GuildVoice), channel(STUDY, 'Join to study', ChannelType.GuildVoice), channel(FREE, 'Lounge', ChannelType.GuildVoice), channel(TEXT, 'chat', ChannelType.GuildText),
        channel(STAGE, 'Stage', ChannelType.GuildStageVoice), channel(ROOMS, 'Rooms', ChannelType.GuildCategory), channel(CLOSED, 'Closed', ChannelType.GuildCategory, [PermissionFlagsBits.ManageChannels])]) },
};
/** temp_channel_config, with its key (server and creator channel). */
function table(rows = []) {
    const t = { rows: rows.map((r) => ({ guild_id: GUILD, category_id: ROOMS, naming_template: null, required_role_id: null, default_user_limit: null, ...r })) };
    const fields = ([creator_channel_id, category_id, naming_template, required_role_id, default_user_limit]) => ({ creator_channel_id, category_id, naming_template, required_role_id, default_user_limit });
    t.db = { execute: async (q, p) => {
        const at = (g, c) => t.rows.findIndex((r) => r.guild_id === g && r.creator_channel_id === c);
        if (/^SELECT \* FROM temp_channel_config WHERE guild_id = \?/.test(q)) return [t.rows.filter((r) => r.guild_id === p[0])];
        if (/^SELECT 1 AS x/.test(q)) return [at(p[0], p[1]) >= 0 ? [{ x: 1 }] : []];
        if (/^UPDATE temp_channel_config SET creator_channel_id = \?/.test(q)) { const i = at(p[5], p[6]); if (i >= 0) Object.assign(t.rows[i], fields(p)); return [{ affectedRows: i >= 0 ? 1 : 0 }]; }
        if (/^INSERT INTO temp_channel_config/.test(q)) { const i = at(p[0], p[1]), row = { guild_id: p[0], ...fields(p.slice(1)) }; if (i >= 0) t.rows[i] = row; else t.rows.push(row); return [{ affectedRows: 1 }]; }
        if (/^DELETE FROM temp_channel_config WHERE guild_id = \?( AND creator_channel_id = \?)?$/.test(q)) { const before = t.rows.length; t.rows = t.rows.filter((r) => !(r.guild_id === p[0] && (p.length < 2 || r.creator_channel_id === p[1]))); return [{ affectedRows: before - t.rows.length }]; }
        throw new Error(`unexpected: ${q}`);
    } };
    return t;
}
const form = (over = {}) => ({ creator_channel_id: GAMES, category_id: ROOMS, naming_template: '{username} plays', required_role_id: '', default_user_limit: '', ...over });

test('what the form may say, and what to do otherwise', () => {
    assert.deepEqual(creatorFrom(form({ required_role_id: VIP, default_user_limit: '5' }), guild).creator, { channelId: GAMES, categoryId: ROOMS, roleId: VIP, limit: 5, name: '{username} plays' });
    assert.deepEqual(creatorFrom(form({ naming_template: '  ', default_user_limit: '0', required_role_id: GUILD }), guild).creator, { channelId: GAMES, categoryId: ROOMS, roleId: null, limit: null, name: DEFAULT_NAME }, '@everyone is everybody');
    assert.equal(creatorFrom(form({ naming_template: ` a\n b ${'x'.repeat(200)}` }), guild).creator.name.length, 100);
    for (const [over, error] of [
        [{ creator_channel_id: TEXT }, /voice channel of this server/], [{ creator_channel_id: STAGE }, /voice channel of this server/], [{ creator_channel_id: '' }, /voice channel/], [{ category_id: GAMES }, /category of this server/],
        [{ required_role_id: '400000000000000009' }, /role of this server/], [{ default_user_limit: '100' }, /from 1 to 99/], [{ default_user_limit: '-1' }, /from 1 to 99/], [{ default_user_limit: 'many' }, /from 1 to 99/],
    ]) assert.match(creatorFrom(form(over), guild).error, error, JSON.stringify(over));
    assert.equal(creatorFrom(form({ creator_channel_id: STUDY }), null).creator.channelId, STUDY, 'the bot is not online: ids are taken as they are');
});

test('several creator channels: each is saved on its own, and role and limit stay with it', async () => {
    const t = table([{ creator_channel_id: STUDY, required_role_id: VIP, default_user_limit: 4 }]);
    const { creator } = creatorFrom(form({ default_user_limit: '9' }), guild);
    assert.deepEqual(await saveCreator(GUILD, creator, { db: t.db }), {});
    assert.deepEqual((await listCreators(GUILD, guild, { db: t.db })).map((c) => [c.channelId, c.roleId, c.limit, c.name]), [[STUDY, VIP, 4, DEFAULT_NAME], [GAMES, null, 9, '{username} plays']]);
    await saveCreator(GUILD, { ...creator, limit: null }, { was: GAMES, db: t.db });
    assert.deepEqual(t.rows.map((r) => [r.creator_channel_id, r.required_role_id, r.default_user_limit]), [[STUDY, VIP, 4], [GAMES, null, null]]);
});

test('another channel becomes the creator channel: it moves, and one that makes channels already is not overwritten', async () => {
    const t = table([{ creator_channel_id: STUDY, required_role_id: VIP }, { creator_channel_id: GAMES, default_user_limit: 4 }]);
    const { creator } = creatorFrom(form({ creator_channel_id: FREE }), guild);
    assert.deepEqual(await saveCreator(GUILD, creator, { was: GAMES, db: t.db }), {});
    assert.deepEqual(t.rows.map((r) => r.creator_channel_id), [STUDY, FREE]);
    assert.match((await saveCreator(GUILD, { ...creator, channelId: STUDY }, { was: FREE, db: t.db })).error, /creator channel already/);
    assert.deepEqual(t.rows.map((r) => [r.creator_channel_id, r.required_role_id]), [[STUDY, VIP], [FREE, null]], 'nothing was lost');
    await saveCreator(GUILD, creator, { was: '300000000000000099', db: t.db });
    assert.equal(t.rows.length, 2, 'somebody else had removed the old one');
    const broken = table([{ creator_channel_id: GAMES }]);
    await assert.rejects(saveCreator(GUILD, creator, { was: GAMES, db: { execute: async (q, p) => { if (/^(UPDATE|INSERT)/.test(q)) throw new Error('ECONNRESET'); return broken.db.execute(q, p); } } }), /ECONNRESET/);
    assert.equal(broken.rows.length, 1, 'a failed save takes nothing away');
});

test('removing one, or all of them', async () => {
    const t = table([{ creator_channel_id: STUDY }, { creator_channel_id: GAMES }, { creator_channel_id: FREE, guild_id: '200000000000000002' }]);
    assert.equal(await disableTempChannels(GUILD, { creatorChannelId: STUDY, db: t.db }), 1);
    assert.equal(await disableTempChannels(GUILD, { db: t.db }), 1);
    assert.deepEqual(t.rows.map((r) => r.guild_id), ['200000000000000002']);
});

test('one line for Recent changes', () => {
    assert.equal(describeCreator({ channelId: GAMES, categoryId: ROOMS, roleId: VIP, limit: 5 }, guild), 'Join for games makes channels in Rooms, for members with VIP, up to 5 people each');
    assert.equal(describeCreator({ channelId: GAMES, categoryId: ROOMS, roleId: null, limit: null }, guild), 'Join for games makes channels in Rooms, for everybody');
});

test('/admin temp-channel setup saves by the same rules', async () => {
    const pool = (await import('../utils/db.js')).default, { execute } = pool, t = table();
    const { default: admin } = await import('../commands/admin/admin.js');
    pool.execute = async (q, p) => (/temp_channel_config/.test(q) ? t.db.execute(q, p) : [[]]);
    const run = async (o) => {
        const replies = [];
        await admin.execute({
            guild: { ...guild, ownerId: '1' }, guildId: GUILD, user: { id: '100000000000000001' }, member: { permissions: { has: () => true } }, memberPermissions: { has: () => true }, client: {},
            options: { getSubcommandGroup: () => 'temp-channel', getSubcommand: () => 'setup', getChannel: (n) => guild.channels.cache.get(o[n]), getString: (n) => o[n] ?? null, getRole: (n) => (o[n] ? { id: o[n], name: 'VIP' } : null), getInteger: (n) => o[n] ?? null },
            deferReply: async () => {}, reply: async (m) => { replies.push(m.content ?? m); }, editReply: async (m) => { replies.push(m.content ?? m); },
        });
        return replies.at(-1);
    };
    try {
        assert.match(await run({ 'creator-channel': GAMES, category: ROOMS, 'required-role': VIP, 'default-user-limit': 3 }), /Creator configured!.*VIP.*3/);
        assert.match(await run({ 'creator-channel': GAMES, category: STUDY }), /^Nothing was saved: choose a category/);
    } finally { pool.execute = execute; }
    assert.deepEqual(t.rows, [{ guild_id: GUILD, creator_channel_id: GAMES, category_id: ROOMS, naming_template: DEFAULT_NAME, required_role_id: VIP, default_user_limit: 3 }]);
});

async function page(tempChannels) {
    const views = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'views');
    const of = (type) => [...guild.channels.cache.values()].filter((c) => [type].flat().includes(c.type)).map(({ id, name, type: t }) => ({ id, name, type: t }));
    const html = await createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/utilities.ejs'), {
        guild: { id: GUILD, memberCount: 10 }, roles: [{ id: VIP, name: 'VIP' }], channels: [], voiceChannels: of([2, 13]), categories: of(4), autoPublisherConfig: null, autorolesConfig: null, tempChannels,
    });
    const { document } = parseHTML(`<!doctype html><html><body>${html.replace(/<script>[\s\S]*?<\/script>/g, '')}</body></html>`);
    const section = document.getElementById('ut-temp-title').closest('section');
    assert.doesNotMatch(section.innerHTML, /undefined|null|NaN/);
    for (const c of section.querySelectorAll('input:not([type=hidden]), select')) assert.ok(document.querySelector(`label[for="${c.id}"]`), `${c.id} has a label`);
    const chosen = (form2, name) => [...form2.querySelectorAll(`[name="${name}"] option`)].filter((o) => o.hasAttribute('selected')).map((o) => o.getAttribute('value'));
    return { section, forms: [...section.querySelectorAll('form')], chosen };
}
const at = (f) => f.getAttribute('action').replace(/^\/manage\/\d+\//, '');

(parseHTML ? test : test.skip)('the page: every creator channel with its own form, one to add another, and the buttons', async () => {
    const t = table([{ creator_channel_id: STUDY, category_id: CLOSED, required_role_id: VIP, default_user_limit: 4 }, { creator_channel_id: GAMES, required_role_id: '400000000000000009' }, { creator_channel_id: '300000000000000099' }]);
    const { section, forms, chosen } = await page({ creators: await listCreators(GUILD, guild, { db: t.db }), room_buttons: 0 });
    assert.deepEqual(forms.map(at), ['temp-channels/save', 'temp-channels/remove', 'temp-channels/save', 'temp-channels/remove', 'temp-channels/remove', 'temp-channels/save', 'temp-channels/buttons']);
    const [study, , games, , , add, buttons] = forms;
    assert.deepEqual([chosen(study, 'creator_channel_id'), chosen(study, 'category_id'), chosen(study, 'required_role_id'), study.querySelector('[name=default_user_limit]').getAttribute('value')], [[STUDY], [CLOSED], [VIP], '4']);
    assert.equal(study.querySelector('[name=original_creator_channel_id]').getAttribute('value'), STUDY);
    assert.match(section.textContent, /cannot make channels in this category: it has no Move Members permission/);
    assert.match(games.textContent, /The role chosen here was deleted, so nobody gets a channel/);
    assert.match(section.textContent, /Deleted channel \(300000000000000099\)/);
    assert.deepEqual([...add.querySelectorAll('[name=creator_channel_id] option')].map((o) => o.textContent.trim()), ['Choose a voice channel', 'Lounge'], 'only channels that make none yet, and no stage');
    assert.equal(buttons.querySelector('#tempChannelButtons').hasAttribute('checked'), false);
});

(parseHTML ? test : test.skip)('the page: none yet, and settings that could not be read', async () => {
    const none = await page({ creators: [], room_buttons: 1 });
    assert.deepEqual(none.forms.map(at), ['temp-channels/save', 'temp-channels/buttons']);
    assert.match(none.section.textContent, /Add a creator channel/);
    assert.equal(none.forms[0].querySelector('[name=naming_template]').getAttribute('value'), DEFAULT_NAME);
    assert.ok(none.forms[1].querySelector('#tempChannelButtons').hasAttribute('checked'));
    for (const unread of [null, {}]) {
        const p = await page(unread);
        assert.equal(p.forms.length, 0, 'nothing can be overwritten');
        assert.match(p.section.textContent, /could not be read/);
    }
});
